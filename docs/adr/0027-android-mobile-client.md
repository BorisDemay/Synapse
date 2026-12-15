# ADR 0027 — Client mobile Android

- Statut : accepté
- Date : 2026-12-15
- Étend : ADR 0011 (client web chiffré canonique) à Android
- Complète : ADR 0006 (appareil de confiance) et ADR 0014 (session mémorisée)
- Amende : la cible MVP « Windows et Linux » d’`AGENTS.md`, qui inclut désormais
  Android pour le client mobile, et la description de la clé d’appareil de
  confiance de l’ADR 0006 (voir « Limites connues »)

## Contexte

Synapse n’a pas de client mobile. Le client web s’affiche sur un téléphone,
mais il n’est pas installable comme application. Dans un navigateur mobile, le
cookie de session et l’enveloppe d’appareil de confiance dépendent du profil du
navigateur : toute personne ou extension qui y accède, une XSS sur l’origine
Synapse ou une compromission du navigateur les exposent. Un navigateur ne
permet pas non plus d’exclure ces données des sauvegardes ni de masquer l’écran
aux captures.

Deux voies ont été comparées : Tauri 2 mobile, qui embarque le même client Vue
que le web et le desktop, et Flutter, qui imposerait une seconde interface et
une seconde implémentation de l’E2EE (en Dart ou via un pont FFI vers Rust).
Une seconde implémentation cryptographique est le risque principal pour un
gestionnaire de coffres chiffré de bout en bout.

## Décision

Synapse ajoute un client Android, `apps/mobile`, construit avec Tauri 2. Il
embarque le client Vue canonique (ADR 0011) et le même pont Rust fermé que le
desktop, extrait dans `crates/synapse-instance-bridge`.

### Ce que le mobile partage et ce qu’il exclut

- Mêmes stores, chiffrement, cache IndexedDB ciphertext-only, outbox, conflits
  et historique que le web. Le réseau ne bloque jamais l’édition.
- Aucun dossier miroir ni Markdown en clair sur l’appareil. L’export et l’import
  en clair, le dossier local, l’administration et l’assistant IA sont masqués
  sur mobile. La CSP n’autorise que l’origine de l’application et l’IPC Tauri :
  le WebView n’a aucune autorisation réseau directe, et seul Rust contacte
  l’instance.
- Le pont natif n’expose que `set_instance_url` et `synapse_request`. Une
  requête que le pont ne reconnaît pas échoue ; elle ne retombe jamais sur le
  `fetch` du WebView. Aucune permission filesystem, dialogue, updater ou shell.

### Transport

- `InstanceClient` reçoit une politique de transport par plateforme. En release
  mobile, seule une instance HTTPS est acceptée. En debug mobile, la seule
  exception est `http://127.0.0.1:3000`, joint par `adb reverse`.
- Cette politique est appliquée dans Rust : `networkSecurityConfig` d’Android ne
  gouverne pas le client `reqwest`. Un port loopback d’un téléphone peut être
  ouvert par n’importe quelle autre application installée.
- Aucune URL d’instance par défaut en release : l’utilisateur la saisit.

### Stockage et origine

- Le WebView sert l’application sur l’origine `https://tauri.localhost`
  (`useHttpsScheme: true`). Ce choix est définitif : en changer déplacerait
  IndexedDB vers une autre origine et ferait perdre l’outbox non envoyée et
  l’enveloppe d’appareil de confiance. Un prototype sur Pixel 8 (2026-12-15) a
  vérifié cette origine en contexte sécurisé, et qu’une clé AES-GCM non
  extractible stockée dans IndexedDB déchiffre encore après un arrêt forcé puis
  après une mise à jour de l’APK sans désinstallation.
- Le profil local est lié à une seule instance, fixée à la première connexion.
  En changer exige une outbox vide et une confirmation explicite, puis efface la
  base locale. Aucune opération ne peut partir vers une autre instance.
- Le jeton de session mémorisé (ADR 0014) reste dans le stockage interne privé
  de l’application, lu seulement par Rust et lié à l’origine de l’instance.
- Sauvegardes Android : `allowBackup="false"` et des `dataExtractionRules` qui
  excluent tous les domaines, à la fois pour la sauvegarde cloud et pour le
  transfert entre appareils.

### Verrouillage et déverrouillage

- La clé de coffre reste en mémoire seulement, comme sur le web.
- Au passage en arrière-plan, les brouillons sont enregistrés dans l’outbox
  chiffrée et le contenu est masqué. À la reprise, si l’application est restée
  plus de 5 minutes en arrière-plan, le coffre est verrouillé avant tout
  affichage et toute synchronisation. Le calcul se fait à la reprise : Android
  gèle les minuteurs d’une application en arrière-plan.
- Sur mobile, l’appareil de confiance (ADR 0006) ne déverrouille jamais le
  coffre sans un geste explicite, ni au démarrage, ni à la reprise.

### Durcissement Android

- `FLAG_SECURE` : pas de capture d’écran ni d’aperçu dans les applications
  récentes, dans les limites qu’Android documente pour ce drapeau.
- Toute navigation hors de l’origine de l’application est bloquée dans le
  WebView. Les liens externes ne s’ouvrent jamais dans le WebView.
- `android.webkit.WebView.MetricsOptOut=true` : pas de télémétrie WebView.
- Seule l’activité de lancement est exportée, sans autre intent filter.
- Trafic en clair interdit en release. Le WebView n’est pas débogable en
  release.
- `applicationId` : `com.borisdemay.synapse`. Il ne peut plus changer après la
  première publication, sinon les installations existantes ne se mettent plus à
  jour.

### Distribution

APK signé, publié avec les releases sur le NAS et sur GitHub, compatible
Obtainium. Pas de compte tiers obligatoire. La clé de signature est gardée dans
un environnement GitHub soumis à approbation et sauvegardée hors ligne ;
l’empreinte SHA-256 du certificat est publiée.

## Limites connues

- La clé AES-GCM « non extractible » de l’appareil de confiance ne l’est que
  pour l’API JavaScript. Chromium sérialise sa valeur dans IndexedDB, dans les
  données de l’application ; cela corrige l’ADR 0006, selon lequel elle « ne
  quitte pas le module cryptographique du navigateur ». Jusqu’à la phase
  Keystore, c’est le verrouillage de l’écran du téléphone et le chiffrement de
  stockage d’Android qui protègent cette enveloppe. Un appareil rooté, ou une
  sauvegarde qui contournerait les exclusions, permet de déverrouiller le
  coffre.
- Le geste explicite qui active l’appareil de confiance n’authentifie
  personne : sur un téléphone déjà déverrouillé, un tiers peut l’utiliser.
- Les services d’accessibilité et le clavier voient le texte en clair saisi et
  affiché. Un clavier qui apprend les mots peut le conserver.
- `FLAG_SECURE` n’empêche pas une photo de l’écran.

## Phases suivantes

- Enveloppe biométrique dans le Keystore Android (`BiometricPrompt` avec
  `CryptoObject`) à la place de la clé Web Crypto, et jeton de session chiffré
  par le Keystore.
- Client iOS sur la même architecture (Keychain, Face ID).

## Alternatives rejetées

- **Flutter** : seconde interface et seconde implémentation de l’E2EE à auditer
  et à garder compatibles.
- **PWA seule** : pas de stockage natif du jeton de session, pas de
  `FLAG_SECURE`, ni d’exclusion des sauvegardes ; l’enveloppe d’appareil de
  confiance partage le profil du navigateur.
- **Client strictement en ligne** : contraire à l’invariant « le réseau ne
  bloque jamais l’édition » et exige un second modèle de stockage dans le
  client partagé.
