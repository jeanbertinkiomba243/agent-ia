// Le "cerveau" de l'agent : appelle l'IA choisie (Claude, ChatGPT ou Gemini) avec les instructions
// de l'administrateur, le catalogue, les sites web à consulter et l'historique de la conversation.
import Anthropic from "@anthropic-ai/sdk";
import {
  db, STAGES, getContact, updateContact, recentMessages, countMessages, searchMessages, addOrder, listOrders,
  addFollowup, listFollowups, cancelPendingFollowups, addKnowledge, listKnowledge,
} from "./db.js";
import { sourcesForPrompt } from "./sources.js";
import { documentsForPrompt } from "./documents.js";
import { parseLocal, formatLocal, nextSendWindow } from "./time.js";

export const PROVIDERS = ["claude", "openai", "gemini"];
export const PROVIDER_LABELS = { claude: "Claude (Anthropic)", openai: "ChatGPT (OpenAI)", gemini: "Gemini (Google)" };
const ENV_KEYS = { claude: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY" };

export function aiConfig(provider) {
  const c = db().settings.ai?.[provider] || {};
  return { ...c, apiKey: c.apiKey || process.env[ENV_KEYS[provider]] || "" };
}

// ---------------------------------------------------------------------------
// Outils que l'agent peut utiliser (communs aux trois IA)
// ---------------------------------------------------------------------------
const obj = (properties) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

const ALL_TOOLS = [
  {
    name: "enregistrer_commande",
    description: "Enregistre une commande confirmée par le client. N'appelle cet outil que lorsque le client a clairement confirmé son achat et a donné son nom, son adresse de livraison et les quantités.",
    parameters: obj({
      nom_client: { type: "string", description: "Nom du client" },
      adresse_livraison: { type: "string", description: "Adresse ou lieu de livraison" },
      articles: {
        type: "array",
        description: "Produits commandés",
        items: obj({ produit: { type: "string", description: "Nom exact du produit" }, quantite: { type: "integer", description: "Quantité commandée" } }),
      },
      remarques: { type: "string", description: "Précisions utiles (taille, couleur, horaire...), ou chaîne vide" },
    }),
  },
  {
    name: "transferer_a_un_conseiller",
    description: "Passe la main à un conseiller humain : l'agent arrête de répondre dans cette conversation. À utiliser si le client le demande, s'il est mécontent, ou si la question sort de ce que tu sais.",
    parameters: obj({ raison: { type: "string", description: "Pourquoi le client doit parler à un humain" } }),
  },
  {
    name: "mettre_a_jour_fiche_client",
    feature: "customerMemory",
    description: "Met à jour la fiche du client, relue avant chaque réponse, même des semaines plus tard. Utilise-la dès que tu apprends quelque chose d'utile pour vendre : besoin, budget, préférences, objections, promesses, étape d'achat. Réécris le résumé complet (garde les informations encore valables).",
    parameters: obj({
      etape: { type: "string", enum: STAGES, description: "nouveau, intéressé, négociation, promesse (a promis d'acheter/payer plus tard), client (a commandé), perdu (pas intéressé)" },
      resume: { type: "string", description: "Résumé court et à jour de ce qu'il faut savoir sur ce client" },
    }),
  },
  {
    name: "programmer_relance",
    feature: "followups",
    description: "Programme un message de relance automatique. À utiliser quand le client promet de revenir, de payer ou de commander plus tard, ou demande à être recontacté. Si le client a donné une date ou un moment (« vendredi », « le 30 », « fin du mois », « demain soir »), convertis-le en date précise. S'il n'a pas donné de date précise, laisse la date vide : le délai par défaut sera appliqué.",
    parameters: obj({
      date: { type: "string", description: "Date et heure locales au format AAAA-MM-JJ HH:MM, ou chaîne vide si le client n'a pas donné de date" },
      motif: { type: "string", description: "Ce que le client a promis ou ce qu'il faut lui rappeler" },
    }),
  },
  {
    name: "proposer_connaissance",
    feature: "learning",
    description: "Propose à l'administrateur une question fréquente et sa bonne réponse, pour que l'agent s'améliore. À utiliser quand un client pose une question générale utile pour d'autres clients (livraison, paiement, tailles, garantie...) et que la réponse est sûre (trouvée dans tes informations). Formule la question de façon générale, sans données personnelles.",
    parameters: obj({
      question: { type: "string", description: "Question générale, ex. « Livrez-vous à Lubumbashi ? »" },
      reponse: { type: "string", description: "Réponse correcte et complète" },
    }),
  },
  {
    name: "envoyer_photo_ou_video",
    feature: "productMedia",
    description: "Envoie au client la photo ou la vidéo d'un produit du catalogue (seulement les produits marqués « à envoyer »). Les fichiers partent juste après ton message texte.",
    parameters: obj({
      produit: { type: "string", description: "Nom exact du produit dans le catalogue" },
      type: { type: "string", enum: ["photo", "video", "les_deux"], description: "photo, video, ou les_deux" },
    }),
  },
  {
    name: "rechercher_historique",
    feature: "customerMemory",
    description: "Cherche dans les anciens messages de ce client (y compris ceux trop anciens pour apparaître dans la conversation). Utile si le client fait référence à un échange passé.",
    parameters: obj({ recherche: { type: "string", description: "Mots-clés à chercher" } }),
  },
];

function activeTools() {
  const s = db().settings;
  return ALL_TOOLS.filter((t) => !t.feature || (t.feature === "followups" ? s.followups?.enabled : s.features?.[t.feature] !== false));
}

async function runTool(name, input, ctx) {
  const d = db();
  const phone = ctx.phone;
  const tz = d.settings.timezone || "Africa/Kinshasa";
  switch (name) {
    case "enregistrer_commande": {
      const items = (input.articles || []).map((a) => {
        const p = d.products.find((x) => x.name.toLowerCase() === String(a.produit).toLowerCase());
        const unit = p && p.price !== "" && !isNaN(Number(p.price)) ? Number(p.price) : null;
        return { produit: a.produit, quantite: Number(a.quantite) || 1, prixUnitaire: unit, devise: p?.currency || "" };
      });
      const total = items.length && items.every((l) => l.prixUnitaire != null) ? items.reduce((s, l) => s + l.prixUnitaire * l.quantite, 0) : null;
      const order = await addOrder({ phone, customerName: input.nom_client || "", address: input.adresse_livraison || "", items, total, currency: items[0]?.devise || "", notes: input.remarques || "" });
      await updateContact(phone, { stage: "client", ...(input.nom_client ? { name: input.nom_client } : {}) });
      await cancelPendingFollowups(phone, "le client a commandé");
      ctx.events.push("commande");
      return { ok: true, numero_commande: order.id, total: total ?? "à confirmer par un conseiller", devise: order.currency };
    }
    case "transferer_a_un_conseiller":
      await updateContact(phone, { botActive: false, needsHuman: input.raison || "demande du client" });
      return { ok: true, message: "Un conseiller a été prévenu. Dis au client qu'un conseiller va lui répondre très bientôt." };
    case "mettre_a_jour_fiche_client":
      await updateContact(phone, { stage: STAGES.includes(input.etape) ? input.etape : undefined, summary: String(input.resume || "").slice(0, 2000) });
      return { ok: true };
    case "programmer_relance": {
      const f = d.settings.followups;
      let due = input.date ? parseLocal(input.date, tz) : null;
      const kind = due ? "promesse" : "sans_date";
      if (!due || due < Date.now()) due = Date.now() + (Number(f.defaultDelayHours) || 48) * 3600 * 1000;
      due = nextSendWindow(due, tz, f.sendFrom, f.sendTo);
      await addFollowup({ phone, dueAt: due, reason: String(input.motif || "relance"), kind });
      if (kind === "promesse") await updateContact(phone, { stage: "promesse" });
      return { ok: true, relance_prevue_le: formatLocal(due, tz) };
    }
    case "proposer_connaissance":
      await addKnowledge({ question: input.question, answer: input.reponse, origin: "agent", phone });
      return { ok: true, message: "Proposition envoyée à l'administrateur pour validation." };
    case "envoyer_photo_ou_video": {
      const q = String(input.produit || "").toLowerCase().trim();
      const list = d.products.filter((x) => x.available !== false);
      const p = list.find((x) => x.name.toLowerCase() === q) || list.find((x) => x.name.toLowerCase().includes(q) || (q && q.includes(x.name.toLowerCase())));
      if (!p) return { ok: false, erreur: "Produit introuvable dans le catalogue" };
      const want = input.type || "photo";
      const files = [
        ...(want === "video" ? [] : (p.images || []).map((url) => ({ type: "image", url }))),
        ...(want === "photo" ? [] : (p.videos || []).slice(0, 1).map((url) => ({ type: "video", url }))),
      ];
      if (!files.length) return { ok: false, erreur: `Aucune ${want === "video" ? "vidéo" : "photo"} enregistrée pour ce produit` };
      const room = 4 - ctx.media.length;
      if (room <= 0) return { ok: false, erreur: "Déjà 4 fichiers dans cette réponse, c'est suffisant" };
      const chosen = files.slice(0, room).map((m, i) => ({ ...m, caption: i === 0 ? `${p.name} · ${formatPrice(p)}` : "", product: p.name }));
      ctx.media.push(...chosen);
      return { ok: true, fichiers_envoyes: chosen.map((m) => (m.type === "video" ? "vidéo" : "photo")) };
    }
    case "rechercher_historique": {
      const found = await searchMessages(phone, input.recherche);
      return { resultats: found.map((m) => `[${formatLocal(m.ts, tz)}] ${m.role === "user" ? "Client" : "Boutique"} : ${m.text}`) };
    }
    default:
      return { ok: false, erreur: `outil inconnu : ${name}` };
  }
}

async function safeRun(name, input, ctx) {
  try {
    return { result: await runTool(name, input || {}, ctx), isError: false };
  } catch (e) {
    return { result: { ok: false, erreur: String(e.message || e) }, isError: true };
  }
}

// ---------------------------------------------------------------------------
// Consignes
// ---------------------------------------------------------------------------
export function formatPrice(p) {
  if (p.price === "" || p.price == null) return "prix sur demande";
  return `${p.price} ${p.currency || ""}`.trim();
}

/** Partie stable (mise en cache) : identique pour tous les clients. */
export async function buildSystemPrompt() {
  const { settings, products } = db();
  const f = settings.features || {};
  const catalog = f.useCatalog === false ? [] : products.filter((p) => p.available !== false);
  const lines = catalog.length
    ? catalog.map((p) => {
      const media = f.productMedia === false ? [] : [p.images?.length ? `${p.images.length} photo(s)` : "", p.videos?.length ? `${p.videos.length} vidéo(s)` : ""].filter(Boolean);
      return `- ${p.name} : ${formatPrice(p)}${p.stock !== "" && p.stock != null ? ` (stock : ${p.stock})` : ""}${media.length ? ` [à envoyer : ${media.join(", ")}]` : ""}${p.link ? `\n  Lien : ${p.link}` : ""}${p.description ? `\n  ${p.description}` : ""}`;
    }).join("\n")
    : "(Aucun produit saisi dans le catalogue.)";
  const web = f.useSources === false ? "" : sourcesForPrompt();
  const docs = f.useDocuments === false ? "" : documentsForPrompt();
  const learned = f.useKnowledge === false ? [] : await listKnowledge("validée");
  const language = f.autoLanguage !== false
    ? `- Détecte la langue du client (français, anglais, lingala, swahili, espagnol, arabe...) et réponds toujours dans cette même langue. S'il change de langue, change aussi. En cas de doute, réponds en ${f.defaultLanguage || "français"}.`
    : `- Réponds toujours en ${f.defaultLanguage || "français"}, même si le client écrit dans une autre langue.`;
  return `Tu es l'agent commercial de « ${settings.businessName} » et tu discutes avec des clients sur WhatsApp.

# Instructions de l'administrateur
${settings.instructions}

# Catalogue
${lines}
${learned.length ? `\n# Réponses validées par la boutique (prioritaires)\n${learned.map((k) => `Q : ${k.question}\nR : ${k.answer}`).join("\n\n")}\n` : ""}${docs ? `\n# Documents de la boutique (catalogue, tarifs, conditions...)\n${docs}\n` : ""}${web ? `\n# Informations récupérées sur le site web de la boutique\nUtilise ces informations pour répondre (produits, prix, livraison, conditions...). Tu peux donner les liens au client.\n\n${web}\n` : ""}
# Règles fixes
${language}
- Les messages qui commencent par « 🎤 » sont des vocaux du client transcrits automatiquement : la transcription peut contenir de petites erreurs.
- Les messages qui commencent par « 🖼️ » décrivent une photo envoyée par le client (le client ne voit pas cette description). Sers-t'en pour identifier le produit qu'il veut : si le produit correspond au catalogue, confirme-le avec son nom et son prix ; si c'est incertain, demande-lui de confirmer ; si rien ne correspond, propose le produit le plus proche. Ne dis jamais que tu « lis une description » : parle comme si tu avais vu la photo.
- Tu écris des messages WhatsApp : courts, sans titres Markdown ni tableaux. Tu peux utiliser *gras* et des listes simples.${f.splitMessages !== false ? `
- Écris comme un vrai vendeur sur WhatsApp : plutôt que d'envoyer un long message, découpe ta réponse en 1 à 4 petits messages d'une ou deux phrases, séparés par une ligne vide. Chaque ligne vide crée un nouveau message. Une liste (de produits, de prix…) reste dans un seul message, sans ligne vide entre ses lignes. Ne fais pas plusieurs messages si une seule phrase suffit.` : ""}${f.productMedia !== false ? `
- Quand le client veut voir un produit, demande une photo ou hésite, envoie-lui la photo ou la vidéo du produit avec l'outil envoyer_photo_ou_video (seulement pour les produits marqués « à envoyer »). Les photos partent juste après ton texte : annonce-les simplement (« Je vous envoie la photo »). Ne colle jamais les liens des photos ou vidéos dans ton texte ; tu peux donner le lien de la page du produit.` : ""}
- Ne vends que ce qui figure dans le catalogue, les réponses validées, les documents ou sur le site web. Ne promets jamais un prix, un délai ou une remise qui n'y figure pas.
- Quand une commande est confirmée, appelle l'outil enregistrer_commande puis confirme au client le récapitulatif et le total.
- Tiens la fiche client à jour (outil mettre_a_jour_fiche_client) quand tu apprends quelque chose d'important ou que l'étape d'achat change.
- Si le client promet de revenir, de payer ou de commander plus tard, programme une relance (outil programmer_relance).
- Ces outils sont invisibles pour le client : ne parle jamais de « fiche », d'« outil » ou de « système ».`;
}

/** Partie propre au client : fiche, commandes, relances, date du jour. */
async function buildClientContext(contact, followup) {
  const { settings } = db();
  const tz = settings.timezone || "Africa/Kinshasa";
  const parts = [`# Contexte\nDate et heure actuelles (fuseau de la boutique) : ${formatLocal(Date.now(), tz)}.`];
  if (settings.features?.customerMemory !== false) {
    const orders = (await listOrders(contact.phone)).slice(0, 5);
    const pending = await listFollowups({ phone: contact.phone, status: "prévue" });
    const total = await countMessages(contact.phone);
    parts.push(`# Fiche du client
Numéro : +${contact.phone}${contact.name ? `\nNom : ${contact.name}` : ""}
Étape : ${contact.stage}
Client depuis : ${formatLocal(contact.createdAt, tz)} (${total} messages échangés au total)
Résumé : ${contact.summary || "(aucune information pour l'instant)"}
Commandes passées : ${orders.length ? orders.map((o) => `${formatLocal(o.createdAt, tz)} : ${o.items.map((i) => `${i.quantite} × ${i.produit}`).join(", ")}${o.total != null ? ` (${o.total} ${o.currency})` : ""} [${o.status}]`).join(" ; ") : "aucune"}
Relance prévue : ${pending.length ? `${formatLocal(pending[0].dueAt, tz)} (${pending[0].reason})` : "aucune"}`);
  }
  if (followup) {
    parts.push(`# Relance automatique
Tu écris maintenant au client de ta propre initiative, pour une relance (le client n'a rien envoyé).
Motif : ${followup.reason}
${followup.kind === "promesse" ? "Le client avait promis quelque chose pour cette date : rappelle-le-lui avec tact." : followup.kind === "silence" ? "Le client n'a pas répondu à ton dernier message : relance-le avec une question simple ou un argument utile, sans insister." : "Le client n'avait pas donné de date précise : prends de ses nouvelles et propose de l'aider à finaliser."}
Écris un seul message court, personnalisé grâce à la conversation et à la fiche client. Ne dis pas que c'est un message automatique.`);
  }
  return parts.join("\n\n");
}

/** Historique texte : [{ role: "user" | "assistant", content: string }] commençant par le client. */
function history(messages) {
  const out = [];
  for (const m of messages) {
    const role = m.role === "user" ? "user" : "assistant";
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += role === "assistant" ? `\n\n${m.text}` : `\n${m.text}`;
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

async function askClaude(cfg, [stable, client], hist, ctx) {
  if (!claudeClient || claudeKey !== cfg.apiKey) {
    claudeKey = cfg.apiKey;
    claudeClient = new Anthropic({ apiKey: cfg.apiKey });
  }
  const tools = activeTools().map((t) => ({ name: t.name, description: t.description, strict: true, input_schema: t.parameters }));
  const messages = hist.map((m) => ({ ...m }));
  for (let i = 0; i < MAX_STEPS; i++) {
    const response = await claudeClient.beta.messages.create({
      model: cfg.model || "claude-opus-5-5",
      max_tokens: 16000,
      output_config: { effort: cfg.effort || "low" },
      // Si le modèle refuse une demande, l'API relance automatiquement sur un modèle de secours.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: [{ type: "text", text: stable, cache_control: { type: "ephemeral" } }, { type: "text", text: client }],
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
      content: await Promise.all(response.content
        .filter((b) => b.type === "tool_use")
        .map(async (b) => {
          const r = await safeRun(b.name, b.input, ctx);
          return { type: "tool_result", tool_use_id: b.id, content: JSON.stringify(r.result), is_error: r.isError };
        })),
    });
  }
  return "";
}

// ---------------------------------------------------------------------------
// ChatGPT (OpenAI)
// ---------------------------------------------------------------------------
async function askOpenAI(cfg, [stable, client], hist, ctx) {
  const tools = activeTools().map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters, strict: true } }));
  const messages = [{ role: "system", content: `${stable}\n\n${client}` }, ...hist.map((m) => ({ ...m }))];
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
      const r = await safeRun(call.function.name, args, ctx);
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

