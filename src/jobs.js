// Travaux de fond : réponse de l'agent, relances, relecture des sites web.
// Sur Netlify, ils tournent dans une "fonction d'arrière-plan" (jusqu'à 15 minutes) ;
// en local (npm start), ils tournent directement dans le serveur.
import crypto from "node:crypto";
import {
  db, load, getContact, findContact, updateContact, addMessage, recentMessages, lockContact, unlockContact,
  addFollowup, dueFollowups, claimFollowup, getFollowup, updateFollowup, sentFollowupCount, silentContacts,
  saveMedia, getMedia, holdForHuman, lastUserMessage, isAnswered, claimExpiredHolds, recentlySent,
} from "./db.js";
import { generateReply } from "./agent.js";
import { downloadMedia, transcribe, synthesize } from "./media.js";
import { sendText, sendAudio, sendMedia } from "./whatsapp.js";
import { refreshStaleSources } from "./sources.js";
import { describeImage } from "./vision.js";
import { nextSendWindow, localHour } from "./time.js";

const REPLY_DELAY_MS = Number(process.env.REPLY_DELAY_MS ?? 3000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Clé interne qui autorise le lancement des travaux de fond. */
export function internalKey() {
  const base = process.env.INTERNAL_SECRET || process.env.SESSION_SECRET || process.env.DATABASE_URL || "";
  return crypto.createHash("sha256").update("jobs:" + base).digest("hex");
}

/** Lance un travail de fond. */
export async function trigger(job) {
  if (process.env.JOBS_INLINE === "1") {
    runJob(job).catch((e) => console.error("[travail]", e.message || e));
    return;
  }
  const base = (process.env.URL || "").replace(/\/+$/, "");
  // Netlify répond 202 tout de suite et exécute le travail en arrière-plan (15 minutes maximum).
  const res = await fetch(`${base}/.netlify/functions/worker-background`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-key": internalKey() },
    body: JSON.stringify(job),
  });
  if (!res.ok && res.status !== 202) throw new Error(`Lancement du travail impossible : ${res.status}`);
}

export async function runJob(job) {
  await load();
  if (job.type === "incoming") return processIncoming(job.item);
  if (job.type === "reply") return processReply(job.phone, job.afterId, { send: !job.test, force: !!job.force });
  if (job.type === "followup") return processFollowup(job.id);
  if (job.type === "cron") return runCron();
  if (job.type === "test-image") return processTestImage(job);
}

/** L'IA n'a pas pu répondre : message d'attente, au plus une fois toutes les 6 heures par client. */
async function sendFallback(phone, replyTo) {
  const f = db().settings.features || {};
  const text = String(f.fallbackMessage || "").trim();
  if (f.fallbackEnabled === false || !text) return;
  const since = Date.now() - 6 * 3600 * 1000;
  if ((await recentMessages(phone, 30)).some((m) => m.role === "assistant" && m.ts > since && (m.text || "").trim() === text)) return;
  await deliver(phone, text, "bot", { media: [], send: true, replyTo });
}

// ---------------------------------------------------------------------------
// Message reçu : transcription éventuelle, enregistrement, réponse
// ---------------------------------------------------------------------------
export async function processIncoming(it) {
  await getContact(it.phone, it.name);
  if (it.kind === "echo") return processEcho(it);
  let text = it.text;
  let voice = false;
  let mediaId = "";
  if (it.kind === "image") {
    const r = await handleImage(it);
    text = r.text;
    mediaId = r.mediaId;
  }
  if (it.kind === "audio") {
    voice = true;
    if (db().settings.features.transcription) {
      try {
        const { buffer, mime } = await downloadMedia(it);
        const transcript = await transcribe(buffer, mime);
        text = transcript ? `🎤 ${transcript}` : "[Message vocal vide ou inaudible]";
      } catch (e) {
        console.error("[vocal]", e.message || e);
        await updateContact(it.phone, { lastError: String(e.message || e) });
        text = "[Le client a envoyé un message vocal qui n'a pas pu être transcrit. Demande-lui poliment de l'écrire.]";
      }
    } else {
      text = "[Le client a envoyé un message vocal. La transcription est désactivée : demande-lui poliment d'écrire son message.]";
    }
  }
  await updateContact(it.phone, { lastInboundVoice: voice });
  const msg = await addMessage(it.phone, { externalId: it.id || null, role: "user", source: "client", text, voice, mediaId });
  if (!msg) return; // doublon
  const c = await findContact(it.phone);
  if (!db().settings.botEnabled || !c.botActive) return;
  await processReply(it.phone, msg.id);
}

