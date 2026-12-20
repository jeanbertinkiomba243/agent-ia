// Le "cerveau" de l'agent : appelle l'IA choisie (Claude, ChatGPT ou Gemini) avec les instructions
// de l'administrateur, le catalogue, les sites web à consulter et l'historique de la conversation.
import Anthropic from "@anthropic-ai/sdk";
import { db, save, cryptoId } from "./db.js";
import { sourcesForPrompt } from "./sources.js";
import { documentsForPrompt } from "./documents.js";

export const PROVIDERS = ["claude", "openai", "gemini"];
export const PROVIDER_LABELS = { claude: "Claude (Anthropic)", openai: "ChatGPT (OpenAI)", gemini: "Gemini (Google)" };
const ENV_KEYS = { claude: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY" };

export function aiConfig(provider) {
  const c = db().settings.ai?.[provider] || {};
  return { ...c, apiKey: c.apiKey || process.env[ENV_KEYS[provider]] || "" };
}

// ---------------------------------------------------------------------------
// Outils que l'agent peut utiliser (communs aux trois fournisseurs)
// ---------------------------------------------------------------------------
const TOOLS = [
  {
    name: "enregistrer_commande",
    description:
      "Enregistre une commande confirmée par le client. N'appelle cet outil que lorsque le client a clairement confirmé son achat et a donné son nom, son adresse de livraison et les quantités.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["nom_client", "adresse_livraison", "articles", "remarques"],
      properties: {
        nom_client: { type: "string", description: "Nom du client" },
        adresse_livraison: { type: "string", description: "Adresse ou lieu de livraison" },
        articles: {
          type: "array",
          description: "Produits commandés",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["produit", "quantite"],
            properties: {
              produit: { type: "string", description: "Nom exact du produit du catalogue" },
              quantite: { type: "integer", description: "Quantité commandée" },
            },
          },
        },
        remarques: { type: "string", description: "Précisions utiles (taille, couleur, horaire...), ou chaîne vide" },
      },
    },
  },
  {
    name: "transferer_a_un_conseiller",
    description:
      "Passe la main à un conseiller humain : l'agent arrête de répondre dans cette conversation. À utiliser si le client le demande, s'il est mécontent, ou si la question sort de ce que tu sais.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["raison"],
      properties: { raison: { type: "string", description: "Pourquoi le client doit parler à un humain" } },
    },
  },
];

function runTool(name, input, conv) {
  const d = db();
  if (name === "enregistrer_commande") {
    const lines = (input.articles || []).map((a) => {
      const p = d.products.find((x) => x.name.toLowerCase() === String(a.produit).toLowerCase());
      const unit = p && p.price !== "" && !isNaN(Number(p.price)) ? Number(p.price) : null;
      return { produit: a.produit, quantite: Number(a.quantite) || 1, prixUnitaire: unit, devise: p?.currency || "" };
    });
    const total = lines.length && lines.every((l) => l.prixUnitaire != null) ? lines.reduce((s, l) => s + l.prixUnitaire * l.quantite, 0) : null;
    const order = {
      id: cryptoId(),
      phone: conv.phone,
      customerName: input.nom_client || "",
      address: input.adresse_livraison || "",
      items: lines,
      total,
      currency: lines[0]?.devise || "",
      notes: input.remarques || "",
      status: "nouvelle",
      createdAt: Date.now(),
    };
    d.orders.unshift(order);
    save();
    return { ok: true, numero_commande: order.id, total: total ?? "à confirmer par un conseiller", devise: order.currency };
  }
  if (name === "transferer_a_un_conseiller") {
    conv.botActive = false;
    conv.needsHuman = input.raison || "demande du client";
    save();
    return { ok: true, message: "Un conseiller a été prévenu. Dis au client qu'un conseiller va lui répondre très bientôt." };
  }
  return { ok: false, erreur: `outil inconnu : ${name}` };
}

function safeRun(name, input, conv) {
  try {
    return { result: runTool(name, input || {}, conv), isError: false };
  } catch (e) {
    return { result: { ok: false, erreur: String(e.message || e) }, isError: true };
  }
}

