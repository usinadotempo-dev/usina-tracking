// GET /sf/<token> — arquivo do Estúdio (vídeo/capa) por link assinado e
// temporário. Aceita Range (a Meta e os players baixam em pedaços).

import { verifyFileToken } from '../_lib/studio-files.js';

export async function onRequestGet(context) {
  const { env, request, params } = context;
  const key = await verifyFileToken(env, params.token);
  if (!key || !env.MEDIA) return new Response('Not Found', { status: 404 });

  const head = await env.MEDIA.head(key);
  if (!head) return new Response('Not Found', { status: 404 });
  const size = head.size;
  const type = head.httpMetadata?.contentType || 'application/octet-stream';
  const base = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=600',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };

  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    end = Math.min(end, size - 1);
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
    }
    const obj = await env.MEDIA.get(key, { range: { offset: start, length: end - start + 1 } });
    return new Response(obj.body, {
      status: 206,
      headers: { ...base, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}` },
    });
  }
  const obj = await env.MEDIA.get(key);
  return new Response(obj.body, { headers: { ...base, 'Content-Length': String(size) } });
}
