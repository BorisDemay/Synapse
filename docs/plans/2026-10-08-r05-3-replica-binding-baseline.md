# R05.3 — Association opaque réplique↔note et baseline miroir

## Statut et bornes

Plan d’exécution versionné le 8 octobre 2026. Il complète
[ADR 0013](../adr/0013-desktop-folder-replica-and-server-priority.md), sans
modifier les plans historiques. R05.2 reste découverte/classification seule ;
ce plan n’implémente ni l’import, ni rename/delete, ni watcher/UX complet.

La source de vérité demeure le cache Vue/IndexedDB chiffré et son outbox (ADR
0011, ADR 0002). Le dossier est une projection Markdown desktop. Il est hors
périmètre d’ajouter une primitive, un format crypto, un protocole, une mutation
serveur, une nouvelle outbox, une migration serveur ou une permission Tauri.
Il est interdit de déduire un `note_id` depuis un chemin, un hash, du Markdown,
une date, un voisinage, une copie ou un snapshot de récupération. Aucune
persistance plaintext de candidate, baseline ou variante n’est permise.

## Dépendances et ordre obligatoire

1. R05.2 est vert : elle classe un candidat sans toucher état canonique,
   manifeste ou fichiers.
2. **R05.3b.10ad — sources d’autorité natives explicites** est le gate
   documentaire fail-closed d’ADR 0025. Sa matrice RED doit d’abord démontrer,
   pour chaque fournisseur, une source Rust réelle ou son absence non
   admissible. À l’état actuel, les trois sources sont absentes : aucun code
   R05.3b.10/R05.3c, aucune interface fictive et aucun fallback mono-profil ne
   sont autorisés.
3. **R05.3b.10a — barrière native de cycle de vie** est décidée par ADR 0024
   mais reste elle aussi interdite tant qu’une tranche de conception distincte
   n’a pas démontré les propriétaires réels des trois sources d’ADR 0025. Une
   fois ce gate levé, elle devra être implémentée avec ses preuves RED→GREEN
   avant tout code d’installation ou de reprise R05.3b.10. Elle ordonne
   l’invalidation native achevée avant toute purge/publication Vue lors d’un
   lock/logout/switch, et l’activation native après un contexte canonique
   valide.
4. **R05.3b — installer binding + baseline** est intégrée et validée avant que
   tout code d’import puisse être écrit ou activé.
5. **R05.3c — import confirmé** dépend de R05.3b et reste désactivé sans ses
   preuves de passage. R05.4 (rename/delete) et R05.5 (watcher/UX) dépendent
   ensuite de R05.3c, sans la contourner.

Chaque tranche suit TDD vertical RED→GREEN : une preuve de comportement échoue
d’abord pour l’absence exacte, l’implémentation minimale la rend verte, puis la
suite touchée est exécutée. Les fixtures sont synthétiques et les assertions de
diagnostic vérifient l’absence de Markdown, chemin, clé et secret hors des
frontières clientes.

## R05.3b.10ad — Gate documentaire : sources d’autorité natives

### RED observé et blocage actuel

ADR 0025 consigne la matrice de preuves complète. Les sources observées ne
peuvent pas constituer les fournisseurs requis : le profil est un état Pinia
(`apps/web/src/stores/auth.ts:87-147`), Session/ListVaults sont relayés par le
client HTTP Rust sans contexte d’autorité détenu (`apps/desktop/src-tauri/src/http.rs:350-355`,
`427-430`, `554-559`, `638-650`), et la liaison de dossier est une table
persistée `vault_id → chemin` / un manifest `owner` (`apps/desktop/src-tauri/src/commands.rs:160-214`).
Le lock/logout/switch publie directement les stores Vue sans transition Rust
(`apps/web/src/stores/vault.ts:358-381`, `apps/web/src/stores/auth.ts:232-252`).

La matrice échoue donc architecturalement pour `DesktopProfileSource`,
`AccountAuthoritySource` et `LinkedFolderSource`. `app_data_dir`, origine,
cookie, `vault_id`, manifest, chemin, hash, contenu ou snapshot Vue sont
explicitement non admissibles. Cette tranche ne crée ni trait Rust ni contrat de
pont : sans propriétaire réel, les rendre typés donnerait une interface sans
source de vérité.

### Précondition GREEN de la tranche de conception suivante

Avant toute ligne de code R05.3b.10a/b/c, une tranche de conception ultérieure
doit apporter et tracer un flux réel pour chacun des trois propriétaires Rust :

