// Sites web que l'agent peut consulter : l'administrateur ajoute des liens,
// le serveur récupère le texte des pages et l'agent s'en sert pour répondre.
import { db, save, cryptoId } from "./db.js";

const MAX_CHARS = 20000;
const REFRESH_MS = 24 * 3600 * 1000;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", eacute: "é", egrave: "è", ecirc: "ê", agrave: "à", ccedil: "ç", ocirc: "ô", ucirc: "û", icirc: "î", euro: "€" };

export function htmlToText(html) {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim();
  let t = html
    .replace(/<(script|style|noscript|svg|iframe|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text: t };
}

export async function fetchSource(src) {
  try {
    const res = await fetch(src.url, {
      headers: { "User-Agent": "AgentIA-WhatsApp/1.0", Accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get("content-type") || "";
    const body = await res.text();
    const { title, text } = type.includes("html") ? htmlToText(body) : { title: "", text: body };
    src.title = title || src.title || src.url;
    src.text = text.slice(0, MAX_CHARS);
    src.truncated = text.length > MAX_CHARS;
    src.error = "";
  } catch (e) {
    src.error = String(e.message || e);
  }
  src.fetchedAt = Date.now();
  await save("sources");
  return src;
}

export async function addSource(url) {
  const u = new URL(url); // lève une erreur si le lien est invalide
  if (!/^https?:$/.test(u.protocol)) throw new Error("Seuls les liens http(s) sont acceptés");
  const src = { id: cryptoId(), url: u.toString(), title: "", text: "", error: "", fetchedAt: 0 };
  db().sources.push(src);
  return fetchSource(src);
}

export function sourcesForPrompt() {
  const list = (db().sources || []).filter((s) => s.text);
  if (!list.length) return "";
  return list.map((s) => `## ${s.title || s.url}\nLien : ${s.url}\n${s.text}`).join("\n\n");
}

/** Relit les pages lues il y a plus de 24 heures (appelé par la tâche planifiée). */
export async function refreshStaleSources() {
  for (const s of db().sources || []) if (Date.now() - (s.fetchedAt || 0) > REFRESH_MS) await fetchSource(s);
}
