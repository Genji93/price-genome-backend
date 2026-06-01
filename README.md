# Price Genome Backend

## Déploiement Railway

1. Crée un projet sur railway.app
2. "Deploy from GitHub" ou "Deploy from local"
3. Ajoute les variables d'environnement :
   - `SERP_API_KEY` → ta clé SerpAPI
   - `CLAUDE_API_KEY` → ta clé Anthropic (optionnel)
   - `API_SECRET` → un mot de passe secret (optionnel mais recommandé)

## Variables d'environnement

| Variable | Requis | Description |
|---|---|---|
| SERP_API_KEY | ✅ Oui | Clé SerpAPI (serpapi.com) |
| CLAUDE_API_KEY | ❌ Non | Clé Anthropic pour analyse IA |
| API_SECRET | ❌ Non | Token secret anti-abus |
| PORT | Auto | Railway le gère automatiquement |

## Routes

- `GET /` → santé du serveur
- `POST /search` → recherche alternatives (body: { title, price, size?, color? })
- `POST /analyze` → analyse IA (body: { title, description, ... })

## Test local

```bash
npm install
SERP_API_KEY=ta_cle node server.js
curl -X POST http://localhost:3000/search \
  -H "Content-Type: application/json" \
  -d '{"title":"Nike Air Max 90","price":120}'
```
