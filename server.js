/* Verdikt — cerveau local : sert le site + génère/cache les analyses.
   Pipeline : Perplexity (info live) → claude -p (forfait Claude Code) → cache partagé (JSON).
   Cache partagé pour TOUS les utilisateurs (ils passent par ce serveur via le tunnel).
   Cooldown 5 min : protège le forfait. Pré-génération en tâche de fond. */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const PORT = process.env.VERDIKT_PORT || 8790;
const ROOT = path.join(__dirname, 'site');
const CACHE_FILE = path.join(__dirname, 'cache.json');
const COOLDOWN = 5 * 60 * 1000; // 5 min
const PPLX_KEY = (() => { try { return fs.readFileSync(path.join(__dirname, '.pplx.secret'), 'utf8').trim(); } catch (e) { return process.env.PPLX_KEY || ''; } })();
const VK_TOKEN = (() => { try { return fs.readFileSync(path.join(__dirname, '.vk.secret'), 'utf8').trim(); } catch (e) { return process.env.VK_TOKEN || ''; } })();
// origines autorisées à générer (défense en profondeur ; spoofable hors navigateur → le vrai plafond = le rate-limit)
// Domaine propre pris le 09/08/2026 (Amen) : parisverdikt.com/.fr + www. Ils doivent figurer ici,
// sinon toute génération lancée depuis le nouveau domaine repartirait en 403 (contrôle d'origine).
const ALLOW_ORIGINS = (process.env.VK_ORIGINS || [
  'https://parisverdikt.com', 'https://www.parisverdikt.com',
  'https://parisverdikt.fr', 'https://www.parisverdikt.fr',
  'https://site-liard-two-92.vercel.app', 'http://localhost:8790', 'http://127.0.0.1:8790'
].join(',')).split(',').map(s => s.trim());

// ---- comptes & entitlements (Supabase) : le SERVEUR décide qui a droit au multi (plus le localStorage) ----
const SUPA_URL = process.env.VK_SUPA_URL || 'https://aapndxwfeyexbelwpjbw.supabase.co';
const SUPA_ANON = process.env.VK_SUPA_ANON || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFhcG5keHdmZXlleGJlbHdwamJ3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM2MzIwMDUsImV4cCI6MjA5OTIwODAwNX0.CkUK9aRU0fA1lU69pBXkqenG5PlUrs5VFoduncBVx7w';
const FREE_MULTI_DAILY = +(process.env.VK_FREE_MULTI || 1);   // multi/jour offerts (free/anonyme), par compte ou IP
const multiSeen = {};   // "identité|jour" -> Set(matchKey) : matchs déjà servis en multi aujourd'hui
function vkToday() { return new Date().toISOString().slice(0, 10); }
// valide le token Supabase → {id, tier}. Le tier vient de verdikt_profiles (RLS : l'utilisateur lit sa propre fiche).
async function userTier(bearer) {
  if (!bearer) return null;
  try {
    const r = await fetch(SUPA_URL + '/auth/v1/user', { headers: { authorization: 'Bearer ' + bearer, apikey: SUPA_ANON } });
    if (!r.ok) return null;
    const u = await r.json(); if (!u || !u.id) return null;
    let tier = 'free';
    try {
      const pr = await fetch(SUPA_URL + '/rest/v1/verdikt_profiles?select=tier&user_id=eq.' + u.id, { headers: { authorization: 'Bearer ' + bearer, apikey: SUPA_ANON } });
      if (pr.ok) { const rows = await pr.json(); if (rows && rows[0] && rows[0].tier) tier = rows[0].tier; }
    } catch (e) {}
    return { id: u.id, tier };
  } catch (e) { return null; }
}
// décide si cet appelant peut recevoir une analyse MULTI pour ce match. Elite = illimité ; sinon 1 match/jour.
async function multiGate(bearer, ip, matchKey) {
  const u = await userTier(bearer);
  if (u && u.tier === 'elite') return { allow: true, tier: 'elite' };
  const id = (u && u.id) || ip;
  const k = id + '|' + vkToday();
  const seen = multiSeen[k] || (multiSeen[k] = new Set());
  if (seen.has(matchKey)) return { allow: true, tier: (u && u.tier) || 'free' };            // déjà accordé aujourd'hui
  if (seen.size < FREE_MULTI_DAILY) return { allow: true, consume: seen, matchKey, tier: (u && u.tier) || 'free' };
  return { allow: false, tier: (u && u.tier) || 'free' };
}
// rate-limit anti-cramage-forfait : plafond DUR de générations réelles (peu importe le token)
const RL_GLOBAL_MAX = +(process.env.VK_RL_GLOBAL || 40);   // générations/heure toutes IP confondues
const RL_IP_MAX = +(process.env.VK_RL_IP || 8);            // générations/heure par IP
const RL_WINDOW = 60 * 60 * 1000;
const rlGlobal = []; const rlByIp = {};
function rlAllow(ip, cost) {
  cost = cost || 1;
  const now = Date.now(), from = now - RL_WINDOW;
  while (rlGlobal.length && rlGlobal[0] < from) rlGlobal.shift();
  const arr = (rlByIp[ip] = (rlByIp[ip] || []).filter(t => t >= from));
  if (rlGlobal.length + cost > RL_GLOBAL_MAX) return { ok: false, scope: 'global' };
  if (ip !== 'warm' && arr.length + cost > RL_IP_MAX) return { ok: false, scope: 'ip' };
  return { ok: true };
}
function rlHit(ip, cost) { const now = Date.now(); for (let i = 0; i < (cost || 1); i++) { rlGlobal.push(now); (rlByIp[ip] = rlByIp[ip] || []).push(now); } }

let CACHE = {};
try { CACHE = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (e) {}
let saveTimer = null;
function saveCache() { clearTimeout(saveTimer); saveTimer = setTimeout(() => fs.writeFile(CACHE_FILE, JSON.stringify(CACHE), () => {}), 500); }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };

function parseJSON(t) { if (!t) return null; try { return JSON.parse(t); } catch (e) { const m = String(t).match(/\{[\s\S]*\}/); if (m) { try { return JSON.parse(m[0]); } catch (_) {} } } return null; }

// Modèles par usage (alias claude / ids API). Override via env.
const MODEL_NORMAL = process.env.VK_MODEL_NORMAL || 'sonnet';   // passe simple
const MODEL_AGENT  = process.env.VK_MODEL_AGENT  || 'sonnet';   // sous-agents multi
const MODEL_SYNTH  = process.env.VK_MODEL_SYNTH  || 'opus';     // synthèse multi
// prod : si clé API présente → on facture au token (CGU-clean) ; sinon dev = forfait Claude Code
const ANTHROPIC_KEY = (() => { try { return fs.readFileSync(path.join(__dirname, '.anthropic.secret'), 'utf8').trim(); } catch (e) { return process.env.ANTHROPIC_API_KEY || ''; } })();
const API_MODEL = { haiku: 'claude-haiku-4-5-20251001', sonnet: 'claude-sonnet-5', opus: 'claude-opus-5' };

// moteur unifié : API Anthropic si clé, sinon forfait via `claude -p`. model = alias haiku|sonnet|opus.
function claude(prompt, system, model) {
  model = model || MODEL_NORMAL;
  if (ANTHROPIC_KEY) {
    return fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: API_MODEL[model] || API_MODEL.sonnet, max_tokens: 2000, system: system || undefined, messages: [{ role: 'user', content: prompt }] })
    }).then(r => r.json()).then(j => (j.content && j.content[0] && j.content[0].text) || '').catch(() => '');
  }
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--model', model];
    if (system) args.push('--append-system-prompt', system + "\nRéponds directement, sans utiliser d'outils ni lire de fichiers.");
    const child = execFile('claude', args, { cwd: os.tmpdir(), maxBuffer: 32 * 1024 * 1024, timeout: 240000, env: process.env }, (err, stdout) => {
      if (err && !stdout) return reject(new Error(err.killed ? 'timeout' : err.message));
      try { const j = JSON.parse(stdout); resolve(j.result || j.content || ''); } catch { resolve(String(stdout).trim()); }
    });
    child.stdin.write(prompt); child.stdin.end();
  });
}

