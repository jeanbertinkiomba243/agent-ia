// Connexion à WhatsApp : envoi et réception des messages.
// Fournisseurs :
//  - "whapi"     : Whapi.Cloud (numéro relié par QR code, jeton) → src/wa/whapi.js
//  - "evolution" : Evolution API sur votre propre serveur (VPS) → src/wa/evolution.js
//  - "whatixo"   : fournisseur HTTP avec clé API (Whatixo ou équivalent). L'URL d'envoi, l'en-tête
//                  de la clé et le format du corps se règlent depuis la page administrateur.
//  - "meta"      : API officielle WhatsApp Cloud de Meta.
// Pour ajouter un fournisseur : un fichier dans src/wa/ (sendText, sendAudio, sendMedia, parse,
// download, connect, ready), puis l'ajouter à QR_PROVIDERS ci-dessous et à la page WhatsApp.
import crypto from "node:crypto";
import { db } from "./db.js";
import * as whapi from "./wa/whapi.js";
import * as evolution from "./wa/evolution.js";
import { normalizePhone } from "./wa/common.js";

export { normalizePhone };

/** Fournisseurs « modernes » (un fichier chacun dans src/wa/). */
export const QR_PROVIDERS = { whapi, evolution };

const env = (k) => process.env[k] || "";

export function whatsappConfig() {
  const s = db().settings;
  return {
    provider: s.provider,
    whatixo: {
      ...s.whatixo,
      apiKey: String(s.whatixo.apiKey || env("WHATIXO_API_KEY") || "").trim(),
      deviceId: String(s.whatixo.deviceId || env("WHATIXO_DEVICE_ID") || "").trim(),
      sendUrl: String(s.whatixo.sendUrl || env("WHATIXO_SEND_URL") || "").trim(),
      webhookSecret: s.whatixo.webhookSecret || env("WHATIXO_WEBHOOK_SECRET"),
    },
    meta: {
      ...s.meta,
      accessToken: s.meta.accessToken || env("WHATSAPP_TOKEN"),
      phoneNumberId: s.meta.phoneNumberId || env("WHATSAPP_PHONE_NUMBER_ID"),
      verifyToken: s.meta.verifyToken || env("WHATSAPP_VERIFY_TOKEN"),
      appSecret: s.meta.appSecret || env("WHATSAPP_APP_SECRET"),
    },
    whapi: {
      ...s.whapi,
      token: String(s.whapi?.token || env("WHAPI_TOKEN") || "").trim(),
      webhookSecret: s.whapi?.webhookSecret || env("WHAPI_WEBHOOK_SECRET"),
    },
    evolution: {
      ...s.evolution,
      apiUrl: String(s.evolution?.apiUrl || env("EVOLUTION_API_URL") || "").trim(),
      apiKey: String(s.evolution?.apiKey || env("EVOLUTION_API_KEY") || "").trim(),
      instance: String(s.evolution?.instance || env("EVOLUTION_INSTANCE") || "").trim(),
      webhookSecret: s.evolution?.webhookSecret || env("EVOLUTION_WEBHOOK_SECRET"),
    },
  };
}

/** Destinataire : identifiant masqué (…@lid) gardé pour ce client, sinon son numéro. */
const recipient = (phone) => db().lidMap?.[phone] || phone;

/** Le fournisseur choisi est-il prêt à envoyer ? */
export function whatsappReady(cfg = whatsappConfig()) {
  if (QR_PROVIDERS[cfg.provider]) return QR_PROVIDERS[cfg.provider].ready(cfg[cfg.provider]);
  if (cfg.provider === "meta") return Boolean(cfg.meta.accessToken && cfg.meta.phoneNumberId);
  return Boolean(cfg.whatixo.apiKey && cfg.whatixo.sendUrl);
}

/** Découpe un long texte (WhatsApp limite à 4096 caractères). */
export function splitText(text, max = 4000) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

function fillTemplate(template, vars) {
  // Chaque valeur est échappée pour rester du JSON valide.
  const out = template.replace(/\{\{(\w+)\}\}/g, (_, k) => JSON.stringify(String(vars[k] ?? "")).slice(1, -1));
  return JSON.parse(out);
}

export async function sendText(phone, text) {
  const cfg = whatsappConfig();
  const qr = QR_PROVIDERS[cfg.provider];
  for (const part of splitText(text)) {
    if (qr) await qr.sendText(cfg[cfg.provider], recipient(phone), part);
    else if (cfg.provider === "meta") await sendMeta(cfg.meta, phone, part);
    else await sendWhatixo(cfg.whatixo, phone, part);
  }
}

