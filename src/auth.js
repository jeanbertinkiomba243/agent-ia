// Connexion à l'administration : uniquement l'adresse Gmail de l'administrateur.
//  1. "Se connecter avec Google" (compte Google = ADMIN_EMAIL)
//  2. Mot de passe administrateur (variable ADMIN_PASSWORD)
//  3. Empreinte digitale / Face ID (passkey WebAuthn) une fois connecté
import crypto from "node:crypto";
import {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { db, save, setAuthState, getAuthState, deleteAuthState, tooManyAttempts } from "./db.js";

const SESSION_DAYS = 30;
export const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";

/** Crée la clé de signature des sessions si besoin (à appeler après load()). */
export async function ensureSessionSecret() {
  const d = db();
  if (!process.env.SESSION_SECRET && !d.sessionSecret) {
    d.sessionSecret = crypto.randomBytes(32).toString("hex");
    await save("sessionSecret");
  }
}
const secret = () => process.env.SESSION_SECRET || db().sessionSecret;

const sign = (payload) => crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function issueToken() {
  const exp = String(Date.now() + SESSION_DAYS * 24 * 3600 * 1000);
  return `${exp}.${sign(exp)}`;
}

export function requireAdmin(req, res, next) {
  const token = (req.get("authorization") || "").replace(/^Bearer /, "");
  const [exp, sig] = token.split(".");
  if (exp && sig && Number(exp) > Date.now() && safeEqual(sig, sign(exp))) return next();
  res.status(401).json({ error: "Non connecté" });
}

/** Adresse du site d'administration (pour la biométrie) : ADMIN_APP_URL ou l'origine de la requête. */
function appOrigin(req) {
  const configured = (process.env.ADMIN_APP_URL || "").replace(/\/+$/, "");
  return configured || req.get("origin") || `${req.protocol}://${req.get("host")}`;
}

const tooMany = tooManyAttempts;

export function authRoutes(app) {
  app.get("/auth/config", (req, res) => {
    res.json({
      googleClientId: GOOGLE_CLIENT_ID,
      password: Boolean(ADMIN_PASSWORD),
      passkeys: db().passkeys.length,
      configured: Boolean(ADMIN_PASSWORD || (ADMIN_EMAIL && GOOGLE_CLIENT_ID)),
    });
  });

  // 1. Google
  app.post("/auth/google", async (req, res) => {
    if (!ADMIN_EMAIL || !GOOGLE_CLIENT_ID) return res.status(500).json({ error: "Connexion Google non configurée sur le serveur (ADMIN_EMAIL, GOOGLE_CLIENT_ID)." });
    if (await tooMany("google:" + req.ip, 20, 15 * 60 * 1000)) return res.status(429).json({ error: "Trop de tentatives, réessayez plus tard." });
    try {
      const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(String(req.body?.credential || "")));
      const info = await r.json();
      if (!r.ok || info.aud !== GOOGLE_CLIENT_ID) throw new Error("Jeton Google invalide");
      if (String(info.email_verified) !== "true" || String(info.email).toLowerCase() !== ADMIN_EMAIL) {
        return res.status(403).json({ error: "Ce compte Google n'est pas autorisé." });
      }
      res.json({ token: issueToken() });
    } catch (e) {
      res.status(401).json({ error: e.message || "Connexion Google refusée" });
    }
  });

  // 2. Mot de passe
  app.post("/auth/password", async (req, res) => {
    if (!ADMIN_PASSWORD) return res.status(500).json({ error: "ADMIN_PASSWORD n'est pas défini sur Netlify. Ajoutez-le puis redéployez." });
    if (await tooMany("password", 5, 15 * 60 * 1000)) return res.status(429).json({ error: "Trop d'essais, réessayez dans 15 minutes." });
    const h = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");
    if (!safeEqual(h(req.body?.password || ""), h(ADMIN_PASSWORD))) return res.status(401).json({ error: "Mot de passe incorrect" });
    res.json({ token: issueToken() });
  });

  // 3. Biométrie (passkey)
  app.post("/auth/passkey/register/options", requireAdmin, async (req, res) => {
    const rpID = new URL(appOrigin(req)).hostname;
    const options = await generateRegistrationOptions({
      rpName: "Agent IA WhatsApp",
      rpID,
      userName: ADMIN_EMAIL || "admin",
      userDisplayName: "Administrateur",
      attestationType: "none",
      excludeCredentials: db().passkeys.map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required", authenticatorAttachment: "platform" },
    });
    await setAuthState("reg_challenge", options.challenge, 5 * 60 * 1000);
    res.json(options);
  });
  app.post("/auth/passkey/register/verify", requireAdmin, async (req, res) => {
    try {
      const challenge = await getAuthState("reg_challenge");
      if (!challenge) throw new Error("Délai dépassé, recommencez.");
      const origin = appOrigin(req);
      const v = await verifyRegistrationResponse({
        response: req.body?.response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: new URL(origin).hostname,
        requireUserVerification: true,
      });
      await deleteAuthState("reg_challenge");
      if (!v.verified) throw new Error("Empreinte non vérifiée");
      const c = v.registrationInfo.credential;
      db().passkeys.push({
        id: c.id, publicKey: isoBase64URL.fromBuffer(c.publicKey), counter: c.counter, transports: c.transports || [],
        name: String(req.body?.name || "Mon téléphone").slice(0, 60), createdAt: Date.now(),
      });
      await save("passkeys");
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: e.message || String(e) });
    }
  });
  app.post("/auth/passkey/login/options", async (req, res) => {
    if (!db().passkeys.length) return res.status(400).json({ error: "Aucune empreinte enregistrée. Connectez-vous d'abord avec le mot de passe." });
    if (await tooMany("pk:" + req.ip, 30, 15 * 60 * 1000)) return res.status(429).json({ error: "Trop de tentatives." });
    const options = await generateAuthenticationOptions({
      rpID: new URL(appOrigin(req)).hostname,
      allowCredentials: db().passkeys.map((p) => ({ id: p.id, transports: p.transports })),
      userVerification: "required",
    });
    await setAuthState("auth_challenge", options.challenge, 5 * 60 * 1000);
    res.json(options);
  });
  app.post("/auth/passkey/login/verify", async (req, res) => {
    try {
      const challenge = await getAuthState("auth_challenge");
      if (!challenge) throw new Error("Délai dépassé, recommencez.");
      const response = req.body?.response;
      const pk = db().passkeys.find((p) => p.id === response?.id);
      if (!pk) throw new Error("Empreinte inconnue");
      const origin = appOrigin(req);
      const v = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: new URL(origin).hostname,
        credential: { id: pk.id, publicKey: isoBase64URL.toBuffer(pk.publicKey), counter: pk.counter, transports: pk.transports },
        requireUserVerification: true,
      });
      await deleteAuthState("auth_challenge");
      if (!v.verified) throw new Error("Empreinte refusée");
      pk.counter = v.authenticationInfo.newCounter;
      pk.lastUsedAt = Date.now();
      await save("passkeys");
      res.json({ token: issueToken() });
    } catch (e) {
      res.status(401).json({ error: e.message || String(e) });
    }
  });
  app.get("/auth/passkeys", requireAdmin, (_req, res) => res.json(db().passkeys.map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt }))));
  app.delete("/auth/passkeys/:id", requireAdmin, async (req, res) => {
    db().passkeys = db().passkeys.filter((p) => p.id !== req.params.id);
    await save("passkeys");
    res.json({ ok: true });
  });
}

