// API, webhooks WhatsApp et connexion : toute l'application Express dans une fonction Netlify.
import serverless from "serverless-http";
import { app } from "../../src/app.js";

const run = serverless(app, { binary: ["audio/*", "application/octet-stream"] });

export default async (req) => {
  const url = new URL(req.url);
  const body = ["GET", "HEAD"].includes(req.method) ? null : Buffer.from(await req.arrayBuffer());
  const headers = Object.fromEntries(req.headers);
  const r = await run({
    httpMethod: req.method,
    path: url.pathname,
    rawQuery: url.search.slice(1),
    queryStringParameters: Object.fromEntries(url.searchParams),
    multiValueQueryStringParameters: Object.fromEntries([...new Set(url.searchParams.keys())].map((k) => [k, url.searchParams.getAll(k)])),
    headers,
    multiValueHeaders: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])),
    body: body ? body.toString("base64") : null,
    isBase64Encoded: Boolean(body),
    requestContext: { identity: { sourceIp: req.headers.get("x-nf-client-connection-ip") || "" } },
  }, {});
  const out = new Headers();
  for (const [k, v] of Object.entries(r.headers || {})) out.set(k, String(v));
  for (const [k, list] of Object.entries(r.multiValueHeaders || {})) for (const v of list) out.append(k, String(v));
  const payload = r.body == null || [204, 304].includes(r.statusCode) ? null : r.isBase64Encoded ? Buffer.from(r.body, "base64") : r.body;
  return new Response(payload, { status: r.statusCode, headers: out });
};

export const config = { path: ["/api/*", "/auth/*", "/webhook/*", "/media/*", "/health"] };