async function sendMeta(m, phone, text) {
  if (!m.accessToken || !m.phoneNumberId) throw new Error("WhatsApp (Meta) non configuré : jeton ou identifiant du numéro manquant");
  const res = await fetch(`https://graph.facebook.com/${m.graphVersion || "v23.0"}/${m.phoneNumberId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${m.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: phone, type: "text", text: { body: text, preview_url: true } }),
  });
  if (!res.ok) throw new Error(`Envoi WhatsApp (Meta) refusé : ${res.status} ${await res.text()}`);
}

async function sendWhatixo(w, phone, text) {
  if (!w.apiKey || !w.sendUrl) throw new Error("Whatixo non configuré : clé API ou URL d'envoi manquante");
  if (w.bodyTemplate.includes("{{deviceId}}") && !w.deviceId) throw new Error("Whatixo non configuré : identifiant du numéro (deviceId) manquant");
  const body = fillTemplate(w.bodyTemplate || '{"deviceId":"{{deviceId}}","to":"{{to}}","text":"{{message}}"}', { to: phone, message: text, apiKey: w.apiKey, deviceId: w.deviceId });
  checkFields(body);
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (w.authHeader) headers[w.authHeader] = `${w.authPrefix || ""}${w.apiKey}`;
  const res = await fetch(w.sendUrl.replace("{{apiKey}}", encodeURIComponent(w.apiKey)), { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Envoi Whatixo refusé : ${res.status} ${await res.text()} (envoyé : ${describeBody(body)})`);
}

const FIELD_NAMES = { to: "numéro du destinataire", deviceId: "identifiant du numéro (deviceId)", text: "texte du message", message: "texte du message", mediaUrl: "lien du fichier" };
/** Refuse d'envoyer un corps dont un champ est vide, avec une explication claire. */
function checkFields(body) {
  const empty = Object.entries(body).filter(([, v]) => typeof v === "string" && !v.trim()).map(([k]) => FIELD_NAMES[k] || k);
  if (empty.length) throw new Error(`Envoi Whatixo impossible : champ vide (${empty.join(", ")}). Vérifiez la page WhatsApp de l'administration.`);
}
/** Résumé du corps envoyé, sans la clé, pour comprendre un refus. */
function describeBody(body) {
  return Object.entries(body).filter(([k]) => !/key|token/i.test(k)).map(([k, v]) => `${k}=${typeof v === "string" ? (v.length > 24 ? v.slice(0, 24) + "…" : v) : JSON.stringify(v)}`).join(", ");
}

