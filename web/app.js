/* Interface d'administration de l'agent IA WhatsApp. */
"use strict";

const API = (window.API_URL || "").replace(/\/+$/, "");
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Listes à choisir (pas de saisie libre, pour éviter les fautes)
const MODEL_LISTS = {
  claude: [["claude-opus-5-5", "Claude Opus 5.5 (recommandé)"], ["claude-sonnet-5-5", "Claude Sonnet 5.5 (plus économique)"], ["claude-haiku-5-5", "Claude Haiku 5.5 (le moins cher)"], ["claude-fable-5-2", "Claude Fable 5.2 (le plus puissant, cher)"]],
  openai: [["gpt-6-luna", "gpt-6-luna"]],
  gemini: [["gemini-flash-latest", "Gemini Flash (dernière version, recommandé)"], ["gemini-flash-lite-latest", "Gemini Flash-Lite (dernière version, économique)"]],
  transcribe: [["gpt-transcribe", "gpt-transcribe"]],
  tts: [["gpt-4o-mini-tts", "gpt-4o-mini-tts"]],
};
const LANGUAGES = ["français", "anglais", "lingala", "swahili", "kikongo", "tshiluba", "espagnol", "portugais", "arabe", "allemand", "italien", "chinois", "hindi", "turc", "russe"];
const TTS_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];
function options(list, current) {
  const items = list.map((o) => (Array.isArray(o) ? o : [o, o.charAt(0).toUpperCase() + o.slice(1)]));
  if (current && !items.some(([v]) => v === current)) items.unshift([current, current + " (actuel)"]);
  return items.map(([v, l]) => `<option value="${esc(v)}" ${v === current ? "selected" : ""}>${esc(l)}</option>`).join("");
}
/** Complète une liste de modèles avec ceux que votre clé permet d'utiliser. */
async function loadModels(selectId, provider, filter = () => true) {
  try {
    const { models = [] } = await api("/api/ai/models/" + provider);
    const sel = $("#" + selectId);
    if (!sel) return;
    const have = new Set([...sel.options].map((o) => o.value));
    const extra = models.filter((m) => filter(m.id) && !have.has(m.id));
    if (!extra.length) return;
    const group = document.createElement("optgroup");
    group.label = "Disponibles avec votre clé";
    for (const m of extra) group.appendChild(new Option(m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id, m.id));
    sel.appendChild(group);
  } catch { /* liste de base seulement */ }
}
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const fmtDate = (t) => (t ? new Date(t).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" }) : "");
const fmtTime = (t) => new Date(t).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
const fmtDay = (t) => new Date(t).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
const fmtRel = (t) => {
  if (!t) return "";
  const d = (Date.now() - t) / 1000;
  if (d < 60) return "à l'instant";
  if (d < 3600) return `${Math.floor(d / 60)} min`;
  if (new Date(t).toDateString() === new Date().toDateString()) return fmtTime(t);
  if (d < 7 * 86400) return new Date(t).toLocaleDateString("fr-FR", { weekday: "short" });
  return new Date(t).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
};
const num = (n) => Number(n || 0).toLocaleString("fr-FR");
const STAGES = { nouveau: "Nouveau", "intéressé": "Intéressé", "négociation": "Négociation", promesse: "Promesse", client: "Client", perdu: "Perdu" };
const STAGE_PILL = { nouveau: "", "intéressé": "blue", "négociation": "blue", promesse: "orange", client: "green", perdu: "red" };
const LABELS = { claude: "Claude", openai: "ChatGPT", gemini: "Gemini" };

let token = localStorage.getItem("token") || "";
let settings = null;
let pollTimer = null;

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------
function toast(msg, error = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast show" + (error ? " error" : "");
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.className = "toast"), 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && !path.startsWith("/auth/")) {
    logout();
    throw new Error("Session expirée, reconnectez-vous");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data;
}