async function askGemini(cfg, [stable, client], hist, ctx) {
  const tools = [{ functionDeclarations: activeTools().map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.parameters) })) }];
  const contents = hist.map((m) => ({ role: m.role === "user" ? "user" : "model", parts: [{ text: m.content }] }));
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
  for (let i = 0; i < MAX_STEPS; i++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "x-goog-api-key": cfg.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: `${stable}\n\n${client}` }] }, contents, tools }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`Gemini ${res.status} : ${await res.text()}`);
    const data = await res.json();
    const cand = data.candidates?.[0];
    if (!cand?.content?.parts) {
      if (data.promptFeedback?.blockReason || cand?.finishReason === "SAFETY") return REFUSAL_TEXT;
      throw new Error(`Gemini : réponse vide (${cand?.finishReason || data.promptFeedback?.blockReason || "raison inconnue"})`);
    }
    const calls = cand.content.parts.filter((p) => p.functionCall);
    if (!calls.length) {
      const text = cand.content.parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim();
      if (!text) throw new Error(`Gemini : réponse vide (${cand.finishReason || "raison inconnue"})`);
      return text;
    }
    contents.push(cand.content); // renvoyé tel quel (conserve les signatures de raisonnement)
    contents.push({
      role: "user",
      parts: await Promise.all(calls.map(async (p) => ({ functionResponse: { name: p.functionCall.name, response: (await safeRun(p.functionCall.name, p.functionCall.args, ctx)).result } }))),
    });
  }
  return "";
}

