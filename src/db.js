// Base de données PostgreSQL (Supabase). Le schéma est dans supabase/schema.sql.
// - Réglages, produits, sites web, documents : table "kv" (relue au début de chaque requête)
// - Clients, messages, commandes, relances, connaissances : vraies tables
import postgres from "postgres";

const DATABASE_URL = process.env.DATABASE_URL || "";
export const sql = postgres(DATABASE_URL, {
  prepare: false, // compatible avec le "pooler" de Supabase (mode transaction)
  max: Number(process.env.DB_POOL || 3),
  idle_timeout: 20,
  connect_timeout: 10,
  onnotice: () => {},
  types: { bigint: postgres.BigInt },
  transform: { value: { from: (v) => (typeof v === "bigint" ? Number(v) : v) } },
});

export const STAGES = ["nouveau", "intéressé", "négociation", "promesse", "client", "perdu"];

export const DEFAULT_INSTRUCTIONS = `Tu es l'assistant commercial de la boutique sur WhatsApp.
- Adopte un ton chaleureux et professionnel.
- Fais des réponses courtes, adaptées à WhatsApp (pas de longs paragraphes).
- Présente uniquement nos produits, avec leurs vrais prix. N'invente jamais un produit, un prix ou une promotion.
- Pose des questions pour comprendre le besoin du client, puis propose le produit qui convient.
- Quand le client veut acheter, demande son nom, l'adresse de livraison et la quantité, puis enregistre la commande.
- Si le client promet de revenir, de payer ou de passer commande plus tard, programme une relance.
- Si tu ne sais pas répondre, dis que tu transmets la question à un conseiller.`;

const defaults = () => ({
  settings: {
    businessName: "Ma boutique",
    instructions: DEFAULT_INSTRUCTIONS,
    botEnabled: true,
    historyLimit: 40,
    timezone: "Africa/Kinshasa",
    publicUrl: "", // adresse publique du serveur (pour envoyer les vocaux), ex. https://agent.maboutique.com
    features: {
      autoLanguage: true,
      defaultLanguage: "français",
      transcription: true,
      transcriptionProvider: "auto", // auto | openai | gemini
      transcriptionModel: "gpt-transcribe",
      voiceReplies: "never", // never | mirror | always
      ttsModel: "gpt-4o-mini-tts",
      ttsVoice: "alloy",
      useCatalog: true,
      useSources: true,
      useDocuments: true,
      useKnowledge: true, // réponses apprises et validées
      learning: true, // l'agent propose de nouvelles connaissances
      customerMemory: true, // fiche client + anciennes conversations
      imageRecognition: true, // analyser les photos envoyées par les clients
      visionProvider: "auto", // auto | claude | openai | gemini
      productMedia: true, // l'agent peut envoyer les photos et vidéos des produits
      splitMessages: true, // réponses découpées en plusieurs petits messages, comme un humain
      typingPause: true, // petite pause entre les messages, le temps « d'écrire »
      fallbackEnabled: true, // si l'IA ne peut pas répondre (pas de clé, panne), envoyer un message d'attente
      fallbackMessage: "Bonjour 👋 Merci pour votre message ! Nous vous répondons très vite.",
    },
    takeover: {
      enabled: true, // l'agent se met en pause quand vous écrivez au client
      pauseMinutes: 10, // il reprend si vous ne répondez pas au client pendant ce temps
      typingSeconds: 90, // pause courte pendant que vous tapez un message
    },
    followups: {
      enabled: true,
      defaultDelayHours: 48, // relance quand le client n'a pas donné de date précise
      autoSilence: true, // relancer un client qui ne répond plus
      silenceHours: 24,
      maxPerClient: 3,
      sendFrom: 8, // heures d'envoi (fuseau de la boutique)
      sendTo: 20,
    },
    aiProvider: "claude",
    aiFallback: true,
    ai: {
      claude: { apiKey: "", model: "claude-opus-5-5", effort: "low" },
      openai: { apiKey: "", model: "gpt-6-luna" },
      gemini: { apiKey: "", model: "gemini-flash-latest" },
    },
    provider: "whatixo", // whapi | evolution | whatixo | meta
    whapi: { token: "", apiUrl: "https://gate.whapi.cloud", webhookSecret: "" },
    evolution: { apiUrl: "", apiKey: "", instance: "", webhookSecret: "" },
    whatixo: {
      apiKey: "",
      deviceId: "",
      sendUrl: "https://api.whatixo.com/api/whatsapp/messages/send",
      authHeader: "x-api-key",
      authPrefix: "",
      bodyTemplate: '{"deviceId": "{{deviceId}}", "to": "{{to}}", "text": "{{message}}"}',
      audioSendUrl: "https://api.whatixo.com/api/whatsapp/messages/send",
      audioBodyTemplate: '{"deviceId": "{{deviceId}}", "to": "{{to}}", "type": "ptt", "mediaUrl": "{{audioUrl}}"}',
      webhookSecret: "",
      fromPath: "",
      textPath: "",
      namePath: "",
      idPath: "",
      audioUrlPath: "",
      imageUrlPath: "",
      mediaSendUrl: "", // vide = même adresse que les messages texte
      mediaBodyTemplate: '{"deviceId": "{{deviceId}}", "to": "{{to}}", "type": "{{type}}", "mediaUrl": "{{mediaUrl}}", "text": "{{caption}}"}',
    },
    meta: { accessToken: "", phoneNumberId: "", verifyToken: "", appSecret: "", graphVersion: "v23.0" },
  },
  products: [],
  sources: [],
  documents: [],
  lastWebhook: null,
  lidMap: {}, // clients au numéro masqué par WhatsApp : chiffres → identifiant …@lid
  passkeys: [], // empreintes / Face ID enregistrés pour la connexion
  sessionSecret: "",
});