/** Envoie un vocal accessible publiquement à l'adresse audioUrl. */
export async function sendAudio(phone, audioUrl) {
  const cfg = whatsappConfig();
  if (QR_PROVIDERS[cfg.provider]) return QR_PROVIDERS[cfg.provider].sendAudio(cfg[cfg.provider], recipient(phone), audioUrl);
  if (cfg.provider === "meta") {
    const m = cfg.meta;
    if (!m.accessToken || !m.phoneNumberId) throw new Error("WhatsApp (Meta) non configuré");
    const res = await fetch(`https://graph.facebook.com/${m.graphVersion || "v23.0"}/${m.phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${m.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: phone, type: "audio", audio: { link: audioUrl } }),
    });
    if (!res.ok) throw new Error(`Envoi du vocal (Meta) refusé : ${res.status} ${await res.text()}`);
    return;
  }
  const w = cfg.whatixo;
  if (!w.apiKey || !w.audioSendUrl) throw new Error("Envoi de vocaux Whatixo non configuré (URL d'envoi audio manquante)");
  const body = fillTemplate(w.audioBodyTemplate || '{"to":"{{to}}","audio":"{{audioUrl}}"}', { to: phone, audioUrl, apiKey: w.apiKey, deviceId: w.deviceId });
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (w.authHeader) headers[w.authHeader] = `${w.authPrefix || ""}${w.apiKey}`;
  const res = await fetch(w.audioSendUrl.replace("{{apiKey}}", encodeURIComponent(w.apiKey)), { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Envoi du vocal Whatixo refusé : ${res.status} ${await res.text()}`);
}

/** Envoie une photo ou une vidéo (lien public https) avec une légende facultative. */
export async function sendMedia(phone, { type, url, caption = "" }) {
  const cfg = whatsappConfig();
  if (QR_PROVIDERS[cfg.provider]) return QR_PROVIDERS[cfg.provider].sendMedia(cfg[cfg.provider], recipient(phone), { type, url, caption });
  const kind = type === "video" ? "video" : "image";
  if (cfg.provider === "meta") {
    const m = cfg.meta;
    if (!m.accessToken || !m.phoneNumberId) throw new Error("WhatsApp (Meta) non configuré");
    const res = await fetch(`https://graph.facebook.com/${m.graphVersion || "v23.0"}/${m.phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${m.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: phone, type: kind, [kind]: { link: url, ...(caption ? { caption } : {}) } }),
    });
    if (!res.ok) throw new Error(`Envoi ${kind === "video" ? "de la vidéo" : "de la photo"} (Meta) refusé : ${res.status} ${await res.text()}`);
    return;
  }
  const w = cfg.whatixo;
  const sendUrl = w.mediaSendUrl || w.sendUrl;
  if (!w.apiKey || !sendUrl) throw new Error("Whatixo non configuré (clé API ou URL d'envoi manquante)");
  if (!w.deviceId && /\{\{deviceId\}\}/.test(w.mediaBodyTemplate || "")) throw new Error("Identifiant de l'appareil Whatixo (deviceId) manquant");
  const template = w.mediaBodyTemplate || '{"deviceId": "{{deviceId}}", "to": "{{to}}", "type": "{{type}}", "mediaUrl": "{{mediaUrl}}", "text": "{{caption}}"}';
  const body = fillTemplate(template, { to: phone, type: kind, mediaUrl: url, caption, apiKey: w.apiKey, deviceId: w.deviceId });
  if (!body.to || !body.deviceId && /deviceId/.test(template)) checkFields({ to: body.to, deviceId: body.deviceId });
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (w.authHeader) headers[w.authHeader] = `${w.authPrefix || ""}${w.apiKey}`;
  const res = await fetch(sendUrl.replace("{{apiKey}}", encodeURIComponent(w.apiKey)), { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Envoi ${kind === "video" ? "de la vidéo" : "de la photo"} Whatixo refusé : ${res.status} ${await res.text()}`);
}

// ---------- Réception ----------

export function verifyMetaSignature(rawBody, header, appSecret) {
  if (!appSecret) return true; // vérification désactivée tant que le secret n'est pas renseigné
  if (!header || !rawBody) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Vérifie le ?secret=… de l'adresse du webhook (si un secret est réglé). */
export function verifyWhatixoSecret(req, secret) {
  if (!secret) return true;
  const given = req.query.secret || req.get("x-hook-token") || req.get("x-webhook-secret") || "";
  const a = Buffer.from(String(given));
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function getPath(obj, p) {
  return p.split(".").reduce((o, k) => (o == null ? undefined : o[/^\d+$/.test(k) ? Number(k) : k]), obj);
}

function textOfMetaMessage(m) {
  switch (m.type) {
    case "text": return m.text?.body;
    case "button": return m.button?.text;
    case "interactive": return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title;
    case "image": return `[Le client a envoyé une image]${m.image?.caption ? " " + m.image.caption : ""}`;
    case "audio": return "[Le client a envoyé un message vocal]";
    case "video": return "[Le client a envoyé une vidéo]";
    case "document": return "[Le client a envoyé un document]";
    case "location": return `[Le client a partagé sa position : ${m.location?.latitude}, ${m.location?.longitude}]`;
    default: return `[Message de type ${m.type}]`;
  }
}

/** Renvoie la liste des messages entrants { id, phone, name, text } contenus dans le webhook. */
export function parseIncoming(body, provider) {
  if (!body || typeof body !== "object") return [];
  if (QR_PROVIDERS[provider]) return QR_PROVIDERS[provider].parse(body);
  // Format Meta (aussi utilisé par plusieurs fournisseurs basés sur l'API Cloud)
  if (body.object === "whatsapp_business_account" || Array.isArray(body.entry)) {
    const out = [];
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const v = change.value || {};
        const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name]));
        for (const m of v.messages || []) {
          const item = { id: m.id, phone: normalizePhone(m.from), name: names[m.from] || "", text: textOfMetaMessage(m) };
          if (m.type === "audio" && m.audio?.id) Object.assign(item, { kind: "audio", mediaId: m.audio.id, mime: m.audio.mime_type });
          if (m.type === "image" && m.image?.id) Object.assign(item, { kind: "image", mediaId: m.image.id, mime: m.image.mime_type, caption: m.image.caption || "", text: "[Photo]" });
          if (m.type === "sticker" || m.type === "video" || m.type === "document") item.text ||= `[${m.type}]`;
          out.push(item);
        }
        // Messages envoyés depuis l'application WhatsApp Business du téléphone (mode « coexistence »)
        for (const m of v.message_echoes || []) {
          out.push({ id: m.id, kind: "echo", phone: normalizePhone(m.to), name: "", text: textOfMetaMessage(m) });
        }
      }
    }
    return out;
  }
  if (provider === "meta") return [];

  // Fournisseur HTTP (Whatixo...) : chemins réglés dans l'administration, sinon détection automatique.
  const w = db().settings.whatixo;
  const items = Array.isArray(body.messages) ? body.messages : Array.isArray(body.data) ? body.data : [body.data && typeof body.data === "object" ? body.data : body];
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const src = { ...body, ...it };
    const fromMe = src.fromMe === true || src.from_me === true || it.key?.fromMe === true || ["out", "outgoing", "sent"].includes(String(src.direction || "").toLowerCase());
    const pick = (custom, candidates) => {
      if (custom) return getPath(body, custom) ?? getPath(it, custom);
      for (const c of candidates) {
        const v = getPath(src, c);
        if (v != null && v !== "" && typeof v !== "object") return v;
      }
      return undefined;
    };
    const phoneFields = ["telephone", "téléphone", "from", "phone", "sender", "number", "wa_id", "chatId", "remoteJid", "key.remoteJid", "author", "contact.phone"];
    // Pour vos propres messages, le numéro du client est le destinataire.
    const phone = normalizePhone(fromMe ? pick("", ["to", "recipient", "chatId", "remoteJid", "key.remoteJid", "telephone", "phone"]) : pick(w.fromPath, phoneFields));
    const text = pick(w.textPath, ["text.body", "text", "message.text", "message.conversation", "message.extendedTextMessage.text", "message", "body", "content", "msg"]);
    const name = pick(w.namePath, ["nom", "name", "pushName", "senderName", "notifyName", "contact.name", "profile.name"]);
    const id = pick(w.idPath, ["id", "messageId", "message_id", "key.id"]);
    const type = String(pick("", ["type", "messageType", "message_type", "message.type", "media.type"]) || "").toLowerCase();
    const mediaUrl = pick("", ["audio.url", "audio.link", "voice.url", "audioUrl", "audio_url", "image.url", "image.link", "imageUrl", "image_url", "photo", "mediaUrl", "media_url", "media.url", "media.link", "fileUrl", "file_url", "url"]);
    const audioUrl = w.audioUrlPath ? pick(w.audioUrlPath, []) : mediaUrl;
    const imageUrl = w.imageUrlPath ? pick(w.imageUrlPath, []) : mediaUrl;
    const mime = String(pick("", ["audio.mime_type", "audio.mimetype", "image.mime_type", "image.mimetype", "mimetype", "mime_type", "mimeType", "media.mimetype"]) || "");
    const isAudio = ["audio", "ptt", "voice", "vocal"].includes(type) || Boolean(w.audioUrlPath && audioUrl) || Boolean(getPath(src, "message.audioMessage")) || mime.startsWith("audio/");
    const isImage = !isAudio && (["image", "photo", "imagemessage"].includes(type) || Boolean(w.imageUrlPath && imageUrl) || Boolean(getPath(src, "message.imageMessage")) || mime.startsWith("image/")
      || (imageUrl && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(String(imageUrl))));
    const base = { id: id ? String(id) : "", phone, name: name ? String(name) : "" };
    if (!phone) continue;
    if (fromMe) {
      out.push({ ...base, kind: "echo", name: "", text: text != null && typeof text !== "object" ? String(text) : "" });
    } else if (isAudio) {
      out.push({ ...base, kind: "audio", mediaUrl: audioUrl ? String(audioUrl) : "", mediaBase64: pick("", ["audio.base64", "base64", "media.base64"]) || "", mime: mime || "audio/ogg", text: "[Message vocal]" });
    } else if (isImage) {
      const caption = pick("", ["caption", "image.caption", "message.imageMessage.caption", "media.caption"]) ?? (imageUrl && String(text) === String(imageUrl) ? "" : text);
      out.push({ ...base, kind: "image", mediaUrl: imageUrl ? String(imageUrl) : "", mediaBase64: pick("", ["image.base64", "base64", "media.base64"]) || "", mime: mime || "image/jpeg", caption: caption != null && typeof caption !== "object" ? String(caption) : "", text: "[Photo]" });
    } else if (text != null && text !== "" && typeof text !== "object") {
      out.push({ ...base, text: String(text) });
    }
  }
  return out;
}
