// DELETE /portal/studio/channels?workspace=<id>&platform=youtube → desconecta o canal.

import { jsonError, jsonOk } from '../../_lib/auth.js';
import { moduleAccess } from '../../_lib/module-access.js';

export async function onRequestDelete(context) {
  const url = new URL(context.request.url);
  const wsId = url.searchParams.get('workspace') || '';
  const auth = await moduleAccess(context, wsId, { module: 'estudio', permission: 'studio.manage', write: true });
  if (auth instanceof Response) return auth;
  if (url.searchParams.get('platform') !== 'youtube') return jsonError('Plataforma inválida.', 400);
  await context.env.DB.prepare("DELETE FROM studio_channels WHERE workspace_id = ? AND platform = 'youtube'").bind(wsId).run();
  return jsonOk({ ok: true });
}
