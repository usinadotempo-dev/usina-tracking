// GET /portal/studio/youtube/callback?code&state — volta do Google. Confere o
// state (uso único, 10 min, mesmo usuário logado), troca o código pelo
// refresh token, descobre o canal e grava cifrado. Volta para o Estúdio.

import { requireAuth } from '../../../_lib/auth.js';
import { exchangeCode, myChannel, saveChannel } from '../../../_lib/youtube.js';

function back(env, wsId, result) {
  const base = env.APP_URL || 'https://app.usinadotempo.com.br';
  return Response.redirect(`${base}/app/estudio?workspace=${encodeURIComponent(wsId || '')}&youtube=${result}`, 302);
}

export async function onRequestGet(context) {
  const { env, request } = context;
  const url = new URL(request.url);
  const state = url.searchParams.get('state') || '';
  const code = url.searchParams.get('code') || '';

  const db = env.DB;
  const row = state ? await db.prepare('SELECT * FROM studio_oauth_states WHERE state = ?').bind(state).first() : null;
  if (row) await db.prepare('DELETE FROM studio_oauth_states WHERE state = ?').bind(state).run();
  if (!row || Math.floor(Date.now() / 1000) - row.created_at > 600) return back(env, row?.workspace_id, 'expirado');

  const auth = await requireAuth(context);
  if (auth instanceof Response || auth.user.user_id !== row.user_id) return back(env, row.workspace_id, 'sessao');
  if (url.searchParams.get('error') || !code) return back(env, row.workspace_id, 'cancelado');

  try {
    const tokens = await exchangeCode(env, code);
    if (!tokens.refresh_token) return back(env, row.workspace_id, 'sem-permissao');
    const channel = await myChannel(tokens.access_token);
    await saveChannel(env, { workspaceId: row.workspace_id, channel, refreshToken: tokens.refresh_token, userId: row.user_id });
    return back(env, row.workspace_id, 'ok');
  } catch (e) {
    console.error('youtube callback:', e.message);
    return back(env, row.workspace_id, 'erro');
  }
}
