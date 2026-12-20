// Whapi.Cloud (https://whapi.cloud) : numéro relié par QR code, jeton « Bearer ».
// Envoi : POST https://gate.whapi.cloud/messages/{text|voice|image|video}
// Réception : webhook « messages / post » réglé dans le tableau de bord, ou par le bouton
// « Brancher automatiquement » de l'administration (PATCH /settings).
import { callJson, normalizePhone, trimUrl } from "./common.js";

export const label = "Whapi.Cloud";

const base = (c) => trimUrl(c.apiUrl || "https://gate.whapi.cloud");
const auth = (c) => ({ Authorization: `Bearer ${c.token}` });

export function ready(c) {
  return Boolean(c.token);
}

function check0(c) {
  if (!c.token) throw new Error("Whapi.Cloud non configuré : jeton (token) manquant. Copiez-le depuis le tableau de bord Whapi.");
}

export async function sendText(c, phone, text) {
  check0(c);
  await callJson("Envoi Whapi", `${base(c)}/messages/text`, { headers: auth(c), body: { to: phone, body: text } });
}

export async function sendAudio(c, phone, audioUrl) {
  check0(c);
  await callJson("Envoi du vocal Whapi", `${base(c)}/messages/voice`, { headers: auth(c), body: { to: phone, media: audioUrl } });
}

export async function sendMedia(c, phone, { type, url, caption = "" }) {
  check0(c);
  const kind = type === "video" ? "video" : "image";
  await callJson(`Envoi ${kind === "video" ? "de la vidéo" : "de la photo"} Whapi`, `${base(c)}/messages/${kind}`, {
    headers: auth(c), body: { to: phone, media: url, ...(caption ? { caption } : {}) },
  });
}

/** Branche le webhook et le téléchargement automatique des vocaux et photos. */
export async function connect(c, webhookUrl) {
  check0(c);
  await callJson("Réglage Whapi", `${base(c)}/settings`, {
    method: "PATCH",
    headers: auth(c),
    body: {
      webhooks: [{ url: webhookUrl, mode: "body", events: [{ type: "messages", method: "post" }] }],
      media: { auto_download: ["image", "audio", "voice", "video", "document"] },
    },
  });
}

function textOf(m) {
  switch (m.type) {
    case "text": return m.text?.body;
    case "link_preview": return m.link_preview?.body;
    case "location": case "live_location": {
      const l = m.location || m.live_location || {};
      return `[Le client a partagé sa position : ${l.latitude}, ${l.longitude}]`;
    }
    case "contact": return `[Le client a partagé un contact : ${m.contact?.name || ""}]`;
    case "video": case "gif": return `[Le client a envoyé une vidéo]${m[m.type]?.caption ? " " + m[m.type].caption : ""}`;
    case "document": return `[Le client a envoyé un document]${m.document?.caption ? " " + m.document.caption : ""}`;
    case "sticker": return "[Autocollant]";
    case "reply": return m.reply?.buttons_reply?.title || m.reply?.list_reply?.title;
    default: return m.text?.body || m.body;
  }
}

/** Messages entrants { id, phone, name, text, kind?, mediaUrl?, mime?, caption? } du webhook Whapi. */
export function parse(body) {
  const out = [];
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    const chat = String(m.chat_id || "");
    // Numéro classique (…@s.whatsapp.net) ou numéro masqué par WhatsApp (…@lid) ; groupes, statuts, chaînes : ignorés.
    const lid = chat.endsWith("@lid");
    if (!chat.endsWith("@s.whatsapp.net") && !lid) continue;
    const phone = normalizePhone(chat);
    if (!phone) continue;
    const base = { id: String(m.id || ""), phone, name: m.from_me ? "" : String(m.from_name || ""), ...(lid ? { lid: chat } : {}) };
    if (m.from_me) {
      // Messages envoyés par l'agent lui-même (source "api") : déjà enregistrés.
      if (m.source === "api") continue;
      out.push({ ...base, kind: "echo", text: textOf(m) || "" });
      continue;
    }
    if (m.type === "voice" || m.type === "audio") {
      const a = m[m.type] || {};
      out.push({ ...base, kind: "audio", provider: "whapi", mediaId: "", mediaUrl: a.link || "", whapiMediaId: a.id || "", mime: a.mime_type || "audio/ogg", text: "[Message vocal]" });
    } else if (m.type === "image") {
      const i = m.image || {};
      out.push({ ...base, kind: "image", provider: "whapi", mediaId: "", mediaUrl: i.link || "", whapiMediaId: i.id || "", mime: i.mime_type || "image/jpeg", caption: i.caption || "", text: "[Photo]" });
    } else {
      const text = textOf(m);
      if (text) out.push({ ...base, text: String(text) });
    }
  }
  return out;
}

/** Télécharge un vocal ou une photo reçus (lien direct, sinon par l'identifiant du fichier). */
export async function download(c, item) {
  const url = item.mediaUrl || (item.whapiMediaId ? `${base(c)}/media/${encodeURIComponent(item.whapiMediaId)}` : "");
  if (!url) throw new Error("Whapi n'a pas transmis le fichier. Activez « Auto Download » (vocaux et photos) dans les réglages du canal Whapi.");
  const res = await fetch(url, { headers: url.startsWith(base(c)) ? auth(c) : {}, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Téléchargement du fichier Whapi impossible (${res.status})`);
  const type = res.headers.get("content-type") || "";
  return { buffer: Buffer.from(await res.arrayBuffer()), mime: type && !type.includes("octet-stream") ? type : item.mime || "application/octet-stream" };
}

/** Numéro réel d'un client masqué (…@lid), si WhatsApp le connaît. */
export async function resolveLid(c, lid) {
  try {
    const r = await callJson("Numéro Whapi", `${base(c)}/contacts/ids/${encodeURIComponent(lid)}`, { method: "GET", headers: auth(c), timeout: 8000 });
    const id = String(r.id || "");
    return id.endsWith("@s.whatsapp.net") ? normalizePhone(id) : "";
  } catch {
    return "";
  }
}

/** État du canal et adresse du webhook réglée chez Whapi (pour l'administration). */
export async function check(c) {
  check0(c);
  const [health, settings] = await Promise.all([
    callJson("État Whapi", `${base(c)}/health`, { method: "GET", headers: auth(c), timeout: 10000 }).catch((e) => ({ error: e.message })),
    callJson("Réglages Whapi", `${base(c)}/settings`, { method: "GET", headers: auth(c), timeout: 10000 }).catch((e) => ({ error: e.message })),
  ]);
  return {
    status: health.error || health.status?.text || JSON.stringify(health.status || health).slice(0, 200),
    webhooks: settings.error ? settings.error : (settings.webhooks || []).map((w) => ({ url: w.url, mode: w.mode, events: (w.events || []).map((e) => `${e.type} ${e.method}`).join(", ") })),
    autoDownload: settings.media?.auto_download || [],
  };
}