// ---------------------------------------------------------------------------
// Consigne générale
// ---------------------------------------------------------------------------
function formatPrice(p) {
  if (p.price === "" || p.price == null) return "prix sur demande";
  return `${p.price} ${p.currency || ""}`.trim();
}

export function buildSystemPrompt() {
  const { settings, products } = db();
  const f = settings.features || {};
  const catalog = f.useCatalog === false ? [] : products.filter((p) => p.available !== false);
  const lines = catalog.length
    ? catalog.map((p) => `- ${p.name} : ${formatPrice(p)}${p.stock !== "" && p.stock != null ? ` (stock : ${p.stock})` : ""}${p.description ? `\n  ${p.description}` : ""}`).join("\n")
    : "(Aucun produit saisi dans le catalogue.)";
  const web = f.useSources === false ? "" : sourcesForPrompt();
  const docs = f.useDocuments === false ? "" : documentsForPrompt();
  const language = f.autoLanguage !== false
    ? `- Détecte la langue du client (français, anglais, lingala, swahili, espagnol, arabe...) et réponds toujours dans cette même langue. S'il change de langue, change aussi. En cas de doute, réponds en ${f.defaultLanguage || "français"}.`
    : `- Réponds toujours en ${f.defaultLanguage || "français"}, même si le client écrit dans une autre langue.`;
  return `Tu es l'agent commercial de « ${settings.businessName} » et tu discutes avec des clients sur WhatsApp.

# Instructions de l'administrateur
${settings.instructions}

# Catalogue
${lines}
${docs ? `\n# Documents de la boutique (catalogue, tarifs, conditions...)\n${docs}\n` : ""}${web ? `\n# Informations récupérées sur le site web de la boutique\nUtilise ces informations pour répondre (produits, prix, livraison, conditions...). Tu peux donner les liens au client.\n\n${web}\n` : ""}
# Règles fixes
${language}
- Les messages qui commencent par « 🎤 » sont des vocaux du client transcrits automatiquement : la transcription peut contenir de petites erreurs.
- Tu écris des messages WhatsApp : courts, sans titres Markdown ni tableaux. Tu peux utiliser *gras* et des listes simples.
- Ne vends que ce qui figure dans le catalogue, les documents ou sur le site web. Ne promets jamais un prix, un délai ou une remise qui n'y figure pas ou n'est pas dans les instructions.
- Quand une commande est confirmée, appelle l'outil enregistrer_commande puis confirme au client le récapitulatif et le total.`;
}