function perplexity(q) {
  if (!PPLX_KEY) return Promise.resolve('');
  return fetch('https://api.perplexity.ai/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + PPLX_KEY },
    body: JSON.stringify({ model: 'sonar', messages: [{ role: 'user', content: q }] })
  }).then(r => r.json()).then(j => (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').catch(() => '');
}

function keyOf(m) { return (m.home + '__' + m.away + '__' + (m.league || '')).replace(/\s+/g, '_'); }

// ---- VRAIES COTES (The Odds API) : fetch par ligue, cache 12h, budget 500/mois protégé ----
const ODDS_KEY = (() => { try { return fs.readFileSync(path.join(__dirname, '.odds.secret'), 'utf8').trim(); } catch (e) { return process.env.ODDS_KEY || ''; } })();
// 48h : ~22 compétitions ≈ 11 requêtes/jour ≈ 330/mois, sous le plafond gratuit de 500.
// (à 24h on dépassait 550/mois → le feed se coupait avant la fin du mois)
const ODDS_TTL = +(process.env.VK_ODDS_TTL || 48 * 60 * 60 * 1000);
// FRAÎCHEUR ADAPTATIVE : une cote ne vaut que par sa fraîcheur, mais rafraîchir 22 ligues en
// permanence coûterait 190 000 crédits/mois (plan à 119 $). On concentre donc le budget sur les
// ligues qui ont un match imminent — les seules où un value bet a un sens.
//   Gratuit (500/mois)  : VK_ODDS_TTL_CHAUD=12h  → ~370 req/mois
//   Payant 20K (30 $)   : VK_ODDS_TTL_CHAUD=0.25 → ~9 600 req/mois, quasi temps réel
const ODDS_TTL_CHAUD = +(process.env.VK_ODDS_TTL_CHAUD || 12) * 3600e3;   // match dans <12 h
const ODDS_TTL_FROID = +(process.env.VK_ODDS_TTL_FROID || 72) * 3600e3;   // aucun match proche
const ODDS_DAY_MAX = +(process.env.VK_ODDS_DAY_MAX || 16);                // plafond dur de requêtes/jour
// Choisit la durée de cache d'une ligue selon l'imminence de son prochain match.
function oddsTtlFor(sport) {
  const c = oddsCache[sport];
  if (!c || !Array.isArray(c.events) || !c.events.length) return ODDS_TTL;
  const now = Date.now();
  let plusProche = Infinity;
  c.events.forEach(e => { const t = Date.parse(e.commence) || 0; if (t > now && t < plusProche) plusProche = t; });
  if (!isFinite(plusProche)) return ODDS_TTL_FROID;
  const h = (plusProche - now) / 36e5;
  if (h < 12) return ODDS_TTL_CHAUD;
  if (h < 48) return ODDS_TTL;
  return ODDS_TTL_FROID;
}
const ODDS_MIN_CREDITS = 40;   // on arrête de fetch sous ce seuil (garde une marge)
// Cache PERSISTÉ sur disque : en mémoire seule, chaque redémarrage du service rachetait une
// requête par compétition (~22 crédits). Avec launchd qui relance au moindre crash, c'était la
// première cause de consommation du quota gratuit.
const ODDS_FILE = path.join(__dirname, 'odds-cache.json');
const oddsStore = (() => { try { return JSON.parse(fs.readFileSync(ODDS_FILE, 'utf8')); } catch (e) { return {}; } })();
const oddsCache = oddsStore.leagues || (oddsStore.leagues = {});
// le solde suit le redémarrage : sinon on repartait de 500 et le garde-fou ne protégeait plus rien
let oddsRemaining = typeof oddsStore.remaining === 'number' ? oddsStore.remaining : 500;
let oddsSaveTimer = null;
function saveOdds() {
  clearTimeout(oddsSaveTimer);
  oddsSaveTimer = setTimeout(() => {
    oddsStore.remaining = oddsRemaining;
    fs.writeFile(ODDS_FILE, JSON.stringify(oddsStore), () => {});
  }, 500);
}
function normName(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, ''); }
async function fetchOdds(sport) {
  if (!ODDS_KEY || !sport) return [];
  const cur = oddsCache[sport];
  if (cur && (Date.now() - cur.at) < oddsTtlFor(sport)) return cur.events;
  if (oddsRemaining < ODDS_MIN_CREDITS) return cur ? cur.events : [];   // budget quasi épuisé → on garde le vieux cache
  // Plafond quotidien : garde-fou si beaucoup de ligues deviennent « chaudes » en même temps
  // (un samedi après-midi) — sans lui, le quota mensuel partirait en deux jours.
  const jour = vkToday();
  if (oddsStore.jour !== jour) { oddsStore.jour = jour; oddsStore.nJour = 0; }
  if ((oddsStore.nJour || 0) >= ODDS_DAY_MAX) return cur ? cur.events : [];
  oddsStore.nJour = (oddsStore.nJour || 0) + 1;
  try {
    const r = await fetch('https://api.the-odds-api.com/v4/sports/' + sport + '/odds?regions=eu&markets=h2h&oddsFormat=decimal&apiKey=' + ODDS_KEY);
    const rem = r.headers.get('x-requests-remaining'); if (rem != null) oddsRemaining = +rem;
    if (!r.ok) return cur ? cur.events : [];
    const raw = await r.json();
    const events = (Array.isArray(raw) ? raw : []).map(ev => {
      const acc = {}; let n = 0;
      // books[] : le détail par bookmaker est conservé pour le scanner de value bets — la moyenne
      // seule ne permet pas de repérer QUEL opérateur sur-cote une issue.
      const books = [];
      (ev.bookmakers || []).forEach(bk => (bk.markets || []).forEach(mk => {
        if (mk.key !== 'h2h') return; n++;
        const b = { t: bk.title || bk.key };
        (mk.outcomes || []).forEach(o => {
          let slot = o.name === 'Draw' ? 'd' : (normName(o.name) === normName(ev.home_team) ? 'h' : 'a');
          acc[slot] = (acc[slot] || 0) + o.price;
          b[slot] = o.price;
        });
        if (b.h || b.a) books.push(b);
      }));
      const avg = (k) => acc[k] && n ? +(acc[k] / n).toFixed(2) : null;
      return { home: ev.home_team, away: ev.away_team, commence: ev.commence_time, h: avg('h'), d: avg('d'), a: avg('a'), books };
    });
    oddsCache[sport] = { events, at: Date.now() };
    saveOdds();
    return events;
  } catch (e) { return cur ? cur.events : []; }
}
// ---- SCANNER DE VALUE BETS ----
// Principe : la moyenne du marché contient la marge des bookmakers (« vig »). On la retire pour
// obtenir la probabilité juste, puis on cherche les opérateurs qui cotent AU-DESSUS de ce prix.
// Un écart positif n'est pas un gain probable — c'est un écart statistique, et le front doit le dire.
const VALUE_MIN_EDGE = +(process.env.VK_VALUE_EDGE || 0.03);   // 3 % : en dessous, c'est du bruit
const VALUE_MAX_EDGE = 0.20;                                   // au-delà, c'est presque toujours une erreur de données
// Bornes sur la cote : sur les gros outsiders, les écarts entre opérateurs sont mécaniquement
// énormes en pourcentage (biais favori/outsider) et un « edge » de 20 % sur une cote à 17 est
// du bruit, pas de la value. On se limite donc au cœur du marché.
const VALUE_COTE_MIN = 1.30, VALUE_COTE_MAX = 6.00;
function scanValueEvent(ev, sport, league) {
  const out = [];
  if (!ev || !Array.isArray(ev.books) || ev.books.length < 3) return out;   // 3 books mini pour une référence crédible

  // ⚠️ Le marché doit d'abord être identifié à 2 ou 3 issues. Mélanger des bookmakers qui cotent
  // le nul avec d'autres qui ne le cotent pas fausse la dévigorisation et fabrique de faux value
  // bets — cas vécu : des « nuls » recommandés en NHL, où le nul n'existe pas.
  const avecNul = ev.books.filter(b => b.d > 1).length >= ev.books.length * 0.6;
  const slots = avecNul ? [['h', '1'], ['d', 'N'], ['a', '2']] : [['h', '1'], ['a', '2']];

  // On ne garde que les bookmakers qui cotent le marché COMPLET, puis on dévigorise chacun
  // séparément avant de moyenner : c'est la seule façon d'obtenir une probabilité comparable.
  const complets = ev.books.filter(b => slots.every(([k]) => b[k] > 1));
  if (complets.length < 3) return out;
  const somme = {}; slots.forEach(([k]) => somme[k] = 0);
  complets.forEach(b => {
    let over = 0; slots.forEach(([k]) => over += 1 / b[k]);
    if (!over) return;
    slots.forEach(([k]) => somme[k] += (1 / b[k]) / over);
  });

  slots.forEach(([k, label]) => {
    const pRef = somme[k] / complets.length;                    // proba juste, marge retirée
    if (!(pRef > 0.01 && pRef < 0.99)) return;
    // la meilleure cote se cherche parmi les books du marché complet, pas parmi tous
    let best = null;
    complets.forEach(b => {
      const c = b[k];
      if (!(c > 1)) return;
      if (!best || c > best.cote) best = { book: b.t, cote: c };
    });
    if (!best) return;
    if (best.cote < VALUE_COTE_MIN || best.cote > VALUE_COTE_MAX) return;
    const edge = best.cote * pRef - 1;                          // espérance par unité misée
    if (edge < VALUE_MIN_EDGE || edge > VALUE_MAX_EDGE) return;
    out.push({
      home: ev.home, away: ev.away, sport, league, commence: ev.commence,
      issue: label, libelle: label === '1' ? ev.home : (label === '2' ? ev.away : 'Match nul'),
      book: best.book, cote: +best.cote.toFixed(2),
      coteMarche: +(1 / pRef).toFixed(2),
      proba: +(pRef * 100).toFixed(1),
      edge: +(edge * 100).toFixed(1),
      nbBooks: complets.length
    });
  });
  return out;
}
// Balaie UNIQUEMENT le cache déjà en mémoire : aucun crédit consommé.
async function scanValue() {
  const leagues = await activeLeagues();
  const now = Date.now();
  let out = [], relev = 0;
  for (const l of leagues) {
    if (!l.odds) continue;
    const c = oddsCache[l.odds];
    if (!c || !c.events) continue;
    relev = Math.max(relev, c.at || 0);
    c.events.forEach(ev => {
      const ts = Date.parse(ev.commence) || 0;
      if (!ts || ts < now) return;                              // matchs à venir seulement
      out = out.concat(scanValueEvent(ev, l.sport, l.name));
    });
  }
  out.sort((a, b) => b.edge - a.edge);
  return { releve: relev, edgeMin: VALUE_MIN_EDGE * 100, total: out.length, paris: out.slice(0, 40) };
}

