import "dotenv/config";
import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, load, save, updateSettings, getConversation, addMessage, alreadyProcessed, cryptoId } from "./db.js";
import { PROVIDERS, aiConfig, generateReply } from "./agent.js";
import { addSource, fetchSource, startAutoRefresh } from "./sources.js";
import { addDocument } from "./documents.js";
import { MEDIA_DIR, downloadMedia, transcribe, synthesize } from "./media.js";
import { parseIncoming, sendText, sendAudio, verifyMetaSignature, verifyWhatixoSecret, whatsappConfig, normalizePhone } from "./whatsapp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.createHash("sha256").update("agent-ia:" + ADMIN_PASSWORD).digest("hex");
const REPLY_DELAY_MS = Number(process.env.REPLY_DELAY_MS ?? 2500);

load();
startAutoRefresh();
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "30mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));

// ---------------------------------------------------------------------------
// Traitement des messages entrants
// ---------------------------------------------------------------------------
const timers = new Map(); // regroupe les messages envoyés à la suite par un même client
const running = new Map(); // une seule génération à la fois par conversation

function handleIncoming(items) {
  for (const it of items) {
    if (alreadyProcessed(it.id)) continue;
    receive(it).catch((e) => console.error("[réception]", e.message || e));
  }
}

async function receive(it) {
  const conv = getConversation(it.phone, it.name);
  let text = it.text;
  let voice = false;
  if (it.kind === "audio") {
    voice = true;
    const f = db().settings.features;
    if (f.transcription) {
      try {
        const { buffer, mime } = await downloadMedia(it);
        const transcript = await transcribe(buffer, mime);
        text = transcript ? `🎤 ${transcript}` : "[Message vocal vide ou inaudible]";
      } catch (e) {
        console.error("[vocal]", e.message || e);
        conv.lastError = String(e.message || e);
        text = "[Le client a envoyé un message vocal qui n'a pas pu être transcrit. Demande-lui poliment de l'écrire.]";
      }
    } else {
      text = "[Le client a envoyé un message vocal. La transcription est désactivée : demande-lui poliment d'écrire son message.]";
    }
  }
  conv.lastInboundVoice = voice;
  addMessage(it.phone, { id: it.id || undefined, role: "user", source: "client", text, voice });
  if (!db().settings.botEnabled || !conv.botActive) return;
  clearTimeout(timers.get(it.phone));
  timers.set(it.phone, setTimeout(() => { timers.delete(it.phone); replyTo(it.phone); }, REPLY_DELAY_MS));
}

function wantsVoice(conv) {
  const mode = db().settings.features.voiceReplies;
  return mode === "always" || (mode === "mirror" && conv.lastInboundVoice);
}

async function replyTo(phone, { send = true } = {}) {
  const prev = running.get(phone) || Promise.resolve();
  const job = prev.then(async () => {
    const conv = getConversation(phone);
    const last = conv.messages[conv.messages.length - 1];
    if (!last || last.role !== "user") return ""; // déjà répondu
    try {
      const text = await generateReply(conv);
      if (!text) return "";
      const voice = send && wantsVoice(conv);
      addMessage(phone, { role: "assistant", source: "bot", text, voice });
      if (send) {
        if (voice) {
          try {
            await sendAudio(phone, await synthesize(text));
            return text;
          } catch (e) {
            console.error("[vocal sortant]", e.message || e);
            conv.lastError = String(e.message || e); // on envoie le texte à la place
          }
        }
        await sendText(phone, text);
      }
      return text;
    } catch (e) {
      console.error(`[agent] ${phone} :`, e.message || e);
      conv.lastError = String(e.message || e);
      save();
      return "";
    }
  });
  running.set(phone, job.catch(() => {}));
  return job;
}

// ---------------------------------------------------------------------------
// Webhooks WhatsApp
// ---------------------------------------------------------------------------
// API officielle Meta : vérification de l'URL
app.get("/webhook/meta", (req, res) => {
  const { meta } = whatsappConfig();
  if (req.query["hub.mode"] === "subscribe" && meta.verifyToken && req.query["hub.verify_token"] === meta.verifyToken) {
    return res.status(200).send(String(req.query["hub.challenge"] ?? ""));
  }
  res.sendStatus(403);
});

app.post("/webhook/meta", (req, res) => {
  const { meta } = whatsappConfig();
  if (!verifyMetaSignature(req.rawBody, req.get("x-hub-signature-256"), meta.appSecret)) return res.sendStatus(401);
  res.sendStatus(200);
  handleIncoming(parseIncoming(req.body, "meta"));
});

// Whatixo (ou tout fournisseur qui envoie les messages reçus par HTTP POST)
app.get("/webhook/whatixo", (_req, res) => res.json({ ok: true }));
app.post("/webhook/whatixo", (req, res) => {
  const { whatixo } = whatsappConfig();
  if (!verifyWhatixoSecret(req, whatixo.webhookSecret)) return res.sendStatus(401);
  db().lastWebhook = { at: Date.now(), body: req.body };
  res.json({ ok: true });
  handleIncoming(parseIncoming(req.body, "whatixo"));
});

