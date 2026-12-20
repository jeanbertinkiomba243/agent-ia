// Dates dans le fuseau horaire de la boutique.
function offsetMs(utcMs, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** "2026-12-24 15:00" (heure locale de la boutique) -> horodatage. Renvoie null si invalide. */
export function parseLocal(str, timeZone) {
  const m = String(str || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 10, m[5] ? +m[5] : 0);
  if (isNaN(guess)) return null;
  return guess - offsetMs(guess, timeZone);
}

export function formatLocal(ms, timeZone) {
  return new Intl.DateTimeFormat("fr-FR", { timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
}

export function localHour(ms, timeZone) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(new Date(ms)));
}

/** Décale "ms" pour tomber dans la plage d'envoi [from, to[ (heures locales). */
export function nextSendWindow(ms, timeZone, from = 8, to = 20) {
  let t = ms;
  for (let i = 0; i < 48 && !(localHour(t, timeZone) >= from && localHour(t, timeZone) < to); i++) t += 3600 * 1000;
  return t;
}