// tokens signifiants d'un nom d'équipe (mots ≥3 lettres, sans bruit type FC/CF/PFC/club…)
const NAME_NOISE = new Set(['fc', 'cf', 'sc', 'ac', 'afc', 'pfc', 'sd', 'ud', 'club', 'de', 'the', 'if', 'bk', 'fk', 'sk', 'us', 'as', 'rc', 'sv', 'cd', 'ca']);
function nameTokens(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(t => t.length >= 3 && !NAME_NOISE.has(t));
}
function tokenMatch(a, b) { const A = nameTokens(a), B = new Set(nameTokens(b)); return A.some(t => B.has(t)); }
// retrouve les cotes d'un match par noms d'équipes (overlap de tokens, tolérant aux préfixes FC/PFC/villes)
function matchOdds(events, home, away) {
  return (events || []).find(e => tokenMatch(e.home, home) && tokenMatch(e.away, away))
      || (events || []).find(e => tokenMatch(e.home + ' ' + e.away, home + ' ' + away) && (tokenMatch(e.home, home) || tokenMatch(e.away, away)))
      || null;
}

// ---- FIXTURES : le board complet, servi par le serveur ----
// Pourquoi : le front appelait TheSportsDB 22× EN PARALLÈLE depuis le navigateur → 429 systématiques
// (clé gratuite très throttlée) avalés par un .catch() silencieux → des sports entiers disparaissaient
// du board au hasard. En prime la clé gratuite ne rend qu'UN match par ligue.
// Ici The Odds API devient la source PRIMAIRE des matchs (elle rend toute la journée + les vraies cotes),
// TheSportsDB ne sert plus que de repli pour les ligues sans marché ouvert, en séquentiel throttlé.
const LEAGUES_SRV = [
  { name: 'Ligue 1',           sport: 'Football',    odds: 'soccer_france_ligue_one',                  tsdb: '4334' },
  { name: 'Ligue 2',           sport: 'Football',    odds: 'soccer_france_ligue_two',                  tsdb: '4401' },
  { name: 'Premier League',    sport: 'Football',    odds: 'soccer_epl',                               tsdb: '4328' },
  { name: 'La Liga',           sport: 'Football',    odds: 'soccer_spain_la_liga',                     tsdb: '4335' },
  { name: 'Serie A',           sport: 'Football',    odds: 'soccer_italy_serie_a',                     tsdb: '4332' },
  { name: 'Bundesliga',        sport: 'Football',    odds: 'soccer_germany_bundesliga',                tsdb: '4331' },
  { name: 'Champions League',  sport: 'Football',    odds: 'soccer_uefa_champs_league_qualification',  tsdb: '4480' },
  { name: 'Europa League',     sport: 'Football',    odds: 'soccer_uefa_europa_league',                tsdb: '4481' },
  { name: 'MLS',               sport: 'Football',    odds: 'soccer_usa_mls',                           tsdb: '4346' },
  { name: 'Championship',      sport: 'Football',    odds: 'soccer_efl_champ',                         tsdb: '4329' },
  { name: 'Eredivisie',        sport: 'Football',    odds: 'soccer_netherlands_eredivisie',            tsdb: '4337' },
  { name: 'Primeira Liga',     sport: 'Football',    odds: 'soccer_portugal_primeira_liga',            tsdb: '4344' },
  { name: 'Brésil Série A',    sport: 'Football',    odds: 'soccer_brazil_campeonato',                 tsdb: '4351' },
  { name: 'MLB',               sport: 'Baseball',    odds: 'baseball_mlb',                             tsdb: '4424' },
  { name: 'WNBA',              sport: 'Basket',      odds: 'basketball_wnba',                          tsdb: '4516' },
  // hors-saison au 08/2026 : aucun marché ouvert → repli TheSportsDB (1 match, très lointain)
  { name: 'NBA',               sport: 'Basket',      odds: 'basketball_nba',                           tsdb: '4387' },
  { name: 'NFL',               sport: 'Football US', odds: 'americanfootball_nfl',                     tsdb: '4391' },
  { name: 'NHL',               sport: 'Hockey',      odds: 'icehockey_nhl',                            tsdb: '4380' },
  { name: 'PGA Tour',          sport: 'Golf',        odds: '',                                         tsdb: '4425', solo: true },
  { name: 'Formule 1',         sport: 'F1',          odds: '',                                         tsdb: '4370', solo: true }
];

// ---- compétitions DYNAMIQUES (tennis, MMA, boxe…) ----
// Le tennis n'existe chez The Odds API que par TOURNOI EN COURS (tennis_atp_canadian_open cette
// semaine, un autre la suivante) : une clé en dur casserait au tournoi suivant. On lit donc
// /v4/sports (GRATUIT, 0 crédit) et on retient ce qui correspond à un motif. Bonus : quand la NBA
// ou la NHL reprennent, leur marché réapparaît et la ligne est reprise automatiquement.
const SPORT_PATTERNS = [
  { re: /^tennis_atp_/,  sport: 'Tennis' },
  { re: /^tennis_wta_/,  sport: 'Tennis' },
  { re: /^mma_/,         sport: 'MMA',    name: 'MMA' },
  { re: /^boxing_/,      sport: 'Boxe',   name: 'Boxe' },
  { re: /^rugbyleague_/, sport: 'Rugby' },
  { re: /^aussierules_/, sport: 'AFL' }
];
// Les paris « vainqueur final » (outrights) ne sont pas des matchs A vs B → ils casseraient la carte.
const OUTRIGHT = /winner|championship_winner|politics|_special/i;
// Plafond de sécurité : chaque compétition = 1 crédit / ODDS_TTL. À 36h, N compétitions ≈ N×20
// requêtes/mois ; le plan gratuit en donne 500 → on borne pour ne jamais couper le feed en fin de mois.
const MAX_ODDS_LEAGUES = +(process.env.VK_MAX_ODDS_LEAGUES || 22);
const CATALOG_TTL = 6 * 60 * 60 * 1000;
let catalog = { list: null, at: 0 };
async function oddsCatalog() {
  if (catalog.list && (Date.now() - catalog.at) < CATALOG_TTL) return catalog.list;
  if (!ODDS_KEY) return [];
  try {
    const r = await fetch('https://api.the-odds-api.com/v4/sports/?apiKey=' + ODDS_KEY);   // n'entame pas le quota
    if (!r.ok) return catalog.list || [];
    const raw = await r.json();
    catalog = { list: Array.isArray(raw) ? raw : [], at: Date.now() };
    return catalog.list;
  } catch (e) { return catalog.list || []; }
}
// Liste finale : les ligues fixes d'abord (elles ont un repli TheSportsDB), puis ce que les motifs
// trouvent d'ouvert aujourd'hui, le tout borné par MAX_ODDS_LEAGUES.
async function activeLeagues() {
  const fixed = LEAGUES_SRV.slice();
  const known = new Set(fixed.map(l => l.odds).filter(Boolean));
  const cat = await oddsCatalog();
  const extra = [];
  SPORT_PATTERNS.forEach(p => {
    cat.forEach(s => {
      if (!s || !s.key || known.has(s.key) || OUTRIGHT.test(s.key)) return;
      if (s.active === false || !p.re.test(s.key)) return;
      known.add(s.key);
      extra.push({ name: p.name || s.title || s.key, sport: p.sport, odds: s.key, tsdb: '' });
    });
  });
  const budgeted = fixed.filter(l => l.odds).length + extra.length;
  if (budgeted > MAX_ODDS_LEAGUES) extra.length = Math.max(0, MAX_ODDS_LEAGUES - fixed.filter(l => l.odds).length);
  return fixed.concat(extra);
}
// sports individuels : « équipes » = des personnes, TheSportsDB n'a pas de blason → inutile d'y taper
const SOLO_SPORTS = new Set(['Tennis', 'MMA', 'Boxe', 'Golf', 'F1']);

const FIXT_TTL = +(process.env.VK_FIXT_TTL || 30 * 60 * 1000);   // 30 min
let fixtCache = null;      // { matches, at }
let fixtInflight = null;   // dédoublonne les chargements concurrents