// Vocaux générés par l'agent (noms de fichiers aléatoires, supprimés après 7 jours)
app.use("/media", express.static(MEDIA_DIR, { maxAge: "7d", index: false }));

// ---------------------------------------------------------------------------
// Authentification de la page administrateur
// ---------------------------------------------------------------------------
function sign(payload) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("base64url");
}

app.post("/api/login", (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(500).json({ error: "ADMIN_PASSWORD n'est pas défini dans le fichier .env du serveur." });
  const given = Buffer.from(String(req.body?.password || ""));
  const expected = Buffer.from(ADMIN_PASSWORD);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return res.status(401).json({ error: "Mot de passe incorrect" });
  const exp = String(Date.now() + 7 * 24 * 3600 * 1000);
  res.json({ token: `${exp}.${sign(exp)}` });
});

function requireAdmin(req, res, next) {
  const token = (req.get("authorization") || "").replace(/^Bearer /, "");
  const [exp, sig] = token.split(".");
  if (exp && sig && Number(exp) > Date.now()) {
    const a = Buffer.from(sig);
    const b = Buffer.from(sign(exp));
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  }
  res.status(401).json({ error: "Non connecté" });
}
app.use("/api", requireAdmin);

// ---------------------------------------------------------------------------
// API de l'administration
// ---------------------------------------------------------------------------
const SECRET_FIELDS = [
  ["ai", "claude", "apiKey"], ["ai", "openai", "apiKey"], ["ai", "gemini", "apiKey"],
  ["whatixo", "apiKey"], ["whatixo", "webhookSecret"], ["meta", "accessToken"], ["meta", "appSecret"],
];
const MASK = "••••••";

function forEachSecret(obj, fn) {
  for (const p of SECRET_FIELDS) {
    const parent = p.slice(0, -1).reduce((o, k) => (o == null ? undefined : o[k]), obj);
    if (parent && typeof parent === "object") fn(parent, p[p.length - 1]);
  }
}

function maskedSettings() {
  const s = structuredClone(db().settings);
  forEachSecret(s, (parent, k) => { if (parent[k]) parent[k] = MASK + String(parent[k]).slice(-4); });
  return s;
}

// Les valeurs masquées renvoyées telles quelles par la page ne remplacent pas les vraies clés.
function stripMasked(patch) {
  forEachSecret(patch, (parent, k) => { if (typeof parent[k] === "string" && parent[k].startsWith(MASK)) delete parent[k]; });
  return patch;
}

app.get("/api/status", (req, res) => {
  const cfg = whatsappConfig();
  const base = `${req.protocol}://${req.get("host")}`;
  const s = db().settings;
  res.json({
    webhooks: {
      whatixo: `${base}/webhook/whatixo${cfg.whatixo.webhookSecret ? "?secret=VOTRE_SECRET" : ""}`,
      meta: `${base}/webhook/meta`,
    },
    ready: {
      ia: Object.fromEntries(PROVIDERS.map((p) => [p, Boolean(aiConfig(p).apiKey)])),
      whatsapp: cfg.provider === "meta" ? Boolean(cfg.meta.accessToken && cfg.meta.phoneNumberId) : Boolean(cfg.whatixo.apiKey && cfg.whatixo.sendUrl),
    },
    lastWebhook: db().lastWebhook || null,
  });
});

app.get("/api/settings", (_req, res) => res.json(maskedSettings()));
app.put("/api/settings", (req, res) => {
  const allowed = ["businessName", "instructions", "botEnabled", "historyLimit", "publicUrl", "features", "aiProvider", "aiFallback", "ai", "provider", "whatixo", "meta"];
  const patch = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => allowed.includes(k)));
  updateSettings(stripMasked(patch));
  res.json(maskedSettings());
});

// Produits
const cleanProduct = (b) => ({
  name: String(b.name || "").trim(),
  price: b.price === "" || b.price == null ? "" : Number(b.price),
  currency: String(b.currency || "").trim(),
  stock: b.stock === "" || b.stock == null ? "" : Number(b.stock),
  description: String(b.description || "").trim(),
  available: b.available !== false,
});
app.get("/api/products", (_req, res) => res.json(db().products));
app.post("/api/products", (req, res) => {
  const p = { id: cryptoId(), ...cleanProduct(req.body || {}) };
  if (!p.name) return res.status(400).json({ error: "Le nom du produit est obligatoire" });
  db().products.push(p);
  save();
  res.json(p);
});
app.put("/api/products/:id", (req, res) => {
  const p = db().products.find((x) => x.id === req.params.id);
  if (!p) return res.sendStatus(404);
  Object.assign(p, cleanProduct({ ...p, ...req.body }));
  save();
  res.json(p);
});
app.delete("/api/products/:id", (req, res) => {
  db().products = db().products.filter((x) => x.id !== req.params.id);
  save();
  res.json({ ok: true });
});

