// Fonction d'arrière-plan (jusqu'à 15 minutes) : réponse de l'agent, transcription, relances.
// Le suffixe "-background" du nom de fichier active ce mode sur Netlify.
import { internalKey, runJob } from "../../src/jobs.js";

export default async (req) => {
  if (req.headers.get("x-internal-key") !== internalKey()) return new Response("Non autorisé", { status: 401 });
  const job = await req.json();
  try {
    await runJob(job);
  } catch (e) {
    console.error("[travail]", job.type, e);
  }
  return new Response(null, { status: 202 });
};
