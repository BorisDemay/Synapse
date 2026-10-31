# ADR 0023 — Capacité native annulable pour installer une baseline de réplique

- Statut : accepté
- Date : 2026-10-15
- Complète : ADR 0011 (pont desktop fermé), ADR 0013 (réplique et baseline),
  ADR 0016 (partitions desktop autonomes) et ADR 0018 (jetons en mémoire)
- Référence d’exécution : `docs/plans/2026-10-08-r05-3-replica-binding-baseline.md`, R05.3b.9b

## Contexte

R05.3b installe depuis l’état canonique durable une association opaque de
réplique et une baseline chiffrée. Cette installation traverse la persistance
canonique, le mutex natif de dossier et une écriture Markdown atomique. Une
vérification dans Vue avant l’appel natif ne ferme pas la course : un lock,
logout ou changement de profil, compte, coffre ou dossier peut intervenir après
cette vérification, pendant l’attente du mutex ou pendant une écriture Rust.

ADR 0013 exige que ces changements invalident les travaux non finalisés et que
une autre partition ne les adopte pas. ADR 0011 interdit de résoudre ce problème
en remettant au WebView une API filesystem générique. Le backend courant ne
reçoit ni capacité native ni contexte dont il peut vérifier l’invalidation aux
frontières d’effet filesystem.

## Décision

### Capacité fermée et partitionnée

Le pont Tauri ajoute, lors de la future tranche de code, une **seule opération
native fermée** dédiée à l’installation idempotente d’un binding opaque et de sa
baseline. Elle ne devient pas une primitive de lecture, écriture, scan, HTTP ou
filesystem utilisable par Vue. Vue ne fournit ni jeton, ni handle, ni identifiant
de capacité : Rust résout exclusivement la capacité native active dans son
registre de confiance. Le paquet canonique fourni par l’exporteur reste limité
aux données déjà requises par l’installation (binding opaque, identité de note,
chemin projeté validé, révision et variante chiffrée réellement persistée). Il
ne prend jamais un chemin arbitraire ni un payload filesystem générique.

La capacité est créée seulement pour la partition desktop active :
`profil × compte si applicable × coffre × dossier lié`. Le registre natif de
confiance conserve la correspondance entre son jeton opaque, cette partition et
un état d’invalidation. Le jeton est à haute entropie, opaque, non dérivé des
identités métier et traité comme un secret de contrôle : il ne figure ni dans
les logs, erreurs, traces, métriques, diagnostics persistants, transport,
manifest, IndexedDB, outbox ou sérialisation durable. Il existe uniquement en
mémoire de confiance pendant sa période de validité.

Le jeton est un handle interne non sérialisable ; aucune représentation en chaîne
ou autre valeur transportable n’est autorisée comme repli. Rust ne fait confiance
ni au paquet WebView ni à une garde WebView antérieure : il résout l’unique
capacité active et valide qu’elle est présente, non invalidée et exactement
rattachée à la partition du paquet canonique.

### Invalidation et revalidation fail-closed

Lock, logout, et tout changement de profil, compte, coffre ou dossier lié
invalident atomiquement la capacité dans le registre natif **avant** de rendre
le changement de contexte observable au reste du client. Ils abandonnent les
travaux non finalisés en mémoire. L’invalidation ne supprime pas la projection
existante, le cache chiffré, les records `installing` ou `ready`, et ne transforme
aucun record en état prêt ; ces données demeurent strictement partitionnées et
ne sont reprises que par le même contexte après revalidation complète.

Le registre fournit un **checkpoint linéarisable** : il associe atomiquement la
revalidation de la capacité et de sa partition avec le prochain effet.
L’invalidation prend la même synchronisation en exclusion ; elle linéarise avant
l’effet suivant ou attend qu’un effet déjà entré dans son checkpoint se termine,
auquel cas cet effet est antérieur à l’invalidation. Une simple lecture suivie
plus tard d’une écriture n’est pas conforme.

