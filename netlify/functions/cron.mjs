// Tâche planifiée toutes les 5 minutes : relances des clients et relecture des sites web.
import { runJob } from "../../src/jobs.js";

export default async () => {
  await runJob({ type: "cron" });
  return new Response("ok");
};

export const config = { schedule: "*/5 * * * *" };
