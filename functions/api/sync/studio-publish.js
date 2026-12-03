// POST /api/sync/studio-publish — publica o que venceu (Estúdio, E2).
// Chamado a cada 15 min pelo Worker usina-jobs. Auth: header x-sync-secret.

import { cronAuthorized } from '../../_lib/cron-auth.js';
import { runDuePublications } from '../../_lib/publish.js';

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!cronAuthorized(request, env)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const results = await runDuePublications(env);
  // Vídeo com publicação concluída passa a "publicado".
  if (results.some((r) => r.status === 'published' || r.status === 'waiting')) {
    await env.DB.prepare(`
      UPDATE studio_videos SET status = 'publicado', updated_at = ?
       WHERE status != 'publicado' AND id IN (SELECT video_id FROM studio_publications WHERE status IN ('published', 'waiting'))
    `).bind(Math.floor(Date.now() / 1000)).run();
  }
  return Response.json({ ok: true, ran: results.length, results });
}
