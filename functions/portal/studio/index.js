// GET /portal/studio?workspace=<id> → base/voz, canais, vídeos com a
// atribuição de cada um (cliques → visitas → leads → vendas/negócios ganhos)
// e o uso de IA do dia.

import { jsonError, jsonOk } from '../../_lib/auth.js';
import { moduleAccess } from '../../_lib/module-access.js';
import { KNOWLEDGE_FIELDS, parseKnowledge, dailyLimit, usedToday } from '../../_lib/studio.js';
import { claudeConfigured } from '../../_lib/claude.js';
import { youtubeConfigured } from '../../_lib/youtube.js';

// Atribuição pelo utm_content (= código do vídeo) com utm_campaign 'estudio'.
async function attribution(db, wsId) {
  const [visits, leads, sales, won] = await Promise.all([
    db.prepare(`SELECT utm_content AS code, COUNT(*) AS n FROM sessions
                 WHERE workspace_id = ? AND utm_campaign = 'estudio' GROUP BY utm_content`).bind(wsId).all(),
    db.prepare(`SELECT s.utm_content AS code, COUNT(*) AS n FROM event_log e JOIN sessions s ON s.session_id = e.session_id
                 WHERE e.workspace_id = ? AND s.utm_campaign = 'estudio' AND LOWER(e.event_name) = 'lead' AND e.is_bot = 0
                 GROUP BY s.utm_content`).bind(wsId).all(),
    db.prepare(`SELECT utm_content AS code, COUNT(*) AS n, COALESCE(SUM(value), 0) AS revenue FROM purchase_log
                 WHERE workspace_id = ? AND utm_campaign = 'estudio' GROUP BY utm_content`).bind(wsId).all(),
    db.prepare(`SELECT c.utm_content AS code, COUNT(*) AS n, COALESCE(SUM(d.value_cents), 0) AS cents
                  FROM crm_deals d JOIN crm_contacts c ON c.id = d.contact_id
                 WHERE d.workspace_id = ? AND d.status = 'won' AND c.utm_campaign = 'estudio' GROUP BY c.utm_content`).bind(wsId).all(),
  ]);
  const out = {};
  const row = (code) => (out[code] ||= { visits: 0, leads: 0, sales: 0, revenue: 0 });
  for (const r of visits.results || []) if (r.code) row(r.code).visits = r.n;
  for (const r of leads.results || []) if (r.code) row(r.code).leads = r.n;
  for (const r of sales.results || []) if (r.code) { row(r.code).sales += r.n; row(r.code).revenue += r.revenue; }
  for (const r of won.results || []) if (r.code) { row(r.code).sales += r.n; row(r.code).revenue += r.cents / 100; }
  return out;
}

export async function onRequestGet(context) {
  const wsId = new URL(context.request.url).searchParams.get('workspace') || '';
  if (!wsId) return jsonError('workspace obrigatório', 400);
  const auth = await moduleAccess(context, wsId, { module: 'estudio', permission: 'studio.manage' });
  if (auth instanceof Response) return auth;
  const db = context.env.DB;

  const [profile, videos, used, channel, cfg, attr] = await Promise.all([
    db.prepare('SELECT * FROM studio_profiles WHERE workspace_id = ?').bind(wsId).first(),
    db.prepare(`SELECT id, topic, platform, format, status, clicks, short_code, updated_at
                  FROM studio_videos WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200`).bind(wsId).all(),
    usedToday(db, wsId),
    db.prepare("SELECT channel_id, channel_title, connected_at FROM studio_channels WHERE workspace_id = ? AND platform = 'youtube'").bind(wsId).first(),
    db.prepare('SELECT meta_ig_account_id FROM workspace_config WHERE workspace_id = ?').bind(wsId).first(),
    attribution(db, wsId),
  ]);

  return jsonOk({
    can_manage: auth.canManage,
    ai_ready: claudeConfigured(context.env),
    usage: { used, limit: dailyLimit(context.env) },
    fields: KNOWLEDGE_FIELDS,
    profile: {
      knowledge: parseKnowledge(profile?.knowledge),
      voice: profile?.voice || '',
      cta_url: profile?.cta_url || '',
      updated_at: profile?.updated_at || null,
    },
    channels: {
      youtube_available: youtubeConfigured(context.env),
      youtube: channel || null,
      instagram: !!cfg?.meta_ig_account_id,
    },
    videos: (videos.results || []).map((v) => ({ ...v, stats: attr[v.short_code] || { visits: 0, leads: 0, sales: 0, revenue: 0 } })),
  });
}
