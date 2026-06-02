// Price Genome Backend v2 — Google Lens + Shopping
const express = require("express");
const cors    = require("cors");
const fetch   = require("node-fetch");

const app  = express();
const PORT = process.env.PORT || 3000;

const SERP_API_KEY   = process.env.SERP_API_KEY;
const CLAUDE_API_KEY = process.env.CLAUDE_API_KEY;
const CLAUDE_MODEL   = "claude-sonnet-4-20250514";
const API_SECRET     = process.env.API_SECRET || null;

app.use(cors({ origin: "*" }));
app.use(express.json());

// ─── Auth ─────────────────────────────────────────────────────────────────────
function checkAuth(req, res, next) {
  if (!API_SECRET) return next();
  const token = req.headers["x-api-secret"] || req.query.secret;
  if (token !== API_SECRET) return res.status(401).json({ error: "Non autorisé" });
  next();
}

// ─── Rate limiting ────────────────────────────────────────────────────────────
const requestCounts = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || "unknown";
  const now = Date.now();
  const entry = requestCounts.get(ip) || { count: 0, reset: now + 3600000 };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + 3600000; }
  entry.count++;
  requestCounts.set(ip, entry);
  if (entry.count > 100) return res.status(429).json({ error: "Trop de requêtes" });
  next();
}

// ─── Santé ────────────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({ name: "Price Genome API", version: "2.0.0", status: "ok",
    serpapi: !!SERP_API_KEY, claude: !!CLAUDE_API_KEY });
});

// ─── Route principale : Lens d'abord, Shopping en fallback ───────────────────
// POST /search
// Body: { title, price, imageUrl?, size?, color? }
app.post("/search", checkAuth, rateLimit, async (req, res) => {
  const { title, price, imageUrl, size, color } = req.body;

  if (!SERP_API_KEY) return res.status(503).json({ error: "SERP_API_KEY non configurée" });
  if (!title && !imageUrl) return res.status(400).json({ error: "title ou imageUrl requis" });

  try {
    let results = [];
    let method = "shopping";

    // 1. Essayer Google Lens si on a une image
    if (imageUrl) {
      try {
        results = await searchByLens(imageUrl, price, size);
        if (results.length >= 2) {
          method = "lens";
        }
      } catch(e) {
        console.warn("Lens failed, fallback to shopping:", e.message);
      }
    }

    // 2. Fallback Google Shopping si Lens n'a rien trouvé
    if (results.length < 2 && title) {
      results = await searchByShopping(title, price, size, color);
      method = "shopping";
    }

    res.json({ success: true, results, method });

  } catch(err) {
    console.error("Search error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Google Lens ──────────────────────────────────────────────────────────────
async function searchByLens(imageUrl, price, size) {
  const url = new URL("https://serpapi.com/search.json");
  url.searchParams.set("engine", "google_lens");
  url.searchParams.set("url", imageUrl);
  url.searchParams.set("api_key", SERP_API_KEY);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Lens API: ${res.status}`);
  const data = await res.json();

  // Google Lens retourne visual_matches
  const matches = data.visual_matches || [];

  return matches
    .filter(m => m.price) // garder uniquement ceux avec un prix
    .map(m => ({
      title:     m.title,
      price:     parsePrice(m.price?.value || m.price),
      priceRaw:  m.price?.value || m.price,
      source:    m.source,
      link:      m.link,
      thumbnail: m.thumbnail,
    }))
    .filter(i => {
      if (!i.price || i.price <= 0) return false;
      // Filtrer par taille si fournie
      if (size) {
        const txt = (i.title || "").toLowerCase();
        if (!txt.includes(String(size).toLowerCase())) return false;
      }
      // Garder uniquement les produits moins chers ou similaires
      if (price && i.price > price * 1.1) return false;
      return true;
    })
    .sort((a, b) => a.price - b.price)
    .slice(0, 6);
}

// ─── Google Shopping (fallback) ───────────────────────────────────────────────
async function searchByShopping(title, price, size, color) {
  const cleanTitle = title
    .replace(/[™®]/g, "")
    .replace(/\b(pro|ultra|elite|gold|luxe|premium)\b/gi, "")
    .trim()
    .slice(0, 80);

  const filters = [size && `taille ${size}`, color].filter(Boolean).join(" ");
  const query = filters ? `${cleanTitle} ${filters}` : cleanTitle;

  const url = new URL("https://serpapi.com/search.json");
  url.searchParams.set("engine", "google_shopping");
  url.searchParams.set("q", query);
  url.searchParams.set("gl", "fr");
  url.searchParams.set("hl", "fr");
  url.searchParams.set("api_key", SERP_API_KEY);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Shopping API: ${res.status}`);
  const data = await res.json();

  let items = (data.shopping_results || []).slice(0, 12);

  if (size) {
    const filtered = items.filter(i =>
      ((i.title||"") + " " + (i.snippet||"")).toLowerCase().includes(String(size).toLowerCase())
    );
    if (filtered.length >= 2) items = filtered;
  }

  return items
    .map(i => ({
      title:     i.title,
      price:     parsePrice(i.price),
      priceRaw:  i.price,
      source:    i.source,
      link:      i.link,
      thumbnail: i.thumbnail,
    }))
    .filter(i => i.price && i.price > 0 && (!price || i.price < price * 2))
    .sort((a, b) => a.price - b.price)
    .slice(0, 6);
}

// ─── Analyse IA ───────────────────────────────────────────────────────────────
app.post("/analyze", checkAuth, rateLimit, async (req, res) => {
  const { title, description, priceRaw, isShopify, bodyTextSample } = req.body;
  if (!CLAUDE_API_KEY) return res.status(503).json({ error: "CLAUDE_API_KEY non configurée" });

  try {
    const prompt = `Analyse cette fiche produit e-commerce. Réponds UNIQUEMENT en JSON valide sans markdown.
Titre : ${title || ""}
Prix : ${priceRaw || "?"}
CMS : ${isShopify ? "Shopify" : "autre"}
Description : ${(description || "").slice(0, 600)}
Extrait : ${(bodyTextSample || "").slice(0, 400)}

{"isGeneric":true/false,"genericScore":0-10,"hasTypicalDSLayout":true/false,"reason":"1-2 phrases","flags":["flag1"]}`;

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type":"application/json", "x-api-key":CLAUDE_API_KEY, "anthropic-version":"2023-06-01" },
      body: JSON.stringify({ model:CLAUDE_MODEL, max_tokens:300, messages:[{role:"user",content:prompt}] }),
    });
    if (!r.ok) throw new Error(`Claude: ${r.status}`);
    const data = await r.json();
    try {
      res.json({ success:true, verdict: JSON.parse(data.content[0].text.replace(/```json|```/g,"").trim()) });
    } catch(e) { res.json({ success:true, verdict:null }); }
  } catch(err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Utils ────────────────────────────────────────────────────────────────────
function parsePrice(str) {
  if (!str) return null;
  if (typeof str === "number") return str;
  const n = parseFloat(String(str).replace(/[^0-9,.]/g,"").replace(",","."));
  return isNaN(n) ? null : n;
}

app.listen(PORT, () => {
  console.log(`Price Genome API v2 running on port ${PORT}`);
  console.log(`SerpAPI: ${SERP_API_KEY ? "✓" : "✗ manquant"}`);
  console.log(`Claude:  ${CLAUDE_API_KEY ? "✓" : "✗ (optionnel)"}`);
});