// Documents (PDF / texte)
app.get("/api/documents", (_req, res) => res.json(db().documents.map(({ text, ...d }) => ({ ...d, chars: text.length, preview: text.slice(0, 400) }))));
app.post("/api/documents", async (req, res) => {
  try {
    const d = await addDocument(req.body || {});
    res.json({ ...d, text: undefined, chars: d.text.length });
  } catch (e) {
    res.status(400).json({ error: e.message || String(e) });
  }
});
app.patch("/api/documents/:id", (req, res) => {
  const d = db().documents.find((x) => x.id === req.params.id);
  if (!d) return res.sendStatus(404);
  if (typeof req.body?.enabled === "boolean") d.enabled = req.body.enabled;
  save();
  res.json({ ok: true });
});
app.delete("/api/documents/:id", (req, res) => {
  db().documents = db().documents.filter((x) => x.id !== req.params.id);
  save();
  res.json({ ok: true });
});

// Sites web à consulter
app.get("/api/sources", (_req, res) => res.json(db().sources.map(({ text, ...s }) => ({ ...s, chars: text?.length || 0, preview: text?.slice(0, 400) || "" }))));
app.post("/api/sources", async (req, res) => {
  try {
    res.json(await addSource(String(req.body?.url || "").trim()));
  } catch (e) {
    res.status(400).json({ error: "Lien invalide : " + (e.message || e) });
  }
});
app.post("/api/sources/:id/refresh", async (req, res) => {
  const src = db().sources.find((x) => x.id === req.params.id);
  if (!src) return res.sendStatus(404);
  res.json(await fetchSource(src));
});
app.delete("/api/sources/:id", (req, res) => {
  db().sources = db().sources.filter((x) => x.id !== req.params.id);
  save();
  res.json({ ok: true });
});

// Conversations
app.get("/api/conversations", (_req, res) => {
  const list = Object.values(db().conversations)
    .filter((c) => !c.phone.startsWith("test"))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((c) => ({ phone: c.phone, name: c.name, botActive: c.botActive, unread: c.unread || 0, needsHuman: c.needsHuman || "", lastError: c.lastError || "", updatedAt: c.updatedAt, last: c.messages[c.messages.length - 1]?.text?.slice(0, 120) || "" }));
  res.json(list);
});
app.get("/api/conversations/:phone", (req, res) => {
  const c = db().conversations[req.params.phone];
  if (!c) return res.sendStatus(404);
  c.unread = 0;
  save();
  res.json(c);
});
app.patch("/api/conversations/:phone", (req, res) => {
  const c = db().conversations[req.params.phone];
  if (!c) return res.sendStatus(404);
  if (typeof req.body?.botActive === "boolean") {
    c.botActive = req.body.botActive;
    if (c.botActive) c.needsHuman = "";
  }
  save();
  res.json(c);
});
app.post("/api/conversations/:phone/send", async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Message vide" });
  const phone = normalizePhone(req.params.phone);
  try {
    await sendText(phone, text);
    addMessage(phone, { role: "assistant", source: "admin", text });
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Commandes
app.get("/api/orders", (_req, res) => res.json(db().orders));
app.patch("/api/orders/:id", (req, res) => {
  const o = db().orders.find((x) => x.id === req.params.id);
  if (!o) return res.sendStatus(404);
  if (req.body?.status) o.status = String(req.body.status);
  save();
  res.json(o);
});

// Tester l'agent depuis l'administration (sans passer par WhatsApp)
app.post("/api/test/chat", async (req, res) => {
  const phone = "test-admin";
  if (req.body?.reset) {
    delete db().conversations[phone];
    save();
    return res.json({ ok: true });
  }
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Message vide" });
  const conv = getConversation(phone, "Test administrateur");
  conv.botActive = true;
  addMessage(phone, { role: "user", source: "client", text });
  const reply = await replyTo(phone, { send: false });
  if (!reply && conv.lastError) return res.status(502).json({ error: conv.lastError });
  res.json({ reply, provider: conv.lastProvider || "" });
});

// Tester l'envoi WhatsApp
app.post("/api/test/send", async (req, res) => {
  try {
    await sendText(normalizePhone(req.body?.phone), String(req.body?.text || "Test de connexion de votre agent IA ✅"));
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Page administrateur
app.use(express.static(path.join(here, "..", "public")));
app.get("/", (_req, res) => res.redirect("/admin.html"));

app.listen(PORT, () => {
  console.log(`Agent IA WhatsApp démarré sur http://localhost:${PORT}`);
  console.log(`Page administrateur : http://localhost:${PORT}/admin.html`);
  if (!ADMIN_PASSWORD) console.warn("⚠️  Définissez ADMIN_PASSWORD dans le fichier .env pour accéder à l'administration.");
});

export { app, handleIncoming, replyTo };