const ASK = { claude: askClaude, openai: askOpenAI, gemini: askGemini };

/**
 * Génère la réponse de l'agent pour un client. Essaie l'IA principale, puis les autres si activé.
 * options.followup : relance automatique (l'agent écrit sans message du client).
 * Renvoie { text, provider, events }.
 */
export async function generateReply(phone, { followup = null } = {}) {
  const { settings } = db();
  const contact = await getContact(phone);
  const hist = history(await recentMessages(phone, settings.historyLimit || 40));
  if (followup) {
    const note = "[Message interne, pas du client : c'est le moment de la relance prévue. Écris ton message de relance.]";
    const last = hist[hist.length - 1];
    if (last && last.role === "user") last.content += `\n${note}`;
    else hist.push({ role: "user", content: note });
  }
  if (!hist.length) return { text: "", provider: "", events: [], media: [] };
  const system = [await buildSystemPrompt(), await buildClientContext(contact, followup)];
  const primary = PROVIDERS.includes(settings.aiProvider) ? settings.aiProvider : "claude";
  const order = [primary, ...(settings.aiFallback ? PROVIDERS.filter((p) => p !== primary) : [])];
  const errors = [];
  for (const p of order) {
    const cfg = aiConfig(p);
    if (!cfg.apiKey) {
      if (p === primary) errors.push(`${PROVIDER_LABELS[p]} : clé API manquante`);
      continue;
    }
    const ctx = { phone, events: [], media: [] };
    try {
      const text = await ASK[p](cfg, system, hist, ctx);
      if (!String(text || "").trim() && !ctx.media.length && !ctx.events.length) throw new Error("réponse vide de l'IA (vérifiez le nom du modèle)");
      await updateContact(phone, { lastProvider: p });
      return { text, provider: p, events: ctx.events, media: ctx.media };
    } catch (e) {
      errors.push(`${PROVIDER_LABELS[p]} : ${e.message || e}`);
      console.error(`[ia] ${p} a échoué :`, e.message || e);
    }
  }
  throw new Error(errors.join(" | ") || "Aucune IA configurée");
}
