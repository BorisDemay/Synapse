# ADR 0025 — Autorité native de partition pour la réplique desktop

- Statut : accepté
- Date : 2026-10-23
- Complète : ADR 0011 (client Vue canonique et pont fermé), ADR 0013 (réplique/baseline), ADR 0016 (mode autonome) et ADR 0024 (barrière de cycle de vie)
- Prérequis : la future implémentation R05.3b.10 doit respecter cette ADR avant que `mirror_local_vault_folder` puisse installer, reprendre ou publier une association prête.

## Contexte : contrats actuels insuffisants

La barrière d’ADR 0024 donne le besoin de linéariser les transitions, mais le
contrat livré aujourd’hui ne permet pas de prouver la partition qui autorise
`mirror_local_vault_folder`.

- Le pont desktop construit un snapshot Vue après les actions Pinia et le transmet
  avec `vaultId` et les entrées complètes (`apps/desktop/src/platform/local-folder.ts`).
  `currentVaultId` et `isUnlocked` sont des snapshots de store : ils ne sont pas
  une attestation Rust, ne portent ni profil, ni sujet distant, ni droit courant
  sur le coffre, et peuvent devenir obsolètes pendant la chaîne `pending`.
- La commande native reçoit seulement `vault_id` et `entries`
  (`apps/desktop/src-tauri/src/commands.rs`). Elle résout le dossier depuis une
  table `vault_id → chemin`, ouvre le miroir, écrit, puis persiste cette même
  table. `LocalFolderRegistry::writes` sérialise les écritures, mais ne désigne
  pas le demandeur, le compte, le coffre déverrouillé ou le dossier lié.
- Le client HTTP Rust possède le cookie de session et le contrat fermé contient
  `Session` et `ListVaults` (`apps/desktop/src-tauri/src/http.rs`), mais aucun
  état Rust courant ne mémorise le sujet obtenu de `Session`, l’autorisation issue
  de `ListVaults`, un profil desktop, ni leur liaison avec le dossier. Le cookie
  est un secret de transport, pas une autorisation de réplique.
- Le manifeste de dossier n’identifie actuellement que son `owner` par la valeur
  passée à `open_for_vault`; ce n’est pas une preuve de profil ou de compte.
  `binding_id` est local au dossier et ne prouve pas une identité de note ni une
  autorisation (ADR 0013).

Ainsi, `vault_id` seul, un snapshot Vue/Pinia, un mutex de dossier seul et un
token, génération ou handle persistant ne sont pas des preuves admissibles. Ils
ne peuvent pas empêcher qu’un ancien travail écrive la même racine après un
switch vers un autre compte ayant le même coffre, ni qu’il publie après une
invalidation. Cette ADR comble exclusivement cette lacune d’autorité ; elle ne
autorise ni import, ni watcher, ni nouveau format cryptographique.

## Décision

### Partition et autorité Rust non exportable

Une unique `ReplicaPartitionAuthority` est détenue par Rust, en mémoire,
non sérialisable et non exportée. Elle est la seule composante qui peut admettre
un permis de réplique. Sa partition est exactement :

```text
profil desktop × sujet de compte distant si applicable × coffre × dossier lié
```

« Si applicable » distingue le mode autonome ADR 0016 : il n’invente ni faux
compte ni jeton local. Dans ce mode, l’autorité doit obtenir une preuve native du
profil desktop et du coffre autonome déverrouillé selon le contrat local ; le
composant de sujet distant est absent, pas vide ni synthétique. Dans le mode
connecté, elle doit obtenir elle-même le profil desktop, appeler le contrat Rust
fermé `Session` pour le sujet authentifié et `ListVaults` pour vérifier que ce
sujet est actuellement autorisé sur le coffre demandé. La réponse n’est jamais
fournie par Vue, mise en cache durablement comme permission ni déduite du cookie.

Le dépôt ne possède pas encore de source native de profil, de contexte local
actif ou de liaison autorisée avec la racine. Il est donc interdit à une tranche
d’implémentation de les imaginer à partir de `app_data_dir`, de l’origine HTTP,
du manifeste ou de `vault_id`. Cette tranche doit introduire des fournisseurs
Rust explicites, chacun fermé et testable, ou rester bloquée :

1. `DesktopProfileSource` retourne l’identité opaque du profil actif ou échoue ;
   une installation mono-profil doit le déclarer explicitement dans cette source,
   jamais l’inférer du chemin OS.
2. `AccountAuthoritySource` retourne soit « mode local autorisé », soit le sujet
   issu de la session Rust et le résultat d’autorisation de coffre obtenu par le
   client HTTP Rust ; toute réponse absente, non authentifiée, invalide ou
   contradictoire échoue fermée.
3. `LinkedFolderSource` revalide, pour la partition complète, le dossier lié
   choisi par le flux natif, sa racine sûre et son manifeste propriétaire. Il ne
   reçoit pas de chemin depuis Vue et ne traite jamais une entrée du manifeste
   comme autorisation.

