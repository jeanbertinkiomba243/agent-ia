// Evolution API (https://doc.evolution-api.com, version 2) : à installer sur votre propre serveur (VPS).
// Numéro relié par QR code dans le gestionnaire d'Evolution ; clé « apikey » ; nom de l'instance.
// Envoi : POST {adresse}/message/sendText|sendMedia|sendWhatsAppAudio/{instance}
// Réception : webhook MESSAGES_UPSERT (fichiers en base64), réglé par le bouton « Brancher automatiquement ».
import { callJson, normalizePhone, trimUrl } from "./common.js";

export const label = "Evolution API";

const base = (c) => trimUrl(c.apiUrl);
const headers = (c) => ({ apikey: c.apiKey });
const inst = (c) => encodeURIComponent(c.instance);

export function ready(c) {
  return Boolean(c.apiUrl && c.apiKey && c.instance);
}

function check(c) {
  const missing = [!c.apiUrl && "adresse du serveur", !c.apiKey && "clé API", !c.instance && "nom de l'instance"].filter(Boolean);
  if (missing.length) throw new Error(`Evolution API non configurée : ${missing.join(", ")} manquant(e).`);
}

export async function sendText(c, phone, text) {
  check(c);
  await callJson("Envoi Evolution", `${base(c)}/message/sendText/${inst(c)}`, { headers: headers(c), body: { number: phone, text } });
}

export async function sendAudio(c, phone, audioUrl) {
  check(c);
  await callJson("Envoi du vocal Evolution", `${base(c)}/message/sendWhatsAppAudio/${inst(c)}`, { headers: headers(c), body: { number: phone, audio: audioUrl } });
}

export async function sendMedia(c, phone, { type, url, caption = "" }) {
  check(c);
  const mediatype = type === "video" ? "video" : "image";
  await callJson(`Envoi ${mediatype === "video" ? "de la vidéo" : "de la photo"} Evolution`, `${base(c)}/message/sendMedia/${inst(c)}`, {
    headers: headers(c), body: { number: phone, mediatype, media: url, ...(caption ? { caption } : {}) },
  });
}

/** Règle le webhook de l'instance (deux formats existent selon la version d'Evolution). */
export async function connect(c, webhookUrl) {
  check(c);
  const url = `${base(c)}/webhook/set/${inst(c)}`;
  const events = ["MESSAGES_UPSERT"];
  try {
    await callJson("Réglage Evolution", url, { headers: headers(c), body: { webhook: { enabled: true, url: webhookUrl, byEvents: false, base64: true, events } } });
  } catch (e) {
    if (!/refusé : 4\d\d/.test(e.message)) throw e;
    await callJson("Réglage Evolution", url, { headers: headers(c), body: { enabled: true, url: webhookUrl, webhookByEvents: false, webhookBase64: true, events } });
  }
}

/** Numéro du client : WhatsApp peut masquer le numéro (…@lid) ; on prend alors le numéro de secours. */
function phoneOf(key = {}) {
  const jids = [key.remoteJid, key.remoteJidAlt, key.senderPn, key.participantAlt].map((j) => String(j || ""));
  const jid = jids.find((j) => j.endsWith("@s.whatsapp.net"));
  return jid ? normalizePhone(jid) : "";
}

/** Messages entrants du webhook Evolution (événement messages.upsert). */
// Au-delà, le fichier est redemandé au serveur (le travail de fond accepte peu de données).
const MAX_INLINE = 200000;
const inline = (b64) => (typeof b64 === "string" && b64.length <= MAX_INLINE ? b64 : "");

export function parse(body) {
  const event = String(body?.event || "").toLowerCase().replace(/_/g, ".");
  if (event && event !== "messages.upsert") return [];
  const list = Array.isArray(body?.data) ? body.data : body?.data ? [body.data] : [];
  const out = [];
  for (const d of list) {
    const key = d.key || {};
    if (String(key.remoteJid || "").endsWith("@g.us") || key.remoteJid === "status@broadcast") continue;
    const phone = phoneOf(key);
    if (!phone) { console.warn("[evolution] numéro du client introuvable", key); continue; }
    const m = d.message || {};
    const text = m.conversation || m.extendedTextMessage?.text || m.buttonsResponseMessage?.selectedDisplayText || m.listResponseMessage?.title || "";
    const b = { id: String(key.id || ""), phone, name: key.fromMe ? "" : String(d.pushName || "") };
    if (key.fromMe) {
      out.push({ ...b, kind: "echo", text });
    } else if (m.audioMessage) {
      out.push({ ...b, kind: "audio", provider: "evolution", mediaId: "", evolutionKey: key, mediaBase64: inline(m.base64 || d.base64), mime: m.audioMessage.mimetype || "audio/ogg", text: "[Message vocal]" });
    } else if (m.imageMessage) {
      out.push({ ...b, kind: "image", provider: "evolution", mediaId: "", evolutionKey: key, mediaBase64: inline(m.base64 || d.base64), mime: m.imageMessage.mimetype || "image/jpeg", caption: m.imageMessage.caption || "", text: "[Photo]" });
    } else if (text) {
      out.push({ ...b, text });
    } else if (m.videoMessage) {
      out.push({ ...b, text: `[Le client a envoyé une vidéo]${m.videoMessage.caption ? " " + m.videoMessage.caption : ""}` });
    } else if (m.documentMessage) {
      out.push({ ...b, text: "[Le client a envoyé un document]" });
    } else if (m.locationMessage) {
      out.push({ ...b, text: `[Le client a partagé sa position : ${m.locationMessage.degreesLatitude}, ${m.locationMessage.degreesLongitude}]` });
    }
  }
  return out;
}