let data = null;

function deepMerge(base, extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return extra ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = base && typeof base[k] === "object" && base[k] !== null && !Array.isArray(base[k]) && v && typeof v === "object" && !Array.isArray(v)
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

const KV_KEYS = ["settings", "products", "sources", "documents", "lastWebhook", "lidMap", "passkeys", "sessionSecret"];

/** Relit la configuration depuis la base (à appeler au début de chaque requête / tâche). */
let migrated = null;
/** Ajoute les colonnes des nouvelles versions (sans rien effacer). */
function migrate() {
  migrated ??= (async () => {
    await sql`alter table contacts add column if not exists human_until bigint not null default 0`;
    await sql`alter table contacts add column if not exists last_admin_at bigint not null default 0`;
    await sql`alter table messages add column if not exists media_id text not null default ''`;
    await sql`alter table messages add column if not exists reply_to bigint not null default 0`;
  })().catch((e) => { migrated = null; throw e; });
  return migrated;
}

export async function load() {
  if (!DATABASE_URL) {
    throw new Error("La variable DATABASE_URL est absente. Sur Netlify : Site configuration › Environment variables, vérifiez son nom exact (DATABASE_URL), puis Deploys › Trigger deploy.");
  }
  await migrate();
  const fresh = defaults();
  const rows = await sql`select key, value from kv`;
  for (const row of rows) {
    if (!KV_KEYS.includes(row.key)) continue;
    fresh[row.key] = row.key === "settings" ? deepMerge(fresh.settings, row.value) : row.value;
  }
  data = fresh;
  return data;
}

/** Configuration chargée par load() (synchrone). */
export function db() {
  if (!data) throw new Error("Configuration non chargée : appelez load() d'abord");
  return data;
}

/** Enregistre une ou plusieurs parties de la configuration. */
export async function save(...keys) {
  const list = keys.length ? keys : KV_KEYS;
  for (const k of list) {
    const value = data[k] ?? null;
    await sql`insert into kv (key, value) values (${k}, ${sql.json(value)}) on conflict (key) do update set value = excluded.value`;
  }
}

export async function updateSettings(patch) {
  data.settings = deepMerge(data.settings, patch);
  await save("settings");
  return data.settings;
}

export function cryptoId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------
const CONTACT_COLS = {
  name: "name", stage: "stage", summary: "summary", botActive: "bot_active", unread: "unread", needsHuman: "needs_human",
  lastError: "last_error", lastInboundVoice: "last_inbound_voice", lastProvider: "last_provider",
  lastClientAt: "last_client_at", lastReplyAt: "last_reply_at", updatedAt: "updated_at",
  humanUntil: "human_until", lastAdminAt: "last_admin_at",
};

function rowToContact(r) {
  if (!r) return null;
  return {
    phone: r.phone, name: r.name, stage: r.stage, summary: r.summary, botActive: r.bot_active, unread: r.unread,
    needsHuman: r.needs_human, lastError: r.last_error, lastInboundVoice: r.last_inbound_voice, lastProvider: r.last_provider,
    lastClientAt: r.last_client_at, lastReplyAt: r.last_reply_at, createdAt: r.created_at, updatedAt: r.updated_at,
    humanUntil: r.human_until || 0, lastAdminAt: r.last_admin_at || 0,
  };
}

export async function getContact(phone, name = "") {
  const now = Date.now();
  const [r] = await sql`
    insert into contacts (phone, name, created_at, updated_at) values (${phone}, ${name || ""}, ${now}, ${now})
    on conflict (phone) do update set name = case when contacts.name = '' then excluded.name else contacts.name end
    returning *`;
  return rowToContact(r);
}

export async function findContact(phone) {
  const [r] = await sql`select * from contacts where phone = ${phone}`;
  return rowToContact(r);
}

export async function updateContact(phone, patch) {
  const row = {};
  for (const [k, v] of Object.entries(patch)) if (CONTACT_COLS[k] && v !== undefined) row[CONTACT_COLS[k]] = v ?? "";
  if (!Object.keys(row).length) return findContact(phone);
  const [r] = await sql`update contacts set ${sql(row)} where phone = ${phone} returning *`;
  return rowToContact(r);
}

/** Réserve la conversation pour une réponse (évite deux réponses simultanées). */
export async function lockContact(phone, ms = 90000) {
  const now = Date.now();
  const r = await sql`update contacts set lock_until = ${now + ms} where phone = ${phone} and lock_until < ${now} returning phone`;
  return r.length > 0;
}
export async function unlockContact(phone) {
  await sql`update contacts set lock_until = 0 where phone = ${phone}`;
}

export async function deleteContact(phone) {
  await sql`delete from orders where phone = ${phone}`;
  await sql`delete from contacts where phone = ${phone}`;
}

export async function listContacts() {
  const rows = await sql`
    select c.*,
      (select text from messages m where m.phone = c.phone order by ts desc, id desc limit 1) as last_text,
      (select count(*)::int from orders o where o.phone = c.phone) as order_count
    from contacts c where c.phone not like 'test%' order by c.updated_at desc limit 500`;
  return rows.map((r) => ({ ...rowToContact(r), last: (r.last_text || "").slice(0, 120), orderCount: r.order_count }));
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
export async function messageExists(externalId) {
  if (!externalId) return false;
  const r = await sql`select 1 from messages where external_id = ${externalId}`;
  return r.length > 0;
}

export async function addMessage(phone, msg) {
  const ts = Date.now();
  await getContact(phone);
  const [row] = await sql`
    insert into messages (phone, role, source, text, voice, external_id, media_id, reply_to, ts)
    values (${phone}, ${msg.role}, ${msg.source}, ${msg.text}, ${!!msg.voice}, ${msg.externalId || null}, ${msg.mediaId || ""}, ${msg.replyTo || 0}, ${ts})
    on conflict do nothing returning id`;
  if (!row) return null; // doublon
  if (msg.role === "user") {
    await sql`update contacts set unread = unread + 1, last_client_at = ${ts}, updated_at = ${ts} where phone = ${phone}`;
    // Le client a répondu : relances envoyées "répondues", relances "silence" en attente annulées.
    await sql`update followups set answered = true where phone = ${phone} and status = 'envoyée' and answered = false`;
    await sql`update followups set status = 'annulée', error = 'le client a répondu' where phone = ${phone} and status = 'prévue' and kind = 'silence'`;
  } else {
    await sql`update contacts set last_reply_at = ${ts}, updated_at = ${ts} where phone = ${phone}`;
  }
  return { id: row.id, phone, ...msg, ts };
}

const rowToMessage = (r) => ({ id: r.id, role: r.role, source: r.source, text: r.text, voice: r.voice, mediaId: r.media_id || "", ts: r.ts });

export async function lastUserMessage(phone) {
  const [r] = await sql`select * from messages where phone = ${phone} and role = 'user' order by ts desc, id desc limit 1`;
  return r ? rowToMessage(r) : null;
}
/** Le message du client a-t-il déjà reçu une réponse (de l'agent pour ce message ou un plus récent, ou de vous) ? */
export async function isAnswered(phone, userMsgId) {
  const r = await sql`select 1 from messages where phone = ${phone} and role = 'assistant'
    and (reply_to >= ${userMsgId} or (source = 'admin' and id > ${userMsgId})) limit 1`;
  return r.length > 0;
}

/** Un message identique a-t-il été envoyé à ce client récemment (par l'agent ou depuis l'admin) ? */
export async function recentlySent(phone, text, ms = 10 * 60 * 1000) {
  const r = await sql`select 1 from messages where phone = ${phone} and role = 'assistant' and ts > ${Date.now() - ms} and trim(text) = ${String(text).trim()} limit 1`;
  return r.length > 0;
}

// ---------------------------------------------------------------------------
// Reprise en main par l'administrateur
// ---------------------------------------------------------------------------
/** Met l'agent en pause pour ce client jusqu'à `until` (sans jamais raccourcir une pause plus longue). */
export async function holdForHuman(phone, until, { sent = false } = {}) {
  const now = Date.now();
  if (sent) await sql`update contacts set human_until = greatest(human_until, ${until}), last_admin_at = ${now} where phone = ${phone}`;
  else await sql`update contacts set human_until = greatest(human_until, ${until}) where phone = ${phone}`;
}
export async function releaseHuman(phone) {
  await sql`update contacts set human_until = 0 where phone = ${phone}`;
}
/**
 * Clients dont la pause est terminée et dont le dernier message vient du client (vous n'avez pas répondu).
 * La pause est remise à zéro au passage, pour ne déclencher la réponse qu'une fois.
 */
export async function claimExpiredHolds(now = Date.now()) {
  const rows = await sql`
    update contacts c set human_until = 0
    where c.human_until > 0 and c.human_until <= ${now} and c.bot_active
      and (select role from messages m where m.phone = c.phone order by ts desc, id desc limit 1) = 'user'
    returning c.phone,
      (select id from messages m where m.phone = c.phone order by ts desc, id desc limit 1) as last_id`;
  // Les autres pauses terminées (vous avez répondu) sont simplement effacées.
  await sql`update contacts set human_until = 0 where human_until > 0 and human_until <= ${now}`;
  return rows.map((r) => ({ phone: r.phone, lastId: r.last_id }));
}

export async function recentMessages(phone, limit = 40) {
  const rows = await sql`select * from (select * from messages where phone = ${phone} order by ts desc, id desc limit ${limit}) t order by ts, id`;
  return rows.map(rowToMessage);
}

export async function countMessages(phone) {
  const [r] = await sql`select count(*)::int as n from messages where phone = ${phone}`;
  return r.n;
}

export async function searchMessages(phone, query, limit = 15) {
  const words = String(query).toLowerCase().split(/\s+/).filter((w) => w.length > 2).slice(0, 5);
  if (!words.length) return [];
  const patterns = words.map((w) => `%${w.replace(/[%_\\]/g, "")}%`);
  const rows = await sql`select * from messages where phone = ${phone} and text ilike any(${patterns}) order by ts desc limit ${limit}`;
  return rows.map(rowToMessage);
}

// ---------------------------------------------------------------------------
// Commandes
// ---------------------------------------------------------------------------
const rowToOrder = (r) => ({
  id: r.id, phone: r.phone, customerName: r.customer_name, address: r.address, items: r.items, total: r.total,
  currency: r.currency, notes: r.notes, status: r.status, createdAt: r.created_at,
});

export async function addOrder(o) {
  const order = { id: cryptoId(), status: "nouvelle", createdAt: Date.now(), ...o };
  await sql`insert into orders (id, phone, customer_name, address, items, total, currency, notes, status, created_at)
    values (${order.id}, ${order.phone}, ${order.customerName}, ${order.address}, ${sql.json(order.items)}, ${order.total}, ${order.currency}, ${order.notes}, ${order.status}, ${order.createdAt})`;
  return order;
}
export async function listOrders(phone) {
  const rows = phone ? await sql`select * from orders where phone = ${phone} order by created_at desc` : await sql`select * from orders order by created_at desc limit 500`;
  return rows.map(rowToOrder);
}
export async function setOrderStatus(id, status) {
  const [r] = await sql`update orders set status = ${status} where id = ${id} returning *`;
  return r ? rowToOrder(r) : null;
}

// ---------------------------------------------------------------------------
// Relances
// ---------------------------------------------------------------------------
const rowToFollowup = (r) => ({
  id: r.id, phone: r.phone, dueAt: r.due_at, reason: r.reason, kind: r.kind, status: r.status, createdAt: r.created_at,
  sentAt: r.sent_at, answered: r.answered, message: r.message, error: r.error, contactName: r.contact_name ?? undefined,
});

export async function addFollowup({ phone, dueAt, reason, kind }) {
  // Une seule relance prévue à la fois par client : la nouvelle remplace l'ancienne.
  await sql`update followups set status = 'annulée', error = 'remplacée par une nouvelle relance' where phone = ${phone} and status = 'prévue'`;
  const [r] = await sql`insert into followups (phone, due_at, reason, kind, created_at) values (${phone}, ${dueAt}, ${reason}, ${kind}, ${Date.now()}) returning *`;
  return rowToFollowup(r);
}
export async function listFollowups({ phone, status } = {}) {
  const rows = await sql`
    select f.*, c.name as contact_name from followups f left join contacts c using (phone)
    where (${phone || null}::text is null or f.phone = ${phone || null})
      and (${status || null}::text is null or f.status = ${status || null})
    order by case f.status when 'prévue' then 0 else 1 end, f.due_at desc limit 300`;
  return rows.map(rowToFollowup);
}
export async function dueFollowups(now = Date.now()) {
  return (await sql`select * from followups where status = 'prévue' and due_at <= ${now} order by due_at limit 20`).map(rowToFollowup);
}
/** Passe une relance "prévue" en "envoi" ; renvoie null si une autre tâche l'a déjà prise. */
export async function claimFollowup(id) {
  const [r] = await sql`update followups set status = 'envoi' where id = ${id} and status = 'prévue' returning *`;
  return r ? rowToFollowup(r) : null;
}
export async function getFollowup(id) {
  const [r] = await sql`select * from followups where id = ${id}`;
  return r ? rowToFollowup(r) : null;
}
export async function updateFollowup(id, patch) {
  const cols = { status: "status", sentAt: "sent_at", message: "message", error: "error", dueAt: "due_at" };
  const row = {};
  for (const [k, v] of Object.entries(patch)) if (cols[k] && v !== undefined) row[cols[k]] = v;
  if (Object.keys(row).length) await sql`update followups set ${sql(row)} where id = ${id}`;
}
export async function sentFollowupCount(phone) {
  const [r] = await sql`select count(*)::int as n from followups where phone = ${phone} and status = 'envoyée' and answered = false`;
  return r.n;
}
export async function cancelPendingFollowups(phone, why) {
  await sql`update followups set status = 'annulée', error = ${why} where phone = ${phone} and status = 'prévue'`;
}
/** Clients silencieux : le dernier message vient de nous et le client n'a pas répondu depuis "hours". */
export async function silentContacts(hours) {
  const limit = Date.now() - hours * 3600 * 1000;
  const rows = await sql`
    select phone from contacts c
    where phone not like 'test%' and bot_active and stage not in ('client', 'perdu')
      and last_reply_at > last_client_at and last_reply_at < ${limit} and last_client_at > 0
      and not exists (select 1 from followups f where f.phone = c.phone
        and (f.status in ('prévue', 'envoi') or (f.status in ('envoyée', 'échec') and f.created_at > c.last_client_at)))`;
  return rows.map((r) => r.phone);
}

// ---------------------------------------------------------------------------
// Connaissances apprises
// ---------------------------------------------------------------------------
const rowToKnowledge = (r) => ({ id: r.id, question: r.question, answer: r.answer, status: r.status, origin: r.origin, count: r.count, phone: r.phone, createdAt: r.created_at, updatedAt: r.updated_at });

export async function addKnowledge({ question, answer, origin, phone = "", status = "proposée" }) {
  const q = String(question).trim();
  const now = Date.now();
  const [existing] = await sql`select * from knowledge where lower(question) = lower(${q})`;
  if (existing) {
    const keepAnswer = existing.status === "validée" || !answer;
    const [r] = await sql`update knowledge set count = count + 1, updated_at = ${now}, answer = ${keepAnswer ? existing.answer : String(answer).trim()} where id = ${existing.id} returning *`;
    return rowToKnowledge(r);
  }
  const [r] = await sql`insert into knowledge (question, answer, status, origin, phone, created_at, updated_at)
    values (${q}, ${String(answer).trim()}, ${status}, ${origin}, ${phone}, ${now}, ${now}) returning *`;
  return rowToKnowledge(r);
}
export async function listKnowledge(status) {
  const rows = status
    ? await sql`select * from knowledge where status = ${status} order by count desc, updated_at desc`
    : await sql`select * from knowledge order by case status when 'proposée' then 0 else 1 end, count desc, updated_at desc`;
  return rows.map(rowToKnowledge);
}
export async function updateKnowledge(id, patch) {
  const [k] = await sql`select * from knowledge where id = ${id}`;
  if (!k) return null;
  const [r] = await sql`update knowledge set question = ${patch.question ?? k.question}, answer = ${patch.answer ?? k.answer},
    status = ${patch.status ?? k.status}, updated_at = ${Date.now()} where id = ${id} returning *`;
  return rowToKnowledge(r);
}
export async function deleteKnowledge(id) {
  await sql`delete from knowledge where id = ${id}`;
}

// ---------------------------------------------------------------------------
// Vocaux générés
// ---------------------------------------------------------------------------
export async function saveMedia(id, mime, buffer) {
  await sql`insert into media (id, mime, data, created_at) values (${id}, ${mime}, ${buffer}, ${Date.now()})`;
  // Vocaux générés : 7 jours. Photos des clients : 60 jours.
  const day = 24 * 3600 * 1000;
  // Les fichiers des produits (identifiant « p_… ») sont gardés.
  await sql`delete from media where id not like 'p\\_%' and ((mime like 'audio/%' and created_at < ${Date.now() - 7 * day}) or created_at < ${Date.now() - 60 * day})`;
}
export async function deleteMedia(id) {
  await sql`delete from media where id = ${id}`;
}
export async function getMedia(id) {
  const [r] = await sql`select mime, data from media where id = ${id}`;
  return r || null;
}

// ---------------------------------------------------------------------------
// État de connexion (codes, défis) et limitation des tentatives
// ---------------------------------------------------------------------------
export async function setAuthState(key, value, ttlMs) {
  await sql`insert into auth_state (key, value, expires_at) values (${key}, ${sql.json(value)}, ${Date.now() + ttlMs})
    on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`;
}
export async function getAuthState(key) {
  const [r] = await sql`select value, expires_at from auth_state where key = ${key}`;
  return r && r.expires_at > Date.now() ? r.value : null;
}
export async function deleteAuthState(key) {
  await sql`delete from auth_state where key = ${key}`;
}
/** Renvoie true si la limite est dépassée (max tentatives sur la fenêtre). */
export async function tooManyAttempts(key, max, windowMs) {
  const now = Date.now();
  await sql`delete from auth_attempts where at < ${now - 24 * 3600 * 1000}`;
  await sql`insert into auth_attempts (key, at) values (${key}, ${now})`;
  const [r] = await sql`select count(*)::int as n from auth_attempts where key = ${key} and at > ${now - windowMs}`;
  return r.n > max;
}

// ---------------------------------------------------------------------------
// Statistiques de conversion
// ---------------------------------------------------------------------------
export async function stats() {
  const [c] = await sql`select count(*)::int as n from contacts where phone not like 'test%'`;
  const [b] = await sql`select count(distinct phone)::int as n from orders where status <> 'annulée' and phone not like 'test%'`;
  const byStage = Object.fromEntries(STAGES.map((s) => [s, 0]));
  for (const r of await sql`select stage, count(*)::int as n from contacts where phone not like 'test%' group by stage`) byStage[r.stage] = r.n;
  const revenue = await sql`select currency, sum(total) as total, count(*)::int as n from orders where status <> 'annulée' and phone not like 'test%' group by currency`;
  const [f] = await sql`select count(*) filter (where status = 'envoyée')::int as sent, count(*) filter (where status = 'envoyée' and answered)::int as answered,
    count(*) filter (where status = 'prévue')::int as pending from followups where phone not like 'test%'`;
  const [w] = await sql`select count(distinct phone)::int as n from messages where role = 'user' and ts > ${Date.now() - 7 * 24 * 3600 * 1000} and phone not like 'test%'`;
  const [k] = await sql`select count(*)::int as n from knowledge where status = 'proposée'`;
  return {
    contacts: c.n, buyers: b.n, conversionRate: c.n ? Math.round((b.n / c.n) * 1000) / 10 : 0, byStage,
    revenue: revenue.map((r) => ({ currency: r.currency, total: r.total, orders: r.n })),
    followups: f, activeThisWeek: w.n, knowledgeToReview: k.n,
  };
}