L’autorité assemble ces trois résultats elle-même à chaque activation et lors de
chaque reprise. Elle garde les valeurs opaques seulement en mémoire pendant que
la partition est active, sans `Debug` ni diagnostics détaillés. Une absence,
erreur, changement, désaccord ou échec de revalidation refuse l’opération avant
filesystem, persistance canonique, outbox, publication Vue ou réseau.

### Pont intentionnel minimal

Le WebView ne peut demander que deux intentions desktop : activer ou invalider,
avec un `vault_id` syntaxiquement validable. Le `vault_id` est une cible à
vérifier, non une preuve d’identité. Le pont ne peut transmettre ni retourner :
identité de profil ou de compte, chemin/racine, contenu Markdown, clé, token,
`note_id`, `binding_id`, hash, génération, permis, handle, état de mutex ou
résultat d’autorisation. Il ne reçoit aucune capacité filesystem/HTTP et ADR 0024
ne devient ni une capability ni un signal de lock exportable.

L’activation fait vérifier la partition par Rust et ne retourne qu’un succès ou
un échec générique. L’invalidation ne reçoit aucun identifiant de contexte : elle
invalide l’autorité active, attend son achèvement et retourne seulement un succès
ou un échec générique. Le navigateur n’a aucun équivalent et aucun no-op de
succès. Les erreurs, logs, métriques et traces restent génériques et ne révèlent
jamais les sentinelles de test, le profil, sujet, coffre, dossier, note, binding,
contenu ou secret.

### Permis privé et linéarisation

L’autorité délivre un `ReplicaPermit` privé, non clonable, non sérialisable et
inaccessible au pont. Le permis est un bail compté, pas une garde de lecture
longue. L’état natif, protégé par un mutex bref, est `active(partition)` ou
`revoking`; un compteur de baux et un `Notify` interne permettent d’attendre leur
drop. Un second verrou interne d’effet n’est tenu en lecture que du checkpoint
jusqu’à la fin de son unique effet ; l’invalidation le prend en écriture après
avoir marqué l’état `revoking`. Ces primitives, toutes privées, définissent le
seul ordre de linéarisation des activations, checkpoints et invalidations.

L’opération de réplique doit obtenir son permis **avant** d’attendre le mutex de
dossier et le conserver à travers cette attente. Chaque checkpoint prend le
mutex bref, vérifie que l’état est encore `active` pour exactement la partition
du permis, puis prend le verrou d’effet en lecture et revérifie cet état avant
l’effet. Après l’acquisition du mutex de dossier, elle vérifie donc encore le
permis avant chacun des checkpoints suivants :

1. avant toute lecture/écriture/suppression/renommage filesystem, y compris
   ouverture, création de dossier, lecture ou persistance de manifeste ;
2. avant toute écriture ou transition de journal/baseline dans la persistance
   chiffrée canonique ;
3. avant toute publication d’état, de succès ou de disponibilité ;
4. avant toute création/altération d’outbox, opération ou transport.

Un effet est permis seulement si le checkpoint et l’effet appartiennent à la
même section protégée par le permis et le verrou d’effet. Aucun `await` de
l’effet ne peut survivre avec un permis seulement vérifié avant l’attente : si
l’effet est asynchrone, permis et verrou d’effet restent vivants jusqu’à son
résultat et le checkpoint suivant est obligatoire. Le mutex de dossier ne
remplace jamais le permis ; son attente est précisément un point où une
invalidation doit pouvoir gagner.

L’invalidation a deux phases inséparables. D’abord, sous le mutex bref, elle
remplace `active` par `revoking`: cette transition est le point de
linéarisation et bloque immédiatement tout checkpoint ultérieur, y compris celui
d’un permis qui attend le mutex de dossier. Elle attend ensuite le drop de
**tous** les baux ; durant cette attente, une opération qui avait lu `active` mais
n’avait pas encore obtenu le verrou d’effet peut le prendre, relire `revoking`,
échouer et libérer son bail. Seulement après zéro bail, elle prend le verrou
d’effet en écriture comme confirmation qu’aucun effet admis ne reste, puis
confirme l’invalidation. Cet ordre évite qu’un writer en attente bloque un lecteur
qui doit relire l’état et libérer son bail. Elle ne confirme donc jamais tant
qu’un effet admis ou un permis existe. Après le marquage `revoking`, aucun permis
précédent ne peut franchir un checkpoint ni produire un effet ultérieur.
Une écriture qui avait franchi son checkpoint avant ce marquage peut seulement
terminer dans sa frontière déjà admise ; elle ne peut pas ensuite persister,
publier `ready`, produire une outbox ou appeler le transport sans un checkpoint,
qui échoue. Un état `installing` reste non importable et les reprises gardent les
règles idempotentes d’ADR 0013.

Chaque activation invalide et attend la partition précédente avant d’installer la
nouvelle. Cette règle couvre explicitement la même racine et le même `vault_id`
sous un autre sujet de compte : même valeur de coffre ou de chemin n’autorise
jamais le réemploi d’un permis ou d’un contexte précédent.

### Absences délibérées

