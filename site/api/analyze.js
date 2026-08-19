// Verdikt — moteur d'analyse IA (serverless, clé côté serveur uniquement)
// La clé ANTHROPIC_API_KEY est une variable d'environnement Vercel — jamais exposée au client.

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ ok: false, reason: 'method' }); return; }

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) { res.status(200).json({ ok: false, reason: 'no_key' }); return; }

  // body parsing robuste (Vercel Node functions)
  let body = req.body;
  if (!body || typeof body === 'string') { try { body = JSON.parse(body || '{}'); } catch (e) { body = {}; } }
  const { home, away, league, venue, odds, playersHome, playersAway } = body || {};
  if (!home || !away) { res.status(400).json({ ok: false, reason: 'missing_teams' }); return; }

  const sys = "Tu es un analyste sportif professionnel pour Verdikt, un service d'aide à la décision pour parieurs. "
    + "Tu produis des analyses factuelles, nuancées et honnêtes. Tu ne promets JAMAIS de gain et tu rappelles que les cotes du marché sont efficientes. "
    + "Tu réponds UNIQUEMENT par un objet JSON valide, sans aucun texte autour, sans balise Markdown.";

  const user = "Analyse ce match à venir. Renvoie STRICTEMENT ce JSON (mêmes clés):\n"
    + '{"contexte":"2-3 phrases sur l\'enjeu et l\'équilibre",'
    + '"forces_home":["point fort 1","point fort 2"],"vigilance_home":"1 point de vigilance",'
    + '"forces_away":["point fort 1","point fort 2"],"vigilance_away":"1 point de vigilance",'
    + '"joueurs_cles":"2-3 phrases, utilise les noms fournis si présents",'
    + '"scenario":"2-3 phrases sur le scénario probable",'
    + '"verdict":"le marché conseillé et le raisonnement, 2 phrases, sans promesse de gain",'
    + '"value":"où se situe la valeur et le rappel de discipline (miser fractionné, ¼ Kelly), 2 phrases"}\n\n'
    + "Match: " + home + " (domicile) vs " + away + (venue ? " à " + venue : "") + ", " + (league || "") + ".\n"
    + (odds ? ("Cotes marché: 1=" + odds.h + " N=" + (odds.d || "-") + " 2=" + odds.a + ".\n") : "")
    + (playersHome && playersHome.length ? ("Joueurs offensifs " + home + ": " + playersHome.join(", ") + ".\n") : "")
    + (playersAway && playersAway.length ? ("Joueurs offensifs " + away + ": " + playersAway.join(", ") + ".\n") : "")
    + "Réponds en français, factuel, aucune promesse de gain.";

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: process.env.VERDIKT_MODEL || "claude-haiku-4-5-20251001",
        max_tokens: 1100,
        system: sys,
        messages: [{ role: "user", content: user }]
      })
    });
    const j = await r.json();
    if (!r.ok) { res.status(200).json({ ok: false, reason: "api_error", detail: j && j.error ? j.error : j }); return; }

    let text = (j.content && j.content[0] && j.content[0].text) || "";
    let data = null;
    try { data = JSON.parse(text); }
    catch (e) { const mt = text.match(/\{[\s\S]*\}/); if (mt) { try { data = JSON.parse(mt[0]); } catch (_) {} } }
    if (!data) { res.status(200).json({ ok: false, reason: "parse", text: text.slice(0, 400) }); return; }

    res.status(200).json({ ok: true, model: j.model, data });
  } catch (e) {
    res.status(200).json({ ok: false, reason: "exception", detail: String(e) });
  }
};
