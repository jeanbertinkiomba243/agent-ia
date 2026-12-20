// Reconnaissance d'image : quand un client envoie une photo, une IA la décrit et cherche
// le produit correspondant dans le catalogue. La description est ensuite lue par l'agent,
// quelle que soit l'IA qui répond.
import Anthropic from "@anthropic-ai/sdk";
import { db } from "./db.js";
import { aiConfig, formatPrice, PROVIDERS } from "./agent.js";

const CLAUDE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const MAX_CLAUDE_BYTES = 5 * 1024 * 1024;

function catalogForVision() {
  const { products, settings } = db();
  if (settings.features?.useCatalog === false) return "";
  return products
    .filter((p) => p.available !== false)
    .slice(0, 300)
    .map((p) => `- ${p.name} (${formatPrice(p)})${p.description ? ` : ${String(p.description).slice(0, 160)}` : ""}`)
    .join("\n");
}

function visionPrompt(caption) {
  const catalog = catalogForVision();
  return `Un client de la boutique « ${db().settings.businessName} » a envoyé cette photo sur WhatsApp${caption ? `, avec ce message : « ${caption} »` : ""}.

1. Décris en 2 à 4 phrases ce que montre la photo : type d'objet, marque, modèle, couleur, taille, quantité, état, texte visible.
2. Si c'est une capture d'écran (publicité, page web, reçu de paiement, conversation), recopie les informations utiles : nom du produit, prix, montant, numéro de transaction, date.
3. ${catalog ? `Indique le produit du catalogue ci-dessous qui correspond le mieux, en recopiant son nom exact, et ton degré de certitude (sûr, probable, incertain). Si aucun ne correspond, dis-le clairement et propose le produit le plus proche s'il y en a un.

Catalogue :
${catalog}` : "Aucun catalogue n'est saisi : contente-toi de décrire la photo."}

Réponds en français, de façon factuelle, sans t'adresser au client. N'invente rien que tu ne vois pas.`;
}

let claudeClient = null;
let claudeKey = "";

async function viaClaude(buffer, mime, prompt) {
  if (!CLAUDE_TYPES.includes(mime)) throw new Error(`format d'image ${mime} non pris en charge par Claude`);
  if (buffer.length > MAX_CLAUDE_BYTES) throw new Error("photo trop lourde pour Claude (5 Mo maximum)");
  const cfg = aiConfig("claude");
  if (!claudeClient || claudeKey !== cfg.apiKey) {
    claudeKey = cfg.apiKey;
    claudeClient = new Anthropic({ apiKey: cfg.apiKey });
  }
  const response = await claudeClient.beta.messages.create({
    model: cfg.model || "claude-opus-5-5",
    max_tokens: 4000,
    output_config: { effort: "low" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: mime, data: buffer.toString("base64") } },
        { type: "text", text: prompt },
      ],
    }],
  });
  if (response.stop_reason === "refusal") throw new Error("Claude a refusé d'analyser la photo");
  return response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
}

async function viaOpenAI(buffer, mime, prompt) {
  const cfg = aiConfig("openai");
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: cfg.model,
      messages: [{
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:${mime};base64,${buffer.toString("base64")}` } },
          { type: "text", text: prompt },
        ],
      }],
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status} : ${await res.text()}`);
  const msg = (await res.json()).choices?.[0]?.message;
  if (msg?.refusal) throw new Error("ChatGPT a refusé d'analyser la photo");
  return String(msg?.content || "").trim();
}

async function viaGemini(buffer, mime, prompt) {
  const cfg = aiConfig("gemini");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "x-goog-api-key": cfg.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime, data: buffer.toString("base64") } }, { text: prompt }] }],
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status} : ${await res.text()}`);
  const data = await res.json();
  return (data.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
}

const RUN = { claude: viaClaude, openai: viaOpenAI, gemini: viaGemini };

/** Décrit une photo et la rapproche du catalogue. Essaie l'IA choisie, puis les autres. */
export async function describeImage(buffer, mime, caption = "") {
  const { settings } = db();
  const type = String(mime || "image/jpeg").split(";")[0].trim().toLowerCase();
  const chosen = settings.features?.visionProvider;
  const primary = PROVIDERS.includes(chosen) ? chosen : PROVIDERS.includes(settings.aiProvider) ? settings.aiProvider : "claude";
  const order = [primary, ...PROVIDERS.filter((p) => p !== primary)];
  const prompt = visionPrompt(caption);
  const errors = [];
  for (const p of order) {
    if (!aiConfig(p).apiKey) continue;
    try {
      const text = await RUN[p](buffer, type, prompt);
      if (text) return text;
      errors.push(`${p} : réponse vide`);
    } catch (e) {
      errors.push(`${p} : ${e.message || e}`);
    }
  }
  throw new Error(errors.length ? "Analyse de la photo impossible : " + errors.join(" | ") : "Aucune clé d'IA configurée pour analyser les photos");
}
