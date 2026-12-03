// Envio do vídeo final para o R2 em partes (multipart pelo binding, sem
// chaves S3 nem CORS). O navegador manda partes de 20 MB:
//   POST /portal/studio/videos/:id/upload {action: 'start', size, type}
//   PUT  /portal/studio/videos/:id/upload?part=N   (corpo = bytes da parte)
//   POST /portal/studio/videos/:id/upload {action: 'complete', parts: [{partNumber, etag}]}
//   POST /portal/studio/videos/:id/upload {action: 'abort'}
// A chave e o uploadId ficam no vídeo (o navegador não escolhe onde gravar).

import { jsonError, jsonOk } from '../../../../_lib/auth.js';
import { moduleAccess } from '../../../../_lib/module-access.js';
import { VIDEO_TYPES, MAX_VIDEO_BYTES, PART_BYTES, deleteStudioFile } from '../../../../_lib/studio-files.js';

async function load(context) {
  const v = await context.env.DB.prepare('SELECT * FROM studio_videos WHERE id = ?').bind(context.params.id).first();
  if (!v) return { res: jsonError('Vídeo não encontrado.', 404) };
  const auth = await moduleAccess(context, v.workspace_id, { module: 'estudio', permission: 'studio.manage', write: true });
  if (auth instanceof Response) return { res: auth };
  if (!context.env.MEDIA) return { res: jsonError('Armazenamento (R2) não configurado.', 503) };
  return { v };
}

export async function onRequestPost(context) {
  let body;
  try { body = await context.request.json(); } catch { return jsonError('JSON inválido', 400); }
  const { v, res } = await load(context);
  if (res) return res;
  const { env } = context;
  const db = env.DB;

  if (body.action === 'start') {
    const ext = VIDEO_TYPES[body.type];
    const size = Number(body.size);
    if (!ext) return jsonError('Envie MP4 ou MOV.', 400);
    if (!Number.isFinite(size) || size <= 0 || size > MAX_VIDEO_BYTES) return jsonError('Vídeo acima de 4 GB.', 413);
    if (v.upload_key && v.upload_id) {
      try { await env.MEDIA.resumeMultipartUpload(v.upload_key, v.upload_id).abort(); } catch { /* já expirou */ }
    }
    const key = `studio/${v.workspace_id}/${v.id}/video-${crypto.randomUUID().slice(0, 8)}.${ext}`;
    const mpu = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: body.type } });
    await db.prepare('UPDATE studio_videos SET upload_key = ?, upload_id = ? WHERE id = ?').bind(key, mpu.uploadId, v.id).run();
    return jsonOk({ ok: true, part_size: PART_BYTES, parts: Math.ceil(size / PART_BYTES) });
  }

  if (!v.upload_key || !v.upload_id) return jsonError('Nenhum envio em andamento.', 409);
  const mpu = env.MEDIA.resumeMultipartUpload(v.upload_key, v.upload_id);

  if (body.action === 'abort') {
    try { await mpu.abort(); } catch { /* ok */ }
    await db.prepare('UPDATE studio_videos SET upload_key = NULL, upload_id = NULL WHERE id = ?').bind(v.id).run();
    return jsonOk({ ok: true });
  }

  if (body.action === 'complete') {
    const parts = (Array.isArray(body.parts) ? body.parts : [])
      .map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag || '') }))
      .filter((p) => Number.isInteger(p.partNumber) && p.partNumber > 0 && p.etag)
      .sort((a, b) => a.partNumber - b.partNumber);
    if (!parts.length) return jsonError('Nenhuma parte enviada.', 400);
    const obj = await mpu.complete(parts);
    const old = v.video_key;
    await db.prepare(`UPDATE studio_videos SET video_key = ?, video_size = ?, video_type = ?, upload_key = NULL, upload_id = NULL,
                        updated_at = ? WHERE id = ?`)
      .bind(v.upload_key, obj.size, obj.httpMetadata?.contentType || null, Math.floor(Date.now() / 1000), v.id).run();
    if (old && old !== v.upload_key) await deleteStudioFile(env, old);
    return jsonOk({ ok: true, size: obj.size });
  }
  return jsonError('Ação inválida.', 400);
}

export async function onRequestPut(context) {
  const { v, res } = await load(context);
  if (res) return res;
  if (!v.upload_key || !v.upload_id) return jsonError('Nenhum envio em andamento.', 409);
  const part = Number(new URL(context.request.url).searchParams.get('part'));
  if (!Number.isInteger(part) || part < 1 || part > 10000) return jsonError('Parte inválida.', 400);
  const bytes = await context.request.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > PART_BYTES) return jsonError('Tamanho de parte inválido.', 400);
  const mpu = context.env.MEDIA.resumeMultipartUpload(v.upload_key, v.upload_id);
  const uploaded = await mpu.uploadPart(part, bytes);
  return jsonOk({ partNumber: uploaded.partNumber, etag: uploaded.etag });
}
