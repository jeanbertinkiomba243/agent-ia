// Messages vocaux : téléchargement, transcription (OpenAI ou Gemini) et synthèse vocale (OpenAI).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { db, DATA_PATH } from "./db.js";
import { aiConfig } from "./agent.js";
import { whatsappConfig } from "./whatsapp.js";

export const MEDIA_DIR = path.join(DATA_PATH, "media");
fs.mkdirSync(MEDIA_DIR, { recursive: true });

/** Télécharge le fichier audio d'un message entrant. */
export async function downloadMedia(item) {
  const cfg = whatsappConfig();
  if (item.mediaId) {
    const m = cfg.meta;
    const base = `https://graph.facebook.com/${m.graphVersion || "v23.0"}`;
    const info = await fetch(`${base}/${item.mediaId}`, { headers: { Authorization: `Bearer ${m.accessToken}` } });
    if (!info.ok) throw new Error(`Média introuvable (${info.status})`);
    const { url, mime_type } = await info.json();
    const res = await fetch(url, { headers: { Authorization: `Bearer ${m.accessToken}` } });
    if (!res.ok) throw new Error(`Téléchargement du vocal impossible (${res.status})`);
    return { buffer: Buffer.from(await res.arrayBuffer()), mime: mime_type || item.mime || "audio/ogg" };
  }
  if (item.mediaUrl) {
    if (item.mediaUrl.startsWith("data:")) {
      const [head, b64] = item.mediaUrl.split(",");
      return { buffer: Buffer.from(b64, "base64"), mime: head.slice(5).split(";")[0] || "audio/ogg" };
    }
    const w = cfg.whatixo;
    const headers = {};
    if (w.apiKey && w.authHeader) headers[w.authHeader] = `${w.authPrefix || ""}${w.apiKey}`;
    const res = await fetch(item.mediaUrl, { headers, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Téléchargement du vocal impossible (${res.status})`);
    return { buffer: Buffer.from(await res.arrayBuffer()), mime: res.headers.get("content-type") || item.mime || "audio/ogg" };
  }
  if (item.mediaBase64) return { buffer: Buffer.from(item.mediaBase64, "base64"), mime: item.mime || "audio/ogg" };
  throw new Error("Le message vocal ne contient pas de lien vers le fichier audio");
}

const EXT = { "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/amr": "amr", "audio/wav": "wav", "audio/webm": "webm" };

async function transcribeOpenAI(buffer, mime, model) {
  const cfg = aiConfig("openai");
  const type = mime.split(";")[0];
  const form = new FormData();
  form.append("file", new Blob([buffer], { type }), `vocal.${EXT[type] || "ogg"}`);
  form.append("model", model || "gpt-transcribe");
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`Transcription OpenAI ${res.status} : ${await res.text()}`);
  return (await res.json()).text?.trim() || "";
}

async function transcribeGemini(buffer, mime) {
  const cfg = aiConfig("gemini");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "x-goog-api-key": cfg.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{
        role: "user",
        parts: [
          { inline_data: { mime_type: mime.split(";")[0], data: buffer.toString("base64") } },
          { text: "Transcris mot pour mot ce message vocal, dans la langue où il est parlé. Réponds uniquement par la transcription, sans commentaire." },
        ],
      }],
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`Transcription Gemini ${res.status} : ${await res.text()}`);
  const data = await res.json();
  return (data.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
}

/** Transcrit un vocal avec le fournisseur choisi (ou le premier disponible). */
export async function transcribe(buffer, mime) {
  const f = db().settings.features;
  const order = f.transcriptionProvider === "auto" ? ["openai", "gemini"] : [f.transcriptionProvider];
  const errors = [];
  for (const p of order) {
    if (!aiConfig(p).apiKey) { errors.push(`${p} : clé API manquante`); continue; }
    try {
      return p === "openai" ? await transcribeOpenAI(buffer, mime, f.transcriptionModel) : await transcribeGemini(buffer, mime);
    } catch (e) {
      errors.push(String(e.message || e));
    }
  }
  throw new Error("Transcription impossible : " + errors.join(" | "));
}

/** Transforme un texte en vocal (OGG/Opus, le format des vocaux WhatsApp) et renvoie son adresse publique. */
export async function synthesize(text) {
  const { settings } = db();
  const base = (settings.publicUrl || process.env.PUBLIC_URL || "").replace(/\/+$/, "");
  if (!base) throw new Error("Adresse publique du serveur non renseignée (nécessaire pour envoyer des vocaux)");
  const cfg = aiConfig("openai");
  if (!cfg.apiKey) throw new Error("Les réponses vocales nécessitent une clé OpenAI");
  const res = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: settings.features.ttsModel || "gpt-4o-mini-tts",
      voice: settings.features.ttsVoice || "alloy",
      input: text.slice(0, 4000),
      response_format: "opus",
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`Synthèse vocale OpenAI ${res.status} : ${await res.text()}`);
  const file = `${crypto.randomBytes(16).toString("hex")}.ogg`;
  fs.writeFileSync(path.join(MEDIA_DIR, file), Buffer.from(await res.arrayBuffer()));
  cleanupOldMedia();
  return `${base}/media/${file}`;
}

function cleanupOldMedia() {
  const limit = Date.now() - 7 * 24 * 3600 * 1000;
  for (const f of fs.readdirSync(MEDIA_DIR)) {
    const p = path.join(MEDIA_DIR, f);
    try { if (fs.statSync(p).mtimeMs < limit) fs.unlinkSync(p); } catch { /* ignoré */ }
  }
}