1. profil desktop opaque actif, créé et invalidé nativement;
2. sujet Session + autorisation ListVaults revalidée nativement pour le coffre,
   ou branche locale explicite sans sujet distant synthétique;
3. sélection et revalidation natives de la racine liée pour la partition
   complète, sans chemin entrant de Vue ni manifest autoritatif.

Son RED déterministe doit prouver l’absence/refus de chaque source et zéro effet
filesystem, persistance, publication, outbox ou réseau. Son GREEN devra ensuite
spécifier des interfaces privées/non sérialisables, leur propriétaire, leur
durée de vie mémoire et leurs erreurs génériques, puis prouver que lock/logout/
switch invalident Rust avant toute publication Vue. Jusqu’à cette démonstration,
le navigateur n’obtient aucun no-op ni signal de lock et les tranches
R05.3b.10/R05.3c restent bloquées fail-closed.

## R05.3b.10a — Prérequis : barrière native de cycle de vie

### Portée strictement préalable

Avant de poursuivre le code d’installation, introduire la seule barrière Rust
fermée et non sérialisable d’ADR 0024 pour la partition
`profil × compte si applicable × coffre × dossier lié`. Elle est l’unique
autorité qui active ou invalide la possibilité native d’installer; elle n’est
pas un handle/capability remis à Vue, une API filesystem/HTTP, ni une persistance
de secrets. Le pont additionnel est seulement une commande directionnelle,
bornée de transition : il ne transporte jamais clé de coffre, `note_id`,
`binding_id`, token, chemin, Markdown ou ciphertext et ne rend aucun handle.

Pour lock, logout et tout switch profil/compte/coffre/dossier, achever et
linéariser d’abord l’invalidation Rust, puis purger/publicer l’état Vue. Pour
un déverrouillage, n’activer Rust qu’après contexte canonique valide et ne
publier la disponibilité de l’installation qu’après son succès. Le navigateur
reste sans pont et sans no-op d’activation. La barrière ne crée aucune
transaction filesystem/IndexedDB : `installing` reste non importable et la
reprise demeure exclusivement celle de la même partition revalidée.

### Preuves de passage RED→GREEN

1. Lock/logout/switch invalident la partition native avant toute publication Vue
   correspondante; sans activation, toute installation échoue fermée.
2. Les checkpoints Rust linéarisent invalidation/activation avec les frontières
   du mutex de dossier, de l’écriture atomique et de `ready`; une invalidation
   pendant l’attente ou après l’écriture ne permet aucune étape suivante.
3. Activation concurrente d’une autre partition et crash/reprise n’autorisent
   aucun checkpoint croisé; seule la même partition revalidée reprend sans
   dupliquer binding, baseline, mutation ou opération.
4. Sous Windows et Linux, le pont/les diagnostics ne sérialisent ni handle ni
   donnée interdite; le navigateur ne peut pas simuler un succès natif et les
   logs, métriques et traces ne révèlent ni contenu, chemin, clé, token,
   `note_id` ou `binding_id`.

## R05.3b — Installer l’association et la baseline

### Données et propriétaires

- Faire évoluer de façon rétrocompatible le manifeste local vers une version qui
  conserve `owner`, chemin relatif validé, empreintes de détection et un
  `binding_id` local aléatoire. Ni `note_id`, ni révision, ciphertext, nonce,
  contenu Markdown ou clé ne sont écrits dans ce manifeste.
- Ajouter dans le cache chiffré existant une baseline partitionnée par
  profil/compte quand applicable/coffre/dossier : `binding_id`, `note_id`,
  révision et identité du ciphertext réellement miroirés, plus la variante
  chiffrée de base ou sa référence durable. Réutiliser enveloppe, chiffrement,
  AAD et mécanisme de persistance existants ; ne pas en concevoir un nouveau.
- Définir l’état chiffré `installing`/`ready` et son identifiant de reprise. Le
  manifest est le propriétaire de la projection chemin→binding ; le cache
  chiffré est le propriétaire binding→note/baseline.

### Installation, migration et interruption

- L’adaptateur d’export transporte explicitement `note_id`, chemin, révision et
  variante canonique persistée. Il ne cherche aucune identité dans le dossier.
  Il écrit d’abord un journal chiffré, projette atomiquement les octets
  canoniques, puis finalise manifest et baseline après vérification.