/** Photo envoyée par le client : enregistrement puis reconnaissance (produit, texte visible...). */
export async function handleImage(it) {
  const caption = String(it.caption || "").trim();
  const said = caption ? ` avec ce message : « ${caption} »` : "";
  let buffer, mime, mediaId = it.storedMediaId || "";
  try {
    if (mediaId) {
      const m = await getMedia(mediaId);
      if (!m) throw new Error("Photo introuvable");
      ({ mime } = m);
      buffer = Buffer.from(m.data);
    } else {
      ({ buffer, mime } = await downloadMedia(it));
      if (!String(mime).startsWith("image/")) mime = it.mime || "image/jpeg";
      mediaId = crypto.randomBytes(16).toString("hex");
      await saveMedia(mediaId, mime, buffer);
    }
  } catch (e) {
    console.error("[photo]", e.message || e);
    await updateContact(it.phone, { lastError: String(e.message || e) });
    return { mediaId: "", text: `[Le client a envoyé une photo${said}, mais elle n'a pas pu être récupérée. Demande-lui poliment de décrire ou de nommer le produit.]` };
  }
  if (!db().settings.features.imageRecognition) {
    return { mediaId, text: `[Le client a envoyé une photo${said}. La reconnaissance d'image est désactivée : demande-lui de préciser le produit qu'il cherche.]` };
  }
  try {
    const description = await describeImage(buffer, mime, caption);
    return { mediaId, text: `🖼️ [Photo envoyée par le client${said}]\nCe que montre la photo : ${description}` };
  } catch (e) {
    console.error("[photo]", e.message || e);
    await updateContact(it.phone, { lastError: String(e.message || e) });
    return { mediaId, text: `[Le client a envoyé une photo${said} qui n'a pas pu être analysée. Demande-lui poliment de préciser le produit.]` };
  }
}

/** Photo envoyée depuis « Tester l'agent ». */
async function processTestImage(job) {
  const r = await handleImage({ phone: job.phone, storedMediaId: job.mediaId, caption: job.caption });
  const msg = await addMessage(job.phone, { role: "user", source: "client", text: r.text, mediaId: r.mediaId });
  if (msg) await processReply(job.phone, msg.id, { send: false });
}

/** Message que vous avez envoyé vous-même depuis votre téléphone : l'agent vous laisse la main. */
async function processEcho(it) {
  const text = String(it.text || "").trim() || "[Message envoyé depuis votre téléphone]";
  if (await recentlySent(it.phone, text)) return; // c'est un message de l'agent ou de l'admin, déjà enregistré
  await addMessage(it.phone, { externalId: it.id || null, role: "assistant", source: "admin", text });
  await holdForHuman(it.phone, 0, { sent: true });
}

/** Vous avez repris la main si le dernier message envoyé au client vient de vous (pas de l'agent). */
export function humanHasHand(msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === "assistant") return msgs[i].source === "admin";
  return false;
}

/**
 * Moment avant lequel l'agent ne doit pas répondre à ce client (0 = il peut répondre) :
 * - vous êtes en train d'écrire dans l'admin (pause courte) ;
 * - vous avez repris la main : il vous laisse X minutes pour répondre au dernier message du client.
 */
async function humanDeadline(phone, lastClientMsg) {
  const t = db().settings.takeover || {};
  if (!t.enabled) return 0;
  const c = await findContact(phone);
  let deadline = c?.humanUntil || 0;
  if (c?.lastAdminAt && humanHasHand(await recentMessages(phone, 30))) deadline = Math.max(deadline, lastClientMsg.ts + (Number(t.pauseMinutes) || 10) * 60000);
  return deadline > Date.now() ? deadline : 0;
}

