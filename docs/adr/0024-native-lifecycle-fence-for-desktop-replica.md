# ADR 0024 — Barrière native de cycle de vie pour la réplique desktop

- Statut : accepté
- Date : 2026-10-18
- Complète : ADR 0002 (opérations idempotentes), ADR 0011 (client Vue canonique et pont fermé), ADR 0013 (réplique/baseline), ADR 0016 (mode desktop autonome) et ADR 0018 (contexte en mémoire)
- Prérequis d’exécution : `docs/plans/2026-10-08-r05-3-replica-binding-baseline.md`, R05.3b.10a, avant tout code d’installation

## Contexte et preuve de l’écart

La réplique Markdown est une projection desktop de l’état canonique chiffré : elle
ne devient ni une source de vérité ni une seconde outbox (ADR 0011 et ADR 0013).
Un lock, logout ou switch de profil, compte, coffre ou dossier lié doit donc
arrêter toute installation en cours avant qu’elle puisse publier une association
prête sous un contexte devenu faux.

Le flux réel ne fournit pas encore cette garantie. `unlock` et `lock` du store
Vue installent/purgent la clé et publient directement `currentVaultId` et
`isUnlocked`; `logout` appelle le lock puis publie l’absence d’authentification.
Le miroir desktop observe des actions Pinia terminées et transporte un snapshot
complet vers `mirror_local_vault_folder`. Son pont transmet aujourd’hui seulement
`vaultId` et les entrées du snapshot; il ne transporte aucune transition de
cycle de vie. Dans Rust, `LocalFolderRegistry` ne possède qu’un mutex
`writes`, et les commandes résolvent un dossier à partir du `vault_id` puis
écrivent le snapshot. Le backend ne possède donc ni contexte de session
verrouillée/déverrouillée, ni transition lock/logout/switch, ni preuve native de
la partition active aux frontières d’effet.

Cette preuve décrit l’état observé des flux, pas une licence d’étendre les
permissions actuelles. En particulier, elle ne rend pas le snapshot acceptable
pour l’installation R05.3b : sa course avec le cycle de vie reste ouverte.

## Décision

### Une barrière native unique, fermée et non sérialisable

Le desktop introduira une **unique barrière native de cycle de vie**. Elle est
un état interne Rust, fermé et non sérialisable, qui linéarise l’invalidation et
l’activation de la partition :

```text
profil × compte si applicable × coffre × dossier lié
```

La barrière n’est ni une capacité exportable, ni un handle transmissible à Vue,
ni une API de fichiers ou HTTP, ni une persistance de secret. Elle ne contient
ni clé de coffre ni contenu de coffre. Elle ne crée pas de permission Tauri et
ne transforme pas le WebView en détenteur d’une autorisation réutilisable.

Le seul pont additionnel autorisé est une **commande directionnelle, bornée de
transition** : Vue demande que Rust invalide ou active son état interne à un
point de cycle de vie défini. Cette commande n’est pas un signal de lock, une
subscription, une capability ou un objet de contrôle exposé à Vue. Elle ne
transporte jamais clé de coffre, `note_id`, `binding_id`, token, chemin,
Markdown, ciphertext ni accès générique. Le dossier est résolu/validé par la
frontière native; toute donnée d’identité de contexte strictement nécessaire à
une future commande reste minimale, validée contre le contexte canonique et ne
retourne aucun handle. La commande ne publie jamais une autorisation vers Vue.

La barrière concilie ainsi l’alternative rejetée par ADR 0023 : ce dernier
refuse d’exposer à Vue un « signal de lock » ou une capacité filesystem/HTTP.
Ici, il ne s’agit pas d’un tel signal : Rust reçoit une transition bornée et
conserve seul l’état non exportable qui décide de l’installation. ADR 0023 reste
la frontière de sécurité de l’opération d’installation; cette ADR définit le
prérequis de cycle de vie sans le contourner.

### Ordre obligatoire des transitions

Pour **lock**, **logout** et tout **switch** de profil, compte, coffre ou dossier
lié, l’ordre est impératif :

1. Rust invalide la partition native concernée et attend que cette invalidation
   soit achevée et linéarisée avec les checkpoints actifs.
2. Seulement ensuite, Vue purge la clé et les travaux en mémoire puis publie son
   état verrouillé, déconnecté ou le nouveau contexte.

Une transition qui ne peut pas effectuer l’étape native échoue de façon générique
et fail-closed : elle ne publie pas un succès de changement de contexte tout en
laissant une installation autorisée. Elle ne doit inclure aucun détail de
partition, de dossier ou de coffre dans son erreur, log, métrique ou trace.

Pour l’**activation**, le sens est inverse seulement après validation : Vue a
établi le contexte canonique valide (session/profil, compte si applicable,
coffre déverrouillé et dossier lié déjà validé), puis demande l’activation.
Rust valide et active atomiquement sa même partition interne; Vue ne peut publier
l’état utilisable par l’installation qu’après le succès de cette activation.
L’absence de barrière active est un refus, jamais un no-op permissif.

