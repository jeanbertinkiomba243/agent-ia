// Stockage simple dans un fichier JSON (aucune base de données à installer).
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.DATA_DIR || path.resolve("data");
const DB_FILE = path.join(DATA_DIR, "db.json");

export const DEFAULT_INSTRUCTIONS = `Tu es l'assistant commercial de la boutique sur WhatsApp.
- Réponds toujours dans la langue du client, avec un ton chaleureux et professionnel.
- Fais des réponses courtes, adaptées à WhatsApp (pas de longs paragraphes).
- Présente uniquement les produits du catalogue, avec leurs vrais prix. N'invente jamais un produit, un prix ou une promotion.
- Pose des questions pour comprendre le besoin du client, puis propose le produit qui convient.
- Quand le client veut acheter, demande son nom, l'adresse de livraison et la quantité, puis enregistre la commande.
- Si tu ne sais pas répondre, dis que tu transmets la question à un conseiller.`;

const defaults = () => ({
  settings: {
    businessName: "Ma boutique",
    instructions: DEFAULT_INSTRUCTIONS,
    // Intelligence artificielle : fournisseur principal + clés de chaque fournisseur
    aiProvider: "claude", // "claude" | "openai" | "gemini"
    aiFallback: true, // si le fournisseur principal échoue, essayer les autres fournisseurs configurés
    ai: {
      claude: { apiKey: "", model: "claude-opus-5-5", effort: "low" },
      openai: { apiKey: "", model: "gpt-6-luna" },
      gemini: { apiKey: "", model: "gemini-3.8-flash" },
    },
    botEnabled: true,
    publicUrl: "", // adresse publique du serveur (pour envoyer les vocaux), ex. https://agent.maboutique.com
    // Fonctions activables depuis l'administration
    features: {
      autoLanguage: true, // répondre dans la langue du client
      defaultLanguage: "français",
      transcription: true, // transcrire les messages vocaux reçus
      transcriptionProvider: "auto", // "auto" | "openai" | "gemini"
      transcriptionModel: "gpt-transcribe", // modèle OpenAI de transcription
      voiceReplies: "never", // "never" | "mirror" (vocal si le client a envoyé un vocal) | "always"
      ttsModel: "gpt-4o-mini-tts",
      ttsVoice: "alloy",
      useCatalog: true,
      useSources: true,
      useDocuments: true,
    },
    historyLimit: 30,
    // Connexion WhatsApp
    provider: "whatixo", // "whatixo" (ou tout fournisseur HTTP) | "meta" (API officielle Cloud)
    whatixo: {
      apiKey: "",
      sendUrl: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
      bodyTemplate: '{"to": "{{to}}", "message": "{{message}}"}',
      webhookSecret: "",
      fromPath: "",
      textPath: "",
      namePath: "",
      idPath: "",
      audioUrlPath: "",
      audioSendUrl: "",
      audioBodyTemplate: '{"to": "{{to}}", "audio": "{{audioUrl}}"}',
    },
    meta: {
      accessToken: "",
      phoneNumberId: "",
      verifyToken: "",
      appSecret: "",
      graphVersion: "v23.0",
    },
  },
  products: [],
  sources: [],
  documents: [],
  conversations: {},
  orders: [],
});

let data = null;
let saveTimer = null;

function deepMerge(base, extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return extra ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = base && typeof base[k] === "object" && !Array.isArray(base[k]) && v && typeof v === "object" && !Array.isArray(v)
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

export function load() {
  if (data) return data;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    data = deepMerge(defaults(), raw);
  } else {
    data = defaults();
    saveNow();
  }
  return data;
}

export function saveNow() {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 200);
}

export const DATA_PATH = DATA_DIR;

export function db() {
  return load();
}

export function updateSettings(patch) {
  const d = load();
  d.settings = deepMerge(d.settings, patch);
  save();
  return d.settings;
}

export function getConversation(phone, name) {
  const d = load();
  if (!d.conversations[phone]) {
    d.conversations[phone] = { phone, name: name || "", botActive: true, unread: 0, messages: [], updatedAt: Date.now() };
  }
  const c = d.conversations[phone];
  if (name && !c.name) c.name = name;
  return c;
}

export function addMessage(phone, msg) {
  const c = getConversation(phone);
  const m = { id: msg.id || cryptoId(), role: msg.role, source: msg.source, text: msg.text, ts: Date.now() };
  if (msg.voice) m.voice = true;
  c.messages.push(m);
  if (c.messages.length > 500) c.messages.splice(0, c.messages.length - 500);
  c.updatedAt = m.ts;
  if (msg.role === "user") c.unread = (c.unread || 0) + 1;
  save();
  return m;
}

const seen = new Set();
export function alreadyProcessed(id) {
  if (!id) return false;
  if (seen.has(id)) return true;
  seen.add(id);
  if (seen.size > 5000) seen.delete(seen.values().next().value);
  return false;
}

export function cryptoId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