function wantsVoice(contact) {
  const mode = db().settings.features.voiceReplies;
  return mode === "always" || (mode === "mirror" && contact.lastInboundVoice);
}

/** Découpe une réponse en petits messages (une ligne vide = un nouveau message). */
export function splitHuman(text) {
  if (db().settings.features?.splitMessages === false) return [text.trim()].filter(Boolean);
  let parts = text.split(/\n[ \t]*\n+/).map((t) => t.trim()).filter(Boolean);
  if (parts.length > 5) parts = [...parts.slice(0, 4), parts.slice(4).join("\n\n")];
  return parts;
}

/** Temps « d'écriture » avant un message : environ 35 ms par caractère, entre 1,2 et 6 secondes. */
const typingTime = (t) => Math.min(6000, 1200 + t.length * 35);

const mediaLabel = (m) => `${m.type === "video" ? "🎬 Vidéo" : "📷 Photo"} : ${m.product || ""}`.trim();

/**
 * Envoie la réponse (en petits messages, ou en vocal si demandé), puis les photos et vidéos des produits,
 * et enregistre tout. Avec send = false (test), rien ne part sur WhatsApp.
 */
export async function deliver(phone, text, source, { media = [], send = true, replyTo = 0 } = {}) {
  const f = db().settings.features || {};
  // Vous avez commencé à écrire à ce client : l'agent s'arrête là.
  const interrupted = async () => send && source === "bot" && db().settings.takeover?.enabled && (await findContact(phone))?.humanUntil > Date.now();
  const contact = await findContact(phone);
  let voiced = false;
  if (send && text && wantsVoice(contact)) {
    try {
      await sendAudio(phone, await synthesize(text));
      await addMessage(phone, { role: "assistant", source, text, voice: true, replyTo });
      voiced = true;
    } catch (e) {
      console.error("[vocal sortant]", e.message || e);
      await updateContact(phone, { lastError: String(e.message || e) }); // on envoie le texte à la place
    }
  }
  if (!voiced && text) {
    const parts = splitHuman(text);
    for (let i = 0; i < parts.length; i++) {
      if (i > 0 && send) {
        if (f.typingPause !== false) await sleep(typingTime(parts[i]));
        if (await interrupted()) return;
      }
      if (send) await sendText(phone, parts[i]);
      await addMessage(phone, { role: "assistant", source, text: parts[i], replyTo });
    }
  }
  for (const m of media) {
    if (send) {
      await sleep(f.typingPause !== false ? 1500 : 300);
      if (await interrupted()) return;
      try {
        await sendMedia(phone, m);
      } catch (e) {
        console.error("[photo produit]", e.message || e);
        await updateContact(phone, { lastError: String(e.message || e) });
        continue;
      }
    }
    await addMessage(phone, { role: "assistant", source, text: mediaLabel(m), mediaId: m.url, replyTo });
  }
}

/**
 * Répond au client. On attend quelques secondes pour regrouper les messages envoyés à la suite :
 * si un message plus récent arrive entre-temps, c'est sa propre tâche qui répondra.
 */
