# Verdikt — Architecture technique

SaaS international de pronostics sportifs multi-sports + scanner d'arbitrage + money management. Positionnement : sérieux, transparent, anti-arnaque. Acquisition : SEO + SEO IA + parrainage viral (pas de Google Ads gambling, pas de réseaux sociaux).

---

## 1. Stack

| Couche | Choix | Pourquoi |
|---|---|---|
| Front | **Next.js 15 (App Router) + Tailwind** | SEO natif (SSR/SSG), i18n intégré, ton stack habituel |
| Back / DB | **Supabase** (Postgres + Auth + RLS + Edge Functions) | tes projets tournent déjà dessus, RLS pour le multi-tenant |
| LLM | **API Anthropic** (clé serveur, jamais côté client) | pattern VIGIE ; modèle tiéré (voir §4) |
| Données sport | **The Odds API** (cotes multi-bookmakers) + **API-Sports/SportMonks** (résultats, stats, compos) | couverture multi-sports + cotes pour l'arbitrage |
| Paiement | **Stripe** (abo + formation, multi-devises) | standard, international |
| Payout parrainage | **Stripe Connect** (préféré) ou **PayPal Payouts API** | Connect moins cher pour redistribuer ; PayPal plus universel |
| Hébergement | **Vercel** (front + API routes) + Supabase | ton pipeline habituel |
| i18n | **next-intl** | FR/EN/ES/DE/IT/PT au lancement |

---

## 2. Schéma de données (Supabase)

- `users` (auth Supabase) — langue, devise, plan, bankroll déclaré
- `subscriptions` — plan (free/pro/elite), statut Stripe, période
- `analyses` — sport, événement, marché, cote, **proba estimée**, confiance, texte d'analyse, langue, `is_premium`, `created_at`
- `usage_quota` — compteur analyses/jour par user (reset minuit UTC) → **coupe-circuit freemium** (2/j gratuit)
- `arbs` — surebets/value bets détectés (bookmakers, cotes, marge %, `expires_at`) — tier Elite only
- `bankroll_sims` — historique des simulations money management de l'user
- `referrals` — `parrain_id`, `filleul_id`, `code`, statut (pending/active), `first_payment_at`
- `cashback_ledger` — crédits cashback par user, `paid_out` bool, montant, `payout_id`
- `payouts` — batch mensuel, provider, statut

RLS stricte : chaque user ne voit que ses données ; `analyses` publiques (gratuites) lisibles par tous pour le SEO.

---

## 3. Génération des pronostics (le cœur)

Pipeline par événement :
1. **Ingestion** : cotes (The Odds API) + stats/compos/forme (API-Sports) → contexte structuré.
2. **Prompt LLM** (clé Anthropic serveur) : « Analyse cet événement à partir de ces données. Donne : lecture du match, facteurs clés, marché conseillé, **proba estimée** par issue, niveau de confiance (1-5). » Sortie **JSON structuré** (tool use / schema) → stockée dans `analyses`.
3. **Rendu** : l'analyse texte + la proba + la confiance affichées à l'user.

⚠️ **Vérité produit à intégrer dans l'UX** : l'analyse est un outil d'aide à la décision, **pas une garantie de gain** (les cotes sont efficientes). On affiche la proba estimée et la confiance *avec transparence*, jamais « pari sûr ». C'est ça qui te démarque des arnaqueurs — et c'est aussi ta protection juridique (pas de promesse de gain).

---

## 4. Contrôle de coût LLM (critique pour le freemium)

Chaque analyse = des tokens = du cash. Sans garde-fou, le tier gratuit te ruine.

- **Modèle tiéré** : **Haiku** pour le tier gratuit (rapide, pas cher), **Sonnet/Opus** pour les analyses premium (profondes).
- **Cache** : une analyse générée pour un événement est **mutualisée** — si 500 users regardent PSG-OM, on génère **une fois**, on sert 500 fois. Énorme économie (les pronos ne sont pas personnalisés, la donnée est la même).
- **Coupe-circuit** : `usage_quota` bloque à 2/j en gratuit (comme NELA quota-protection).
- **Batch pré-génération** : les gros matchs sont analysés en cron **avant** l'affluence → coût lissé, latence nulle.