// badge d'équipe : searchteams (lookup_all_teams est cassé sur la clé gratuite — il rend
// toujours la même ligue anglaise quel que soit l'id). Le badge ne change jamais → cache à vie sur disque.
const BADGE_FILE = path.join(__dirname, 'badges.json');
let badges = (() => { try { return JSON.parse(fs.readFileSync(BADGE_FILE, 'utf8')); } catch (e) { return {}; } })();
let badgeDirty = false;
function saveBadges() {
  if (!badgeDirty) return; badgeDirty = false;
  try { fs.writeFileSync(BADGE_FILE, JSON.stringify(badges)); } catch (e) {}
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// renvoie { b: badge, id: idTeam } — l'id sert au front à charger l'effectif (buteurs probables)
async function resolveBadge(team) {
  const k = normName(team);
  if (!k) return null;
  if (badges[k] !== undefined) return badges[k];
  try {
    const r = await fetch('https://www.thesportsdb.com/api/v1/json/3/searchteams.php?t=' + encodeURIComponent(team));
    if (!r.ok) return null;                     // 429 : on ne mémorise PAS, on retentera plus tard
    const j = await r.json();
    const t = (j && j.teams && j.teams[0]) || null;
    badges[k] = { b: (t && (t.strBadge || t.strTeamBadge)) || '', id: (t && t.idTeam) || '' };
    badgeDirty = true;
    return badges[k];
  } catch (e) { return null; }
}
// Remplit les badges/ids manquants en tâche de fond. Throttle 2,2 s ≈ 27 req/min : la clé
// gratuite TheSportsDB coupe à ~30/min (c'est ce qui faisait tomber le board côté navigateur).
// Un badge ne change jamais → une fois le cache disque rempli, plus aucun appel.
let badgeWarming = false;
async function warmBadges(matches) {
  if (badgeWarming) return;
  badgeWarming = true;
  try {
    const todo = [];
    matches.forEach(m => {
      if (m.indiv) return;   // tennis/MMA/boxe : ce sont des personnes, pas des clubs → aucun blason à chercher
      [m.home, m.away].forEach(n => { if (n && badges[normName(n)] === undefined && todo.indexOf(n) < 0) todo.push(n); });
    });
    for (let i = 0; i < todo.length; i++) {
      await resolveBadge(todo[i]);
      if (i % 20 === 19) saveBadges();          // sauvegardes intermédiaires : un restart ne perd pas tout
      await sleep(2200);
    }
    saveBadges();
  } finally { badgeWarming = false; }
}

// Applique les badges/ids connus. Appelé au build ET à chaque service : le remplissage se fait
// en tâche de fond, donc sans ça les logos n'apparaîtraient qu'au build suivant (jusqu'à 30 min après).
function applyBadges(list) {
  (list || []).forEach(m => {
    const H = badges[normName(m.home)], A = m.away ? badges[normName(m.away)] : null;
    if (!m.hb && H) m.hb = H.b || '';
    if (!m.ab && A) m.ab = A.b || '';
    if (!m.idH && H) m.idH = H.id || '';
    if (!m.idA && A) m.idA = A.id || '';
  });
  return list;
}

async function tsdbEvents(l) {
  try {
    const r = await fetch('https://www.thesportsdb.com/api/v1/json/3/eventsnextleague.php?id=' + l.tsdb);
    if (!r.ok) return [];
    const j = await r.json();
    return (j && j.events || []).map(e => {
      const solo = !!l.solo || !e.strAwayTeam;
      if (!solo && !(e.strHomeTeam && e.strAwayTeam)) return null;
      if (solo && !e.strEvent) return null;
      return {
        home: solo ? (e.strEvent || l.name) : e.strHomeTeam, away: solo ? '' : e.strAwayTeam,
        hb: e.strHomeTeamBadge || '', ab: e.strAwayTeamBadge || '',
        league: l.name, sport: l.sport, solo: solo, event: e.strEvent || '',
        venue: e.strVenue || '', ts: Date.parse((e.dateEvent || '') + 'T' + (e.strTime || '00:00:00') + 'Z') || 0,
        idH: e.idHomeTeam || '', idA: e.idAwayTeam || '', odds: null, src: 'tsdb'
      };
    }).filter(Boolean);
  } catch (e) { return []; }
}

async function buildFixtures() {
  const out = [];
  const leagues = await activeLeagues();
  for (const l of leagues) {
    let got = [];
    if (l.odds) {
      const evs = await fetchOdds(l.odds);   // caché 24h côté serveur, budget protégé
      got = (evs || []).filter(e => e.home && e.away).map(e => ({
        home: e.home, away: e.away, hb: '', ab: '', indiv: SOLO_SPORTS.has(l.sport),
        league: l.name, sport: l.sport, solo: false, event: e.home + ' vs ' + e.away,
        venue: '', ts: Date.parse(e.commence) || 0,
        idH: '', idA: '', odds: { h: e.h, d: e.d, a: e.a }, src: 'odds'
      }));
    }
    // aucun marché ouvert (hors-saison) ou ligue sans cotes → repli feed sportif, séquentiel
    if (!got.length && l.tsdb) { got = await tsdbEvents(l); await sleep(350); }
    got.forEach(m => out.push(m));
  }
  applyBadges(out);
  out.sort((a, b) => a.ts - b.ts);
  return horizon(out);
}

// La NFL publie toute sa saison d'un coup (272 matchs) : sans filtre elle noie le board.
// On garde ce qui se joue dans les HORIZON_DAYS jours, et on complète chaque ligue vide
// avec ses prochains matchs pour qu'aucune ligue ne disparaisse hors-saison.
const HORIZON_DAYS = +(process.env.VK_HORIZON_DAYS || 10);
const PER_LEAGUE_MIN = 3;
function horizon(all) {
  // strictement à VENIR : un match déjà commencé porte des cotes live déformées (1.01 / 20+)
  // qui n'ont aucun sens pour un pronostic d'avant-match.
  const now = Date.now() + 5 * 60e3, until = now + HORIZON_DAYS * 864e5;
  const upcoming = (m) => !m.ts || m.ts >= now;
  const kept = new Set(all.filter(m => m.ts && m.ts >= now && m.ts <= until));
  const byLeague = {};
  all.forEach(m => { (byLeague[m.league] = byLeague[m.league] || []).push(m); });
  Object.keys(byLeague).forEach(lg => {
    const inH = byLeague[lg].filter(m => kept.has(m)).length;
    if (inH >= PER_LEAGUE_MIN) return;
    byLeague[lg].filter(upcoming).slice(0, PER_LEAGUE_MIN - inH).forEach(m => kept.add(m));
  });
  const out = all.filter(m => kept.has(m));
  warmBadges(out).catch(() => {});   // tâche de fond, non bloquante
  return out;
}

function getFixtures() {
  if (fixtCache && (Date.now() - fixtCache.at) < FIXT_TTL) return Promise.resolve(fixtCache.matches);
  if (fixtInflight) return fixtInflight;
  fixtInflight = buildFixtures()
    .then(matches => { if (matches.length) fixtCache = { matches, at: Date.now() }; fixtInflight = null; try { seedPicks(matches); } catch (e) {} return matches; })
    .catch(() => { fixtInflight = null; return fixtCache ? fixtCache.matches : []; });
  return fixtInflight;
}

// ---- durcissement sécurité ----
// nettoie un champ texte : retire retours ligne / caractères de contrôle (anti-injection de prompt), borne la longueur
function clean(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[ -]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 80);
}
// valide + assainit le match reçu du client ; renvoie null si invalide
function sanitizeMatch(b) {
  if (!b || typeof b !== 'object') return null;
  const home = clean(b.home, 60), away = clean(b.away, 60);
  if (!home || !away || home.toLowerCase() === away.toLowerCase()) return null;
  const arr = (a) => Array.isArray(a) ? a.map(x => clean(x, 40)).filter(Boolean).slice(0, 8) : [];
  const od = (b.odds && typeof b.odds === 'object') ? b.odds : {};
  const num = (x) => { const n = parseFloat(x); return (isFinite(n) && n > 1 && n < 1000) ? n.toFixed(2) : null; };
  return {
    home, away,
    league: clean(b.league, 60), venue: clean(b.venue, 60), sport: clean(b.sport, 30) || 'football',
    depth: b.depth === 'multi' ? 'multi' : 'normal',
    odds: { h: num(od.h), d: num(od.d), a: num(od.a) },
    ts: (typeof b.ts === 'number' && b.ts > 0 && b.ts < 4102444800000) ? b.ts : 0,   // coup d'envoi (ms)
    playersHome: arr(b.playersHome), playersAway: arr(b.playersAway)
  };
}
// journal d'abus (rate-limit atteint, requêtes invalides) → fichier, pour diagnostiquer une attaque
const ABUSE_LOG = path.join(__dirname, 'abuse.log');
function logAbuse(ip, reason, extra) {
  const line = new Date().toISOString() + ' ' + ip + ' ' + reason + (extra ? ' ' + extra : '') + '\n';
  fs.appendFile(ABUSE_LOG, line, () => {});
}