/** Historique texte : [{ role: "user" | "assistant", content: string }] commençant par le client. */
function history(conv, limit) {
  const out = [];
  for (const m of conv.messages.slice(-limit)) {
    const role = m.role === "user" ? "user" : "assistant";
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += `\n${m.text}`;
    else out.push({ role, content: m.text });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

const MAX_STEPS = 5;
const REFUSAL_TEXT = "Désolé, je ne peux pas vous aider sur ce point. Un conseiller va vous répondre.";

// ---------------------------------------------------------------------------
// Claude (Anthropic)
// ---------------------------------------------------------------------------
let claudeClient = null;
let claudeKey = null;

async function askClaude(cfg, system, hist, conv) {
  if (!claudeClient || claudeKey !== cfg.apiKey) {
    claudeKey = cfg.apiKey;
    claudeClient = new Anthropic({ apiKey: cfg.apiKey });
  }
  const tools = TOOLS.map((t) => ({ name: t.name, description: t.description, strict: true, input_schema: t.parameters }));
  const messages = hist.map((m) => ({ ...m }));
  for (let i = 0; i < MAX_STEPS; i++) {
    const response = await claudeClient.beta.messages.create({
      model: cfg.model || "claude-opus-5-5",
      max_tokens: 16000,
      output_config: { effort: cfg.effort || "low" },
      // Si le modèle refuse une demande, l'API relance automatiquement sur un modèle de secours.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      tools,
      messages,
    });
    if (response.stop_reason === "refusal") return REFUSAL_TEXT;
    if (response.stop_reason !== "tool_use") {
      return response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    }
    messages.push({ role: "assistant", content: response.content });
    messages.push({
      role: "user",
      content: response.content
        .filter((b) => b.type === "tool_use")
        .map((b) => {
          const r = safeRun(b.name, b.input, conv);
          return { type: "tool_result", tool_use_id: b.id, content: JSON.stringify(r.result), is_error: r.isError };
        }),
    });
  }
  return "";
}

// ---------------------------------------------------------------------------
// ChatGPT (OpenAI)
// ---------------------------------------------------------------------------
async function askOpenAI(cfg, system, hist, conv) {
  const tools = TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters, strict: true } }));
  const messages = [{ role: "system", content: system }, ...hist.map((m) => ({ ...m }))];
  for (let i = 0; i < MAX_STEPS; i++) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: cfg.model, messages, tools }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`OpenAI ${res.status} : ${await res.text()}`);
    const data = await res.json();
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error("OpenAI : réponse vide");
    if (msg.refusal) return REFUSAL_TEXT;
    if (!msg.tool_calls?.length) return String(msg.content || "").trim();
    messages.push(msg);
    for (const call of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(call.function.arguments || "{}"); } catch { /* arguments invalides */ }
      const r = safeRun(call.function.name, args, conv);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(r.result) });
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Gemini (Google)
// ---------------------------------------------------------------------------
function toGeminiSchema(s) {
  if (Array.isArray(s)) return s.map(toGeminiSchema);
  if (!s || typeof s !== "object") return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) if (k !== "additionalProperties") out[k] = toGeminiSchema(v);
  return out;
}

async function askGemini(cfg, system, hist, conv) {
  const tools = [{ functionDeclarations: TOOLS.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.parameters) })) }];
  const contents = hist.map((m) => ({ role: m.role === "user" ? "user" : "model", parts: [{ text: m.content }] }));
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
  for (let i = 0; i < MAX_STEPS; i++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "x-goog-api-key": cfg.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, tools }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`Gemini ${res.status} : ${await res.text()}`);
    const data = await res.json();
    const cand = data.candidates?.[0];
    if (!cand?.content?.parts) {
      if (data.promptFeedback?.blockReason || cand?.finishReason === "SAFETY") return REFUSAL_TEXT;
      throw new Error("Gemini : réponse vide");
    }
    const calls = cand.content.parts.filter((p) => p.functionCall);
    if (!calls.length) return cand.content.parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
    contents.push(cand.content); // renvoyé tel quel (conserve les signatures de raisonnement)
    contents.push({
      role: "user",
      parts: calls.map((p) => ({ functionResponse: { name: p.functionCall.name, response: safeRun(p.functionCall.name, p.functionCall.args, conv).result } })),
    });
  }
  return "";
}

const ASK = { claude: askClaude, openai: askOpenAI, gemini: askGemini };

/** Génère la réponse de l'agent. Essaie le fournisseur principal, puis les autres si activé. */
export async function generateReply(conv) {
  const { settings } = db();
  const hist = history(conv, settings.historyLimit || 30);
  if (!hist.length) return "";
  const system = buildSystemPrompt();
  const primary = PROVIDERS.includes(settings.aiProvider) ? settings.aiProvider : "claude";
  const order = [primary, ...(settings.aiFallback ? PROVIDERS.filter((p) => p !== primary) : [])];
  const errors = [];
  for (const p of order) {
    const cfg = aiConfig(p);
    if (!cfg.apiKey) {
      if (p === primary) errors.push(`${PROVIDER_LABELS[p]} : clé API manquante`);
      continue;
    }
    try {
      const text = await ASK[p](cfg, system, hist, conv);
      conv.lastProvider = p;
      return text;
    } catch (e) {
      errors.push(`${PROVIDER_LABELS[p]} : ${e.message || e}`);
      console.error(`[ia] ${p} a échoué :`, e.message || e);
    }
  }
  throw new Error(errors.join(" | ") || "Aucune IA configurée");
}
