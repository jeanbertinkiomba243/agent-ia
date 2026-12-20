# Agent IA WhatsApp de ventes

Un agent commercial qui répond automatiquement à vos clients sur WhatsApp, piloté depuis une **application d'administration** pensée pour le mobile. Il est hébergé sur **Netlify** avec une base de données **Supabase** (offres gratuites).

## Ce que fait l'agent

- **Répond sur WhatsApp** via **Whapi.Cloud**, **Evolution API** (votre serveur), **Whatixo** ou l'API officielle WhatsApp Cloud de Meta.
- **Suit vos instructions** écrites en langage courant depuis l'administration.
- **Connaît vos produits** : catalogue, **documents PDF ou texte**, et **pages de votre site web** (relues chaque jour).
- **Plusieurs IA** : Claude, ChatGPT et Gemini. Vous choisissez l'IA principale ; si elle échoue, l'agent bascule sur une autre (désactivable).
- **Plusieurs langues** : il répond dans la langue du client, ou toujours dans une langue fixe.
- **Vocaux** : transcription des vocaux des clients et réponses vocales (au choix).
- **Mémoire** : avant chaque réponse, l'IA relit l'historique du client, sa fiche (étape de vente, résumé), ses commandes et les réponses validées.
- **Apprentissage** : les questions fréquentes et vos propres réponses deviennent des « connaissances » que vous validez, puis toutes les IA les utilisent.
- **Suivi des ventes** : étapes (nouveau, intéressé, négociation, promesse, client, perdu), commandes, taux de conversion.
- **Relances automatiques** : un client qui promet « vendredi » est relancé vendredi ; un client sans date précise est relancé après un délai réglable ; un client silencieux peut l'être aussi. Envoi seulement entre 8 h et 20 h, avec un maximum par client.
- **Reconnaît les produits sur les photos** envoyées par les clients : l'IA décrit la photo et cherche le produit correspondant dans votre catalogue (activable dans *Langues, vocaux, photos*).
- **Envoie les photos et vidéos des produits** : dans *Produits*, ajoutez le lien de la page, des photos et de courtes vidéos (un lien ou un fichier depuis le téléphone). Quand un client veut voir un produit, l'agent les lui envoie.
- **Écrit comme un humain** : la réponse est découpée en 1 à 4 petits messages, avec une courte pause entre chacun (désactivable dans *Langues, vocaux, photos*).
- **Reprise en main** : pendant que vous tapez un message dans l'administration, l'agent n'envoie rien. Dès que vous avez écrit au client, il vous laisse la main ; si le client écrit ensuite et que vous ne répondez pas dans le délai choisi (10 min par défaut), l'agent répond à votre place. Bouton « Rendre la main » dans chaque conversation.
- **Passe la main à un humain** quand le client le demande.
- **Connexion sécurisée** : mot de passe administrateur (`ADMIN_PASSWORD`), puis empreinte / Face ID (passkey) ; bouton Google facultatif réservé à votre Gmail.

Tout s'active ou se désactive depuis l'administration. Les **appels vocaux** en direct ne sont pas pris en charge.

## Mise en ligne pas à pas