export async function processReply(phone, afterId, { send = true, force = false } = {}) {
  if (send) await sleep(REPLY_DELAY_MS);
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > 13 * 60000) return { text: "" }; // la tâche planifiée prendra le relais
    const lastUser = await lastUserMessage(phone);
    if (!lastUser) return { text: "" };
    if (afterId && lastUser.id !== afterId) return { text: "" }; // un message plus récent est arrivé : sa tâche répondra
    if (await isAnswered(phone, lastUser.id)) return { text: "" }; // déjà répondu (par l'agent ou par vous)
    if (send && !force) {
      const deadline = await humanDeadline(phone, lastUser);
      if (deadline) {
        // Vous avez la main : on attend. Si l'attente dépasse ce que permet la tâche, la tâche planifiée reprendra.
        await holdForHuman(phone, deadline);
        const wait = deadline - Date.now() + 1500;
        if (Date.now() - started + wait > 13 * 60000) return { text: "", waiting: deadline };
        await sleep(wait);
        continue;
      }
    }
    // Une réponse est déjà en cours d'envoi pour ce client : on attend qu'elle se termine.
    if (!(await lockContact(phone, 240000))) {
      await sleep(3000);
      continue;
    }
    try {
      const r = await generateReply(phone);
      if (send) {
        // Le client a encore écrit pendant la préparation : la tâche de son dernier message répondra à tout.
        const newest = await lastUserMessage(phone);
        if (newest && newest.id !== lastUser.id) return { text: "", cancelled: true };
        // Vous avez commencé à écrire (ou répondu) pendant ce temps : l'agent s'arrête.
        if (!force && ((await isAnswered(phone, lastUser.id)) || (await humanDeadline(phone, lastUser)))) return { text: "", cancelled: true };
      }
      await updateContact(phone, { lastError: "" }); // avant l'envoi, pour garder une éventuelle erreur d'envoi de photo
      if (r.text || r.media?.length) await deliver(phone, r.text, "bot", { media: r.media || [], send, replyTo: lastUser.id });
      return r;
    } catch (e) {
      console.error(`[agent] ${phone} :`, e.message || e);
      await updateContact(phone, { lastError: String(e.message || e) });
      if (send) await sendFallback(phone, lastUser.id).catch((err) => console.error(`[agent] message d'attente ${phone} :`, err.message || err));
      return { text: "", error: String(e.message || e) };
    } finally {
      await unlockContact(phone);
    }
  }
}

// ---------------------------------------------------------------------------
// Relances
// ---------------------------------------------------------------------------
export async function processFollowup(id) {
  const fu = await claimFollowup(id);
  if (!fu) return;
  const f = db().settings.followups;
  const contact = await findContact(fu.phone);
  if (!contact || !contact.botActive || contact.stage === "perdu") return updateFollowup(id, { status: "annulée", error: "agent en pause ou client perdu" });
  if (contact.humanUntil > Date.now()) return updateFollowup(id, { status: "prévue" }); // vous êtes en train d'écrire à ce client
  if ((await sentFollowupCount(fu.phone)) >= (Number(f.maxPerClient) || 3)) return updateFollowup(id, { status: "annulée", error: "nombre maximum de relances atteint" });
  if (!(await lockContact(fu.phone))) return updateFollowup(id, { status: "prévue" }); // réessayé au prochain passage
  try {
    const r = await generateReply(fu.phone, { followup: fu });
    if (!r.text) throw new Error("réponse vide de l'IA");
    await deliver(fu.phone, r.text, "relance", { media: r.media || [] });
    await updateFollowup(id, { status: "envoyée", sentAt: Date.now(), message: r.text, error: "" });
  } catch (e) {
    await updateFollowup(id, { status: "échec", error: String(e.message || e) });
  } finally {
    await unlockContact(fu.phone);
  }
}

/** Tâche planifiée (toutes les 5 minutes sur Netlify, chaque minute en local). */
export async function runCron() {
  const s = db().settings;
  await refreshStaleSources().catch((e) => console.error("[sites]", e.message || e));
  // Reprise en main terminée sans réponse de votre part : l'agent répond au client.
  if (s.botEnabled) {
    for (const h of await claimExpiredHolds()) await trigger({ type: "reply", phone: h.phone, afterId: h.lastId });
  }
  const f = s.followups;
  if (!f?.enabled || !s.botEnabled) return;
  const tz = s.timezone || "Africa/Kinshasa";
  if (f.autoSilence) {
    for (const phone of await silentContacts(Number(f.silenceHours) || 24)) {
      if ((await sentFollowupCount(phone)) >= (Number(f.maxPerClient) || 3)) continue;
      await addFollowup({ phone, dueAt: nextSendWindow(Date.now(), tz, f.sendFrom, f.sendTo), reason: "Le client n'a pas répondu au dernier message", kind: "silence" });
    }
  }
  const hour = localHour(Date.now(), tz);
  if (hour < f.sendFrom || hour >= f.sendTo) return; // hors des heures d'envoi
  for (const fu of await dueFollowups()) await trigger({ type: "followup", id: fu.id });
}

export { getFollowup };