async function busy(btn, fn) {
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="loader"></span>';
  try {
    return await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

const ICONS = {
  home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 21l1.9-5.4A8 8 0 1 1 21 12z"/>',
  bag: '<path d="M5 8h14l-1 13H6L5 8z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4l2-2z"/><path d="M10 21h4"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  pen: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/>',
  box: '<path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 7v10l9 4 9-4V7"/><path d="M12 11v10"/>',
  file: '<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  brain: '<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 1V5a3 3 0 0 0-3-1z"/><path d="M15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 1"/>',
  spark: '<path d="M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/>',
  phone: '<path d="M5 4h4l2 5-3 2a11 11 0 0 0 5 5l2-3 5 2v4a2 2 0 0 1-2 2A17 17 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  play: '<path d="M7 4l13 8-13 8z"/>',
  out: '<path d="M15 4h4v16h-4"/><path d="M10 8l-4 4 4 4M6 12h10"/>',
  send: '<path d="M4 12l16-8-6 16-2-6-8-2z"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 17l-5-5-9 8"/>',
  hand: '<path d="M8 12V5a1.5 1.5 0 0 1 3 0v6M11 11V4a1.5 1.5 0 0 1 3 0v7M14 11V5.5a1.5 1.5 0 0 1 3 0V14a7 7 0 0 1-7 7h-.5a6 6 0 0 1-4.6-2.2L3 16.5a1.6 1.6 0 0 1 2.4-2.1L8 16"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

// ---------------------------------------------------------------------------
// Connexion
// ---------------------------------------------------------------------------
function logout() {
  token = "";
  localStorage.removeItem("token");
  clearInterval(pollTimer);
  $("#shell").classList.add("hidden");
  showLogin();
}

async function loginWith(path, body) {
  const r = await api(path, { method: "POST", body });
  token = r.token;
  localStorage.setItem("token", token);
  $("#login-error").textContent = "";
  start();
}

async function showLogin() {
  $("#login").classList.remove("hidden");
  let cfg = {};
  try {
    cfg = await api("/auth/config");
  } catch (e) {
    $("#login-error").textContent = "Serveur injoignable : " + e.message;
  }
  if (cfg.configured === false) $("#login-error").textContent = "Le serveur n'est pas encore configuré : ajoutez ADMIN_PASSWORD sur Netlify puis redéployez.";
  if (cfg.passkeys > 0 && window.PublicKeyCredential) $("#passkey-login").classList.remove("hidden");
  if ((cfg.passkeys > 0 && window.PublicKeyCredential) || cfg.googleClientId) $("#login-divider").classList.remove("hidden");
  if (cfg.googleClientId) {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => {
      google.accounts.id.initialize({
        client_id: cfg.googleClientId,
        callback: (r) => loginWith("/auth/google", { credential: r.credential }).catch((e) => ($("#login-error").textContent = e.message)),
        ux_mode: "popup",
      });
      google.accounts.id.renderButton($("#google-btn"), { theme: "outline", size: "large", shape: "pill", text: "continue_with", locale: "fr", width: 300 });
    };
    document.head.appendChild(s);
  }
}

$("#password-form").onsubmit = async (e) => {
  e.preventDefault();
  await busy(e.submitter, () => loginWith("/auth/password", { password: $("#login-password").value }).catch((err) => { $("#login-error").textContent = err.message; }));
};
$("#passkey-login").onclick = async (e) => {
  await busy(e.currentTarget, async () => {
    try {
      const options = await api("/auth/passkey/login/options", { method: "POST", body: {} });
      const response = await SimpleWebAuthnBrowser.startAuthentication({ optionsJSON: options });
      await loginWith("/auth/passkey/login/verify", { response });
    } catch (err) {
      $("#login-error").textContent = err.name === "NotAllowedError" ? "Empreinte annulée." : err.message;
    }
  });
};

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------
const PAGES = {
  home: { title: "Accueil", icon: "home", render: renderHome },
  chats: { title: "Conversations", icon: "chat", render: renderChats },
  chat: { title: "Conversation", render: renderChat, back: "chats" },
  orders: { title: "Commandes", icon: "bag", render: renderOrders },
  followups: { title: "Relances", icon: "bell", render: renderFollowups },
  more: { title: "Plus", icon: "more", render: renderMore },
  instructions: { title: "Instructions", icon: "pen", render: renderInstructions, back: "more", desc: "Comment l'agent doit vendre" },
  products: { title: "Produits", icon: "box", render: renderProducts, back: "more", desc: "Catalogue et prix" },
  documents: { title: "Documents", icon: "file", render: renderDocuments, back: "more", desc: "PDF et textes produits" },
  sources: { title: "Sites web", icon: "globe", render: renderSources, back: "more", desc: "Pages lues par l'agent" },
  learning: { title: "Apprentissage", icon: "brain", render: renderLearning, back: "more", desc: "Questions fréquentes validées" },
  ai: { title: "Intelligence artificielle", icon: "spark", render: renderAI, back: "more", desc: "Claude, ChatGPT, Gemini" },
  whatsapp: { title: "WhatsApp", icon: "phone", render: renderWhatsApp, back: "more", desc: "Connexion Whatixo" },
  voice: { title: "Langues, vocaux, photos", icon: "mic", render: renderVoice, back: "more", desc: "Langues, vocaux, photos, style d'écriture" },
  takeover: { title: "Reprise en main", icon: "hand", render: renderTakeover, back: "more", desc: "Quand vous écrivez, l'agent attend" },
  "followup-settings": { title: "Réglages des relances", icon: "clock", render: renderFollowupSettings, back: "more", desc: "Quand et comment relancer" },
  security: { title: "Sécurité", icon: "lock", render: renderSecurity, back: "more", desc: "Empreinte, Face ID" },
  test: { title: "Tester l'agent", icon: "play", render: renderTest, back: "more", desc: "Discuter comme un client" },
};
const MAIN_NAV = ["home", "chats", "orders", "followups"];
const MORE_PAGES = ["instructions", "products", "documents", "sources", "learning", "ai", "whatsapp", "voice", "takeover", "followup-settings", "security", "test"];

function buildNav() {
  const link = (key, extraClass = "") => `<a href="#/${key}" data-key="${key}" class="${extraClass}">${icon(PAGES[key].icon)}<span>${PAGES[key].title}</span>${key === "chats" ? '<b class="dot hidden" id="nav-unread"></b>' : ""}${key === "orders" ? '<b class="dot hidden" id="nav-orders"></b>' : ""}</a>`;
  $("#nav").innerHTML = `
    <div class="brand"><img src="icon.svg" alt="">Agent IA</div>
    ${MAIN_NAV.map((k) => link(k)).join("")}
    <div class="sep"></div>
    ${MORE_PAGES.map((k) => link(k)).join("")}
    <div class="sep"></div>
    <a href="#/logout" data-key="logout">${icon("out")}<span>Se déconnecter</span></a>`;
}
function setMenu(open) {
  document.body.classList.toggle("nav-open", open);
  $("#menu-btn").setAttribute("aria-expanded", String(open));
}
$("#menu-btn").onclick = () => setMenu(!document.body.classList.contains("nav-open"));
$("#nav-backdrop").onclick = () => setMenu(false);
$("#nav").addEventListener("click", (e) => { if (e.target.closest("a")) setMenu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") setMenu(false); });

function route() {
  if (!token) return;
  const [, key = "home", arg] = location.hash.split("/");
  if (key === "logout") return logout();
  const page = PAGES[key] || PAGES.home;
  clearInterval(pollTimer);
  $("#page-title").textContent = page.title;
  $("#back-btn").classList.toggle("hidden", !page.back || page.back === "more");
  $("#back-btn").onclick = () => (location.hash = "#/" + page.back);
  const active = key === "chat" ? "chats" : key;
  $$("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.key === active));
  $("#view").innerHTML = '<div class="empty"><span class="loader"></span></div>';
  window.scrollTo(0, 0);
  Promise.resolve(page.render($("#view"), arg && decodeURIComponent(arg))).catch((e) => {
    $("#view").innerHTML = `<div class="card"><p class="ko">${esc(e.message)}</p></div>`;
  });
}
window.addEventListener("hashchange", route);

async function refreshBadges() {
  try {
    const [convs, orders] = await Promise.all([api("/api/conversations"), api("/api/orders")]);
    const unread = convs.reduce((n, c) => n + (c.unread || 0), 0);
    const nOrders = orders.filter((o) => o.status === "nouvelle").length;
    const u = $("#nav-unread"), o = $("#nav-orders");
    if (u) { u.textContent = unread; u.classList.toggle("hidden", !unread); }
    if (o) { o.textContent = nOrders; o.classList.toggle("hidden", !nOrders); }
  } catch { /* ignoré */ }
}

function agentPill() {
  const p = $("#agent-pill");
  p.className = "pill " + (settings.botEnabled ? "green" : "orange");
  p.textContent = settings.botEnabled ? "Agent actif" : "Agent en pause";
}

async function loadSettings() {
  settings = await api("/api/settings");
  agentPill();
}
async function saveSettings(patch, msg = "Enregistré") {
  settings = await api("/api/settings", { method: "PUT", body: patch });
  agentPill();
  toast(msg + " ✓");
}

// ---------------------------------------------------------------------------
// Accueil
// ---------------------------------------------------------------------------
async function renderHome(view) {
  const [st, status, products, docs, sources] = await Promise.all([api("/api/stats"), api("/api/status"), api("/api/products"), api("/api/documents"), api("/api/sources")]);
  const maxStage = Math.max(1, ...Object.values(st.byStage));
  const revenue = st.revenue.length ? st.revenue.map((r) => `${num(r.total)} ${esc(r.currency)}`).join(" · ") : "0";
  const iaOk = Object.values(status.ready.ia).some(Boolean);
  const steps = [
    [iaOk, "Ajouter une clé d'IA (Claude, ChatGPT ou Gemini)", "ai"],
    [status.ready.whatsapp, "Connecter WhatsApp (Whapi, Evolution, Whatixo ou Meta)", "whatsapp"],
    [!!status.lastWebhook, "Recevoir un premier message WhatsApp", "whatsapp"],
    [products.length + docs.length + sources.length > 0, "Ajouter vos produits, un PDF ou votre site", "products"],
    [settings.instructions?.length > 0, "Écrire les instructions de vente", "instructions"],
  ];
  const todo = steps.filter((s) => !s[0]);
  const re = status.lastReplyError;
  view.innerHTML = `
    ${re ? `<a class="card" href="#/chat/${encodeURIComponent(re.phone)}" style="display:block;text-decoration:none;color:inherit;border:1px solid var(--danger)">
      <span class="pill red">L'agent n'a pas pu répondre</span>
      <p class="small" style="margin:8px 0 0">${esc(re.name || "+" + re.phone)} · ${fmtDate(re.at)}<br><b>${esc(re.error.slice(0, 300))}</b></p>
      <p class="small muted" style="margin:6px 0 0">${/cl[ée].*manquante|Aucune IA|401|403|invalid.*key|api key/i.test(re.error) ? "Ajoutez ou corrigez votre clé dans Intelligence artificielle." : "Ouvrez la conversation pour voir le détail."}</p>
    </a>` : ""}
    <div class="card">
      <label class="switch">
        <span>L'agent répond aux clients<small>Désactivez-le pour répondre vous-même.</small></span>
        <input type="checkbox" id="bot-toggle" ${settings.botEnabled ? "checked" : ""}>
      </label>
    </div>
    <div class="grid">
      <div class="kpi"><b>${st.conversionRate} %</b><span>Taux de conversion</span></div>
      <div class="kpi"><b>${num(st.buyers)} / ${num(st.contacts)}</b><span>Acheteurs / clients</span></div>
      <div class="kpi"><b>${revenue}</b><span>Ventes enregistrées</span></div>
      <div class="kpi"><b>${num(st.activeThisWeek)}</b><span>Clients actifs (7 jours)</span></div>
      <div class="kpi"><b>${num(st.followups.answered)} / ${num(st.followups.sent)}</b><span>Relances répondues</span></div>
      <div class="kpi"><b>${num(st.followups.pending)}</b><span>Relances prévues</span></div>
    </div>
    <div class="card" style="margin-top:14px">
      <h2>Parcours des clients</h2>
      <p class="muted small" style="margin-top:0">Étape de chaque client, mise à jour par l'agent.</p>
      <div class="funnel">${Object.entries(st.byStage).map(([k, v]) => `<div><span>${STAGES[k]}</span><i style="width:${(v / maxStage) * 100}%"></i><b>${v}</b></div>`).join("")}</div>
    </div>
    ${st.knowledgeToReview ? `<a class="card" href="#/learning" style="display:flex;gap:12px;align-items:center;text-decoration:none;color:inherit">${icon("brain")}<div style="flex:1"><b>${st.knowledgeToReview} réponse(s) à valider</b><div class="muted small">L'agent a appris de nouvelles questions fréquentes.</div></div><span class="pill green">Voir</span></a>` : ""}
    ${todo.length ? `<div class="card"><h2>Mise en route</h2>${steps.map(([ok, label, page]) => `<a href="#/${page}" class="item" style="padding:10px 0;border:0">${ok ? '<span class="ok">✔</span>' : '<span class="muted">○</span>'}<span class="body">${label}</span></a>`).join("")}</div>` : ""}`;
  $("#bot-toggle").onchange = (e) => saveSettings({ botEnabled: e.target.checked }, e.target.checked ? "Agent activé" : "Agent en pause").catch((err) => toast(err.message, true));
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------
let chatFilter = "all";
async function renderChats(view) {
  const draw = async () => {
    const list = await api("/api/conversations");
    const q = ($("#chat-search")?.value || "").toLowerCase();
    const filtered = list.filter((c) => (chatFilter === "all" || (chatFilter === "human" ? c.needsHuman || !c.botActive : c.stage === chatFilter))
      && (!q || (c.name || "").toLowerCase().includes(q) || c.phone.includes(q) || (c.last || "").toLowerCase().includes(q)));
    $("#chat-list").innerHTML = filtered.length ? filtered.map((c) => `
      <a class="item" href="#/chat/${encodeURIComponent(c.phone)}">
        <div class="avatar">${esc((c.name || "+").trim().charAt(0).toUpperCase())}</div>
        <div class="body">
          <div class="title">${esc(c.name || "+" + c.phone)} ${c.stage !== "nouveau" ? `<span class="pill ${STAGE_PILL[c.stage]}">${STAGES[c.stage]}</span>` : ""}</div>
          <div class="sub">${c.needsHuman ? "🙋 " : !c.botActive ? "⏸ " : ""}${esc(c.last)}</div>
        </div>
        <div class="meta"><span>${fmtRel(c.updatedAt)}</span>${c.unread ? `<span class="badge">${c.unread}</span>` : ""}</div>
      </a>`).join("") : `<div class="empty">${list.length ? "Aucun résultat." : "Aucune conversation pour l'instant. Elles apparaîtront ici dès qu'un client écrira sur WhatsApp."}</div>`;
  };
  view.innerHTML = `
    <input type="search" id="chat-search" placeholder="Rechercher un client, un numéro…" style="margin-bottom:10px">
    <div class="chips">${[["all", "Tous"], ["human", "À traiter"], ...Object.entries(STAGES)].map(([k, l]) => `<button data-f="${k}" class="${k === chatFilter ? "on" : ""}">${l}</button>`).join("")}</div>
    <div class="list" id="chat-list"></div>`;
  $("#chat-search").oninput = draw;
  $$(".chips button", view).forEach((b) => (b.onclick = () => { chatFilter = b.dataset.f; $$(".chips button", view).forEach((x) => x.classList.toggle("on", x === b)); draw(); }));
  await draw();
  pollTimer = setInterval(draw, 8000);
}

function renderMessages(box, msgs, { pending = false } = {}) {
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  let lastDay = "";
  box.innerHTML = msgs.map((m) => {
    const day = new Date(m.ts).toDateString();
    const sep = day !== lastDay ? `<div class="day">${fmtDay(m.ts)}</div>` : "";
    lastDay = day;
    const who = m.role === "user" ? "" : m.source === "admin" ? "Vous · " : m.source === "relance" ? "Relance · " : "Agent · ";
    const cls = m.role === "user" ? "in" : "out" + (m.source === "admin" ? " admin" : "");
    let body = (m.voice ? "🔊 " : "") + esc(m.text);
    if (m.mediaId && m.role !== "user") {
      // Photo ou vidéo de produit envoyée par l'agent
      const url = /^https?:/.test(m.mediaId) ? m.mediaId : `${API}/media/${m.mediaId}`;
      body = (/^🎬/.test(m.text) ? `<video class="msg-img" src="${esc(url)}" controls preload="metadata"></video>` : `<a href="${esc(url)}" target="_blank" rel="noopener"><img class="msg-img" src="${esc(url)}" alt="" loading="lazy" onerror="this.remove()"></a>`) + `<div>${esc(m.text)}</div>`;
    } else if (m.mediaId) {
      // Photo du client : l'image, puis ce que l'IA y a reconnu.
      const vision = m.text.replace(/^🖼️ \[Photo envoyée par le client[^\]]*\]\n?/, "").replace(/^Ce que montre la photo : /, "");
      const caption = (m.text.match(/avec ce message : « (.*?) »/) || [])[1] || "";
      body = `<a href="${API}/media/${esc(m.mediaId)}" target="_blank" rel="noopener"><img class="msg-img" src="${API}/media/${esc(m.mediaId)}" alt="Photo du client" loading="lazy"></a>${caption ? `<div>${esc(caption)}</div>` : ""}<details class="vision"><summary>${icon("spark")} Ce que l'agent voit</summary>${esc(vision)}</details>`;
    }
    return `${sep}<div class="msg ${cls}">${body}<small>${who}${fmtTime(m.ts)}</small></div>`;
  }).join("") + (pending ? `<div class="typing">${pending === true ? "L'agent écrit…" : esc(pending)}</div>` : "") || '<div class="empty">Pas encore de messages.</div>';
  if (atBottom || !box.dataset.init) { box.scrollTop = box.scrollHeight; box.dataset.init = "1"; }
}

async function renderChat(view, phone) {
  let c = await api("/api/conversations/" + encodeURIComponent(phone));
  $("#page-title").textContent = c.name || "+" + c.phone;
  view.innerHTML = `
    <div class="chat-page">
      <div class="chat-tools">
        <select id="c-stage" aria-label="Étape">${Object.entries(STAGES).map(([k, l]) => `<option value="${k}" ${k === c.stage ? "selected" : ""}>${l}</option>`).join("")}</select>
        <label class="switch"><span>Agent</span><input type="checkbox" id="c-bot" ${c.botActive ? "checked" : ""}></label>
        <button class="btn sm ghost" id="c-info" style="margin-left:auto">${icon("user")} Fiche</button>
      </div>
      <div class="sheet hidden" id="c-sheet"></div>
      <div class="takeover hidden" id="c-hand"></div>
      <div class="messages" id="c-msgs"></div>
      <form class="composer" id="c-form">
        <textarea id="c-text" rows="1" placeholder="Écrire au client…" aria-label="Message"></textarea>
        <button class="btn" type="submit" aria-label="Envoyer">${icon("send")}</button>
      </form>
    </div>`;
  const drawSheet = () => {
    $("#c-sheet").innerHTML = `
      ${c.needsHuman ? `<p><span class="pill orange">🙋 Conseiller demandé</span> ${esc(c.needsHuman)}</p>` : ""}
      ${c.lastError ? `<p><span class="pill red">Erreur</span> <span class="small">${esc(c.lastError.slice(0, 300))}</span></p>` : ""}
      <p class="small muted" style="margin-top:0">+${esc(c.phone)} · client depuis le ${fmtDate(c.createdAt)}${c.lastProvider ? ` · dernière réponse : ${LABELS[c.lastProvider] || c.lastProvider}` : ""}</p>
      <label for="c-name">Nom</label><input type="text" id="c-name" value="${esc(c.name)}">
      <label for="c-summary">Ce que l'agent retient de ce client <span class="hint">(relu avant chaque réponse)</span></label>
      <textarea id="c-summary">${esc(c.summary)}</textarea>
      <div class="actions"><button class="btn sm" id="c-save">Enregistrer la fiche</button></div>
      <h3 style="margin-top:18px">Commandes</h3>
      ${c.orders.length ? c.orders.map((o) => `<p class="small">${fmtDate(o.createdAt)} · ${o.items.map((i) => `${esc(i.quantite)} × ${esc(i.produit)}`).join(", ")} ${o.total != null ? `· <b>${num(o.total)} ${esc(o.currency)}</b>` : ""} <span class="pill">${esc(o.status)}</span></p>`).join("") : '<p class="small muted">Aucune commande.</p>'}
      <h3 style="margin-top:18px">Relances</h3>
      ${c.followups.length ? c.followups.slice(0, 6).map((f) => `<p class="small">${fmtDate(f.dueAt)} · ${esc(f.reason)} <span class="pill ${f.status === "prévue" ? "orange" : f.status === "envoyée" ? "green" : ""}">${esc(f.status)}</span></p>`).join("") : '<p class="small muted">Aucune relance.</p>'}
      <label for="c-fu-date">Programmer une relance</label>
      <div class="row"><input type="datetime-local" id="c-fu-date"><input type="text" id="c-fu-reason" placeholder="Motif (ex. paiement promis)"></div>
      <div class="actions"><button class="btn sm ghost" id="c-fu-add">Programmer</button><button class="btn sm danger" id="c-delete" style="margin-left:auto">Supprimer ce client</button></div>`;
    $("#c-save").onclick = (e) => busy(e.currentTarget, async () => {
      c = { ...c, ...(await api("/api/conversations/" + encodeURIComponent(phone), { method: "PATCH", body: { name: $("#c-name").value, summary: $("#c-summary").value } })) };
      toast("Fiche enregistrée ✓");
    });
    $("#c-fu-add").onclick = (e) => busy(e.currentTarget, async () => {
      const v = $("#c-fu-date").value;
      if (!v) throw new Error("Choisissez une date");
      await api("/api/followups", { method: "POST", body: { phone, dueAt: new Date(v).getTime(), reason: $("#c-fu-reason").value || "Relance manuelle" } });
      toast("Relance programmée ✓");
      await refresh(true);
    });
    $("#c-delete").onclick = async () => {
      if (!confirm("Supprimer ce client, ses messages et ses relances ?")) return;
      await api("/api/conversations/" + encodeURIComponent(phone), { method: "DELETE" });
      location.hash = "#/chats";
    };
  };
  // Bandeau « Vous avez la main »
  const drawHand = () => {
    const box = $("#c-hand");
    const t = settings.takeover || {};
    if (!t.enabled || !c.botActive || (!c.humanMode && !c.resumeAt)) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    const msg = c.resumeAt
      ? `Le client attend une réponse. Sans réponse de votre part, l'agent répondra à <b>${fmtTime(c.resumeAt)}</b>.`
      : `Vous avez la main. Si le client écrit, l'agent vous laisse <b>${t.pauseMinutes} min</b> pour répondre.`;
    box.innerHTML = `${icon("hand")}<span>${msg}</span><button class="btn sm ghost" id="c-release">${c.resumeAt ? "L'agent répond maintenant" : "Rendre la main"}</button>`;
    $("#c-release").onclick = (e) => busy(e.currentTarget, async () => {
      await api(`/api/conversations/${encodeURIComponent(phone)}/release`, { method: "POST", body: {} });
      toast("L'agent a repris la main ✓");
      await refresh();
    });
  };
  const refresh = async (sheet = false) => {
    const fresh = await api("/api/conversations/" + encodeURIComponent(phone));
    c = fresh;
    renderMessages($("#c-msgs"), c.messages);
    drawHand();
    if (sheet && !$("#c-sheet").classList.contains("hidden")) drawSheet();
  };
  renderMessages($("#c-msgs"), c.messages);
  drawHand();
  $("#c-info").onclick = () => {
    const s = $("#c-sheet");
    s.classList.toggle("hidden");
    if (!s.classList.contains("hidden")) drawSheet();
  };
  $("#c-stage").onchange = async (e) => { await api("/api/conversations/" + encodeURIComponent(phone), { method: "PATCH", body: { stage: e.target.value } }); toast("Étape mise à jour ✓"); };
  $("#c-bot").onchange = async (e) => { await api("/api/conversations/" + encodeURIComponent(phone), { method: "PATCH", body: { botActive: e.target.checked } }); toast(e.target.checked ? "L'agent reprend la conversation" : "Vous avez repris la main"); };
  const ta = $("#c-text");
  // Pendant que vous tapez, l'agent attend (signal envoyé au plus toutes les 20 secondes).
  let lastTyping = 0;
  ta.oninput = () => {
    ta.style.height = "46px";
    ta.style.height = Math.min(ta.scrollHeight, 140) + "px";
    if (ta.value.trim() && Date.now() - lastTyping > 20000) {
      lastTyping = Date.now();
      api(`/api/conversations/${encodeURIComponent(phone)}/typing`, { method: "POST", body: {} }).catch(() => {});
    }
  };
  ta.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && window.innerWidth >= 900) { e.preventDefault(); $("#c-form").requestSubmit(); } };
  $("#c-form").onsubmit = async (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    if (!text) return;
    await busy(e.submitter, async () => {
      await api(`/api/conversations/${encodeURIComponent(phone)}/send`, { method: "POST", body: { text } });
      ta.value = "";
      ta.oninput();
      lastTyping = 0;
      await refresh();
    });
  };
  pollTimer = setInterval(() => refresh().catch(() => {}), 5000);
}

// ---------------------------------------------------------------------------
// Commandes
// ---------------------------------------------------------------------------
const ORDER_STATUSES = ["nouvelle", "confirmée", "livrée", "annulée"];
async function renderOrders(view) {
  const list = await api("/api/orders");
  view.innerHTML = list.length ? list.map((o) => `
    <div class="card">
      <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start">
        <div><b>${esc(o.customerName || "Client")}</b><div class="small muted"><a href="#/chat/${encodeURIComponent(o.phone)}">+${esc(o.phone)}</a> · ${fmtDate(o.createdAt)}</div></div>
        <select data-order="${o.id}" style="width:auto;min-height:36px;padding:4px 10px;font-size:14px">${ORDER_STATUSES.map((s) => `<option ${s === o.status ? "selected" : ""}>${s}</option>`).join("")}</select>
      </div>
      <p style="margin:10px 0 4px">${o.items.map((i) => `${esc(i.quantite)} × ${esc(i.produit)}`).join("<br>")}</p>
      <p style="margin:0"><b>${o.total == null ? '<span class="muted">Total à confirmer</span>' : `${num(o.total)} ${esc(o.currency)}`}</b></p>
      <p class="small muted" style="margin:6px 0 0">📍 ${esc(o.address)}${o.notes ? ` · ${esc(o.notes)}` : ""}</p>
    </div>`).join("") : '<div class="card empty">Aucune commande pour l\'instant. Elles s\'affichent ici quand un client confirme un achat.</div>';
  $$("[data-order]", view).forEach((s) => (s.onchange = async () => { await api("/api/orders/" + s.dataset.order, { method: "PATCH", body: { status: s.value } }); toast("Commande mise à jour ✓"); refreshBadges(); }));
}

// ---------------------------------------------------------------------------
// Relances
// ---------------------------------------------------------------------------
async function renderFollowups(view) {
  const list = await api("/api/followups");
  const pending = list.filter((f) => f.status === "prévue" || f.status === "envoi");
  const done = list.filter((f) => !(f.status === "prévue" || f.status === "envoi"));
  const kind = { promesse: "Date promise", sans_date: "Sans date précise", silence: "Sans réponse" };
  const row = (f) => `
    <div class="item" style="cursor:default">
      <div class="body">
        <div class="title"><a href="#/chat/${encodeURIComponent(f.phone)}">${esc(f.contactName || "+" + f.phone)}</a> <span class="pill">${kind[f.kind] || esc(f.kind)}</span></div>
        <div class="sub" style="white-space:normal">${esc(f.reason)}</div>
        ${f.message ? `<div class="small muted" style="margin-top:4px">« ${esc(f.message.slice(0, 160))} »</div>` : ""}
        ${f.error && f.status !== "annulée" ? `<div class="small ko">${esc(f.error)}</div>` : ""}
      </div>
      <div class="meta">
        <span>${fmtDate(f.status === "envoyée" ? f.sentAt : f.dueAt)}</span>
        <span class="pill ${f.status === "prévue" ? "orange" : f.status === "envoyée" ? (f.answered ? "green" : "blue") : f.status === "échec" ? "red" : ""}">${f.status === "envoyée" && f.answered ? "répondue" : esc(f.status)}</span>
        ${f.status === "prévue" ? `<button class="btn sm ghost" data-cancel="${f.id}">Annuler</button>` : ""}
      </div>
    </div>`;
  view.innerHTML = `
    <p class="intro">L'agent relance les clients qui ont promis d'acheter ou de payer à une date, ceux qui n'ont pas donné de date précise, et ceux qui ne répondent plus. <a href="#/followup-settings">Réglages</a></p>
    <h3>À venir</h3>
    <div class="list">${pending.length ? pending.map(row).join("") : '<div class="empty">Aucune relance prévue.</div>'}</div>
    <h3>Historique</h3>
    <div class="list">${done.length ? done.slice(0, 100).map(row).join("") : '<div class="empty">Aucune relance envoyée.</div>'}</div>`;
  $$("[data-cancel]", view).forEach((b) => (b.onclick = async () => { await api("/api/followups/" + b.dataset.cancel, { method: "PATCH", body: { status: "annulée" } }); toast("Relance annulée"); route(); }));
}

function renderTakeover(view) {
  const t = settings.takeover || {};
  view.innerHTML = `
    <div class="card">
      <label class="switch"><span>Reprise en main automatique<small>Quand vous écrivez à un client, l'agent vous laisse la conversation</small></span><input type="checkbox" id="h-enabled" ${t.enabled !== false ? "checked" : ""}></label>
    </div>
    <div class="card">
      <h2>Comment ça marche</h2>
      <p class="small">1. <b>Pendant que vous tapez</b> un message dans une conversation, l'agent n'envoie rien. S'il préparait une réponse, il l'abandonne.</p>
      <p class="small">2. <b>Dès que vous avez envoyé un message</b> au client, l'agent vous laisse la main.</p>
      <p class="small">3. <b>Quand le client écrit ensuite</b>, l'agent attend votre réponse. Si vous ne répondez pas dans le délai ci-dessous, il répond à votre place et reprend la conversation.</p>
      <div class="row">
        <div><label for="h-pause">Délai avant que l'agent réponde <span class="hint">(minutes)</span></label><input type="number" id="h-pause" min="1" max="1440" value="${t.pauseMinutes ?? 10}"></div>
        <div><label for="h-typing">Pause pendant que vous tapez <span class="hint">(secondes)</span></label><input type="number" id="h-typing" min="15" max="600" value="${t.typingSeconds ?? 90}"></div>
      </div>
      <p class="small muted">Vous pouvez aussi rendre la main à tout moment depuis la conversation, ou couper l'agent pour un client avec l'interrupteur « Agent ». Les messages envoyés depuis votre téléphone comptent aussi, si votre fournisseur WhatsApp les transmet.</p>
      <div class="actions"><button class="btn" id="h-save">Enregistrer</button></div>
    </div>`;
  $("#h-save").onclick = (e) => busy(e.currentTarget, () => saveSettings({
    takeover: { enabled: $("#h-enabled").checked, pauseMinutes: Math.max(1, +$("#h-pause").value || 10), typingSeconds: Math.max(15, +$("#h-typing").value || 90) },
  }));
}

async function renderFollowupSettings(view) {
  const f = settings.followups;
  view.innerHTML = `
    <div class="card">
      <label class="switch"><span>Relances automatiques<small>Activer toutes les relances</small></span><input type="checkbox" id="f-enabled" ${f.enabled ? "checked" : ""}></label>
      <label class="switch"><span>Relancer les clients qui ne répondent plus</span><input type="checkbox" id="f-silence" ${f.autoSilence ? "checked" : ""}></label>
    </div>
    <div class="card">
      <div class="row">
        <div><label for="f-delay">Délai si le client n'a pas donné de date <span class="hint">(heures)</span></label><input type="number" id="f-delay" min="1" value="${f.defaultDelayHours}"></div>
        <div><label for="f-silence-h">Relancer après un silence de <span class="hint">(heures)</span></label><input type="number" id="f-silence-h" min="1" value="${f.silenceHours}"></div>
        <div><label for="f-max">Relances maximum par client <span class="hint">(sans réponse)</span></label><input type="number" id="f-max" min="1" max="10" value="${f.maxPerClient}"></div>
      </div>
      <div class="row">
        <div><label for="f-from">Envoyer à partir de <span class="hint">(heure)</span></label><input type="number" id="f-from" min="0" max="23" value="${f.sendFrom}"></div>
        <div><label for="f-to">Jusqu'à <span class="hint">(heure)</span></label><input type="number" id="f-to" min="1" max="24" value="${f.sendTo}"></div>
        <div><label for="f-tz">Fuseau horaire</label><input type="text" id="f-tz" value="${esc(settings.timezone)}"></div>
      </div>
      <div class="actions"><button class="btn" id="f-save">Enregistrer</button></div>
    </div>`;
  $("#f-save").onclick = (e) => busy(e.currentTarget, () => saveSettings({
    timezone: $("#f-tz").value.trim() || TZ,
    followups: { enabled: $("#f-enabled").checked, autoSilence: $("#f-silence").checked, defaultDelayHours: +$("#f-delay").value || 48, silenceHours: +$("#f-silence-h").value || 24, maxPerClient: +$("#f-max").value || 3, sendFrom: +$("#f-from").value, sendTo: +$("#f-to").value || 20 },
  }));
}

// ---------------------------------------------------------------------------
// Plus
// ---------------------------------------------------------------------------
function renderMore(view) {
  view.innerHTML = `<div class="menu-grid">${MORE_PAGES.map((k) => `<a href="#/${k}">${icon(PAGES[k].icon)}${PAGES[k].title}<span>${PAGES[k].desc}</span></a>`).join("")}
    <a href="#/logout">${icon("out")}Se déconnecter<span>Quitter l'administration</span></a></div>`;
}

// ---------------------------------------------------------------------------
// Instructions
// ---------------------------------------------------------------------------
function renderInstructions(view) {
  view.innerHTML = `
    <p class="intro">Expliquez à l'agent comment vendre, comme à un nouveau vendeur : ton, promotions, livraison, paiement, ce qu'il doit dire ou éviter.</p>
    <div class="card">
      <label for="i-name" style="margin-top:0">Nom de la boutique</label>
      <input type="text" id="i-name" value="${esc(settings.businessName)}">
      <label for="i-text">Instructions</label>
      <textarea id="i-text" class="tall">${esc(settings.instructions)}</textarea>
      <label for="i-history">Mémoire de conversation <span class="hint">(nombre de derniers messages relus)</span></label>
      <input type="number" id="i-history" min="6" max="200" value="${settings.historyLimit}" style="max-width:160px">
      <div class="actions"><button class="btn" id="i-save">Enregistrer</button></div>
    </div>`;
  $("#i-save").onclick = (e) => busy(e.currentTarget, () => saveSettings({ businessName: $("#i-name").value, instructions: $("#i-text").value, historyLimit: +$("#i-history").value || 40 }));
}

// ---------------------------------------------------------------------------
// Produits
// ---------------------------------------------------------------------------
async function renderProducts(view) {
  const list = await api("/api/products");
  view.innerHTML = `
    <div class="card">
      <h2 id="p-title">Ajouter un produit</h2>
      <input type="hidden" id="p-id">
      <div class="row">
        <div><label for="p-name">Nom</label><input type="text" id="p-name"></div>
        <div><label for="p-price">Prix</label><input type="number" id="p-price" step="any" inputmode="decimal"></div>
        <div><label for="p-currency">Devise</label><input type="text" id="p-currency" placeholder="USD, FC, FCFA, €…"></div>
        <div><label for="p-stock">Stock <span class="hint">(facultatif)</span></label><input type="number" id="p-stock" inputmode="numeric"></div>
      </div>
      <label for="p-desc">Description <span class="hint">(tailles, couleurs, arguments de vente)</span></label>
      <textarea id="p-desc"></textarea>
      <label for="p-link">Lien de la page du produit <span class="hint">(facultatif)</span></label>
      <input type="url" id="p-link" placeholder="https://maboutique.com/produit">
      <label>Photos <span class="hint">(l'agent peut les envoyer au client)</span></label>
      <div class="media-grid" id="p-images"></div>
      <div class="row media-add">
        <input type="url" id="p-image-url" placeholder="Coller le lien d'une photo">
        <button class="btn sm ghost" id="p-image-add" type="button">Ajouter le lien</button>
        <label class="btn sm ghost">${icon("image")} Choisir une photo<input type="file" id="p-image-file" accept="image/*" hidden></label>
      </div>
      <label>Vidéos courtes</label>
      <div class="media-grid" id="p-videos"></div>
      <div class="row media-add">
        <input type="url" id="p-video-url" placeholder="Coller le lien d'une vidéo (.mp4)">
        <button class="btn sm ghost" id="p-video-add" type="button">Ajouter le lien</button>
        <label class="btn sm ghost">${icon("play")} Choisir une vidéo<input type="file" id="p-video-file" accept="video/mp4,video/*" hidden></label>
      </div>
      <p class="small muted">Vidéo envoyée depuis l'appareil : 4 Mo maximum (environ 20 à 30 secondes). Pour une vidéo plus longue, collez un lien direct vers le fichier .mp4.</p>
      <label class="switch"><span>Disponible à la vente</span><input type="checkbox" id="p-available" checked></label>
      <div class="actions"><button class="btn" id="p-save">Enregistrer</button><button class="btn ghost hidden" id="p-cancel">Annuler</button></div>
    </div>
    <div class="list">${list.length ? list.map((p) => `
      <div class="item" data-edit="${p.id}">
        ${p.images?.[0] ? `<img class="thumb" src="${esc(p.images[0])}" alt="" loading="lazy">` : ""}
        <div class="body"><div class="title">${esc(p.name)} ${p.available ? "" : '<span class="pill">masqué</span>'}</div><div class="sub">${p.images?.length ? `📷 ${p.images.length} ` : ""}${p.videos?.length ? `🎬 ${p.videos.length} ` : ""}${esc(p.description)}</div></div>
        <div class="meta"><b style="color:var(--text);font-size:14px">${p.price === "" ? "Sur demande" : `${num(p.price)} ${esc(p.currency)}`}</b>${p.stock !== "" ? `<span>stock ${esc(p.stock)}</span>` : ""}</div>
      </div>`).join("") : '<div class="empty">Aucun produit. Vous pouvez aussi envoyer un PDF dans Documents.</div>'}</div>`;
  let images = [], videos = [];
  const drawMedia = () => {
    const tile = (url, kind, i) => `<div class="media-tile">${kind === "v" ? `<video src="${esc(url)}" preload="metadata" muted></video>` : `<img src="${esc(url)}" alt="">`}<button type="button" data-rm="${kind}${i}" aria-label="Retirer">×</button></div>`;
    $("#p-images").innerHTML = images.map((u, i) => tile(u, "i", i)).join("") || '<span class="small muted">Aucune photo</span>';
    $("#p-videos").innerHTML = videos.map((u, i) => tile(u, "v", i)).join("") || '<span class="small muted">Aucune vidéo</span>';
    $$("[data-rm]", view).forEach((b) => (b.onclick = () => {
      const i = +b.dataset.rm.slice(1);
      if (b.dataset.rm[0] === "v") videos = videos.filter((_, k) => k !== i);
      else images = images.filter((_, k) => k !== i);
      drawMedia();
    }));
  };
  const addUrl = (input, kind, max) => {
    const v = $(input).value.trim();
    if (!/^https?:\/\//.test(v)) return toast("Collez un lien qui commence par https://", true);
    const arr = kind === "v" ? videos : images;
    if (arr.length >= max) return toast(`${max} maximum`, true);
    arr.push(v);
    $(input).value = "";
    drawMedia();
  };
  $("#p-image-add").onclick = () => addUrl("#p-image-url", "i", 6);
  $("#p-video-add").onclick = () => addUrl("#p-video-url", "v", 3);
  const upload = async (file, kind, max) => {
    const arr = kind === "v" ? videos : images;
    if (arr.length >= max) throw new Error(`${max} maximum`);
    const dataUrl = kind === "v" ? await readAsDataUrl(file) : await shrinkImage(file, 1600);
    if (dataUrl.length > 5.7e6) throw new Error("Fichier trop lourd (4 Mo maximum). Collez plutôt un lien.");
    const r = await api("/api/uploads", { method: "POST", body: { dataUrl } });
    (kind === "v" ? videos : images).push(r.url);
    drawMedia();
  };
  $("#p-image-file").onchange = async (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) await upload(f, "i", 6).then(() => toast("Photo ajoutée ✓")).catch((err) => toast(err.message, true)); };
  $("#p-video-file").onchange = async (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) { toast("Envoi de la vidéo…"); await upload(f, "v", 3).then(() => toast("Vidéo ajoutée ✓")).catch((err) => toast(err.message, true)); } };
  const fill = (p) => {
    images = [...(p?.images || [])];
    videos = [...(p?.videos || [])];
    $("#p-link").value = p?.link || "";
    drawMedia();
    $("#p-id").value = p?.id || ""; $("#p-name").value = p?.name || ""; $("#p-price").value = p?.price ?? ""; $("#p-currency").value = p?.currency || "";
    $("#p-stock").value = p?.stock ?? ""; $("#p-desc").value = p?.description || ""; $("#p-available").checked = p ? p.available : true;
    $("#p-title").textContent = p ? "Modifier le produit" : "Ajouter un produit";
    $("#p-cancel").classList.toggle("hidden", !p);
    if ($("#p-delete")) $("#p-delete").remove();
    if (p) {
      $("#p-cancel").insertAdjacentHTML("afterend", '<button class="btn danger" id="p-delete" style="margin-left:auto">Supprimer</button>');
      $("#p-delete").onclick = async () => { if (!confirm("Supprimer ce produit ?")) return; await api("/api/products/" + p.id, { method: "DELETE" }); toast("Produit supprimé"); route(); };
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  };
  $$("[data-edit]", view).forEach((el) => (el.onclick = () => fill(list.find((p) => p.id === el.dataset.edit))));
  $("#p-cancel").onclick = () => fill(null);
  drawMedia();
  $("#p-save").onclick = (e) => busy(e.currentTarget, async () => {
    const id = $("#p-id").value;
    const body = { name: $("#p-name").value, price: $("#p-price").value, currency: $("#p-currency").value, stock: $("#p-stock").value, description: $("#p-desc").value, available: $("#p-available").checked, link: $("#p-link").value.trim(), images, videos };
    await api(id ? "/api/products/" + id : "/api/products", { method: id ? "PUT" : "POST", body });
    toast("Produit enregistré ✓");
    route();
  });
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------
async function renderDocuments(view) {
  const list = await api("/api/documents");
  view.innerHTML = `
    <p class="intro">Envoyez un PDF ou un fichier texte (catalogue, liste de prix, conditions…) ou collez du texte. L'agent s'en sert pour répondre.</p>
    <div class="card">
      <h2>Envoyer un fichier</h2>
      <input type="file" id="d-file" accept=".pdf,.txt,.csv,.md,application/pdf,text/plain,text/csv" style="margin:10px 0">
      <p class="small muted" style="margin:0">PDF avec du texte (pas une photo scannée), 4 Mo maximum.</p>
      <div class="actions"><button class="btn" id="d-upload">Envoyer</button></div>
    </div>
    <div class="card">
      <h2>Ou coller du texte</h2>
      <label for="d-name">Titre</label><input type="text" id="d-name" placeholder="Prix de décembre">
      <label for="d-text">Contenu</label><textarea id="d-text"></textarea>
      <div class="actions"><button class="btn" id="d-add">Ajouter</button></div>
    </div>
    ${list.map((d) => `
      <div class="card">
        <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start">
          <div><b>${esc(d.name)}</b><div class="small muted">${num(d.chars)} caractères${d.truncated ? " (tronqué)" : ""} · ${fmtDate(d.createdAt)}</div></div>
          <button class="btn sm danger" data-del="${d.id}">Supprimer</button>
        </div>
        <label class="switch"><span>Utilisé par l'agent</span><input type="checkbox" data-on="${d.id}" ${d.enabled !== false ? "checked" : ""}></label>
        <details><summary class="small">Aperçu</summary><p class="small muted" style="white-space:pre-wrap">${esc(d.preview)}…</p></details>
      </div>`).join("")}`;
  $("#d-upload").onclick = (e) => busy(e.currentTarget, async () => {
    const file = $("#d-file").files[0];
    if (!file) throw new Error("Choisissez un fichier");
    if (file.size > 4 * 1024 * 1024) throw new Error("Fichier trop lourd (4 Mo maximum)");
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const d = await api("/api/documents", { method: "POST", body: { name: file.name, mime: file.type, contentBase64: btoa(bin) } });
    toast(`Document ajouté ✓ (${num(d.chars)} caractères lus)`);
    route();
  });
  $("#d-add").onclick = (e) => busy(e.currentTarget, async () => {
    await api("/api/documents", { method: "POST", body: { name: $("#d-name").value || "Texte", text: $("#d-text").value } });
    toast("Texte ajouté ✓");
    route();
  });
  $$("[data-on]", view).forEach((c) => (c.onchange = () => api("/api/documents/" + c.dataset.on, { method: "PATCH", body: { enabled: c.checked } }).then(() => toast("Enregistré ✓"))));
  $$("[data-del]", view).forEach((b) => (b.onclick = async () => { if (!confirm("Supprimer ce document ?")) return; await api("/api/documents/" + b.dataset.del, { method: "DELETE" }); route(); }));
}

// ---------------------------------------------------------------------------
// Sites web
// ---------------------------------------------------------------------------
async function renderSources(view) {
  const list = await api("/api/sources");
  view.innerHTML = `
    <p class="intro">Ajoutez les liens de votre site (accueil, catalogue, livraison, FAQ…). L'agent lit ces pages et les relit chaque jour.</p>
    <div class="card">
      <label for="s-url" style="margin-top:0">Lien de la page</label>
      <input type="url" id="s-url" placeholder="https://www.maboutique.com/produits" inputmode="url">
      <div class="actions"><button class="btn" id="s-add">Ajouter</button></div>
    </div>
    ${list.map((s) => `
      <div class="card">
        <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start">
          <div style="min-width:0"><b>${esc(s.title || s.url)}</b><div class="small" style="overflow-wrap:anywhere"><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.url)}</a></div></div>
          <div style="display:flex;gap:6px;flex:none"><button class="btn sm ghost" data-refresh="${s.id}">Relire</button><button class="btn sm danger" data-del="${s.id}">Retirer</button></div>
        </div>
        <p class="small" style="margin-bottom:0">${s.error ? `<span class="pill red">Erreur : ${esc(s.error)}</span>` : `<span class="pill green">${num(s.chars)} caractères lus</span>`} <span class="muted">· ${fmtDate(s.fetchedAt)}</span></p>
      </div>`).join("")}`;
  $("#s-add").onclick = (e) => busy(e.currentTarget, async () => {
    const s = await api("/api/sources", { method: "POST", body: { url: $("#s-url").value } });
    toast(s.error ? "Ajouté, mais la page n'a pas pu être lue : " + s.error : "Page ajoutée ✓", !!s.error);
    route();
  });
  $$("[data-refresh]", view).forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/sources/${b.dataset.refresh}/refresh`, { method: "POST" }); toast("Page relue ✓"); route(); })));
  $$("[data-del]", view).forEach((b) => (b.onclick = async () => { await api("/api/sources/" + b.dataset.del, { method: "DELETE" }); route(); }));
}

// ---------------------------------------------------------------------------
// Apprentissage
// ---------------------------------------------------------------------------
async function renderLearning(view) {
  const list = await api("/api/knowledge");
  const proposed = list.filter((k) => k.status === "proposée");
  const valid = list.filter((k) => k.status === "validée");
  const card = (k) => `
    <div class="card" data-k="${k.id}">
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px">${k.count > 1 ? `<span class="pill blue">demandée ${k.count} fois</span>` : ""}<span class="pill">${k.origin === "admin" ? "d'après votre réponse" : k.origin === "agent" ? "proposée par l'agent" : "ajoutée"}</span></div>
      <label style="margin-top:4px">Question</label><input type="text" class="k-q" value="${esc(k.question)}">
      <label>Réponse</label><textarea class="k-a" style="min-height:90px">${esc(k.answer)}</textarea>
      <div class="actions">
        ${k.status === "proposée" ? '<button class="btn sm k-ok">Valider</button>' : '<button class="btn sm k-save">Enregistrer</button>'}
        <button class="btn sm danger k-del">${k.status === "proposée" ? "Rejeter" : "Supprimer"}</button>
      </div>
    </div>`;
  view.innerHTML = `
    <p class="intro">L'agent apprend des questions fréquentes : il propose des réponses (et reprend celles que vous écrivez vous-même aux clients). Une fois validées, elles servent à toutes les IA pour tous les clients.</p>
    <h3>À valider (${proposed.length})</h3>
    ${proposed.length ? proposed.map(card).join("") : '<div class="card empty">Rien à valider pour l\'instant.</div>'}
    <h3>Réponses validées (${valid.length})</h3>
    <div class="card">
      <h2>Ajouter une réponse</h2>
      <label for="k-new-q">Question</label><input type="text" id="k-new-q" placeholder="Livrez-vous en province ?">
      <label for="k-new-a">Réponse</label><textarea id="k-new-a" style="min-height:90px"></textarea>
      <div class="actions"><button class="btn sm" id="k-add">Ajouter</button></div>
    </div>
    ${valid.map(card).join("")}`;
  $("#k-add").onclick = (e) => busy(e.currentTarget, async () => { await api("/api/knowledge", { method: "POST", body: { question: $("#k-new-q").value, answer: $("#k-new-a").value } }); toast("Réponse ajoutée ✓"); route(); });
  $$("[data-k]", view).forEach((el) => {
    const id = el.dataset.k;
    const body = (extra = {}) => ({ question: $(".k-q", el).value, answer: $(".k-a", el).value, ...extra });
    $(".k-ok", el)?.addEventListener("click", (e) => busy(e.currentTarget, async () => { await api("/api/knowledge/" + id, { method: "PATCH", body: body({ status: "validée" }) }); toast("Réponse validée ✓"); route(); }));
    $(".k-save", el)?.addEventListener("click", (e) => busy(e.currentTarget, async () => { await api("/api/knowledge/" + id, { method: "PATCH", body: body() }); toast("Enregistré ✓"); }));
    $(".k-del", el).onclick = async () => { await api("/api/knowledge/" + id, { method: "DELETE" }); route(); };
  });
}

// ---------------------------------------------------------------------------
// Intelligence artificielle
// ---------------------------------------------------------------------------
async function renderAI(view) {
  const status = await api("/api/status");
  const st = (p) => (status.ready.ia[p] ? '<span class="pill green">clé enregistrée</span>' : '<span class="pill">non configuré</span>');
  view.innerHTML = `
    <div class="card">
      <label for="a-main" style="margin-top:0">IA principale</label>
      <select id="a-main">${Object.entries(LABELS).map(([k, l]) => `<option value="${k}" ${settings.aiProvider === k ? "selected" : ""}>${l}</option>`).join("")}</select>
      <label class="switch"><span>Secours automatique<small>Si l'IA principale ne répond pas, une autre IA configurée prend le relais.</small></span><input type="checkbox" id="a-fallback" ${settings.aiFallback ? "checked" : ""}></label>
    </div>
    <div class="card">
      <h2>Claude (Anthropic) ${st("claude")}</h2>
      <label for="a-claude-key">Clé API <span class="hint">(console.anthropic.com)</span></label><input type="password" id="a-claude-key" value="${esc(settings.ai.claude.apiKey)}" placeholder="sk-ant-…" autocomplete="off">
      <div class="row">
        <div><label for="a-claude-model">Modèle</label><select id="a-claude-model">${options(MODEL_LISTS.claude, settings.ai.claude.model)}</select></div>
        <div><label for="a-claude-effort">Réflexion</label><select id="a-claude-effort">${[["low", "Rapide (conseillé)"], ["medium", "Moyenne"], ["high", "Approfondie"]].map(([v, l]) => `<option value="${v}" ${settings.ai.claude.effort === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
      </div>
    </div>
    <div class="card">
      <h2>ChatGPT (OpenAI) ${st("openai")}</h2>
      <label for="a-openai-key">Clé API <span class="hint">(platform.openai.com)</span></label><input type="password" id="a-openai-key" value="${esc(settings.ai.openai.apiKey)}" placeholder="sk-…" autocomplete="off">
      <label for="a-openai-model">Modèle</label><select id="a-openai-model">${options(MODEL_LISTS.openai, settings.ai.openai.model)}</select>
      <p class="small muted">Une clé OpenAI permet aussi de transcrire les vocaux et de répondre en vocal.</p>
    </div>
    <div class="card">
      <h2>Gemini (Google) ${st("gemini")}</h2>
      <label for="a-gemini-key">Clé API <span class="hint">(aistudio.google.com)</span></label><input type="password" id="a-gemini-key" value="${esc(settings.ai.gemini.apiKey)}" placeholder="AIza…" autocomplete="off">
      <label for="a-gemini-model">Modèle</label><select id="a-gemini-model">${options(MODEL_LISTS.gemini, settings.ai.gemini.model)}</select>
    </div>
    <div class="actions"><button class="btn" id="a-save">Enregistrer</button></div>
    <p class="small muted">Les clés restent sur le serveur et ne sont jamais réaffichées en entier.</p>`;
  loadModels("a-claude-model", "claude", (id) => /^claude-/.test(id));
  loadModels("a-openai-model", "openai", (id) => /^(gpt-|o\d|chatgpt)/.test(id) && !/audio|realtime|transcribe|tts|image|embedding|search|moderation|whisper|dall|codex/.test(id));
  loadModels("a-gemini-model", "gemini", (id) => !/embedding|image|tts|aqa/.test(id));
  $("#a-save").onclick = (e) => busy(e.currentTarget, async () => {
    await saveSettings({
      aiProvider: $("#a-main").value,
      aiFallback: $("#a-fallback").checked,
      ai: {
        claude: { apiKey: $("#a-claude-key").value.trim(), model: $("#a-claude-model").value.trim(), effort: $("#a-claude-effort").value },
        openai: { apiKey: $("#a-openai-key").value.trim(), model: $("#a-openai-model").value.trim() },
        gemini: { apiKey: $("#a-gemini-key").value.trim(), model: $("#a-gemini-model").value.trim() },
      },
    });
    route();
  });
}

// ---------------------------------------------------------------------------
// WhatsApp
// ---------------------------------------------------------------------------
const WA_PROVIDERS = [
  ["whapi", "Whapi.Cloud (QR code)"],
  ["evolution", "Evolution API (votre serveur)"],
  ["whatixo", "Whatixo (clé API)"],
  ["meta", "API officielle WhatsApp (Meta)"],
];

async function renderWhatsApp(view) {
  const status = await api("/api/status");
  const w = settings.whatixo;
  const m = settings.meta;
  const wh = settings.whapi || {};
  const ev = settings.evolution || {};
  const hookBody = '{"source": "whatixo", "telephone": "{{phone}}", "nom": "{{name}}", "message": "{{message}}"}';
  view.innerHTML = `
    <div class="card">
      <label for="w-provider" style="margin-top:0">Fournisseur</label>
      <select id="w-provider">${WA_PROVIDERS.map(([v, l]) => `<option value="${v}" ${settings.provider === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <p class="small" style="margin-bottom:0">${status.ready.whatsapp ? '<span class="pill green">Envoi configuré</span>' : '<span class="pill orange">Envoi à configurer</span>'} ${status.lastWebhook ? `<span class="pill green">Dernier message reçu : ${fmtDate(status.lastWebhook.at)}</span>` : '<span class="pill">Aucun message reçu</span>'}</p>
      ${status.lastWebhook ? `<details class="small" style="margin-top:8px"><summary>Contenu du dernier message reçu${status.lastWebhook.rejected || status.lastWebhook.ignored ? ` (${esc(status.lastWebhook.rejected || status.lastWebhook.ignored)})` : ""}</summary><pre style="white-space:pre-wrap;word-break:break-all;margin:8px 0 0">${esc(JSON.stringify(status.lastWebhook.body, null, 2).slice(0, 2000))}</pre></details>` : ""}
    </div>
    <div id="w-whatixo" class="${settings.provider === "whatixo" ? "" : "hidden"}">
      <div class="card">
        <h2>1. Envoyer les réponses</h2>
        <p class="small muted">Dans Whatixo : ⚙ › Intégrations &amp; API. Copiez la clé (wtx_…) et l'identifiant du numéro (deviceId).</p>
        <label for="w-key">Clé API Whatixo</label><input type="password" id="w-key" value="${esc(w.apiKey)}" placeholder="wtx_…" autocomplete="off">
        <label for="w-device">Identifiant du numéro (deviceId)</label><input type="text" id="w-device" value="${esc(w.deviceId)}" placeholder="8f2c1a7e-…">
        <details style="margin-top:14px"><summary class="small">Réglages avancés</summary>
          <label for="w-url">URL d'envoi</label><input type="url" id="w-url" value="${esc(w.sendUrl)}">
          <div class="row"><div><label for="w-header">En-tête de la clé</label><input type="text" id="w-header" value="${esc(w.authHeader)}"></div><div><label for="w-prefix">Préfixe</label><input type="text" id="w-prefix" value="${esc(w.authPrefix)}"></div></div>
          <label for="w-body">Corps (texte)</label><textarea id="w-body" class="mono" style="min-height:70px">${esc(w.bodyTemplate)}</textarea>
          <label for="w-audio-url">URL d'envoi des vocaux</label><input type="url" id="w-audio-url" value="${esc(w.audioSendUrl)}">
          <label for="w-media-body">Corps (photo ou vidéo de produit)</label><textarea id="w-media-body" class="mono" style="min-height:70px">${esc(w.mediaBodyTemplate || "")}</textarea>
          <label for="w-audio-body">Corps (vocal)</label><textarea id="w-audio-body" class="mono" style="min-height:70px">${esc(w.audioBodyTemplate)}</textarea>
          <div class="row">
            <div><label for="w-from">Champ du numéro reçu</label><input type="text" id="w-from" value="${esc(w.fromPath)}" placeholder="auto"></div>
            <div><label for="w-text">Champ du texte reçu</label><input type="text" id="w-text" value="${esc(w.textPath)}" placeholder="auto"></div>
            <div><label for="w-name">Champ du nom reçu</label><input type="text" id="w-name" value="${esc(w.namePath)}" placeholder="auto"></div>
            <div><label for="w-audio">Champ du lien vocal reçu</label><input type="text" id="w-audio" value="${esc(w.audioUrlPath)}" placeholder="auto"></div>
            <div><label for="w-image">Champ du lien photo reçu</label><input type="text" id="w-image" value="${esc(w.imageUrlPath || "")}" placeholder="auto"></div>
          </div>
        </details>
      </div>
      <div class="card">
        <h2>2. Recevoir les messages</h2>
        <ol class="steps small">
          <li>Dans Whatixo, ouvrez <b>Workflows</b> et créez un workflow.</li>
          <li>Déclencheur : <b>Mot-clé WhatsApp</b>, règle qui accepte tous les messages.</li>
          <li>Action : <b>Tirer un webhook</b> vers cette adresse :</li>
        </ol>
        <div class="copy-row"><code id="w-hook">${esc(status.webhooks.whatixo)}</code><button class="btn sm ghost" data-copy="w-hook">Copier</button></div>
        <p class="small" style="margin:10px 0 6px">avec ce corps JSON :</p>
        <div class="copy-row"><code id="w-hook-body">${esc(hookBody)}</code><button class="btn sm ghost" data-copy="w-hook-body">Copier</button></div>
        <label for="w-secret">Secret du webhook <span class="hint">(conseillé : ajoutez-le à l'adresse en ?secret=…)</span></label>
        <input type="password" id="w-secret" value="${esc(w.webhookSecret)}" autocomplete="off">
      </div>
    </div>
    <div id="w-whapi" class="card ${settings.provider === "whapi" ? "" : "hidden"}">
      <h2>Whapi.Cloud</h2>
      <ol class="steps small">
        <li>Sur <b>whapi.cloud</b>, créez un compte puis un canal, et scannez le QR code avec WhatsApp (Appareils connectés).</li>
        <li>Copiez le <b>jeton (Token)</b> du canal et collez-le ici.</li>
        <li>Appuyez sur <b>Brancher automatiquement</b> : les messages reçus arriveront sur votre agent, vocaux et photos compris.</li>
      </ol>
      <label for="wh-token">Jeton (Token) Whapi</label><input type="password" id="wh-token" value="${esc(wh.token || "")}" autocomplete="off">
      <label for="wh-secret">Secret du webhook <span class="hint">(facultatif, ajouté à l'adresse)</span></label><input type="password" id="wh-secret" value="${esc(wh.webhookSecret || "")}" autocomplete="off">
      <details style="margin-top:14px"><summary class="small">Réglage manuel</summary>
        <p class="small">Dans le canal Whapi › Settings › Webhooks : collez cette adresse, mode <b>Body</b>, événement <b>messages</b> en <b>POST</b>. Activez aussi <b>Auto Download</b> pour les vocaux et les photos.</p>
        <div class="copy-row"><code id="w-whapi-hook">${esc(status.webhooks.whapi || "")}</code><button class="btn sm ghost" data-copy="w-whapi-hook">Copier</button></div>
        <label for="wh-url">Adresse de l'API</label><input type="url" id="wh-url" value="${esc(wh.apiUrl || "https://gate.whapi.cloud")}">
      </details>
      <div class="actions"><button class="btn ghost" data-connect="whapi">Brancher automatiquement</button><button class="btn ghost" id="wh-check">Vérifier chez Whapi</button></div>
      <div id="wh-check-out" class="small"></div>
    </div>
    <div id="w-evolution" class="card ${settings.provider === "evolution" ? "" : "hidden"}">
      <h2>Evolution API (votre serveur)</h2>
      <p class="small muted">Installez Evolution API (version 2) sur votre VPS, puis renseignez son adresse, sa clé et un nom d'instance (par exemple boutique). Le numéro se relie juste en dessous.</p>
      <label for="ev-url">Adresse du serveur</label><input type="url" id="ev-url" value="${esc(ev.apiUrl || "")}" placeholder="https://evolution.mondomaine.com">
      <label for="ev-key">Clé API (AUTHENTICATION_API_KEY)</label><input type="password" id="ev-key" value="${esc(ev.apiKey || "")}" autocomplete="off">
      <label for="ev-instance">Nom de l'instance</label><input type="text" id="ev-instance" value="${esc(ev.instance || "")}" placeholder="boutique">
      <label for="ev-secret">Secret du webhook <span class="hint">(facultatif, ajouté à l'adresse)</span></label><input type="password" id="ev-secret" value="${esc(ev.webhookSecret || "")}" autocomplete="off">
      <details style="margin-top:14px"><summary class="small">Réglage manuel</summary>
        <p class="small">Webhook de l'instance : cette adresse, événement <b>MESSAGES_UPSERT</b>, « Webhook Base64 » activé.</p>
        <div class="copy-row"><code id="w-evo-hook">${esc(status.webhooks.evolution || "")}</code><button class="btn sm ghost" data-copy="w-evo-hook">Copier</button></div>
      </details>
      <div class="actions"><button class="btn ghost" data-connect="evolution">Brancher automatiquement</button></div>
    </div>
    <div id="w-evo-link" class="card ${settings.provider === "evolution" ? "" : "hidden"}">
      <h2>Relier votre numéro WhatsApp</h2>
      <p class="small">État : <span id="ev-state" class="pill">…</span></p>
      <p class="small muted">Sur ce téléphone, le plus simple est le <b>code</b> : WhatsApp › ⋮ › Appareils connectés › Connecter un appareil › <b>Connecter avec un numéro de téléphone</b>, puis tapez le code affiché ici.</p>
      <label for="ev-number">Votre numéro WhatsApp (indicatif, sans +)</label><input type="text" id="ev-number" inputmode="tel" placeholder="243812345678">
      <div class="actions"><button class="btn" id="ev-pair">Obtenir un code</button><button class="btn ghost" id="ev-qr">Afficher le QR code</button><button class="btn ghost" id="ev-logout">Déconnecter</button></div>
      <div id="ev-out" style="text-align:center"></div>
    </div>
    <div id="w-meta" class="card ${settings.provider === "meta" ? "" : "hidden"}">
      <h2>API officielle WhatsApp Cloud</h2>
      <p class="small">Adresse de rappel à coller dans Meta for Developers :</p>
      <div class="copy-row"><code id="w-meta-hook">${esc(status.webhooks.meta)}</code><button class="btn sm ghost" data-copy="w-meta-hook">Copier</button></div>
      <div class="row">
        <div><label for="m-token">Jeton d'accès</label><input type="password" id="m-token" value="${esc(m.accessToken)}" autocomplete="off"></div>
        <div><label for="m-phone">Phone number ID</label><input type="text" id="m-phone" value="${esc(m.phoneNumberId)}"></div>
        <div><label for="m-verify">Jeton de vérification</label><input type="text" id="m-verify" value="${esc(m.verifyToken)}"></div>
        <div><label for="m-secret">Clé secrète de l'app</label><input type="password" id="m-secret" value="${esc(m.appSecret)}" autocomplete="off"></div>
      </div>
    </div>
    <div class="actions"><button class="btn" id="w-save">Enregistrer</button></div>
    <div class="card" style="margin-top:14px">
      <h2>Tester l'envoi</h2>
      <div class="row">
        <div><label for="t-phone">Numéro (international, sans +)</label><input type="text" id="t-phone" inputmode="tel" placeholder="243812345678"></div>
        <div><label for="t-text">Message</label><input type="text" id="t-text" value="Test de connexion de votre agent IA ✅"></div>
      </div>
      <div class="actions"><button class="btn ghost" id="t-send">Envoyer le test</button></div>
    </div>`;
  $("#w-provider").onchange = (e) => { for (const [v] of WA_PROVIDERS) $("#w-" + v).classList.toggle("hidden", e.target.value !== v); $("#w-evo-link").classList.toggle("hidden", e.target.value !== "evolution"); };
  // Evolution : relier le numéro depuis l'administration
  let evTimer = null;
  const evShow = (r) => {
    const st = $("#ev-state");
    if (!st) return;
    st.textContent = r.label || r.state;
    st.className = "pill " + (r.state === "open" ? "green" : r.state === "connecting" ? "orange" : "");
    if (r.state === "open") { $("#ev-out").innerHTML = '<p class="pill green">WhatsApp est relié ✓</p>'; clearInterval(evTimer); return; }
    if (r.pairingCode) $("#ev-out").innerHTML = `<p class="small">Code à taper dans WhatsApp :</p><p style="font-size:30px;font-weight:700;letter-spacing:4px;margin:6px 0">${esc(r.pairingCode)}</p>`;
    else if (r.qr) $("#ev-out").innerHTML = `<img src="${esc(r.qr)}" alt="QR code WhatsApp" style="width:260px;max-width:100%;background:#fff;padding:8px;border-radius:8px">`;
  };
  const evCall = (action, extra = {}) => api("/api/whatsapp/session", { method: "POST", body: { provider: "evolution", action, ...extra } });
  const evWatch = () => { clearInterval(evTimer); evTimer = setInterval(async () => { if (!$("#ev-state")) return clearInterval(evTimer); try { const r = await evCall("state"); evShow({ ...r, ...(r.state === "open" ? {} : { qr: "", pairingCode: "" }) }); } catch {} }, 5000); };
  if (settings.provider === "evolution" && settings.evolution?.apiUrl) evCall("state").then(evShow).catch((err) => ($("#ev-state").textContent = err.message));
  $("#ev-pair").onclick = (e) => busy(e.currentTarget, async () => { await saveWhatsApp(); evShow(await evCall("pair", { number: $("#ev-number").value })); evWatch(); });
  $("#ev-qr").onclick = (e) => busy(e.currentTarget, async () => { await saveWhatsApp(); evShow(await evCall("qr")); evWatch(); });
  $("#ev-logout").onclick = (e) => busy(e.currentTarget, async () => { evShow(await evCall("logout")); $("#ev-out").innerHTML = ""; });
  $$("[data-copy]", view).forEach((b) => (b.onclick = () => { navigator.clipboard.writeText($("#" + b.dataset.copy).textContent); toast("Copié ✓"); }));
  async function saveWhatsApp() {
    for (const id of ["#w-body", "#w-audio-body", "#w-media-body"]) {
      try { JSON.parse($(id).value.replace(/\{\{\w+\}\}/g, "x")); } catch { throw new Error("Le corps de la requête n'est pas un JSON valide"); }
    }
    await saveSettings({
      provider: $("#w-provider").value,
      whatixo: {
        apiKey: $("#w-key").value.trim(), deviceId: $("#w-device").value.trim(), sendUrl: $("#w-url").value.trim(), authHeader: $("#w-header").value.trim(), authPrefix: $("#w-prefix").value,
        bodyTemplate: $("#w-body").value, audioSendUrl: $("#w-audio-url").value.trim(), audioBodyTemplate: $("#w-audio-body").value, mediaBodyTemplate: $("#w-media-body").value, webhookSecret: $("#w-secret").value.trim(),
        fromPath: $("#w-from").value.trim(), textPath: $("#w-text").value.trim(), namePath: $("#w-name").value.trim(), audioUrlPath: $("#w-audio").value.trim(), imageUrlPath: $("#w-image").value.trim(),
      },
      meta: { accessToken: $("#m-token").value.trim(), phoneNumberId: $("#m-phone").value.trim(), verifyToken: $("#m-verify").value.trim(), appSecret: $("#m-secret").value.trim() },
      whapi: { token: $("#wh-token").value.trim(), webhookSecret: $("#wh-secret").value.trim(), apiUrl: $("#wh-url").value.trim() || "https://gate.whapi.cloud" },
      evolution: { apiUrl: $("#ev-url").value.trim(), apiKey: $("#ev-key").value.trim(), instance: $("#ev-instance").value.trim(), webhookSecret: $("#ev-secret").value.trim() },
    });
  }
  $("#w-save").onclick = (e) => busy(e.currentTarget, async () => {
    await saveWhatsApp();
    route();
  });
  // Enregistre puis demande au fournisseur d'envoyer les messages reçus à ce site.
  $$("[data-connect]", view).forEach((b) => (b.onclick = (e) => busy(e.currentTarget, async () => {
    await saveWhatsApp();
    await api("/api/whatsapp/connect", { method: "POST", body: { provider: b.dataset.connect } });
    toast("Branché ✓ Envoyez un message à votre numéro pour tester.");
  })));
  if ($("#wh-check")) $("#wh-check").onclick = (e) => busy(e.currentTarget, async () => {
    const r = await api("/api/whatsapp/check");
    const hooks = Array.isArray(r.webhooks) ? r.webhooks : [];
    const expected = String(status.webhooks.whapi || "").split("?")[0];
    const good = hooks.some((h) => String(h.url || "").split("?")[0] === expected);
    $("#wh-check-out").innerHTML = `
      <p><b>État du canal :</b> ${esc(r.status || "inconnu")}</p>
      <p><b>Webhook chez Whapi :</b> ${hooks.length ? hooks.map((h) => `<br><code>${esc(h.url || "(vide)")}</code> ${esc(h.mode || "")} · ${esc(h.events || "")}`).join("") : esc(typeof r.webhooks === "string" ? r.webhooks : "aucun")}</p>
      <p>${good ? '<span class="pill green">Adresse correcte</span>' : `<span class="pill orange">Adresse attendue : ${esc(expected)}</span> Appuyez sur « Brancher automatiquement ».`}</p>
      <p><b>Téléchargement auto :</b> ${esc((r.autoDownload || []).join(", ") || "désactivé")}</p>`;
  });
  $("#t-send").onclick = (e) => busy(e.currentTarget, async () => { await api("/api/test/send", { method: "POST", body: { phone: $("#t-phone").value, text: $("#t-text").value } }); toast("Message envoyé ✓"); });
}

// ---------------------------------------------------------------------------
// Langues et vocaux
// ---------------------------------------------------------------------------
function renderVoice(view) {
  const f = settings.features;
  const sw = (id, title, sub, on) => `<label class="switch"><span>${title}${sub ? `<small>${sub}</small>` : ""}</span><input type="checkbox" id="${id}" ${on ? "checked" : ""}></label>`;
  view.innerHTML = `
    <div class="card">
      <h2>Langues</h2>
      ${sw("v-auto", "Répondre dans la langue du client", "Français, anglais, lingala, swahili…", f.autoLanguage !== false)}
      <label for="v-lang">Langue par défaut</label><select id="v-lang">${options(LANGUAGES, f.defaultLanguage)}</select>
    </div>
    <div class="card">
      <h2>Vocaux reçus</h2>
      ${sw("v-transcribe", "Transcrire les vocaux des clients", "Nécessite une clé OpenAI ou Gemini", f.transcription)}
      <div class="row">
        <div><label for="v-tprov">Service</label><select id="v-tprov">${[["auto", "Automatique"], ["openai", "OpenAI"], ["gemini", "Gemini"]].map(([v, l]) => `<option value="${v}" ${f.transcriptionProvider === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
        <div><label for="v-tmodel">Modèle OpenAI</label><select id="v-tmodel">${options(MODEL_LISTS.transcribe, f.transcriptionModel)}</select></div>
      </div>
    </div>
    <div class="card">
      <h2>Photos reçues</h2>
      ${sw("v-images", "Reconnaître les produits sur les photos", "L'IA décrit la photo et cherche le produit dans votre catalogue", f.imageRecognition !== false)}
      <label for="v-vision">IA qui analyse les photos</label>
      <select id="v-vision">${[["auto", "La même que pour les réponses"], ["claude", "Claude"], ["openai", "ChatGPT"], ["gemini", "Gemini"]].map(([v, l]) => `<option value="${v}" ${(f.visionProvider || "auto") === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <p class="small muted">Si l'IA choisie échoue, une autre IA configurée prend le relais. Essayez dans « Tester l'agent » avec le bouton photo.</p>
    </div>
    <div class="card">
      <h2>Façon d'écrire</h2>
      ${sw("v-split", "Plusieurs petits messages", "Comme un humain, au lieu d'un long message", f.splitMessages !== false)}
      ${sw("v-pause", "Pause entre les messages", "Le temps « d'écrire » chaque message (1 à 6 secondes)", f.typingPause !== false)}
      ${sw("v-pmedia", "Envoyer les photos et vidéos des produits", "Ajoutées dans Plus › Produits", f.productMedia !== false)}
    </div>
    <div class="card">
      <h2>Message d'attente</h2>
      ${sw("v-fallback", "Répondre même si l'IA ne marche pas", "Sans clé d'IA ou en cas de panne, ce message est envoyé (au plus une fois toutes les 6 heures par client)", f.fallbackEnabled !== false)}
      <label for="v-fbmsg">Message</label>
      <textarea id="v-fbmsg" rows="3">${esc(f.fallbackMessage ?? "")}</textarea>
    </div>
    <div class="card">
      <h2>Réponses vocales</h2>
      <label for="v-replies" style="margin-top:0">L'agent répond par vocal</label>
      <select id="v-replies">${[["never", "Jamais (texte uniquement)"], ["mirror", "Quand le client envoie un vocal"], ["always", "Toujours"]].map(([v, l]) => `<option value="${v}" ${f.voiceReplies === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <div class="row">
        <div><label for="v-tts">Modèle de voix OpenAI</label><select id="v-tts">${options(MODEL_LISTS.tts, f.ttsModel)}</select></div>
        <div><label for="v-voice">Voix</label><select id="v-voice">${options(TTS_VOICES, f.ttsVoice)}</select></div>
      </div>
      <p class="small muted">Nécessite une clé OpenAI. En cas d'échec, l'agent répond en texte.</p>
    </div>
    <div class="card">
      <h2>Ce que l'agent utilise</h2>
      ${sw("v-catalog", "Catalogue produits", "", f.useCatalog !== false)}
      ${sw("v-docs", "Documents (PDF, textes)", "", f.useDocuments !== false)}
      ${sw("v-sources", "Sites web", "", f.useSources !== false)}
      ${sw("v-knowledge", "Réponses validées", "Questions fréquentes apprises", f.useKnowledge !== false)}
      ${sw("v-learning", "Apprentissage", "L'agent propose de nouvelles réponses à valider", f.learning !== false)}
      ${sw("v-memory", "Mémoire des clients", "Fiche client et anciennes conversations", f.customerMemory !== false)}
    </div>
    <div class="card">
      <h2>Appels</h2>
      <p class="small muted" style="margin:0">Les appels vocaux ne sont pas encore disponibles : l'API Whatixo ne propose pas d'appels.</p>
    </div>
    <div class="actions"><button class="btn" id="v-save">Enregistrer</button></div>`;
  loadModels("v-tmodel", "openai", (id) => /transcribe|whisper/.test(id));
  loadModels("v-tts", "openai", (id) => /tts/.test(id));
  $("#v-save").onclick = (e) => busy(e.currentTarget, () => saveSettings({
    features: {
      autoLanguage: $("#v-auto").checked, defaultLanguage: $("#v-lang").value.trim() || "français",
      transcription: $("#v-transcribe").checked, transcriptionProvider: $("#v-tprov").value, transcriptionModel: $("#v-tmodel").value.trim(),
      voiceReplies: $("#v-replies").value, ttsModel: $("#v-tts").value.trim(), ttsVoice: $("#v-voice").value.trim() || "alloy",
      useCatalog: $("#v-catalog").checked, useDocuments: $("#v-docs").checked, useSources: $("#v-sources").checked,
      useKnowledge: $("#v-knowledge").checked, learning: $("#v-learning").checked, customerMemory: $("#v-memory").checked,
      imageRecognition: $("#v-images").checked, visionProvider: $("#v-vision").value,
      splitMessages: $("#v-split").checked, typingPause: $("#v-pause").checked, productMedia: $("#v-pmedia").checked,
      fallbackEnabled: $("#v-fallback").checked, fallbackMessage: $("#v-fbmsg").value.trim(),
    },
  }));
}

// ---------------------------------------------------------------------------
// Sécurité
// ---------------------------------------------------------------------------
async function renderSecurity(view) {
  const list = await api("/auth/passkeys");
  const supported = !!window.PublicKeyCredential;
  view.innerHTML = `
    <div class="card">
      <h2>Empreinte digitale ou Face ID</h2>
      <p class="small muted">Connectez-vous d'un simple toucher sur ce téléphone. En cas de perte, vous pouvez toujours vous connecter avec votre mot de passe.</p>
      ${supported ? '<div class="actions"><button class="btn" id="pk-add">Activer sur cet appareil</button></div>' : '<p class="ko small">Ce navigateur ne gère pas la biométrie.</p>'}
    </div>
    <div class="list">${list.length ? list.map((p) => `
      <div class="item" style="cursor:default">
        <div class="body"><div class="title">${esc(p.name)}</div><div class="sub">Ajouté le ${fmtDate(p.createdAt)}${p.lastUsedAt ? ` · utilisé le ${fmtDate(p.lastUsedAt)}` : ""}</div></div>
        <button class="btn sm danger" data-del="${esc(p.id)}">Retirer</button>
      </div>`).join("") : '<div class="empty">Aucun appareil enregistré.</div>'}</div>
    <div class="card"><h2>Session</h2><p class="small muted">Vous restez connecté 30 jours sur cet appareil.</p><div class="actions"><a class="btn ghost" href="#/logout">Se déconnecter</a></div></div>`;
  $("#pk-add")?.addEventListener("click", (e) => busy(e.currentTarget, async () => {
    const options = await api("/auth/passkey/register/options", { method: "POST", body: {} });
    const response = await SimpleWebAuthnBrowser.startRegistration({ optionsJSON: options });
    const name = /android/i.test(navigator.userAgent) ? "Téléphone Android" : /iphone|ipad/i.test(navigator.userAgent) ? "iPhone" : "Cet ordinateur";
    await api("/auth/passkey/register/verify", { method: "POST", body: { response, name } });
    toast("Biométrie activée ✓");
    route();
  }));
  $$("[data-del]", view).forEach((b) => (b.onclick = async () => { if (!confirm("Retirer cet appareil ?")) return; await api("/auth/passkeys/" + encodeURIComponent(b.dataset.del), { method: "DELETE" }); route(); }));
}

// ---------------------------------------------------------------------------
// Tester l'agent
// ---------------------------------------------------------------------------
function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:video\/[^;]*;/, (m) => (/mp4|quicktime|3gpp/.test(m) ? m : "data:video/mp4;")));
    r.onerror = () => reject(new Error("Impossible de lire ce fichier"));
    r.readAsDataURL(file);
  });
}

/** Réduit une photo (1600 px maximum, JPEG) avant l'envoi. */
function shrinkImage(file, max = 1600) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Impossible de lire cette photo")); };
    img.src = url;
  });
}

async function renderTest(view) {
  view.innerHTML = `
    <div class="chat-page">
      <div class="chat-tools"><span class="small muted" id="t-status">Vous êtes le client. Rien n'est envoyé sur WhatsApp.</span><button class="btn sm ghost" id="t-reset" style="margin-left:auto">Recommencer</button></div>
      <div class="messages" id="t-msgs"></div>
      <form class="composer" id="t-form">
        <label class="btn ghost icon-btn" title="Envoyer une photo" aria-label="Envoyer une photo">${icon("image")}<input type="file" id="t-photo" accept="image/*" hidden></label>
        <textarea id="t-input" rows="1" placeholder="Bonjour, je cherche…" aria-label="Message"></textarea>
        <button class="btn" type="submit" aria-label="Envoyer">${icon("send")}</button>
      </form>
    </div>`;
  let waiting = false;
  const draw = async () => {
    const r = await api("/api/test/chat");
    const last = r.messages[r.messages.length - 1];
    if (waiting && (last?.role === "assistant" || r.error)) waiting = false;
    renderMessages($("#t-msgs"), r.messages, { pending: waiting && (waiting === "photo" && last?.role !== "user" ? "Analyse de la photo…" : true) });
    $("#t-status").textContent = r.error ? "Erreur : " + r.error : r.provider && !waiting ? `Réponse de ${LABELS[r.provider] || r.provider}` : "Vous êtes le client. Rien n'est envoyé sur WhatsApp.";
  };
  $("#t-form").onsubmit = async (e) => {
    e.preventDefault();
    const text = $("#t-input").value.trim();
    if (!text) return;
    $("#t-input").value = "";
    waiting = true;
    try {
      await api("/api/test/chat", { method: "POST", body: { text } });
    } catch (err) {
      waiting = false;
      toast(err.message, true);
    }
    await draw();
  };
  $("#t-photo").onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const image = await shrinkImage(file);
      const text = $("#t-input").value.trim();
      $("#t-input").value = "";
      waiting = "photo";
      await api("/api/test/chat", { method: "POST", body: { image, text } });
    } catch (err) {
      waiting = false;
      toast(err.message, true);
    }
    await draw();
  };
  $("#t-input").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && window.innerWidth >= 900) { e.preventDefault(); $("#t-form").requestSubmit(); } };
  $("#t-reset").onclick = async () => { await api("/api/test/chat", { method: "POST", body: { reset: true } }); waiting = false; draw(); };
  await draw();
  pollTimer = setInterval(() => draw().catch(() => {}), 2000);
}

// ---------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------
async function start() {
  $("#login").classList.add("hidden");
  $("#shell").classList.remove("hidden");
  buildNav();
  await loadSettings();
  route();
  refreshBadges();
  setInterval(refreshBadges, 20000);
}

if (token) start().catch(() => logout());
else showLogin();
