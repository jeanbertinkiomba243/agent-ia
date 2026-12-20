// Travaux de fond : réponse de l'agent, relances, relecture des sites web.
// Sur Netlify, ils tournent dans une "fonction d'arrière-plan" (jusqu'à 15 minutes) ;
// en local (npm start), ils tournent directement dans le serveur.
import crypto from "node:crypto";
import {
  db, load, getContact, findContact, updateContact, addMessage, recentMessages, lockContact, unlockContact,
  addFollowup, dueFollowups, claimFollowup, getFollowup, updateFollowup, sentFollowupCount, silentContacts,
} from "./db.js";
import { generateReply } from "./agent.js";
import { downloadMedia, transcribe, synthesize } from "./media.js";
import { sendText, sendAudio } from "./whatsapp.js";
import { refreshStaleSources } from "./sources.js";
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
  if (job.type === "reply") return processReply(job.phone, job.afterId, { send: !job.test });
  if (job.type === "followup") return processFollowup(job.id);
  if (job.type === "cron") return runCron();
}

// ---------------------------------------------------------------------------
// Message reçu : transcription éventuelle, enregistrement, réponse
// ---------------------------------------------------------------------------
export async function processIncoming(it) {
  await getContact(it.phone, it.name);
  let text = it.text;
  let voice = false;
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
  const msg = await addMessage(it.phone, { externalId: it.id || null, role: "user", source: "client", text, voice });
  if (!msg) return; // doublon
  const c = await findContact(it.phone);
  if (!db().settings.botEnabled || !c.botActive) return;
  await processReply(it.phone, msg.id);
}

function wantsVoice(contact) {
  const mode = db().settings.features.voiceReplies;
  return mode === "always" || (mode === "mirror" && contact.lastInboundVoice);
}

/** Envoie un texte (ou un vocal si demandé) et l'enregistre. */
export async function deliver(phone, text, source) {
  const contact = await findContact(phone);
  if (wantsVoice(contact)) {
    try {
      await sendAudio(phone, await synthesize(text));
      await addMessage(phone, { role: "assistant", source, text, voice: true });
      return;
    } catch (e) {
      console.error("[vocal sortant]", e.message || e);
      await updateContact(phone, { lastError: String(e.message || e) }); // on envoie le texte à la place
    }
  }
  await sendText(phone, text);
  await addMessage(phone, { role: "assistant", source, text });
}

/**
 * Répond au client. On attend quelques secondes pour regrouper les messages envoyés à la suite :
 * si un message plus récent arrive entre-temps, c'est sa propre tâche qui répondra.
 */
export async function processReply(phone, afterId, { send = true } = {}) {
  if (send) await sleep(REPLY_DELAY_MS);
  const last = (await recentMessages(phone, 1))[0];
  if (!last || last.role !== "user") return { text: "" }; // déjà répondu
  if (afterId && last.id !== afterId) return { text: "" }; // un message plus récent est arrivé
  if (!(await lockContact(phone))) return { text: "" }; // une réponse est déjà en cours
  try {
    const r = await generateReply(phone);
    if (r.text) {
      if (send) await deliver(phone, r.text, "bot");
      else await addMessage(phone, { role: "assistant", source: "bot", text: r.text });
    }
    await updateContact(phone, { lastError: "" });
    return r;
  } catch (e) {
    console.error(`[agent] ${phone} :`, e.message || e);
    await updateContact(phone, { lastError: String(e.message || e) });
    return { text: "", error: String(e.message || e) };
  } finally {
    await unlockContact(phone);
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
  if ((await sentFollowupCount(fu.phone)) >= (Number(f.maxPerClient) || 3)) return updateFollowup(id, { status: "annulée", error: "nombre maximum de relances atteint" });
  if (!(await lockContact(fu.phone))) return updateFollowup(id, { status: "prévue" }); // réessayé au prochain passage
  try {
    const r = await generateReply(fu.phone, { followup: fu });
    if (!r.text) throw new Error("réponse vide de l'IA");
    await deliver(fu.phone, r.text, "relance");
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
