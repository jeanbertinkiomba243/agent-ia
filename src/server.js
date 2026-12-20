// Serveur local pour tester sur votre ordinateur : npm start
// (en production sur Netlify, ce fichier n'est pas utilisé : voir netlify/functions/)
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

process.env.JOBS_INLINE = "1"; // les travaux de fond tournent dans ce processus
const { app } = await import("./app.js");
const { runJob } = await import("./jobs.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
app.use(express.static(path.join(here, "..", "web")));

setInterval(() => runJob({ type: "cron" }).catch((e) => console.error("[relances]", e.message || e)), 60 * 1000).unref();

app.listen(PORT, () => {
  console.log(`Agent IA WhatsApp démarré : http://localhost:${PORT}`);
  if (!process.env.ADMIN_PASSWORD) console.warn("⚠️  Définissez ADMIN_PASSWORD (mot de passe administrateur) dans le fichier .env.");
  if (!process.env.DATABASE_URL) console.warn("⚠️  Définissez DATABASE_URL (base Supabase) dans le fichier .env.");
});
