// Price Genome Backend — Proxy SerpAPI + Claude
// Déployé sur Railway — aucune clé API exposée côté extension

const express = require("express");
const cors    = require("cors");
const fetch   = require("node-fetch");

const app  = express();
const PORT = process.env.PORT || 3000;

// ─── Config ───────────────────────────────────────────────────────────────────
const SERP_API_KEY = process.env.SERP_API_KEY;
console.log("SERP_API_KEY present:", !!SERP_API_KEY, "length:", (SERP_API_KEY||"").length);
const CLAUDE_API_KEY = process.env.CLAUDE_API_KEY;
const CLAUDE_MODEL   = "claude-sonnet-4-20250514";

// Optionnel : clé secrète pour éviter les abus (simple token)
const API_SECRET = process.env.API_SECRET || null;

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(cors({ origin: "*" })); // Extensions Chrome peuvent appeler
app.use(express.json());

// Auth simple si API_SECRET est défini
function checkAuth(req, res, next) {
  if (!API_SECRET) return next();
  const token = req.headers["x-api-secret"] || req.query.secret;
  if (token !== API_SECRET) {
    return res.status(401).json({ error: "Non autorisé" });
  }
  next();
}

// ─── Rate limiting simple (en mémoire) ───────────────────────────────────────
const requestCounts = new Map();
const RATE_LIMIT = 50; // max 50 requêtes/heure par IP
const RATE_WINDOW = 60 * 60 * 1000; // 1 heure

function rateLimit(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress;
  const now = Date.now();
  const entry = requestCounts.get(ip) || { count: 0, reset: now + RATE_WINDOW };

  if (now > entry.reset) {
    entry.count = 0;
    entry.reset = now + RATE_WINDOW;
  }

  entry.count++;
  requestCounts.set(ip, entry);

  if (entry.count > RATE_LIMIT) {
    return res.status(429).json({ error: "Trop de requêtes — réessayez dans 1h" });
  }
  next();
}

// ─── Route : santé ────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({
    name: "Price Genome API",
    version: "1.0.0",
    status: "ok",
    serpapi: !!SERP_API_KEY,
    claude: !!CLAUDE_API_KEY,
  });
});

// ─── Route : recherche alternatives ──────────────────────────────────────────
// POST /search
// Body: { title, price, size?, color? }
app.post("/search", checkAuth, rateLimit, async (req, res) => {
  const { title, price, size, color } = req.body;

  if (!title) {
    return res.status(400).json({ error: "Paramètre 'title' requis" });
  }
  if (!SERP_API_KEY) {
    return res.status(503).json({ error: "SERP_API_KEY non configurée" });
  }

  try {
    // Construire la requête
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

    const serpRes = await fetch(url.toString());
    if (!serpRes.ok) {
      throw new Error(`SerpAPI error: ${serpRes.status}`);
    }

    const data = await serpRes.json();
    const items = (data.shopping_results || []).slice(0, 12);

    // Filtrer par taille si fournie
    let results = items;
    if (size) {
      const sizeStr = String(size).toLowerCase();
      const filtered = items.filter(item => {
        const text = ((item.title || "") + " " + (item.snippet || "")).toLowerCase();
        return text.includes(sizeStr);
      });
      if (filtered.length >= 2) results = filtered;
    }

    // Parser et trier par prix
    const parsed = results
      .map(item => ({
        title:     item.title,
        price:     parsePrice(item.price),
        priceRaw:  item.price,
        source:    item.source,
        link:      item.link,
        thumbnail: item.thumbnail,
      }))
      .filter(i => i.price && i.price > 0 && (!price || i.price < price * 2))
      .sort((a, b) => a.price - b.price)
      .slice(0, 6);

    res.json({ success: true, results: parsed, query });

  } catch(err) {
    console.error("Search error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Route : analyse IA description ──────────────────────────────────────────
// POST /analyze
// Body: { title, description, priceRaw, isShopify, bodyTextSample }
app.post("/analyze", checkAuth, rateLimit, async (req, res) => {
  const { title, description, priceRaw, isShopify, bodyTextSample } = req.body;

  if (!CLAUDE_API_KEY) {
    return res.status(503).json({ error: "CLAUDE_API_KEY non configurée" });
  }

  try {
    const prompt = `Analyse cette fiche produit e-commerce. Réponds UNIQUEMENT en JSON valide sans markdown.

Titre : ${title || ""}
Prix : ${priceRaw || "?"}
CMS : ${isShopify ? "Shopify" : "autre"}
Description : ${(description || "").slice(0, 600)}
Extrait page : ${(bodyTextSample || "").slice(0, 400)}

{
  "isGeneric": true/false,
  "genericScore": 0-10,
  "hasTypicalDSLayout": true/false,
  "reason": "1-2 phrases",
  "flags": ["flag1"]
}`;

    const claudeRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": CLAUDE_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 300,
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (!claudeRes.ok) throw new Error(`Claude error: ${claudeRes.status}`);
    const data = await claudeRes.json();

    try {
      const text = data.content[0].text.replace(/```json|```/g, "").trim();
      res.json({ success: true, verdict: JSON.parse(text) });
    } catch(e) {
      res.json({ success: true, verdict: null });
    }

  } catch(err) {
    console.error("Analyze error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Utils ────────────────────────────────────────────────────────────────────
function parsePrice(str) {
  if (!str) return null;
  const n = parseFloat(str.replace(/[^0-9,.]/g, "").replace(",", "."));
  return isNaN(n) ? null : n;
}

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`Price Genome API running on port ${PORT}`);
  console.log(`SerpAPI: ${SERP_API_KEY ? "✓" : "✗ manquant"}`);
  console.log(`Claude:  ${CLAUDE_API_KEY ? "✓" : "✗ non configuré (optionnel)"}`);
});