/** Fichier reçu : base64 du webhook, sinon demandé au serveur Evolution. */
export async function download(c, item) {
  if (item.mediaBase64) return { buffer: Buffer.from(item.mediaBase64, "base64"), mime: item.mime };
  check(c);
  const r = await callJson("Téléchargement Evolution", `${base(c)}/chat/getBase64FromMediaMessage/${inst(c)}`, {
    headers: headers(c), body: { message: { key: item.evolutionKey || { id: item.id } }, convertToMp4: false }, timeout: 60000,
  });
  if (!r.base64) throw new Error("Evolution n'a pas renvoyé le fichier");
  return { buffer: Buffer.from(r.base64, "base64"), mime: r.mimetype || item.mime };
}

// ---------- Connexion du numéro (QR code ou code d'appairage) depuis l'administration ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STATES = { open: "connecté", connecting: "en attente de connexion", close: "déconnecté", absent: "instance pas encore créée" };

async function state(c) {
  try {
    const r = await callJson("État Evolution", `${base(c)}/instance/connectionState/${inst(c)}`, { method: "GET", headers: headers(c), timeout: 10000 });
    return r.instance?.state || r.state || "absent";
  } catch (e) {
    if (/refusé : (400|404)/.test(e.message)) return "absent";
    throw e;
  }
}

/** Crée l'instance (Baileys) ; avec un numéro, WhatsApp prépare un code d'appairage. */
async function create(c, number) {
  return callJson("Création de l'instance Evolution", `${base(c)}/instance/create`, {
    headers: headers(c), timeout: 30000,
    body: { instanceName: c.instance, integration: "WHATSAPP-BAILEYS", qrcode: true, ...(number ? { number } : {}) },
  });
}

async function connectInfo(c) {
  const r = await callJson("Connexion Evolution", `${base(c)}/instance/connect/${inst(c)}`, { method: "GET", headers: headers(c), timeout: 30000 });
  return r.qrcode || r;
}

const view = (st, qr = {}) => ({
  state: st,
  label: STATES[st] || st,
  qr: qr.base64 || "",
  pairingCode: qr.pairingCode || "",
  pairingError: qr.pairingCodeError || "",
});

/**
 * action : "state" (état), "qr" (QR code à scanner), "pair" (code d'appairage pour ce numéro),
 * "logout" (déconnecter le numéro).
 */
export async function session(c, action, { number = "", webhookUrl = "" } = {}) {
  check(c);
  let st = await state(c);
  if (action === "state") return view(st);
  if (action === "logout") {
    if (st !== "absent") await callJson("Déconnexion Evolution", `${base(c)}/instance/logout/${inst(c)}`, { method: "DELETE", headers: headers(c) });
    return view(await state(c));
  }
  if (st === "open") return view(st);
  number = normalizePhone(number);
  if (action === "pair") {
    if (number.length < 8) throw new Error("Entrez votre numéro WhatsApp avec l'indicatif, sans +, par exemple 243812345678.");
    // Le code d'appairage n'est donné qu'à la création : on recrée l'instance (non connectée).
    if (st !== "absent") {
      await callJson("Remise à zéro de l'instance Evolution", `${base(c)}/instance/delete/${inst(c)}`, { method: "DELETE", headers: headers(c) }).catch(() => {});
      await sleep(1500);
    }
    const r = await create(c, number);
    if (webhookUrl) await connect(c, webhookUrl).catch(() => {});
    let qr = r.qrcode || {};
    for (let i = 0; i < 4 && !qr.pairingCode && !qr.pairingCodeError; i++) {
      await sleep(2000);
      qr = await connectInfo(c).catch(() => qr);
    }
    if (!qr.pairingCode) throw new Error(`WhatsApp n'a pas donné de code${qr.pairingCodeError ? ` (${qr.pairingCodeError})` : ""}. Réessayez dans une minute ou utilisez le QR code.`);
    return view("connecting", qr);
  }
  // QR code
  if (st === "absent") {
    const r = await create(c);
    if (webhookUrl) await connect(c, webhookUrl).catch(() => {});
    if (r.qrcode?.base64) return view("connecting", { ...r.qrcode, pairingCode: "" });
  }
  return view("connecting", { ...(await connectInfo(c)), pairingCode: "" });
}