Le navigateur ne dispose d’aucun pont équivalent : il n’exécute ni commande de
transition ni installation de réplique. Un no-op web qui prétendrait activer la
barrière est interdit; le support est explicitement desktop-only.

### Invariants et checkpoints linéarisables

- Une seule partition peut être active pour cette barrière native. Chaque
  activation invalide d’abord toute précédente partition avant de rendre la
  suivante active.
- Une installation ne peut commencer, poursuivre ou finaliser que si Rust a
  attesté sa partition exactement active au checkpoint correspondant. Aucun
  snapshot Vue, garde Pinia, identifiant reçu antérieurement ou mutex de dossier
  ne remplace cette attestation.
- Invalidation, activation et chaque checkpoint sont linéarisables dans la même
  synchronisation native. L’invalidation précède tout checkpoint ultérieur; un
  effet déjà admis par son checkpoint est antérieur à l’invalidation et doit se
  terminer sans pouvoir franchir un checkpoint suivant ou publier `ready`.
- Les checkpoints sont requis avant/après l’attente du mutex de dossier, avant
  une écriture atomique et avant une finalisation qui rend le binding/baseline
  `ready`. Une vérification séparée de l’effet ne suffit pas.
- La partition persiste comme contrainte de données pour les records chiffrés,
  mais la barrière elle-même reste uniquement en mémoire native. Son
  invalidation ne supprime ni réplique, ni cache chiffré, ni record
  `installing`/`ready`.

Il n’existe pas de transaction commune entre filesystem et IndexedDB. La barrière
ne change donc ni le journal chiffré de progression, ni le caractère non
importable de `installing`, ni la finalisation idempotente imposés par ADR 0013.
Elle ne donne pas le droit d’inférer une identité depuis le disque.

Après crash, lock ou échec, une reprise est autorisée uniquement dans la **même
partition revalidée** et après revalidation de son contexte canonique, de la
racine, du manifeste, du binding et de la baseline. Une autre partition ne peut
ni adopter, ni finaliser, ni utiliser les checkpoints de la précédente.

### Échecs fermés et matrice de tests future

Toute barrière absente, invalide, incohérente, expirée, concurrente ou impossible
à vérifier échoue avec une erreur générique. Elle n’autorise ni nouvelle écriture
filesystem, ni finalisation `ready`, ni mutation canonique, outbox, opération ou
transport après l’invalidation observée.

Avant le code d’installation, les tests RED→GREEN devront couvrir au minimum :

| Cas | Preuve exigée |
| --- | --- |
| lock/logout/switch avant activation | Rust reste inactive et Vue ne publie pas l’installation comme disponible. |
| lock/logout/switch pendant l’attente du mutex | le réveil revalide et refuse sans effet suivant. |
| invalidation avant écriture, puis après écriture avant `ready` | aucune écriture/finalisation suivante; l’état reste `installing` non importable. |
| activation concurrente d’une autre partition | l’ancienne est invalidée linéarisablement; aucun checkpoint croisé n’est admis. |
| crash puis reprise | seule la même partition revalidée peut reprendre idempotemment, sans second binding, baseline, mutation ou opération. |
| backend/web | la commande bornée ne sérialise ni handle ni donnée interdite; le navigateur n’a aucun pont et aucun no-op de succès. |
| diagnostics | les erreurs, logs, métriques et traces ne révèlent ni clé, contenu, chemin, token, `note_id` ni `binding_id`. |

Les preuves natives doivent s’exécuter sous Windows et Linux avec des fixtures
synthétiques. Elles complètent, sans les remplacer, les tests de crash,
persistance et chemins d’ADR 0013.

## Conséquences

La future installation R05.3b obtient un point d’autorité native unique sur le
cycle de vie, sans augmenter les privilèges du WebView. Elle nécessite un
ordonnancement explicite des transitions existantes avant toute publication Vue,
ainsi que des seams Rust testables pour les checkpoints. Elle n’implémente pas
elle-même le registre, le pont, l’installation ou les tests produit : ces travaux
restent bloqués jusqu’à la tranche d’implémentation suivante.

## Alternatives rejetées

- Vérifier seulement `isUnlocked`, `currentVaultId` ou une promesse Pinia :
  ces valeurs sont antérieures à l’effet Rust et ne linéarisent pas la course.
- Exposer un signal de lock, une subscription ou une capability à Vue : cela
  contredit ADR 0011 et l’alternative rejetée par ADR 0023.
- Réutiliser le mutex de dossier comme contexte de session : il sérialise les
  écritures mais ne porte pas la partition ni les transitions de cycle de vie.
- Persister un jeton/handle dans IndexedDB, le manifeste, une outbox ou un
  journal : il survivrait à l’invalidation et deviendrait réutilisable.
- Faire du navigateur un no-op compatible : cela masquerait l’absence de
  frontière native et annoncerait un support inexistant.
