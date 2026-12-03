// POST /portal/studio/videos/:id/thumbnail — capa do vídeo (PNG/JPG, até
// 2 MB; o YouTube recusa capa maior). Corpo = bytes da imagem.

import { jsonError, jsonOk } from '../../../../_lib/auth.js';
import { moduleAccess } from '../../../../_lib/module-access.js';
import { readImageUpload } from '../../../../_lib/media.js';
import { deleteStudioFile } from '../../../../_lib/studio-files.js';

export async function onRequestPost(context) {
  const { env } = context;
  const v = await env.DB.prepare('SELECT id, workspace_id, thumb_key FROM studio_videos WHERE id = ?').bind(context.params.id).first();
  if (!v) return jsonError('Vídeo não encontrado.', 404);
  const auth = await moduleAccess(context, v.workspace_id, { module: 'estudio', permission: 'studio.manage', write: true });
  if (auth instanceof Response) return auth;
  if (!env.MEDIA) return jsonError('Armazenamento (R2) não configurado.', 503);

  const up = await readImageUpload(context.request);
  if (up.error) return jsonError(up.error, up.status);
  if (up.image.ext === 'webp') return jsonError('Use PNG ou JPG (o YouTube não aceita WEBP como capa).', 400);
  const key = `studio/${v.workspace_id}/${v.id}/thumb-${crypto.randomUUID().slice(0, 8)}.${up.image.ext}`;
  await env.MEDIA.put(key, up.bytes, { httpMetadata: { contentType: up.image.type } });
  await env.DB.prepare('UPDATE studio_videos SET thumb_key = ?, updated_at = ? WHERE id = ?')
    .bind(key, Math.floor(Date.now() / 1000), v.id).run();
  await deleteStudioFile(env, v.thumb_key);
  return jsonOk({ ok: true });
}