---

## 5. Simulateur de Money Management

Feature demandée : aider l'user à placer sa mise **efficacement** sur les pronos de l'app.

**Entrées** : bankroll, cote (auto depuis l'analyse), **proba estimée** (auto depuis l'analyse), profil de risque.

**Moteur — critère de Kelly** :
```
b = cote décimale − 1
p = proba estimée ;  q = 1 − p
f* = (b·p − q) / b        → fraction optimale du bankroll
mise conseillée = f* × bankroll
```

**Modes proposés** (défaut = prudent) :
- **Kelly complet** (agressif) — variance élevée
- **½ Kelly / ¼ Kelly** ⭐ *défaut recommandé* — protège le bankroll
- **Mise à plat** (unité fixe, ex. 1-2 % du bankroll) — le plus sûr
- **% fixe** du bankroll

**Visualisation** : simulation de l'évolution du bankroll sur N paris (courbe + fourchette de variance) → l'user **voit le risque**, pas juste un chiffre magique.

⚠️ **Cadre honnête** : Kelly n'est optimal que si la proba estimée est juste. Comme l'edge réel sur le marché est incertain, on **défaut sur ¼ Kelly** + disclaimer « gestion de risque et discipline, pas garantie de gain ». Positionné comme **outil de discipline**, pas de maximisation. Légal, protecteur, cohérent avec ton image.

---

## 6. Freemium & paiement

- **Free** : 2 analyses profondes/j (Haiku + cache), tous sports visibles, money management basique.
- **Pro 19 €/mois** : analyses illimitées (Sonnet), historique, stats avancées, **export tipster** (format prêt à poster).
- **Elite 49 €/mois** : tout + **scanner d'arbitrage/value bets** + priorité.
- Stripe Checkout multi-devises ; webhooks → maj `subscriptions`.

---

## 7. Parrainage (moteur de croissance)

- Code unique par user. Filleul : **−50 % le 1er mois**. Parrain : **25 % récurrent** de l'abo du filleul (30 % + Elite offert au palier Ambassadeur, 10+ filleuls actifs).
- **1 SEUL niveau** (jamais de MLM — anti-pyramide).
- Cashback crédité **seulement après le 1er paiement encaissé** du filleul (anti-fraude) ; détection auto-parrainage (IP/carte/PayPal).
- Ledger → **payout auto mensuel** (Stripe Connect ou PayPal Payouts) dès **20 €**, en batch (minimise les frais ~2 %).

---

## 8. Scanner d'arbitrage (Elite)

- Cron (toutes les X min) : compare les cotes multi-bookmakers (The Odds API) → détecte `Σ(1/cote) < 1` (surebet) et value bets.
- Stocke dans `arbs` avec marge % + `expires_at`. Affiché aux Elite avec calcul de mise de couverture.
- ⚠️ Placement **manuel** par l'user (les bookmakers interdisent les bots) — Verdikt détecte, l'user pose.

---

## 9. SEO & SEO IA (l'acquisition, Google Ads étant bloqué)

- **Pages événements en SSG** (une par gros match, multilingue) → l'analyse gratuite est indexable = trafic organique massif.
- **Schema.org** (SportsEvent, FAQPage) → rich snippets.
- **SEO IA** : contenu structuré, factuel, citable → être repris par ChatGPT/Perplexity.
- FAQ « pourquoi pas de réseaux sociaux » = signal de confiance + contenu SEO.
- Blog multilingue (guides paris, money management) = longue traîne.

---

## 10. Plus tard : API Verdikt en x402

Exposer les analyses comme **API payante x402** (les agents/tipsters paient à la requête) — brancher sur ton infra `x402-farm` existante. Revenu machine-à-machine en bonus.

---

## Roadmap MVP (ordre de build)
1. Auth + i18n + schéma Supabase
2. Ingestion données + génération analyse (1 sport : foot) + cache
3. Front : liste événements + page analyse + freemium 2/j
4. Stripe (Pro/Elite) + paywall
5. Simulateur money management
6. Parrainage + payout
7. Scanner arbitrage (Elite)
8. Multi-sports + multilingue complet + SEO