### 1. Base de données Supabase
1. Créez un projet sur [supabase.com](https://supabase.com) (région Europe, gardez le mot de passe).
2. Ouvrez **SQL Editor**, collez le contenu de `supabase/schema.sql` et cliquez **Run**.
3. Cliquez **Connect** en haut, onglet **Transaction pooler** (port 6543), copiez l'adresse et remplacez `[YOUR-PASSWORD]` par votre mot de passe. C'est votre `DATABASE_URL`.

### 2. Mot de passe administrateur
Choisissez un mot de passe long (au moins 12 caractères). Il ira dans la variable `ADMIN_PASSWORD`. Après la première connexion, activez l'empreinte dans *Sécurité*.

### 3. Site Netlify
Les fonctions serveur ne marchent pas avec un simple glisser-déposer du dossier. Utilisez l'une de ces deux méthodes :
- **Depuis GitHub (recommandé)** : *Add new project › Import an existing project › GitHub*, choisissez le dépôt `agent-ia` et la branche. Netlify lit `netlify.toml` tout seul.
- **Depuis votre ordinateur** : dans le dossier décompressé, lancez `npm install` puis `npx netlify-cli deploy --prod`.

Puis dans *Site configuration › Environment variables*, ajoutez :

| Variable | Valeur |
|---|---|
| `DATABASE_URL` | l'adresse Supabase de l'étape 1 |
| `ADMIN_PASSWORD` | votre mot de passe administrateur |
| `ADMIN_EMAIL` | facultatif : votre Gmail, pour le bouton Google |
| `SESSION_SECRET` | une longue phrase aléatoire |
| `INTERNAL_SECRET` | une autre phrase aléatoire |
| `GOOGLE_CLIENT_ID` | facultatif, voir étape 4 |

Relancez un déploiement (*Deploys › Trigger deploy*) après avoir ajouté les variables.

### 4. Bouton « Se connecter avec Google » (facultatif)
1. Sur [console.cloud.google.com](https://console.cloud.google.com) : *APIs & Services › Credentials › Create credentials › OAuth client ID*, type **Web application**.
2. Dans **Authorized JavaScript origins**, ajoutez l'adresse de votre site Netlify (ex. `https://mon-agent.netlify.app`).
3. Copiez le *Client ID* dans `GOOGLE_CLIENT_ID` et redéployez.

Sans cela, vous vous connectez avec le mot de passe.

### 5. Première connexion
1. Ouvrez votre site, entrez votre Gmail, puis le code reçu.
2. Dans **Plus › Sécurité**, activez l'empreinte / Face ID : les fois suivantes, un toucher suffit.
3. Sur téléphone, « Ajouter à l'écran d'accueil » pour l'avoir comme une application.

### 6. Brancher WhatsApp
**Avec Whapi.Cloud (conseillé)**
1. Sur [whapi.cloud](https://whapi.cloud), créez un canal et scannez son QR code avec WhatsApp (*Appareils connectés*).
2. Dans l'administration, **Plus › WhatsApp** : fournisseur **Whapi.Cloud**, collez le **jeton (Token)** du canal.
3. Appuyez sur **Brancher automatiquement** : le webhook (`/webhook/whapi`) et le téléchargement des vocaux et photos sont réglés chez Whapi.

**Avec Evolution API (votre propre serveur)** : fournisseur **Evolution API**, renseignez l'adresse du serveur, la clé API et le nom de l'instance, puis **Brancher automatiquement** (webhook `/webhook/evolution`, événement `MESSAGES_UPSERT`, fichiers en base64).

**Avec Whatixo**
1. Dans l'administration, **Plus › WhatsApp** : collez votre clé API Whatixo (`wtx_…`) et l'identifiant de l'appareil (*device ID*).
2. Copiez l'**adresse du webhook** affichée (`https://votre-site/webhook/whatixo`).
3. Dans Whatixo, créez un workflow : déclencheur **Mot-clé WhatsApp** (tous les messages), action **Tirer un webhook** vers cette adresse, avec le corps affiché dans l'administration :
   ```json
   {"source":"whatixo","telephone":"{{phone}}","nom":"{{name}}","message":"{{message}}"}
   ```
4. Envoyez un message à votre numéro WhatsApp depuis un autre téléphone pour tester. Le dernier message reçu s'affiche dans l'administration si le format doit être ajusté.

### 7. Les IA
Dans **Plus › Intelligence artificielle**, collez au moins une clé (Claude, ChatGPT ou Gemini) et choisissez l'IA principale. Les vocaux demandent une clé OpenAI ou Gemini. Testez ensuite dans **Plus › Tester l'agent**.

## Bon à savoir
- **Relances** : une tâche Netlify tourne toutes les 5 minutes et envoie les relances dues.
- **Vocaux et photos avec Whatixo** : ils ne sont traités que si Whatixo transmet l'adresse du fichier dans le webhook. Vous pouvez essayer la reconnaissance de photos dans *Tester l'agent* (bouton photo).
- **Messages envoyés depuis votre téléphone** : ils ne mettent l'agent en pause que si votre fournisseur WhatsApp les transmet au webhook. Avec l'administration, ça marche toujours.
- **Mise à jour de la base** : les nouvelles colonnes sont ajoutées automatiquement au démarrage, rien à refaire dans Supabase.
- **Sécurité** : les clés collées dans l'administration sont stockées dans votre base Supabase et ne sont jamais réaffichées en entier.

## Hébergement sur un VPS (Docker)
L'agent peut aussi tourner sur votre propre serveur, dans un conteneur Docker qui redémarre tout seul (plantage ou reboot). La base reste Supabase.
```bash
sudo git clone https://github.com/jeanbertinkiomba243/agent-ia.git /opt/agent-ia
cd /opt/agent-ia
sudo cp .env.example .env && sudo nano .env   # DATABASE_URL, ADMIN_PASSWORD, SESSION_SECRET, INTERNAL_SECRET, PUBLIC_URL=https://votre-domaine
sudo docker compose up -d --build             # écoute sur le port 3001 (changez-le avec AGENT_PORT=... dans .env)
curl http://127.0.0.1:3001/health             # doit répondre {"ok":true}
```
Mise à jour : `cd /opt/agent-ia && sudo git pull && sudo docker compose up -d --build`. Journal : `sudo docker compose logs -f --tail 100`.
Sur le VPS, les relances tournent chaque minute dans le serveur : n'utilisez pas en même temps le site Netlify sur la même base, sinon les relances partent en double.

## Développement local
```bash
npm install
cp .env.example .env   # remplissez DATABASE_URL et ADMIN_PASSWORD au minimum
npm start              # http://localhost:3000
```

## Structure
- `web/` : application d'administration (HTML, CSS, JS, installable sur mobile)
- `src/app.js` : API, webhooks WhatsApp, médias
- `src/whatsapp.js` + `src/wa/` : fournisseurs WhatsApp (un fichier par fournisseur : `whapi.js`, `evolution.js`)
- `src/agent.js` : IA (Claude, ChatGPT, Gemini), outils, mémoire
- `src/jobs.js` : réponses en arrière-plan et relances
- `src/db.js` + `supabase/schema.sql` : base de données Postgres
- `netlify/functions/` : API, tâche en arrière-plan, tâche planifiée
