// GET /portal/studio/youtube/connect?workspace=<id> → manda para o consentimento
// do Google. O state (aleatório, 10 min, ligado ao usuário) volta no callback.

import { jsonError } from '../../../_lib/auth.js';
import { moduleAccess } from '../../../_lib/module-access.js';
import { youtubeConfigured, authorizeUrl } from '../../../_lib/youtube.js';

export async function onRequestGet(context) {
  const wsId = new URL(context.request.url).searchParams.get('workspace') || '';
  const auth = await moduleAccess(context, wsId, { module: 'estudio', permission: 'studio.manage', write: true });
  if (auth instanceof Response) return auth;
  if (!youtubeConfigured(context.env)) return jsonError('Conexão com o YouTube ainda não configurada na plataforma.', 503);

  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const state = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const db = context.env.DB;
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.prepare('DELETE FROM studio_oauth_states WHERE created_at < ?').bind(now - 600),
    db.prepare('INSERT INTO studio_oauth_states (state, workspace_id, user_id, created_at) VALUES (?, ?, ?, ?)')
      .bind(state, wsId, auth.user.user_id, now),
  ]);
  return Response.redirect(authorizeUrl(context.env, state), 302);
}