// bloc de contexte partagé par tous les agents
function matchBlock(m, news) {
  const od = m.odds || {};
  return 'Match: ' + m.home + ' (domicile) vs ' + m.away + (m.venue ? ' à ' + m.venue : '') + ', ' + (m.league || '') + '.\n'
    + (od.h ? 'Cotes marché: 1=' + od.h + (od.d ? ' N=' + od.d : '') + ' 2=' + od.a + '.\n' : '')
    + ((m.playersHome && m.playersHome.length) ? 'Joueurs offensifs ' + m.home + ': ' + m.playersHome.join(', ') + '.\n' : '')
    + ((m.playersAway && m.playersAway.length) ? 'Joueurs offensifs ' + m.away + ': ' + m.playersAway.join(', ') + '.\n' : '')
    + (news ? '\nInfo en direct (Perplexity) :\n' + news + '\n' : '');
}
function newsQuery(m) {
  return "Actualités très récentes pour le match de " + (m.sport || 'football') + " " + m.home + " vs " + m.away + " (" + (m.league || '') + "), à venir. "
    + "Donne 4 à 6 puces factuelles : blessures/suspensions, compositions probables, forme récente, enjeu, météo/terrain si pertinent. Français, concis, pas de blabla.";
}

// ---- COMPOSITIONS + schéma tactique (football uniquement) ----
// Les onze de départ ne tombent qu'~1 h avant le coup d'envoi. On distingue donc trois états :
// officielle / probable / indisponible — et on n'INVENTE jamais un onze : sur un site de
// pronostics, une compo fausse détruit la crédibilité (positionnement anti-arnaque du projet).
// retrouve l'heure du coup d'envoi dans le board déjà chargé, quand le client ne l'a pas envoyée
function fixtureTs(m) {
  if (!fixtCache || !fixtCache.matches) return 0;
  const h = normName(m.home), a = normName(m.away);
  const f = fixtCache.matches.find(x => normName(x.home) === h && normName(x.away) === a);
  return (f && f.ts) || 0;
}
// Chaque sport a sa propre réalité : onze au foot, cinq majeur au basket, gardien partant au
// hockey, lanceur au baseball. Et les annonces ne tombent pas au même moment — d'où un délai
// de fiabilité propre à chaque sport (heures avant le coup d'envoi).
const SETUP = {
  'Football':    { n: 11, quoi: 'onze de départ',                            ordre: 'gardien → défenseurs → milieux → attaquants',                                    schema: 'système de jeu (ex 4-3-3)',                probable: 3,  indispo: 24 },
  'Basket':      { n: 5,  quoi: 'cinq majeur',                               ordre: 'meneur → arrière → ailier → ailier fort → pivot',                                schema: 'profil du cinq (ex small ball, twin towers)', probable: 2,  indispo: 24 },
  'Hockey':      { n: 6,  quoi: 'gardien partant et première ligne',         ordre: 'gardien → 2 défenseurs → 3 attaquants',                                          schema: 'système (ex 1-3-1, forecheck 2-1-2)',      probable: 12, indispo: 48 },
  'Baseball':    { n: 9,  quoi: 'lanceur partant et alignement défensif',    ordre: 'lanceur → receveur → 1re base → 2e base → 3e base → arrêt-court → champ gauche → champ centre → champ droit', schema: 'profil du lanceur partant', probable: 30, indispo: 96 },
  'Football US': { n: 0,  quoi: 'unités de départ (QB, lignes, secondary)',  ordre: '',                                                                               schema: 'schéma offensif et défensif',              probable: 3,  indispo: 24 }
};
// Sports individuels : pas de composition. L'équivalent utile est le duel de styles, toujours
// disponible (il ne dépend d'aucune annonce d'avant-match).
const DUEL_SPORTS = { 'Tennis': 'surface, service/retour, endurance', 'MMA': 'lutte/striking, allonge, cardio, sol', 'Boxe': 'garde, allonge, puncheur/technicien, rythme' };

function lineupQuery(m) {
  const sp = m.sport || 'Football';
  if (DUEL_SPORTS[sp]) {
    return "Duel " + sp + " : " + m.home + " contre " + m.away + " (" + (m.league || '') + "), à venir.\n"
      + "Donne pour CHACUN : style de jeu, points forts, points faibles, forme récente, et l'historique de leurs confrontations si elles existent.\n"
      + "Facteurs à couvrir : " + DUEL_SPORTS[sp] + ". Français, factuel, pas de blabla.";
  }
  const s = SETUP[sp] || SETUP.Football;
  return "Compositions du match de " + sp + " " + m.home + " vs " + m.away + " (" + (m.league || '') + "), à venir.\n"
    + "1) Les " + s.quoi + " OFFICIELS sont-ils déjà annoncés ? Réponds d'abord par OFFICIELLE, PROBABLE ou INCONNUE.\n"
    + (s.n ? "2) Si OFFICIELLE ou PROBABLE : donne pour chaque équipe le " + s.schema + " et les " + s.n + " joueurs, dans l'ordre " + s.ordre + ".\n"
           : "2) Si OFFICIELLE ou PROBABLE : donne pour chaque équipe le " + s.schema + " et les joueurs clés annoncés (quarterback titulaire notamment).\n")
    + "3) Cite blessés/suspendus/absents majeurs. Français, factuel, pas de blabla.";
}

async function generateLineups(m) {
  const sp = m.sport || 'Football';
  const duel = !!DUEL_SPORTS[sp];
  if (!duel && !SETUP[sp]) return null;              // golf, F1 : épreuves, pas de confrontation
  const info = await perplexity(lineupQuery(m));
  if (!info) return null;

  // --- sports individuels : comparatif de styles ---
  if (duel) {
    const L0 = parseJSON(await claude(
      'À partir de cette source, renvoie STRICTEMENT ce JSON:\n'
      + '{"statut":"duel",'
      + '"home":{"formation":"style en 3-5 mots","joueurs":[]},'
      + '"away":{"formation":"style en 3-5 mots","joueurs":[]},'
      + '"duel":"2-3 phrases: ce que donne l\'opposition des deux styles, et ce qui fera basculer le combat/match",'
      + '"avantages_home":["atout de ' + m.home + ', 6-10 mots","idem"],'
      + '"risques_home":["faiblesse de ' + m.home + ', 6-10 mots"],'
      + '"avantages_away":["atout de ' + m.away + '"],'
      + '"risques_away":["faiblesse de ' + m.away + '"],'
      + '"absents":"blessure/forfait/incertitude physique signalée, 1 phrase, ou vide"}\n\nSource:\n' + info,
      "Tu es un analyste " + sp + ". Factuel, jamais inventé. Réponds UNIQUEMENT par un objet JSON valide, sans Markdown. Français.",
      MODEL_NORMAL));
    if (!L0) return null;
    L0.statut = 'duel'; L0.sport = sp;
    ['home', 'away'].forEach(k => { L0[k] = L0[k] || {}; L0[k].joueurs = []; });
    return L0;
  }

  // --- sports collectifs : compositions ---
  const s = SETUP[sp];
  const sys = "Tu es un analyste " + sp + ". Tu ne DOIS jamais inventer une composition : "
    + "si la source ne donne pas d'alignement crédible, renvoie statut \"indisponible\" et des tableaux vides. "
    + "Réponds UNIQUEMENT par un objet JSON valide, sans texte autour ni Markdown. Français.";
  const user = 'À partir de cette source, renvoie STRICTEMENT ce JSON:\n'
    + '{"statut":"officielle|probable|indisponible",'
    + '"home":{"formation":"' + s.schema + '","joueurs":[' + (s.n ? s.n + ' noms dans l\'ordre ' + s.ordre : '') + ']},'
    + '"away":{"formation":"...","joueurs":[...]},'
    + '"duel":"2-3 phrases: ce que donne l\'opposition des deux dispositifs, où se crée l\'avantage",'
    + '"avantages_home":["atout du dispositif domicile, 6-10 mots","idem"],'
    + '"risques_home":["faille du dispositif domicile, 6-10 mots"],'
    + '"avantages_away":["atout du dispositif extérieur"],'
    + '"risques_away":["faille du dispositif extérieur"],'
    + '"absents":"blessés/suspendus marquants, 1 phrase, ou vide"}\n'
    + (s.n ? 'Règles: joueurs EXACTEMENT dans l\'ordre ' + s.ordre + ', ' + s.n + ' par équipe. ' : 'Règles: "joueurs":[] pour ce sport (trop de titulaires), mets l\'essentiel dans "formation" et les listes d\'atouts. ')
    + 'Si l\'alignement n\'est pas connu, statut "indisponible", "joueurs":[] et "formation" = dispositif habituel si tu le connais, sinon "".\n\n'
    + 'Source:\n' + info;
  const L = parseJSON(await claude(user, sys, MODEL_NORMAL));
  if (!L || !L.statut) return null;
  L.sport = sp;
  // garde-fou serveur : un alignement incomplet est déclassé plutôt que d'être affiché à moitié
  ['home', 'away'].forEach(k => {
    const t = L[k];
    if (!t || !Array.isArray(t.joueurs)) { L[k] = { formation: (t && t.formation) || '', joueurs: [] }; return; }
    t.joueurs = t.joueurs.map(x => clean(x, 40)).filter(Boolean).slice(0, s.n || 0);
  });
  const complet = !s.n || (L.home.joueurs.length === s.n && L.away.joueurs.length === s.n);
  if (!complet && L.statut !== 'indisponible') L.statut = (L.home.joueurs.length || L.away.joueurs.length) ? 'probable' : 'indisponible';
  // GARDE-FOU TEMPOREL — sans lui, la source rendait des compos « officielles » pour un match
  // à 19 h d'échéance : c'était en réalité celles du match PRÉCÉDENT des mêmes équipes.
  // Un onze officiel ne sort qu'~1 h avant ; au-delà de 3 h c'est au mieux probable, et à plus
  // de 24 h on n'affiche rien plutôt que de risquer une compo périmée.
  const kickoff = m.ts || fixtureTs(m);   // repli serveur : ne dépend pas de ce que le client envoie
  if (L.statut !== 'indisponible' && kickoff) {
    const h = (kickoff - Date.now()) / 36e5;
    // Seuils PAR SPORT : un onze de foot sort ~1 h avant, un cinq NBA ~30 min, mais le lanceur
    // partant MLB est annoncé la veille et le gardien NHL le matin — les mêmes bornes partout
    // masqueraient des infos réellement disponibles ou en laisseraient passer de périmées.
    if (h > s.indispo) L.statut = 'indisponible';
    else if (h > s.probable && L.statut === 'officielle') L.statut = 'probable';
  }
  if (L.statut === 'indisponible') { L.home.joueurs = []; L.away.joueurs = []; }
  return L;
}

