// Outils partagés par les fournisseurs WhatsApp « par QR code » (Whapi, Evolution...).

/** Numéro "propre" : chiffres uniquement (retire +, espaces, @c.us, @s.whatsapp.net...). */
export function normalizePhone(v) {
  return String(v ?? "").split("@")[0].replace(/[^\d]/g, "");
}

/** Appel JSON avec message d'erreur clair (nom du fournisseur + réponse). */
export async function callJson(label, url, { method = "POST", headers = {}, body, timeout = 30000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${label} refusé : ${res.status} ${text.slice(0, 300)}`);
  try { return text ? JSON.parse(text) : {}; } catch { return { raw: text }; }
}

/** Adresse de base sans "/" final. */
export const trimUrl = (u) => String(u || "").trim().replace(/\/+$/, "");
