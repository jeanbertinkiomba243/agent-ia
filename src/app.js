// Application web : webhooks WhatsApp, connexion et API de l'administration.
// Utilisée par la fonction Netlify (netlify/functions/api.mjs) et par le serveur local (src/server.js).
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import { authRoutes, requireAdmin, ensureSessionSecret } from "./auth.js";
import {
  db, load, save, updateSettings, cryptoId, getContact, findContact, updateContact, deleteContact, listContacts, addMessage,
  recentMessages, listOrders, setOrderStatus, listFollowups, updateFollowup, addFollowup, addKnowledge, listKnowledge,
  updateKnowledge, deleteKnowledge, stats, getMedia, saveMedia, deleteMedia, STAGES, holdForHuman, releaseHuman, sql,
} from "./db.js";
import { PROVIDERS, aiConfig } from "./agent.js";
import { addSource, fetchSource } from "./sources.js";
import { addDocument } from "./documents.js";
import { publicBase } from "./media.js";
import { parseIncoming, sendText, verifyMetaSignature, verifyWhatixoSecret, whatsappConfig, whatsappReady, normalizePhone, QR_PROVIDERS } from "./whatsapp.js";
import { trigger, internalKey, runJob, humanHasHand } from "./jobs.js";

export const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

// Sur Netlify, les adresses arrivent préfixées par le nom de la fonction : on le retire.
app.use((req, _res, next) => {
  req.url = req.url.replace(/^\/\.netlify\/functions\/api(?=\/|$)/, "") || "/";
  next();
});