Cette décision ne crée ni endpoint, ni permission Tauri, ni filesystem/HTTP
générique, ni token persistant, ni primitive cryptographique, ni transaction
filesystem/IndexedDB. Elle ne fait pas d’un manifest, d’un binding, d’un hash,
d’un snapshot de récupération, d’un cookie ou d’une réponse Vue une preuve
substitutive. Si les sources d’autorité natives ci-dessus ne sont pas disponibles,
`mirror_local_vault_folder` ne reçoit pas la capacité d’installation R05.3b : il
échoue fermée.

## Matrice native RED → GREEN déterministe

La tranche d’implémentation doit écrire et observer l’échec de chaque test RED
avant le code correspondant. Les tests emploient un planificateur contrôlé, des
`oneshot`/barrières de test et compteurs d’effets ; aucun `sleep`, délai, polling
ou ordre supposé du runtime n’est admissible. Les doubles de fournisseurs
n’exposent que des valeurs opaques synthétiques et les collecteurs de diagnostics
reçoivent des sentinelles interdites pour vérifier leur absence.

| RED déterministe | GREEN minimal exigé | Observation sans temporisation |
| --- | --- | --- |
| Activation avec `vault_id` valide mais profil, sujet/session, autorisation de coffre ou dossier lié absent/incohérent. | L’autorité appelle elle-même toutes les sources et refuse sans permis ni effet. | Chaque faux fournisseur signale son appel ; les compteurs FS/persistance/publication/outbox restent à zéro. |
| Vue demande l’activation avec un profil, compte, chemin, token, binding, note, hash, génération ou handle supplémentaire. | La désérialisation du pont ne connaît que l’intention et `vault_id`; aucune donnée interdite ne peut être sérialisée ou retournée. | Test de forme du payload et capture de réponse/diagnostics génériques. |
| Le même coffre et la même racine sont activés sous le compte B après A. | Activation B invalide A, attend les permis A, puis revalide B depuis les sources Rust. | Une barrière bloque A sur son permis ; B ne devient actif qu’après son drop ; tout checkpoint A ultérieur échoue. |
| Une opération possède le permis A mais attend le mutex de dossier ; une invalidation commence. | L’invalidation marque `revoking` avant d’attendre les baux ; au réveil l’opération ne peut franchir aucun checkpoint. | Mutex de test détenu, `oneshot` attestant l’attente, attente du marquage `revoking`, libération commandée ; zéro effet. |
| Invalidation entre deux checkpoints, juste avant un effet filesystem, persistance, publication ou outbox. | Chaque frontière reprend le permis privé et échoue fermée après invalidation. | Le seam de checkpoint signale « prêt », le test attend le marquage `revoking`, libère le seam et le permis, puis attend la confirmation ; le compteur de l’effet ciblé reste à zéro. |
| Écriture filesystem admise, puis invalidation avant baseline/`ready`. | L’écriture peut terminer seulement comme travail antérieur ; aucun checkpoint suivant ne publie `ready` ni ne persiste/publie/émet. | Barrier après l’écriture, compteurs séparés de manifest/baseline/publication/outbox tous nuls ; état `installing` non importable. |
| Invalidation demandée alors qu’un permis est encore détenu. | `revoking` devient observable avant la confirmation; un permis entre mutex bref et verrou d’effet relit cet état, échoue et se libère sans deadlock. | `oneshot` de tentative, assertion du marquage, libération contrôlée du seam entre les deux verrous, puis réponse unique et ordonnée. |
| Sentinelles dans profil, sujet, chemin, Markdown, clé/token, note, binding et hash. | Toute erreur est générique et aucun champ sensible ne sort du processus natif. | Capture test des erreurs/logs/métriques/traces ; assertions négatives pour chaque sentinelle. |

Les mêmes scénarios sont exécutés sous Windows et Linux avec fixtures synthétiques.
Les tests de chemins restent complémentaires (symlink/reparse point, casse,
permission et écriture atomique) et aucun test ne doit imprimer de contenu ou de
chemin de fixture.

## Conséquences

R05.3b.10 est bloquée tant qu’elle ne peut pas démontrer ces fournisseurs et
cette matrice. Une future intégration peut conserver le mutex de dossier pour la
sérialisation, mais elle doit placer l’autorité et le permis au-dessus de lui.
Les transitions lock, logout et switch n’annoncent leur succès Vue qu’après que
l’invalidation native a confirmé la libération des permis. Cela maintient la
réplique comme projection locale tout en empêchant une ancienne partition de
terminer sous la nouvelle.

## Alternatives rejetées

- `vault_id` seul ou `currentVaultId`/`isUnlocked` : valeurs non autoritatives et
  potentiellement périmées.
- Mutex de dossier seul : sérialise des octets, pas le profil, sujet, droit et
  dossier de la partition.
- Jeton, génération ou handle persistant dans IndexedDB, le manifeste, l’outbox
  ou un journal : réutilisable après invalidation.
- Autorisation envoyée ou attestée par Vue : le WebView est hors frontière
  d’autorité et peut être en retard sur une transition.
- Adapter la racine depuis `app_data_dir`, le manifeste ou l’origine : aucune de
  ces données n’est un profil ni un droit de coffre.
- Exposer la barrière comme capability filesystem/HTTP, lock signal ou objet
  réutilisable : contraire à ADR 0011 et ADR 0024.