- À chaque frontière filesystem/IndexedDB, reprendre ou compenser depuis le
  journal chiffré. Une reprise est idempotente : aucun second binding, aucune
  mutation, opération ou base ne peut apparaître. Une écriture disque ou stockage
  échouée reste visible et non importable.
- Lire les manifests v1 sans les rendre propriétaires : leurs entrées sont
  `legacy/unbound`. Les réassocier seulement via une réinstallation canonique
  recevant explicitement l’identité depuis le cache ; les hashes existants sont
  des gardes de divergence, jamais une preuve d’identité.
- Au lock/logout/switch profil-compte-coffre-dossier, arrêter watcher et travaux
  en mémoire ; purger clés et contexte actif. Au retour, rescan et revalider la
  partition complète avant toute proposition. Un changement de contexte ne peut
  jamais reprendre un binding d’une autre partition.

### Preuves de passage RED→GREEN

1. L’export canonique initialise un binding aléatoire et une baseline chiffrée
   `ready` correspondant à la variante réellement écrite.
2. Un manifest v1 reste lisible mais son fichier est non importable jusqu’à la
   réinstallation explicitement identifiée ; contenu/hash/chemin égaux ne le
   rendent pas lié.
3. Crash et erreurs de stockage avant/après chaque frontière reprennent ou
   signalent une divergence sans dupliquer binding, baseline, mutation ou outbox.
4. Lock/logout et switches invalident le contexte ; la reprise avec un autre
   compte/coffre/dossier échoue fermée.
5. Tests natifs Windows et Linux couvrent lien/reparse point, casse/collision,
   écriture atomique, permissions et symlink ; les logs ne révèlent ni chemin
   ni fixture Markdown.

## R05.3c — Import confirmé seulement

### Préconditions et transition

L’import ne peut être proposé que sur desktop déverrouillé, dans le contexte
actif, pour un candidat R05.2 possédé avec manifest `ready`, baseline déchiffrée
cohérente, racine revalidée et lecture stable. Il exige confirmation explicite.
Un candidat inconnu, dangereux, ambigu, legacy/non lié, sans baseline, avec
baseline incohérente/expirée, ou changé depuis contrôle est refusé sans écriture.

Après confirmation, charger les trois variantes **réelles** : baseline chiffrée,
état canonique local et candidat externe en mémoire. Un brouillon conserve sa
base causale ADR 0018 et un pull gagne avant tout push : appliquer pull, puis
revalider les variantes et `base_revision`. Fusionner seulement des hunks
disjoints sur client déverrouillé ; sinon conserver base, locale et
distante/externe pour résolution manuelle. Le serveur ne reçoit que la mutation
chiffrée existante avec `operation_id` unique et `base_revision`; aucun contenu
clair ne quitte le client.

La persistance canonique/outbox et la finalisation du manifeste n’ont pas de
transaction globale : employer l’état de progression de R05.3b. Après crash,
rejeu ou ack perdu, retrouver la même opération tentée et ne jamais en créer une
seconde. Le mode autonome écrit seulement l’état local et le miroir ; il émet
zéro requête, push, pull ou WebSocket.

### Preuves de passage RED→GREEN

1. Une confirmation avec association prête persiste la mutation chiffrée et une
   unique opération avec `operation_id`/`base_revision`; annulation ou absence de
   précondition ne touche rien.
2. Échec IndexedDB/filesystem, crash aux frontières, rejeu et ack perdu
   préservent chaque variante et restent idempotents.
3. Brouillon actif, pull concurrent et base obsolète conservent les variantes;
   aucune fusion implicite ni écrasement serveur n’a lieu. Le pull précède push.
4. Mode autonome : l’import confirmé reste local et aucune primitive réseau
   n’est appelée.
5. Windows/Linux : symlink/reparse, collision de casse, permission, volume
   indisponible et changement pendant lecture refusent l’import sans fuite dans
   les logs.

## Critère d’autorisation de la tranche suivante

R05.3c ne commence qu’après revue de R05.3b et preuves vertes de chaque point
ci-dessus. R05.4/R05.5 ne commencent qu’après les preuves R05.3c, y compris les
essais d’interruption, de conflit brouillon/pull, de priorité pull→push et de
zéro réseau autonome. Toute absence de base réelle, de binding explicite ou de
variante chiffrée bloque fail-closed ; elle ne se résout jamais par une
heuristique ou un snapshot de récupération.
