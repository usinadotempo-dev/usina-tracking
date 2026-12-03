// POST   /portal/studio/videos/:id/publish {platform: 'youtube'|'instagram', scheduled_at?: unix,
//                                           title?, description?}
//        Sem scheduled_at (ou no passado) = publicar agora, nesta requisição.
// DELETE /portal/studio/videos/:id/publish?pub=<id> → cancela um agendamento ainda não iniciado.

import { jsonError, jsonOk } from '../../../../_lib/auth.js';
import { moduleAccess } from '../../../../_lib/module-access.js';
import { runPublication } from '../../../../_lib/publish.js';

const ACTIVE = ['scheduled', 'running', 'processing', 'waiting'];

async function load(context) {
  const v = await context.env.DB.prepare('SELECT * FROM studio_videos WHERE id = ?').bind(context.params.id).first();
  if (!v) return { res: jsonError('Vídeo não encontrado.', 404) };
  const auth = await moduleAccess(context, v.workspace_id, { module: 'estudio', permission: 'studio.manage', write: true });
  if (auth instanceof Response) return { res: auth };
  return { v, auth };
}

export async function onRequestPost(context) {
  let body;
  try { body = await context.request.json(); } catch { return jsonError('JSON inválido', 400); }
  const { v, auth, res } = await load(context);
  if (res) return res;
  const db = context.env.DB;
  const platform = body.platform;
  if (!['youtube', 'instagram'].includes(platform)) return jsonError('Plataforma inválida.', 400);
  if (!v.video_key) return jsonError('Envie o arquivo do vídeo antes de publicar.', 400);

  if (platform === 'youtube') {
    const ch = await db.prepare("SELECT 1 FROM studio_channels WHERE workspace_id = ? AND platform = 'youtube'").bind(v.workspace_id).first();
    if (!ch) return jsonError('Conecte o canal do YouTube na aba "Base, voz e canais".', 400);
  } else {
    const cfg = await db.prepare('SELECT meta_ig_account_id FROM workspace_config WHERE workspace_id = ?').bind(v.workspace_id).first();
    if (!cfg?.meta_ig_account_id) return jsonError('Este workspace não tem conta do Instagram configurada (a Usina configura no admin).', 400);
  }
  const busy = await db.prepare(`SELECT 1 FROM studio_publications WHERE video_id = ? AND platform = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`)
    .bind(v.id, platform, ...ACTIVE).first();
  if (busy) return jsonError('Já existe uma publicação em andamento para esta plataforma.', 409);

  const t = Math.floor(Date.now() / 1000);
  const when = Number(body.scheduled_at);
  const scheduledAt = Number.isInteger(when) && when > t + 300 ? when : t;
  if (scheduledAt > t + 180 * 86400) return jsonError('Agende para no máximo 6 meses.', 400);
  const title = String(body.title || '').trim().slice(0, 100);
  if (platform === 'youtube' && !title) return jsonError('Informe o título.', 400);
  const description = String(body.description || '').slice(0, platform === 'youtube' ? 5000 : 2200);

  const pub = {
    id: crypto.randomUUID(), video_id: v.id, workspace_id: v.workspace_id, platform, scheduled_at: scheduledAt,
    status: 'scheduled', title: title || null, description, attempts: 0, container_id: null,
  };
  await db.prepare(`
    INSERT INTO studio_publications (id, video_id, workspace_id, platform, scheduled_at, status, title, description, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?)
  `).bind(pub.id, v.id, v.workspace_id, platform, scheduledAt, pub.title, description, auth.user.user_id, t, t).run();

  // Agora: roda nesta requisição (a tela espera). YouTube também sobe já
  // quando agendado (o próprio YouTube publica no horário).
  const runNow = scheduledAt === t || platform === 'youtube';
  const result = runNow ? await runPublication(context.env, pub, { maxWaitMs: 60000 }) : { status: 'scheduled' };
  if (result.status === 'published' || result.status === 'waiting') {
    await db.prepare("UPDATE studio_videos SET status = 'publicado', updated_at = ? WHERE id = ?").bind(t, v.id).run();
  }
  return jsonOk({ ok: true, id: pub.id, ...result });
}

export async function onRequestDelete(context) {
  const { v, res } = await load(context);
  if (res) return res;
  const pubId = new URL(context.request.url).searchParams.get('pub') || '';
  const r = await context.env.DB.prepare(`UPDATE studio_publications SET status = 'canceled', updated_at = ?
                                           WHERE id = ? AND video_id = ? AND status = 'scheduled'`)
    .bind(Math.floor(Date.now() / 1000), pubId, v.id).run();
  if (!r.meta?.changes) return jsonError('Só dá para cancelar o que ainda não começou.', 409);
  return jsonOk({ ok: true });
}
