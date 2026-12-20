# Agent IA WhatsApp de ventes

Un agent commercial qui répond automatiquement à vos clients sur WhatsApp. Vous le pilotez depuis une **page administrateur** : instructions de vente, catalogue, documents, sites web, langues, vocaux, conversations et commandes.

## Ce que fait l'agent

- **Répond aux clients sur WhatsApp** via la clé API **Whatixo** (ou l'API officielle WhatsApp Cloud de Meta).
- **Suit vos instructions** écrites en langage courant depuis l'administration.
- **Connaît vos produits** : catalogue saisi à la main, **documents PDF ou texte** envoyés, et **pages de votre site web** (il lit les liens que vous ajoutez, relus chaque jour).
- **Plusieurs IA** : Claude (Anthropic), ChatGPT (OpenAI) et Gemini (Google). Vous choisissez l'IA principale ; si elle ne répond pas, l'agent bascule automatiquement sur une autre IA configurée (désactivable).
- **Plusieurs langues** : il détecte la langue du client et répond dans la même langue (ou toujours dans une langue fixe, au choix).
- **Messages vocaux** : il transcrit les vocaux des clients (OpenAI ou Gemini) et peut répondre par vocal (jamais, seulement quand le client a envoyé un vocal, ou toujours).
- **Prend les commandes** : quand un client confirme un achat, la commande apparaît dans l'onglet *Commandes* avec le total.
- **Passe la main à un humain** si le client le demande ou s'il est mécontent. Vous pouvez aussi reprendre une conversation à tout moment et écrire au client depuis l'administration.
- **Onglet « Tester l'agent »** pour discuter avec lui comme un client, sans passer par WhatsApp.

Chaque fonction s'active ou se désactive depuis l'administration (onglets *Langues et vocaux*, *Intelligence artificielle*, *Tableau de bord*).

> Les **appels vocaux** en direct ne sont pas encore pris en charge.

## Installation

Il faut [Node.js](https://nodejs.org) 20 ou plus récent.

```bash
npm install
cp .env.example .env     # puis choisissez ADMIN_PASSWORD
npm start
```

Ouvrez ensuite `http://localhost:3000/admin.html` et connectez-vous avec `ADMIN_PASSWORD`.

Pour que WhatsApp puisse joindre l'agent, le serveur doit être accessible sur Internet en **HTTPS** (hébergement type Render, Railway, VPS...). Pour un essai depuis votre ordinateur, un tunnel comme `ngrok http 3000` suffit.

## Mise en route (depuis l'administration)

1. **Intelligence artificielle** : collez au moins une clé API (Claude, ChatGPT ou Gemini) et choisissez l'IA principale.
2. **Connexion WhatsApp** (Whatixo) :
   - copiez l'adresse du **webhook** affichée et collez-la dans votre espace Whatixo (messages reçus) ;
   - collez votre **clé API Whatixo** et l'**URL d'envoi de message** indiquée dans la documentation Whatixo ;
   - ajustez si besoin le nom de l'en-tête de la clé et le format JSON du corps (`{{to}}` = numéro du client, `{{message}}` = texte) ;
   - testez avec « Envoyer le test ».
3. **Produits**, **Documents** (PDF / texte) et **Sites web** : donnez à l'agent ce qu'il doit savoir.
4. **Instructions** : expliquez comment vendre (ton, promotions, livraison, paiement...).
5. **Tester l'agent**, puis activez-le dans le **Tableau de bord**.

### Réponses vocales

Elles utilisent la synthèse vocale d'OpenAI (clé OpenAI nécessaire). Renseignez l'**adresse publique du serveur** dans *Langues et vocaux* : WhatsApp télécharge le fichier audio à cette adresse. Avec Whatixo, indiquez aussi l'URL d'envoi de vocal. En cas d'échec, l'agent envoie sa réponse en texte.

## Sécurité

- La page administrateur est protégée par `ADMIN_PASSWORD`.
- Les clés API restent sur le serveur et sont masquées dans la page.
- Ajoutez un **secret de webhook** (Whatixo) ou la **clé secrète de l'app** (Meta) pour refuser les faux messages.
- Les données sont stockées dans `data/db.json` : sauvegardez ce fichier.

## Structure

| Fichier | Rôle |
|---|---|
| `src/server.js` | Serveur web : webhooks WhatsApp, API de l'administration |
| `src/agent.js` | Appel à l'IA (Claude, ChatGPT, Gemini), consigne, outils commande et transfert |
| `src/whatsapp.js` | Envoi et réception des messages (Whatixo / Meta) |
| `src/media.js` | Vocaux : transcription et synthèse |
| `src/documents.js` | Lecture des PDF et textes |
| `src/sources.js` | Lecture des sites web |
| `src/db.js` | Stockage dans un fichier JSON |
| `public/admin.html` | Page administrateur |