Rust emploie ce checkpoint à chacune des frontières suivantes : avant
l’acquisition ou la poursuite du mutex de dossier, immédiatement après
l’acquisition, avant l’écriture atomique et avant toute finalisation qui rendrait
le binding et la baseline `ready`. Une capacité absente, invalide, périmée,
divergente, ou qui ne peut pas être relue à un checkpoint échoue fermée avec une
erreur générique non sensible. Aucune ancienne autorisation ne reste valable par
défaut après reverrouillage ou re-sélection.

La vérification et l’effet ne sont pas annoncés comme une transaction globale
avec IndexedDB ou le filesystem. Le protocole de progression chiffré existant
reste donc obligatoire : `installing` est non importable et une finalisation
reste idempotente. La capacité ne donne pas le droit d’inférer ou d’adopter un
binding à partir du disque.

### Contrat de courses

Chaque point d’annulation suit le même résultat fail-closed : pas de `ready`, pas
de mutation canonique, d’outbox, d’opération, de transport, ni d’écriture
filesystem supplémentaire après l’invalidation observée.

| Moment de l’invalidation | Résultat exigé |
| --- | --- |
| Avant acquisition du mutex | L’opération est rejetée avant toute attente ou écriture. |
| Pendant l’attente du mutex | Le réveil ne permet aucun effet : Rust revalide avant de continuer et rejette. |
| Avant l’écriture atomique | Aucun fichier temporaire, renommage, manifeste ou baseline additionnel n’est écrit. |
| Après une écriture atomique, avant `ready` | Aucune finalisation ni écriture supplémentaire ; l’état reste `installing`, non importable et récupérable seulement dans la même partition revalidée. |

Une reprise avec la même capacité/contexte encore valides peut vérifier le
journal, le miroir canonique et les identités déjà durables, puis finaliser de
manière idempotente. Elle ne crée ni second binding, baseline, mutation ou
opération. Une reprise d’un autre contexte est rejetée ; elle ne réutilise pas
le jeton ni les preuves d’une partition précédente.

### Hors périmètre explicite

Cette décision ne change ni la canonicalité du cache chiffré ni l’outbox, et
n’ajoute ni format cryptographique, AAD, clé, migration, protocole réseau ni
permission Tauri. Le dossier reste une projection desktop. Elle ne décide pas
l’import/adoption, rename, suppression, watcher, UX de R05.3c ou toute API
filesystem/HTTP générique vers Vue. Elle n’autorise pas de persister ou révéler
Markdown, chemin, `note_id`, `binding_id`, clé ou secret dans logs, transport,
diagnostics persistants ou manifeste au-delà des données locales de projection
déjà nécessaires selon ADR 0013.

## Conséquences

L’installation ne peut progresser que tant que Rust atteste la même partition
active au point précis de chaque effet filesystem. Cela ajoute un petit registre
natif en mémoire et des seams de test contrôlables, sans étendre les permissions
exposées au WebView. Les annulations peuvent laisser une progression chiffrée
`installing` ; elle est préférable à une association prête ou importable obtenue
sous un contexte invalidé.

## Alternatives rejetées

- Vérifier uniquement `isActive()` dans Vue : la décision est antérieure à
  l’attente du mutex et ne couvre pas les effets Rust.
- Annuler seulement les promesses WebView : Rust peut déjà attendre ou écrire.
- Exposer un filesystem, un signal de lock, ou une API HTTP générique à Vue :
  élargit la frontière interdite par ADR 0011.
- Persister le jeton dans IndexedDB, l’outbox, le manifeste ou un journal : il
  survivrait à l’invalidation et deviendrait une capacité réutilisable.
- Déduire l’autorisation depuis un chemin, hash, contenu, binding ou note : ces
  valeurs ne prouvent ni le contexte actif ni l’intention de l’utilisateur.
- Considérer l’écriture disque comme une finalisation : il n’existe pas de
  transaction filesystem/IndexedDB et l’état doit rester non importable avant
  `ready`.