// ---- passe simple (Free 2e analyse, Pro) ----
async function generateNormal(m) {
  const pL = generateLineups(m).catch(() => null);   // en parallèle : n'allonge pas la génération
  const news = await perplexity(newsQuery(m));
  const sys = "Tu es un analyste sportif professionnel pour Verdikt. Analyses factuelles, nuancées, honnêtes. Ne promets JAMAIS de gain, rappelle que les cotes sont efficientes. Réponds UNIQUEMENT par un objet JSON valide, sans texte autour, sans Markdown.";
  const user = 'Analyse ce match. Renvoie STRICTEMENT ce JSON (mêmes clés):\n'
    + '{"contexte":"2-3 phrases sur l\'enjeu et l\'équilibre (intègre l\'info live)",'
    + '"forces_home":["point 1","point 2"],"vigilance_home":"1 point",'
    + '"forces_away":["point 1","point 2"],"vigilance_away":"1 point",'
    + '"joueurs_cles":"2-3 phrases, utilise les noms fournis",'
    + '"scenario":"2-3 phrases sur le scénario probable",'
    + '"pari":"le marché conseillé, STRICTEMENT 1, N ou 2 (1=victoire domicile, N=nul, 2=victoire extérieur)",'
    + '"verdict":"marché conseillé + raisonnement, 2 phrases, sans promesse",'
    + '"value":"où est la valeur + rappel discipline ¼ Kelly, 2 phrases",'
    + '"maj_info":"ce qui a changé récemment d\'après l\'info live, 1 phrase, ou vide si rien"}\n\n'
    + matchBlock(m, news) + 'Réponds en français, factuel, aucune promesse de gain.';
  const data = parseJSON(await claude(user, sys, MODEL_NORMAL));
  if (data) { data.depth = 'normal'; const L = await pL; if (L) data.compos = L; }
  return { data, news };
}

// ---- multi-agent (Free 1re analyse « wow », Elite 49€) : 2 agents parallèles + synthèse Opus ----
async function generateMulti(m) {
  const pL = generateLineups(m).catch(() => null);   // en parallèle des agents
  const news = await perplexity(newsQuery(m));
  const block = matchBlock(m, news);
  const jsonOnly = " Réponds UNIQUEMENT par un objet JSON valide, sans texte autour ni Markdown. Français, factuel, aucune promesse de gain.";

  // Agent A — tactique / forces
  const pA = claude(
    'Analyste tactique. Renvoie STRICTEMENT ce JSON:\n'
    + '{"contexte":"2-3 phrases enjeu+équilibre (intègre info live)","forces_home":["p1","p2","p3"],"vigilance_home":"1 point","forces_away":["p1","p2","p3"],"vigilance_away":"1 point","joueurs_cles":"2-3 phrases avec les noms","scenario":"3-4 phrases scénario probable + rythme du match"}\n\n' + block,
    "Tu es un analyste tactique senior. Sois précis, nuancé, appuyé sur l'info live." + jsonOnly, MODEL_AGENT);
  // Agent B — prédiction chiffrée (buteurs, score, marge, total, combiné)
  const pB = claude(
    'Trader sportif. Renvoie STRICTEMENT ce JSON:\n'
    + '{"buteurs":[{"joueur":"Nom","equipe":"domicile|extérieur","cote_est":"~2.50","justif":"6-8 mots"}],'
    + '"score_exact":"ex 2-1","marge":"ex +1 domicile","total_buts":"ex Under 2.5 / Over 2.5 + 4 mots","double_chance":"ex 1X","bet_builder":"combiné cohérent 2-3 jambes + logique en 1 phrase","confiance":3}\n'
    + '(2 à 4 buteurs probables max, prioritise les joueurs fournis; confiance 1-5)\n\n' + block,
    "Tu es un trader paris sportifs. Cotes efficientes, jamais de gain promis, calibration prudente (privilégie Under + clean sheet du favori quand le bloc adverse est bas)." + jsonOnly, MODEL_AGENT);

  const [rawA, rawB] = await Promise.all([pA, pB]);
  const A = parseJSON(rawA) || {}, B = parseJSON(rawB) || {};

  // Synthèse — Opus vérifie la cohérence A vs B et tranche
  const rawS = await claude(
    'Tu reçois deux analyses d\'un même match (tactique A + prédiction B). Vérifie leur cohérence, corrige les incohérences (ex: buteurs d\'une équipe mais score prédit sans elle), et renvoie le VERDICT final.\n'
    + 'A (tactique): ' + JSON.stringify(A) + '\nB (prédiction): ' + JSON.stringify(B) + '\n\n' + block + '\n'
    + 'Renvoie STRICTEMENT ce JSON:\n'
    + '{"pari":"le marché principal conseillé, STRICTEMENT 1, N ou 2 (1=domicile, N=nul, 2=extérieur)","verdict":"marché principal conseillé + raisonnement, 2-3 phrases, sans promesse","value":"où est la value + rappel discipline ¼ Kelly, 2 phrases","calibration":"1 phrase: le principal risque/piège de ce pari","maj_info":"ce qui a changé récemment (info live), 1 phrase ou vide"}',
    "Tu es analyste en chef, sceptique et calibré. Tu ne valides que ce qui tient face à l'info live et aux cotes." + jsonOnly, MODEL_SYNTH);
  const S = parseJSON(rawS) || {};

  const data = Object.assign({}, A, B, S, { depth: 'multi' });
  const L = await pL; if (L) data.compos = L;
  return { data, news };
}

function generate(m, depth) { return depth === 'multi' ? generateMulti(m) : generateNormal(m); }

// verrou par match : une seule génération en vol à la fois pour un même match
// (empêche warm() et un clic interactif de générer 2× le même match → protège le forfait)
const inflight = {};

// clé de cache dépendante de la profondeur (normal ≠ multi → 2 entrées possibles par match)
function cacheKey(m, depth) { return keyOf(m) + '#' + (depth === 'multi' ? 'multi' : 'normal'); }

// génère (ou renvoie le cache) en respectant le cooldown. force = ignorer le cooldown (mais pas si <cooldown pour /refresh)
// ---- SUIVI PUBLIC DES PRONOSTICS ----
// Le pronostic est figé AU MOMENT de sa génération, donc AVANT le match : c'est ce qui rend
// l'historique vérifiable. Rien n'est jamais réécrit après coup — un pick perdant reste perdant.
const PICKS_FILE = path.join(__dirname, 'picks.json');
let PICKS = (() => { try { return JSON.parse(fs.readFileSync(PICKS_FILE, 'utf8')); } catch (e) { return {}; } })();
let picksTimer = null;
function savePicks() { clearTimeout(picksTimer); picksTimer = setTimeout(() => fs.writeFile(PICKS_FILE, JSON.stringify(PICKS), () => {}), 400); }

// extrait le marché conseillé du verdict (1 / N / 2) — le verdict est rédigé, pas structuré
function pickFromVerdict(txt, m) {
  const t = String(txt || '').toLowerCase();
  const h = normName(m.home), a = normName(m.away);
  const iH = t.indexOf(normName(m.home).slice(0, 6)), iA = t.indexOf(normName(m.away).slice(0, 6));
  if (/\bnul\b|\bmatch nul\b|\bdouble chance\b/.test(t) && !/1x|x2/.test(t)) return 'N';
  if (iH >= 0 && (iA < 0 || iH < iA)) return '1';
  if (iA >= 0) return '2';
  return '';
}
function recordPick(m, data, depth) {
  if (!m.ts && !fixtureTs(m)) return;                    // sans heure de match, impossible de régler
  const key = keyOf(m);
  if (PICKS[key]) return;                                // 1 seul pronostic par match : pas de reprise après coup
  // Le champ structuré `pari` fait foi ; la lecture du texte n'est qu'un repli. Deviner le
  // pronostic en cherchant un nom d'équipe dans le verdict donnait de FAUX picks (le nom du
  // favori peut apparaître après celui de l'outsider) — inacceptable pour un historique public.
  const pariStruct = String((data && data.pari) || '').trim().toUpperCase();
  const pick = /^[1N2]$/.test(pariStruct) ? pariStruct : pickFromVerdict(data && data.verdict, m);
  if (!pick) return;
  const od = m.odds || {};
  const cote = pick === '1' ? od.h : pick === '2' ? od.a : od.d;
  if (!cote) return;
  PICKS[key] = {
    home: m.home, away: m.away, league: m.league || '', sport: m.sport || 'Football',
    kickoff: m.ts || fixtureTs(m), pick, cote: +cote, depth: depth || 'normal',
    publie: Date.now(), statut: 'en_attente'             // gagne | perd | annule
  };
  savePicks();
}

