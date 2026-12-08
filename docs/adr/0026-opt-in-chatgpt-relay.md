# ADR 0026 — Relais ChatGPT optionnel de l’instance

- Statut : accepté
- Date : 2026-12-08
- Amende : ADR 0008 (assistant exclusivement côté client) et ADR 0021
  (frontière de transport IA), pour le seul transport ChatGPT du client web
- Références : `apps/server/src/http/assistant_relay.rs`,
  `apps/server/tests/chatgpt_relay.rs`, `docs/security/hardening.md`

## Contexte

L’ADR 0008 fait partir les appels d’abonnement ChatGPT du navigateur vers
`https://chatgpt.com/backend-api/codex/*` et range les échecs CORS de
`chatgpt.com` parmi les limites connues, sans proxy Synapse. L’ADR 0021
confirme que le serveur ne devient ni proxy ni relais CORS.

En exploitation, cette limite est bloquante. `chatgpt.com` répond 400 au
préflight d’une origine d’instance et ne renvoie aucun
`Access-Control-Allow-Origin`. Le navigateur bloque donc `/codex/models` puis
`/codex/responses`, quel que soit le jeton. La connexion par code d’appareil
réussit, parce qu’`auth.openai.com` accepte ces appels, mais l’assistant
affiche ensuite « Impossible de lister les modèles ». Le mode clé Platform
(`api.openai.com`) n’est pas concerné. Le WebView desktop garde son propre
transport direct.

L’opérateur d’une instance auto-hébergée peut préférer faire transiter ces
appels par sa propre instance plutôt que renoncer à son abonnement.

## Décision

Le serveur propose un **relais ChatGPT désactivé par défaut**, que seul
l’opérateur active avec `SYNAPSE_CHATGPT_RELAY=true`. Toute autre valeur que
`true` ou `false` empêche le démarrage. Sans cette variable, aucune route de
relais n’est montée et le comportement d’ADR 0008 et d’ADR 0021 reste entier.

Quand il est activé :

- Le serveur expose trois routes, toutes réservées à une session Synapse
  valide (401 sans session valide, 503 sans base de données) :
  - `GET /v1/assistant/chatgpt/relay` répond `{"enabled":true}` ;
  - `GET /v1/assistant/chatgpt/models?client_version=<chiffres et points>`
    relaie vers `https://chatgpt.com/backend-api/codex/models` (un `HEAD`
    reçoit 405 sans appel amont) ;
  - `POST /v1/assistant/chatgpt/responses` relaie vers
    `https://chatgpt.com/backend-api/codex/responses`. Il exige l’origine
    allowlistée (403 sinon) et limite le corps à 8 Mio (413). Le corps n’est
    lu qu’après la vérification de l’origine, de la session et d’une place
    libre, et doit arriver en moins de 60 secondes (408 sinon) : un client
    anonyme ne peut faire tamponner aucune donnée par le serveur.
- L’amont est fixe. Aucune URL, aucun chemin et aucune requête libre ne vient
  du client. Les redirections ne sont pas suivies et les variables de proxy
  ambiantes sont ignorées.
- Seuls `Authorization` (`Bearer`, obligatoire), `ChatGPT-Account-ID`,
  `OpenAI-Beta`, `originator`, `version` et `Accept` sont transmis à l’amont.
  Le `POST` reçoit en plus un `Content-Type: application/json` fixé par le
  serveur. Cookies, `Origin`, en-têtes de transfert et tout autre en-tête
  restent côté Synapse. Le jeton transmis est marqué sensible pour le client
  HTTP.
- Au plus 8 requêtes amont sont en cours à la fois sur l’instance. Au-delà,
  le relais répond 429 sans contacter l’amont. Une requête amont expire après
  10 minutes. Cette limite est globale : un seul compte peut occuper toutes
  les places. C’est acceptable pour une instance dont les utilisateurs ont la
  confiance de l’opérateur, seule configuration où le relais doit être activé.
- Les refus produits par le relais lui-même (session absente, origine,
  requête invalide, saturation, amont injoignable) portent l’en-tête
  `Synapse-Relay-Error: 1`. Le client distingue ainsi une session Synapse
  expirée ou un relais saturé d’un jeton ou d’un quota refusé par ChatGPT.