// L'interface peut être hébergée sur un autre domaine : on autorise son adresse.
const allowedOrigins = (process.env.ADMIN_APP_URL || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
app.use(["/api", "/auth"], cors({ origin: allowedOrigins.length ? allowedOrigins : true, allowedHeaders: ["Content-Type", "Authorization"], maxAge: 86400 }));
app.use(express.json({ limit: "6mb", verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

// Configuration fraîche à chaque requête (plusieurs instances peuvent tourner en parallèle).
app.use(async (_req, _res, next) => {
  try {
    await load();
    await ensureSessionSecret();
    next();
  } catch (e) {
    next(e);
  }
});

/** Traduit les erreurs de connexion à la base en conseils clairs. */
function friendlyError(err) {
  const msg = String(err?.message || err);
  if (/^La variable/.test(msg)) return msg;
  if (/ECONNREFUSED 127\.0\.0\.1|ECONNREFUSED ::1/.test(msg)) return "La base de données n'est pas configurée : ajoutez la variable DATABASE_URL sur Netlify (nom exact), puis redéployez le site.";
  if (/password authentication failed/i.test(msg)) return "Mot de passe de la base Supabase incorrect dans DATABASE_URL. Corrigez-le sur Netlify (ou réinitialisez-le dans Supabase), puis redéployez.";
  if (/ENOTFOUND|getaddrinfo/i.test(msg)) return "Adresse de la base introuvable : vérifiez DATABASE_URL (copiez celle du « Transaction pooler » de Supabase), puis redéployez.";
  if (/Tenant or user not found/i.test(msg)) return "Utilisateur Supabase incorrect dans DATABASE_URL : il doit ressembler à postgres.xxxxxxxx (copiez l'adresse du « Transaction pooler »).";
  if (/relation .* does not exist/i.test(msg)) return "Les tables n'existent pas encore : exécutez le fichier supabase/schema.sql dans l'éditeur SQL de Supabase.";
  return "Erreur du serveur : " + msg;
}

app.get("/health", (_req, res) => res.json({ ok: true }));

// ---------------------------------------------------------------------------
// Webhooks WhatsApp
// ---------------------------------------------------------------------------
async function enqueue(items) {
  for (const it of items) await trigger({ type: "incoming", item: it });
}

// Whatixo : workflow « Mot-clé WhatsApp » + action « Tirer un webhook » vers cette adresse
app.get("/webhook/whatixo", (_req, res) => res.json({ ok: true }));
app.post("/webhook/whatixo", async (req, res) => {
  const { whatixo } = whatsappConfig();
  if (!verifyWhatixoSecret(req, whatixo.webhookSecret)) return res.sendStatus(401);
  db().lastWebhook = { at: Date.now(), body: req.body };
  await save("lastWebhook");
  await enqueue(parseIncoming(req.body, "whatixo"));
  res.json({ ok: true });
});

/** Copie du dernier message reçu pour l'administration, sans les gros fichiers (base64). */
function shrink(v) {
  if (typeof v === "string") return v.length > 500 ? v.slice(0, 80) + `… (${v.length} caractères)` : v;
  if (Array.isArray(v)) return v.slice(0, 20).map(shrink);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shrink(x)]));
  return v;
}

// Whapi.Cloud et Evolution API (numéro relié par QR code)
for (const name of Object.keys(QR_PROVIDERS)) {
  app.get(`/webhook/${name}`, (_req, res) => res.json({ ok: true }));
  // "/*rest" : accepte aussi le mode « Path » de Whapi (…/webhook/whapi/messages/post).
  app.post([`/webhook/${name}`, `/webhook/${name}/*rest`], async (req, res) => {
    const cfg = whatsappConfig()[name];
    if (!verifyWhatixoSecret(req, cfg.webhookSecret)) {
      db().lastWebhook = { at: Date.now(), provider: name, rejected: "secret du webhook incorrect", body: shrink(req.body) };
      await save("lastWebhook");
      return res.sendStatus(401);
    }
    const items = parseIncoming(req.body, name);
    // Numéros masqués (…@lid) : on cherche le vrai numéro, sinon on garde l'identifiant pour répondre.
    let lids = false;
    for (const it of items) {
      if (!it.lid || !QR_PROVIDERS[name].resolveLid) continue;
      const real = await QR_PROVIDERS[name].resolveLid(cfg, it.lid);
      if (real) it.phone = real;
      else if (db().lidMap?.[it.phone] !== it.lid) { db().lidMap = { ...(db().lidMap || {}), [it.phone]: it.lid }; lids = true; }
    }
    if (lids) await save("lidMap");
    // Les accusés de lecture et statuts ne remplacent pas le dernier vrai message reçu.
    const onlyStatuses = !items.length && Array.isArray(req.body?.statuses) && db().lastWebhook;
    if (!onlyStatuses) {
      db().lastWebhook = { at: Date.now(), provider: name, ...(items.length ? {} : { ignored: "aucun message client lu dans cet envoi" }), body: shrink(req.body) };
      await save("lastWebhook");
    }
    await enqueue(items);
    res.json({ ok: true });
  });
}

/** Adresse du webhook à donner au fournisseur (avec le secret s'il y en a un). */
function webhookUrl(base, name, secret, reveal = false) {
  return `${base}/webhook/${name}${secret ? `?secret=${reveal ? encodeURIComponent(secret) : "VOTRE_SECRET"}` : ""}`;
}

// API officielle Meta (WhatsApp Cloud)
app.get("/webhook/meta", (req, res) => {
  const { meta } = whatsappConfig();
  if (req.query["hub.mode"] === "subscribe" && meta.verifyToken && req.query["hub.verify_token"] === meta.verifyToken) {
    return res.status(200).send(String(req.query["hub.challenge"] ?? ""));
  }
  res.sendStatus(403);
});
app.post("/webhook/meta", async (req, res) => {
  const { meta } = whatsappConfig();
  if (!verifyMetaSignature(req.rawBody, req.get("x-hub-signature-256"), meta.appSecret)) return res.sendStatus(401);
  await enqueue(parseIncoming(req.body, "meta"));
  res.sendStatus(200);
});

// Vocaux générés par l'agent (téléchargés par WhatsApp)
app.get("/media/:file", async (req, res) => {
  const m = await getMedia(String(req.params.file).replace(/\.\w+$/, ""));
  if (!m) return res.sendStatus(404);
  res.set("Content-Type", m.mime).set("Cache-Control", "public, max-age=604800").send(Buffer.from(m.data));
});

// Travaux de fond en local (sur Netlify : fonction worker-background)
app.post("/internal/job", async (req, res) => {
  if (req.get("x-internal-key") !== internalKey()) return res.sendStatus(401);
  runJob(req.body).catch((e) => console.error("[travail]", e));
  res.sendStatus(202);
});

// ---------------------------------------------------------------------------
// Connexion (mot de passe, Google, biométrie) puis API protégée
// ---------------------------------------------------------------------------
authRoutes(app);
app.use("/api", requireAdmin);

const SECRET_FIELDS = [
  ["ai", "claude", "apiKey"], ["ai", "openai", "apiKey"], ["ai", "gemini", "apiKey"],
  ["whatixo", "apiKey"], ["whatixo", "webhookSecret"], ["meta", "accessToken"], ["meta", "appSecret"],
  ["whapi", "token"], ["whapi", "webhookSecret"], ["evolution", "apiKey"], ["evolution", "webhookSecret"],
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

app.get("/api/status", async (req, res) => {
  const [err] = await sql`select phone, name, last_error, updated_at from contacts where last_error <> '' and phone not like 'test%' order by updated_at desc limit 1`;
  const cfg = whatsappConfig();
  const base = publicBase() || `${req.protocol}://${req.get("host")}`;
  const s = db().settings;
  res.json({
    webhooks: {
      whatixo: webhookUrl(base, "whatixo", cfg.whatixo.webhookSecret),
      meta: `${base}/webhook/meta`,
      whapi: webhookUrl(base, "whapi", cfg.whapi.webhookSecret),
      evolution: webhookUrl(base, "evolution", cfg.evolution.webhookSecret),
    },
    ready: {
      ia: Object.fromEntries(PROVIDERS.map((p) => [p, Boolean(aiConfig(p).apiKey)])),
      whatsapp: whatsappReady(cfg),
    },
    lastWebhook: db().lastWebhook || null,
    lastReplyError: err ? { phone: err.phone, name: err.name, error: err.last_error, at: Number(err.updated_at) } : null,
  });
});

app.get("/api/settings", (_req, res) => res.json(maskedSettings()));

// Modèles disponibles avec votre clé (pour les listes de l'administration)
app.get("/api/ai/models/:provider", async (req, res) => {
  const p = req.params.provider;
  if (!PROVIDERS.includes(p)) return res.status(404).json({ error: "IA inconnue" });
  const { apiKey } = aiConfig(p);
  if (!apiKey) return res.json({ models: [], error: "Clé API manquante" });
  try {
    let models = [];
    const t = AbortSignal.timeout(15000);
    if (p === "claude") {
      const r = await fetch("https://api.anthropic.com/v1/models?limit=100", { headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, signal: t });
      if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
      models = (await r.json()).data.map((m) => ({ id: m.id, name: m.display_name || m.id }));
    } else if (p === "openai") {
      const r = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${apiKey}` }, signal: t });
      if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
      models = (await r.json()).data.map((m) => ({ id: m.id, name: m.id })).sort((a, b) => a.id.localeCompare(b.id));
    } else {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": apiKey }, signal: t });
      if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
      models = ((await r.json()).models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent") && /gemini/i.test(m.name))
        .map((m) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName || m.name }));
    }
    res.json({ models });
  } catch (e) {
    res.json({ models: [], error: String(e.message || e) });
  }
});
app.put("/api/settings", async (req, res) => {
  const allowed = ["businessName", "instructions", "botEnabled", "historyLimit", "timezone", "publicUrl", "features", "followups", "takeover", "aiProvider", "aiFallback", "ai", "provider", "whatixo", "meta", "whapi", "evolution"];
  const patch = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => allowed.includes(k)));
  await updateSettings(stripMasked(patch));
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
  link: /^https?:\/\//i.test(String(b.link || "").trim()) ? String(b.link).trim() : "",
  images: urlList(b.images, 6),
  videos: urlList(b.videos, 3),
});
/** Liste de liens (tableau ou texte, un lien par ligne). */
function urlList(v, max) {
  const items = Array.isArray(v) ? v : String(v || "").split(/[\s,]+/);
  return [...new Set(items.map((x) => String(x).trim()).filter((x) => /^https?:\/\//i.test(x)))].slice(0, max);
}
app.get("/api/products", (_req, res) => res.json(db().products));
// Photo ou petite vidéo d'un produit, envoyée depuis le téléphone ou l'ordinateur.
const UPLOAD_EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4", "video/quicktime": "mov", "video/3gpp": "3gp" };
app.post("/api/uploads", async (req, res) => {
  const m = String(req.body?.dataUrl || "").match(/^data:([\w/.+-]+);base64,(.+)$/s);
  if (!m || !UPLOAD_EXT[m[1]]) return res.status(400).json({ error: "Format non pris en charge (photo JPEG/PNG/WebP ou vidéo MP4)" });
  const buffer = Buffer.from(m[2], "base64");
  if (buffer.length > 4.3 * 1024 * 1024) return res.status(413).json({ error: "Fichier trop lourd (4 Mo maximum). Pour une vidéo plus longue, collez plutôt un lien." });
  const base = publicBase();
  if (!/^https:\/\//.test(base) && !/localhost|127\.0\.0\.1/.test(base)) return res.status(400).json({ error: "Adresse publique du site inconnue : renseignez-la dans WhatsApp › Réglages avancés" });
  const id = "p_" + crypto.randomBytes(12).toString("hex");
  await saveMedia(id, m[1], buffer);
  res.json({ url: `${base}/media/${id}.${UPLOAD_EXT[m[1]]}` });
});
app.post("/api/products", async (req, res) => {
  const p = { id: cryptoId(), ...cleanProduct(req.body || {}) };
  if (!p.name) return res.status(400).json({ error: "Le nom du produit est obligatoire" });
  db().products.push(p);
  await save("products");
  res.json(p);
});
app.put("/api/products/:id", async (req, res) => {
  const p = db().products.find((x) => x.id === req.params.id);
  if (!p) return res.sendStatus(404);
  Object.assign(p, cleanProduct({ ...p, ...req.body }));
  await save("products");
  res.json(p);
});
app.delete("/api/products/:id", async (req, res) => {
  const p = db().products.find((x) => x.id === req.params.id);
  // Les photos et vidéos envoyées pour ce produit sont supprimées avec lui.
  for (const url of [...(p?.images || []), ...(p?.videos || [])]) {
    const m = url.match(/\/media\/(p_[a-f0-9]+)\.\w+$/);
    if (m) await deleteMedia(m[1]);
  }
  db().products = db().products.filter((x) => x.id !== req.params.id);
  await save("products");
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
app.patch("/api/documents/:id", async (req, res) => {
  const d = db().documents.find((x) => x.id === req.params.id);
  if (!d) return res.sendStatus(404);
  if (typeof req.body?.enabled === "boolean") d.enabled = req.body.enabled;
  await save("documents");
  res.json({ ok: true });
});
app.delete("/api/documents/:id", async (req, res) => {
  db().documents = db().documents.filter((x) => x.id !== req.params.id);
  await save("documents");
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
app.delete("/api/sources/:id", async (req, res) => {
  db().sources = db().sources.filter((x) => x.id !== req.params.id);
  await save("sources");
  res.json({ ok: true });
});

// Conversations et fiches clients
app.get("/api/conversations", async (_req, res) => res.json(await listContacts()));
app.get("/api/conversations/:phone", async (req, res) => {
  const c = await findContact(req.params.phone);
  if (!c) return res.sendStatus(404);
  if (c.unread) await updateContact(c.phone, { unread: 0 });
  const messages = await recentMessages(c.phone, 300);
  const t = db().settings.takeover || {};
  const last = messages[messages.length - 1];
  const humanMode = Boolean(t.enabled && c.lastAdminAt && humanHasHand(messages));
  // Heure à laquelle l'agent répondra si vous ne répondez pas au dernier message du client.
  let resumeAt = 0;
  if (t.enabled && last?.role === "user" && c.botActive) {
    resumeAt = Math.max(c.humanUntil > Date.now() ? c.humanUntil : 0, humanMode ? last.ts + (Number(t.pauseMinutes) || 10) * 60000 : 0);
    if (resumeAt <= Date.now()) resumeAt = 0;
  }
  res.json({
    ...c,
    unread: 0,
    humanMode,
    resumeAt,
    messages,
    orders: await listOrders(c.phone),
    followups: await listFollowups({ phone: c.phone }),
  });
});
app.patch("/api/conversations/:phone", async (req, res) => {
  const c = await findContact(req.params.phone);
  if (!c) return res.sendStatus(404);
  const b = req.body || {};
  const patch = {};
  if (typeof b.botActive === "boolean") {
    patch.botActive = b.botActive;
    if (b.botActive) patch.needsHuman = "";
  }
  if (typeof b.name === "string") patch.name = b.name.trim();
  if (STAGES.includes(b.stage)) patch.stage = b.stage;
  if (typeof b.summary === "string") patch.summary = b.summary.slice(0, 2000);
  res.json(await updateContact(c.phone, patch));
});
app.delete("/api/conversations/:phone", async (req, res) => {
  await deleteContact(req.params.phone);
  res.json({ ok: true });
});
app.post("/api/conversations/:phone/send", async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Message vide" });
  const phone = normalizePhone(req.params.phone);
  try {
    await sendText(phone, text);
    await addMessage(phone, { role: "assistant", source: "admin", text });
    await holdForHuman(phone, 0, { sent: true }); // vous avez repris la main
    // Apprentissage : la réponse de l'administrateur à la dernière question du client est proposée comme connaissance.
    if (db().settings.features.learning) {
      const last = (await recentMessages(phone, 6)).filter((m) => m.role === "user").pop();
      if (last && last.text.length > 8 && !last.text.startsWith("[")) await addKnowledge({ question: last.text.replace(/^🎤 /, ""), answer: text, origin: "admin", phone });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Commandes
app.get("/api/orders", async (_req, res) => res.json(await listOrders()));
app.patch("/api/orders/:id", async (req, res) => {
  const o = await setOrderStatus(req.params.id, String(req.body?.status || "nouvelle"));
  if (!o) return res.sendStatus(404);
  res.json(o);
});

// Relances
app.get("/api/followups", async (req, res) => res.json(await listFollowups({ status: req.query.status || undefined })));
app.post("/api/followups", async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const dueAt = Number(req.body?.dueAt);
  if (!phone || !(await findContact(phone)) || !dueAt) return res.status(400).json({ error: "Client ou date invalide" });
  res.json(await addFollowup({ phone, dueAt, reason: String(req.body?.reason || "Relance manuelle"), kind: "promesse" }));
});
app.patch("/api/followups/:id", async (req, res) => {
  const patch = {};
  if (req.body?.status === "annulée") Object.assign(patch, { status: "annulée", error: "annulée par l'administrateur" });
  if (req.body?.dueAt) Object.assign(patch, { dueAt: Number(req.body.dueAt), status: "prévue" });
  await updateFollowup(Number(req.params.id), patch);
  res.json({ ok: true });
});

// Apprentissage
app.get("/api/knowledge", async (_req, res) => res.json(await listKnowledge()));
app.post("/api/knowledge", async (req, res) => {
  const { question, answer } = req.body || {};
  if (!question || !answer) return res.status(400).json({ error: "Question et réponse obligatoires" });
  res.json(await addKnowledge({ question, answer, origin: "admin", status: "validée" }));
});
app.patch("/api/knowledge/:id", async (req, res) => {
  const b = req.body || {};
  const k = await updateKnowledge(Number(req.params.id), { question: b.question, answer: b.answer, status: ["proposée", "validée"].includes(b.status) ? b.status : undefined });
  if (!k) return res.sendStatus(404);
  res.json(k);
});
app.delete("/api/knowledge/:id", async (req, res) => {
  await deleteKnowledge(Number(req.params.id));
  res.json({ ok: true });
});

// Statistiques (conversions, relances...)
app.get("/api/stats", async (_req, res) => res.json(await stats()));

// Tester l'agent depuis l'administration (sans passer par WhatsApp).
// La réponse est préparée en arrière-plan : la page interroge ensuite GET /api/test/chat.
app.post("/api/test/chat", async (req, res) => {
  const phone = "test-admin";
  if (req.body?.reset) {
    await deleteContact(phone);
    return res.json({ ok: true });
  }
  const text = String(req.body?.text || "").trim();
  const image = typeof req.body?.image === "string" && req.body.image.startsWith("data:image/") ? req.body.image : "";
  if (!text && !image) return res.status(400).json({ error: "Message vide" });
  await getContact(phone, "Test administrateur");
  await updateContact(phone, { botActive: true, lastError: "" });
  if (image) {
    // Photo de test : enregistrée tout de suite, analysée en arrière-plan comme une photo reçue sur WhatsApp.
    const [head, b64] = image.split(",");
    const mediaId = crypto.randomBytes(16).toString("hex");
    await saveMedia(mediaId, head.slice(5).split(";")[0], Buffer.from(b64 || "", "base64"));
    await trigger({ type: "test-image", phone, mediaId, caption: text });
    return res.json({ ok: true });
  }
  const msg = await addMessage(phone, { role: "user", source: "client", text });
  await trigger({ type: "reply", phone, afterId: msg.id, test: true });
  res.json({ ok: true, id: msg.id });
});
app.get("/api/test/chat", async (_req, res) => {
  const c = await findContact("test-admin");
  res.json({ messages: c ? await recentMessages("test-admin", 100) : [], provider: c?.lastProvider || "", error: c?.lastError || "" });
});

// Tester l'envoi WhatsApp
// Vous êtes en train d'écrire à ce client : l'agent attend.
app.post("/api/conversations/:phone/typing", async (req, res) => {
  const t = db().settings.takeover || {};
  if (t.enabled) await holdForHuman(normalizePhone(req.params.phone), Date.now() + (Number(t.typingSeconds) || 90) * 1000);
  res.json({ ok: true });
});
// Rendre la main à l'agent : il répond tout de suite si le client attend une réponse.
app.post("/api/conversations/:phone/release", async (req, res) => {
  const phone = normalizePhone(req.params.phone);
  await releaseHuman(phone);
  await sql`update contacts set last_admin_at = 0 where phone = ${phone}`;
  const last = (await recentMessages(phone, 1))[0];
  const c = await findContact(phone);
  if (last?.role === "user" && c?.botActive && db().settings.botEnabled) await trigger({ type: "reply", phone, afterId: last.id, force: true });
  res.json({ ok: true });
});
// Règle automatiquement le webhook chez Whapi ou Evolution (adresse de ce site).
app.post("/api/whatsapp/connect", async (req, res) => {
  const name = String(req.body?.provider || "");
  if (!QR_PROVIDERS[name]) return res.status(400).json({ error: "Fournisseur inconnu" });
  const base = publicBase() || `${req.protocol}://${req.get("host")}`;
  if (!/^https:\/\//.test(base)) return res.status(400).json({ error: "L'adresse publique du site (https://…) est inconnue. Renseignez-la dans les réglages." });
  const cfg = whatsappConfig()[name];
  const url = webhookUrl(base, name, cfg.webhookSecret, true);
  try {
    await QR_PROVIDERS[name].connect(cfg, url);
    res.json({ ok: true, url: webhookUrl(base, name, cfg.webhookSecret) });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Relier le numéro WhatsApp (Evolution) : état, QR code, code d'appairage, déconnexion.
app.post("/api/whatsapp/session", async (req, res) => {
  const cfg = whatsappConfig();
  const name = String(req.body?.provider || cfg.provider);
  const p = QR_PROVIDERS[name];
  if (!p?.session) return res.status(400).json({ error: "Ce fournisseur ne se connecte pas depuis l'administration" });
  const base = publicBase() || `${req.protocol}://${req.get("host")}`;
  const hook = /^https:\/\//.test(base) ? webhookUrl(base, name, cfg[name].webhookSecret, true) : "";
  try {
    res.json(await p.session(cfg[name], String(req.body?.action || "state"), { number: req.body?.number, webhookUrl: hook }));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Ce que Whapi a réellement en mémoire (état du canal, adresse du webhook).
app.get("/api/whatsapp/check", async (_req, res) => {
  const cfg = whatsappConfig();
  const p = QR_PROVIDERS[cfg.provider];
  if (!p?.check) return res.json({ unsupported: true });
  try {
    res.json(await p.check(cfg[cfg.provider]));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.post("/api/test/send", async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);
    if (!phone || phone.length < 8) return res.status(400).json({ error: "Entrez le numéro de test (indicatif pays compris, sans +), par exemple 243812345678." });
    await sendText(phone, String(req.body?.text || "Test de connexion de votre agent IA ✅"));
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Erreurs
app.use((err, _req, res, _next) => {
  console.error("[erreur]", err);
  res.status(500).json({ error: friendlyError(err) });
});