// Règle les pronostics dont le match est terminé, à partir des scores réels (TheSportsDB, gratuit).
// On attend 3 h après le coup d'envoi pour être sûr que le score final est publié.
let settling = false;
async function settlePicks() {
  if (settling) return; settling = true;
  try {
    const now = Date.now();
    const todo = Object.keys(PICKS).filter(k => {
      const p = PICKS[k];
      return p.statut === 'en_attente' && p.kickoff && (now - p.kickoff) > 3 * 36e5;
    });
    for (const k of todo.slice(0, 25)) {
      const p = PICKS[k];
      try {
        const r = await fetch('https://www.thesportsdb.com/api/v1/json/3/searchevents.php?e='
          + encodeURIComponent(p.home + ' vs ' + p.away));
        if (!r.ok) { await sleep(1200); continue; }
        const j = await r.json();
        const evs = (j && j.event) || [];
        // on ne retient que l'événement dont la date colle au coup d'envoi enregistré (±2 j)
        const ev = evs.find(e => {
          const t = Date.parse((e.dateEvent || '') + 'T12:00:00Z');
          return t && Math.abs(t - p.kickoff) < 2 * 864e5 && e.intHomeScore != null && e.intAwayScore != null;
        });
        if (ev) {
          const hs = +ev.intHomeScore, as = +ev.intAwayScore;
          const issue = hs > as ? '1' : (hs < as ? '2' : 'N');
          p.statut = (issue === p.pick) ? 'gagne' : 'perd';
          p.score = hs + '-' + as;
          p.regle = Date.now();
          savePicks();
        }
      } catch (e) {}
      await sleep(1400);                                   // respecte le débit de la clé gratuite
    }
  } finally { settling = false; }
}
// Le règlement doit tourner tout seul : sans visiteur sur /vk/track, aucun pronostic ne serait
// jamais réglé et l'historique resterait vide en permanence. Toutes les 30 min, coût nul
// (scores TheSportsDB gratuits, et la fonction ne traite que les matchs terminés depuis 3 h).
setInterval(() => { settlePicks().catch(() => {}); }, 30 * 60 * 1000);
setTimeout(() => { settlePicks().catch(() => {}); }, 60 * 1000);   // une passe peu après le démarrage

// bilan public : uniquement les pronostics RÉGLÉS, jamais les paris en attente
function trackRecord() {
  const list = Object.keys(PICKS).map(k => PICKS[k])
    .filter(p => p.statut === 'gagne' || p.statut === 'perd')
    .sort((a, b) => b.kickoff - a.kickoff);
  const n = list.length, g = list.filter(p => p.statut === 'gagne').length;
  // rendement à mise constante de 1 unité : gain = cote−1 si gagné, −1 sinon
  const profit = list.reduce((s, p) => s + (p.statut === 'gagne' ? (p.cote - 1) : -1), 0);
  const parSport = {};
  list.forEach(p => {
    const s = parSport[p.sport] = parSport[p.sport] || { n: 0, g: 0, profit: 0 };
    s.n++; if (p.statut === 'gagne') s.g++;
    s.profit += (p.statut === 'gagne' ? (p.cote - 1) : -1);
  });
  return {
    total: n, gagnes: g,
    reussite: n ? +(g * 100 / n).toFixed(1) : 0,
    profit: +profit.toFixed(2),
    roi: n ? +(profit * 100 / n).toFixed(1) : 0,
    coteMoyenne: n ? +(list.reduce((s, p) => s + p.cote, 0) / n).toFixed(2) : 0,
    parSport,
    enAttente: Object.keys(PICKS).filter(k => PICKS[k].statut === 'en_attente').length,
    picks: list.slice(0, 100)
  };
}

// Amorçage : des analyses existent déjà en cache. On ne retient QUE celles dont le match n'a pas
// encore eu lieu — enregistrer un pronostic sur un match déjà joué serait de l'antidatage, et
// ruinerait la seule chose qui donne de la valeur à cet historique : sa vérifiabilité.
function seedPicks(matches) {
  const now = Date.now();
  (matches || []).forEach(f => {
    if (!f.ts || f.ts <= now) return;
    const m = { home: f.home, away: f.away, league: f.league, sport: f.sport, ts: f.ts,
      odds: f.odds ? { h: f.odds.h, d: f.odds.d, a: f.odds.a } : null };
    if (!m.odds || !m.odds.h) return;
    const k = keyOf(m);
    if (PICKS[k]) return;
    const c = CACHE[k + '#multi'] || CACHE[k + '#normal'];
    if (!c || !c.data || !c.data.verdict) return;
    recordPick(m, c.data, c.data.depth);
  });
}

async function analyze(m, mode, ip, depth) {
  depth = depth === 'multi' ? 'multi' : 'normal';
  const key = cacheKey(m, depth);
  const now = Date.now();
  const cur = CACHE[key];
  if (mode === 'cache') return cur ? { data: cur.data, updatedAt: cur.updatedAt, cached: true, depth } : { none: true, depth };
  if (cur && (now - cur.updatedAt) < COOLDOWN && mode !== 'force') {
    return { data: cur.data, updatedAt: cur.updatedAt, cached: true, cooldown: true, waitMs: COOLDOWN - (now - cur.updatedAt), depth };
  }
  // si une génération est déjà en cours pour ce match+profondeur, on attend son résultat au lieu d'en lancer une 2e
  if (inflight[key]) {
    try { await inflight[key]; } catch (e) {}
    const c2 = CACHE[key];
    return c2 ? { data: c2.data, updatedAt: c2.updatedAt, cached: true, depth } : { none: true, depth };
  }
  // plafond DUR anti-cramage-forfait : le multi compte double (plus lourd)
  const cost = depth === 'multi' ? 2 : 1;
  const gate = rlAllow(ip || 'anon', cost);
  if (!gate.ok) return cur ? { data: cur.data, updatedAt: cur.updatedAt, cached: true, rateLimited: true, scope: gate.scope, depth } : { none: true, rateLimited: true, scope: gate.scope, depth };
  rlHit(ip || 'anon', cost);
  // (re)génération verrouillée
  const p = (async () => {
    const gen = await generate(m, depth);
    if (gen.data) {
      const t = Date.now();
      const changed = !!(cur && cur.data && JSON.stringify(cur.data.verdict) !== JSON.stringify(gen.data.verdict));
      CACHE[key] = { data: gen.data, news: gen.news, updatedAt: t };
      saveCache();
      try { recordPick(m, gen.data, depth); } catch (e) {}   // fige le pronostic avant le match
      return { data: gen.data, updatedAt: t, cached: false, changed: changed, maj: (gen.data.maj_info || ''), depth };
    }
    return cur ? { data: cur.data, updatedAt: cur.updatedAt, cached: true, genFailed: true, depth } : { none: true, genFailed: true, depth };
  })();
  inflight[key] = p;
  try { return await p; } finally { delete inflight[key]; }
}

// pré-génération en tâche de fond, séquentielle (1 à la fois → protège le forfait)
let warming = false;
async function warm(matches) {
  if (warming) return; warming = true;
  for (const m of matches) {
    // ⚠️ la clé de cache porte la profondeur (`…#normal`) : tester keyOf(m) seul ne matchait
    // JAMAIS, donc chaque warm regénérait tout et brûlait le forfait pour rien.
    if (CACHE[cacheKey(m, 'normal')]) continue;
    try { const r = await analyze(m, 'auto', 'warm'); if (r && r.rateLimited && r.scope === 'global') break; } catch (e) {}
  }
  warming = false;
}