- La réponse amont (statut, `Content-Type`, corps) est renvoyée en flux, avec
  `Cache-Control: no-store`. Seuls `application/json` et `text/event-stream`
  gardent leur type ; toute autre réponse (page HTML de défi, par exemple) est
  servie en `application/octet-stream`. Les cookies, `Location` et autres en-têtes amont
  sont supprimés. Un amont injoignable donne un 502 sans détail ; une coupure
  en cours de flux tronque la réponse, que le client traite comme un échec.
- Le relais ne stocke rien et ne journalise ni corps, ni jeton, ni en-tête :
  il n’écrit ni en base, ni dans les blobs, ni dans les opérations de
  synchronisation. La télémétrie existante ne voit que le chemin de la route.

Côté client web :

- Avant chaque liste de modèles et chaque envoi d’une session ChatGPT, le
  client interroge `/v1/assistant/chatgpt/relay` sur sa propre origine. Seule
  une réponse JSON `{"enabled": true}` active le relais. Toute autre réponse
  (404, page HTML de repli, hors ligne, page non http(s)) garde le transport
  direct d’ADR 0008. Le WebView desktop sert ses propres fichiers (selon la
  plateforme `tauri://localhost` ou `http://tauri.localhost`) et n’y trouve
  donc jamais cette annonce. Une réponse positive vaut jusqu’au verrouillage ;
  une réponse négative est vérifiée de nouveau à l’appel suivant.
- Le registre de transport n’admet les routes de relais que pour le
  fournisseur `chatgpt`, sur l’origine exacte de la page. Il reste fermé par
  défaut : sans origine http(s), la requête est refusée avant tout `fetch`.
  `connect-src 'self'` suffit, la CSP ne change pas.
- Le mode clé Platform ne passe jamais par le relais.
- Les deux avis de transmission, celui du chat (notes liées) et celui du
  prompt rapide (note active), indiquent que le contenu passe en clair par le
  relais ChatGPT de l’instance, au lieu de quitter l’appareil sans emprunter
  le serveur Synapse. Si le relais n’est détecté qu’au moment d’un envoi,
  alors que l’avis affichait encore une transmission directe, l’envoi est
  refusé avant tout appel et ce refus est affiché tel quel ; l’utilisateur
  relit l’avis mis à jour puis renvoie. L’avis de référence est celui affiché
  au moment de la soumission, relevé avant toute attente : une détection qui
  aboutit pendant la préparation de l’envoi ne peut pas le remplacer. Sans
  note active, l’avis du prompt rapide signale aussi que la demande passe par
  le relais.

## Conséquences

Pour l’instance qui l’active, le relais **élargit volontairement la frontière
de confiance** au serveur Synapse, pour le seul trafic de l’assistant
ChatGPT :

- le jeton d’accès ChatGPT et le contenu des notes explicitement liées à
  l’assistant traversent en clair la mémoire du processus serveur et le
  reverse proxy de l’instance, le temps de la requête ;
- un opérateur malveillant ou un serveur compromis pourrait les capturer. Ce
  risque s’ajoute à la sortie de l’E2EE vis-à-vis d’OpenAI déjà acceptée par
  ADR 0008.

L’invariant « aucun contenu de coffre en clair sur le serveur » reste vrai
pour la synchronisation, PostgreSQL, les blobs, les logs, les métriques et les
traces. Il ne l’est plus pour la mémoire du serveur quand l’assistant ChatGPT
est utilisé sur une instance qui a activé le relais. C’est pourquoi le relais
reste désactivé par défaut et ne doit être activé que sur une instance dont
l’opérateur est aussi l’utilisateur, ou qui a sa confiance.

Le chiffrement local du jeton (ADR 0008) et le refus local des destinations
non autorisées (ADR 0021) restent inchangés. Le consentement explicite avant
l’envoi d’une note reste exigé ; seul le texte des avis change quand le relais
transporte la note.

## Alternatives rejetées

- Ne rien changer : l’abonnement ChatGPT reste inutilisable sur le web.
- Réécrire les URL au vol dans le JavaScript servi et faire relayer
  `chatgpt.com` par Nginx : fragile à chaque mise à jour, invisible dans le
  code et sans contrôle de session Synapse.
- Relais générique vers une URL fournie par le client : contraire au registre
  fermé d’ADR 0021 et exploitable comme proxy ouvert (SSRF).
- Relais activé par défaut : imposerait l’élargissement de confiance à toutes
  les instances.
