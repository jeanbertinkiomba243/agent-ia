// Connexion à l'administration : uniquement l'adresse Gmail de l'administrateur.
//  1. "Se connecter avec Google" (compte Google = ADMIN_EMAIL)
//  2. Code de vérification envoyé par e-mail (secours en cas de perte d'accès)
//  3. Empreinte digitale / Face ID (passkey WebAuthn) une fois connecté
import crypto from "node:crypto";
import nodemailer from "nodemailer";
import {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { db, save, setAuthState, getAuthState, deleteAuthState, tooManyAttempts } from "./db.js";

const SESSION_DAYS = 30;
export const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";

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

/** Explique en clair pourquoi l'e-mail n'est pas parti. */
function smtpHint(e) {
  const m = `${e?.code || ""} ${e?.responseCode || ""} ${e?.message || e}`;
  if (/SMTP non configur/i.test(m)) return m.trim();
  if (/535|534|EAUTH|Username and Password not accepted|BadCredentials|Application-specific password required/i.test(m)) {
    return "Gmail refuse la connexion : SMTP_PASS doit être un mot de passe d'application de 16 lettres (sans espaces) créé sur myaccount.google.com/apppasswords avec le même compte que SMTP_USER. Corrigez-le sur Netlify puis redéployez.";
  }
  if (/ETIMEDOUT|ECONNECTION|ECONNREFUSED|ESOCKET|EDNS/i.test(m)) return "Le serveur d'e-mail ne répond pas (SMTP_HOST ou SMTP_PORT). Laissez SMTP_HOST=smtp.gmail.com et SMTP_PORT=465, ou supprimez ces deux variables.";
  return "Impossible d'envoyer l'e-mail : " + String(e?.message || e).slice(0, 200);
}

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
      emailHint: ADMIN_EMAIL ? ADMIN_EMAIL.replace(/^(.).*(@.*)$/, "$1•••$2") : "",
      passkeys: db().passkeys.length,
      configured: Boolean(ADMIN_EMAIL),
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

  // 2. Code par e-mail
  app.post("/auth/email/send", async (req, res) => {
    if (!ADMIN_EMAIL) return res.status(500).json({ error: "ADMIN_EMAIL n'est pas défini sur le serveur." });
    if (String(req.body?.email || "").trim().toLowerCase() !== ADMIN_EMAIL) {
      // Même réponse que pour la bonne adresse : on ne révèle pas l'adresse autorisée.
      return res.json({ ok: true });
    }
    if (await tooMany("send", 5, 15 * 60 * 1000)) return res.status(429).json({ error: "Trop de codes demandés, réessayez dans 15 minutes." });
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    await setAuthState("email_code", { hash: crypto.createHash("sha256").update(code).digest("hex"), tries: 0 }, 10 * 60 * 1000);
    try {
      await sendCode(code);
      res.json({ ok: true });
    } catch (e) {
      console.error("[auth] envoi du code impossible :", e.message || e);
      res.status(502).json({ error: smtpHint(e) });
    }
  });
  app.post("/auth/email/verify", async (req, res) => {
    const pending = await getAuthState("email_code");
    if (!pending) return res.status(401).json({ error: "Code expiré, demandez-en un nouveau." });
    if (await tooMany("verify", 5, 10 * 60 * 1000)) {
      await deleteAuthState("email_code");
      return res.status(429).json({ error: "Trop d'essais, demandez un nouveau code." });
    }
    const hash = crypto.createHash("sha256").update(String(req.body?.code || "").trim()).digest("hex");
    if (!safeEqual(hash, pending.hash)) return res.status(401).json({ error: "Code incorrect" });
    await deleteAuthState("email_code");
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
    if (!db().passkeys.length) return res.status(400).json({ error: "Aucune empreinte enregistrée. Connectez-vous d'abord avec Google ou un code." });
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

async function sendCode(code) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    // Pas encore de messagerie configurée : le code apparaît seulement dans les journaux du serveur.
    console.warn(`[auth] SMTP non configuré. Code de connexion : ${code} (valable 10 minutes)`);
    return;
  }
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: Number(process.env.SMTP_PORT || 465),
    secure: Number(process.env.SMTP_PORT || 465) === 465,
    // Google affiche le mot de passe d'application avec des espaces : on les retire.
    auth: { user: process.env.SMTP_USER.trim(), pass: process.env.SMTP_PASS.replace(/\s+/g, "") },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
  });
  await transport.sendMail({
    from: `"Agent IA WhatsApp" <${process.env.SMTP_USER}>`,
    to: ADMIN_EMAIL,
    subject: `Votre code de connexion : ${code}`,
    text: `Votre code de connexion à l'administration de l'agent IA est : ${code}\n\nIl est valable 10 minutes. Si vous n'avez rien demandé, ignorez cet e-mail.`,
    html: `<p>Votre code de connexion à l'administration de l'agent IA :</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>Il est valable 10 minutes. Si vous n'avez rien demandé, ignorez cet e-mail.</p>`,
  });
}