// ---- WARM QUOTIDIEN : alimente l'historique public sans intervention ----
// Sans lui, un pronostic n'existe que si un visiteur ouvre le match — l'historique ne se
// remplirait qu'au gré du trafic, c'est-à-dire pas du tout au démarrage.
const DAILY_FILE = path.join(__dirname, 'daily.json');
const DAILY_MAX = +(process.env.VK_DAILY_WARM || 10);     // générations/jour (mode normal uniquement)
let DAILY = (() => { try { return JSON.parse(fs.readFileSync(DAILY_FILE, 'utf8')); } catch (e) { return {}; } })();
// Ligues prioritaires : un historique public bâti sur des championnats connus est bien plus
// convaincant qu'un empilement de rencontres obscures.
const WARM_PRIO = ['Ligue 1', 'Premier League', 'La Liga', 'Serie A', 'Bundesliga', 'Champions League', 'Europa League', 'MLB', 'WNBA', 'NBA', 'NHL', 'NFL'];
async function dailyWarm(force) {
  const jour = vkToday();
  if (!force && DAILY.jour === jour) return { skip: true, jour };
  DAILY = { jour, at: Date.now(), n: 0 };
  try { fs.writeFileSync(DAILY_FILE, JSON.stringify(DAILY)); } catch (e) {}
  const all = await getFixtures();
  const now = Date.now();
  // fenêtre 2 h → 36 h : assez proche pour que l'info soit pertinente, assez tôt pour que le
  // pronostic soit bien figé AVANT le coup d'envoi.
  let cand = (all || []).filter(m => m.ts && m.ts > now + 2 * 36e5 && m.ts < now + 36 * 36e5 && m.away);
  cand = cand.filter(m => !PICKS[keyOf(m)] && !CACHE[cacheKey(m, 'normal')]);
  cand.sort((a, b) => {
    const pa = WARM_PRIO.indexOf(a.league), pb = WARM_PRIO.indexOf(b.league);
    const ra = pa < 0 ? 99 : pa, rb = pb < 0 ? 99 : pb;
    if (ra !== rb) return ra - rb;
    return a.ts - b.ts;
  });
  // diversité : 3 matchs maximum par compétition, pour ne pas remplir l'historique d'une seule ligue
  const parLigue = {}, sel = [];
  for (const m of cand) {
    const c = parLigue[m.league] = (parLigue[m.league] || 0) + 1;
    if (c > 3) continue;
    sel.push({ home: m.home, away: m.away, league: m.league, sport: m.sport, venue: m.venue, ts: m.ts,
      odds: m.odds ? { h: m.odds.h, d: m.odds.d, a: m.odds.a } : null });
    if (sel.length >= DAILY_MAX) break;
  }
  // 10 générations séquentielles = plusieurs minutes : on lance en tâche de fond et on rend
  // la main tout de suite, sinon l'appel HTTP expire avant la fin.
  warm(sel).catch(() => {});
  DAILY.n = sel.length;
  try { fs.writeFileSync(DAILY_FILE, JSON.stringify(DAILY)); } catch (e) {}
  return { jour, lances: sel.length, matchs: sel.map(x => x.home + ' - ' + x.away) };
}
// une vérification par heure suffit : dailyWarm ne fait rien si le jour est déjà couvert
setInterval(() => { dailyWarm().catch(() => {}); }, 60 * 60 * 1000);
setTimeout(() => { dailyWarm().catch(() => {}); }, 3 * 60 * 1000);   // rattrape au démarrage

function readBody(req) { return new Promise((res) => { let b = ''; req.on('data', c => { b += c; if (b.length > 6e6) req.destroy(); }); req.on('end', () => res(b)); }); }
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }

function clientIp(req) {
  return req.headers['cf-connecting-ip']
    || (req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || (req.socket && req.socket.remoteAddress) || 'anon';
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || '';
  // CORS : on reflète l'origine autorisée (sinon *) — la vraie sécurité est le token + rate-limit, pas le CORS
  res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGINS.includes(origin) ? origin : '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-vk-key');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const u = req.url.split('?')[0];

  if (req.method === 'GET' && u === '/vk/ping') return json(res, 200, { ok: true, engine: 'verdikt-brain', pplx: !!PPLX_KEY, auth: !!VK_TOKEN, odds: !!ODDS_KEY, oddsCredits: oddsRemaining });

  // déclenche le warm quotidien à la demande (coûte du forfait → token obligatoire)
  if (req.method === 'POST' && u === '/vk/daily') {
    if (VK_TOKEN && (req.headers['x-vk-key'] || '') !== VK_TOKEN) return json(res, 401, { error: 'unauthorized' });
    const force = /[?&]force=1/.test(req.url);
    try { return json(res, 200, await dailyWarm(force)); } catch (e) { return json(res, 200, { error: String(e && e.message) }); }
  }

  // scanner de value bets : GET /vk/value — réservé Elite, décidé SERVEUR (le client ne décide rien).
  // Les non-Elite reçoivent le compte et un aperçu sans le nom de l'opérateur : l'info utile est là,
  // mais inexploitable sans l'abonnement.
  if (req.method === 'GET' && u === '/vk/value') {
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const usr = await userTier(bearer);
    const elite = !!(usr && usr.tier === 'elite');
    try {
      const r = await scanValue();
      if (elite) return json(res, 200, Object.assign({ elite: true }, r));
      return json(res, 200, {
        elite: false, releve: r.releve, edgeMin: r.edgeMin, total: r.total,
        paris: r.paris.slice(0, 3).map(p => Object.assign({}, p, { book: '—', cote: null }))
      });
    } catch (e) { return json(res, 200, { elite, total: 0, paris: [], erreur: true }); }
  }

  // bilan public des pronostics : GET /vk/track — lecture, gratuit, ouvert
  if (req.method === 'GET' && u === '/vk/track') {
    settlePicks().catch(() => {});                        // règle en tâche de fond, ne bloque pas la réponse
    return json(res, 200, trackRecord());
  }

  // board complet (matchs + cotes réelles) : GET /vk/fixtures — lecture, gratuit, ouvert
  if (req.method === 'GET' && u === '/vk/fixtures') {
    try {
      const matches = applyBadges(await getFixtures());
      return json(res, 200, { matches, at: fixtCache ? fixtCache.at : Date.now(), credits: oddsRemaining });
    } catch (e) { return json(res, 200, { matches: [], at: Date.now(), credits: oddsRemaining }); }
  }

  // vraies cotes par ligue (cache serveur, budget protégé) : GET /vk/odds?sport=soccer_epl
  if (req.method === 'GET' && u === '/vk/odds') {
    const sport = (req.url.split('?')[1] || '').split('&').map(s => s.split('=')).reduce((o, kv) => (o[kv[0]] = decodeURIComponent(kv[1] || ''), o), {}).sport || '';
    if (!/^[a-z0-9_]+$/.test(sport)) return json(res, 400, { error: 'bad sport' });
    try { const events = await fetchOdds(sport); return json(res, 200, { sport, events, credits: oddsRemaining }); }
    catch (e) { return json(res, 200, { sport, events: [], credits: oddsRemaining }); }
  }

  if (req.method === 'POST' && (u === '/vk/analysis' || u === '/vk/generate' || u === '/vk/refresh' || u === '/vk/warm')) {
    const ip = clientIp(req);
    // endpoints qui COÛTENT du forfait → token obligatoire (analysis = lecture cache gratuite → ouvert)
    const costs = (u !== '/vk/analysis');
    if (costs && VK_TOKEN) {
      const tok = req.headers['x-vk-key'] || '';
      if (tok !== VK_TOKEN) { logAbuse(ip, 'bad_token', u); return json(res, 401, { error: 'unauthorized' }); }
      if (origin && !ALLOW_ORIGINS.includes(origin)) { logAbuse(ip, 'bad_origin', origin); return json(res, 403, { error: 'origin' }); }
    }
    let body; try { body = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    try {
      if (u === '/vk/warm') {
        const ms = (Array.isArray(body.matches) ? body.matches : []).map(sanitizeMatch).filter(Boolean).slice(0, 40);
        warm(ms); return json(res, 200, { ok: true, warming: ms.length });
      }
      // validation + assainissement anti-injection
      const m = sanitizeMatch(body);
      if (!m) { logAbuse(ip, 'bad_match', u); return json(res, 400, { error: 'invalid_match' }); }
      const depth = m.depth;
      // ENTITLEMENT : servir du MULTI (cache OU génération) exige Elite OU un slot free du jour. Décidé SERVEUR.
      if (depth === 'multi') {
        const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const gate = await multiGate(bearer, ip, keyOf(m));
        if (!gate.allow) return json(res, 200, { upgrade: true, reason: 'multi_locked', tier: gate.tier });
        if (gate.consume) gate.consume.add(gate.matchKey);   // consomme 1 slot free/jour
      }
      if (u === '/vk/analysis') return json(res, 200, await analyze(m, 'cache', ip, depth));   // lecture cache seule (instant, gratuit)
      let r;
      if (u === '/vk/generate') r = await analyze(m, 'auto', ip, depth);        // génère si absent, sinon renvoie cache
      else r = await analyze(m, 'refresh', ip, depth);                          // régénère si >5 min, sinon cooldown
      if (r && r.rateLimited) { logAbuse(ip, 'rate_limited', r.scope + ' ' + depth); return json(res, 429, r); }
      return json(res, 200, r);
    } catch (e) { return json(res, 502, { error: String(e && e.message || e) }); }
  }

  // static
  if (req.method === 'GET') {
    const rel = u === '/' ? 'index.html' : u.slice(1);
    const abs = path.resolve(ROOT, decodeURIComponent(rel));
    const ext = path.extname(abs).toLowerCase();
    if (abs.startsWith(ROOT) && MIME[ext] && fs.existsSync(abs)) {
      res.writeHead(200, { 'Content-Type': MIME[ext] });
      return fs.createReadStream(abs).pipe(res);
    }
  }
  json(res, 404, { error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('✅ Verdikt cerveau : http://localhost:' + PORT + '  (Perplexity ' + (PPLX_KEY ? 'ON' : 'OFF') + ', cooldown 5 min, cache ' + Object.keys(CACHE).length + ' matchs)');
});
