// YouTube Data API v3 — conexão do canal (OAuth por workspace) e envio.
//
// Secrets do Pages: GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET (cliente
// OAuth "Aplicativo da Web" do projeto Google Cloud da Usina, com a YouTube
// Data API ativada). URI de redirecionamento autorizado:
//   https://app.usinadotempo.com.br/portal/studio/youtube/callback
// O refresh token do canal fica cifrado (SECRETS_KEY) em studio_channels.
//
// Atenção: enquanto o app Google não for verificado (e a YouTube API não
// passar pela auditoria), todo envio fica PRIVADO por imposição do YouTube.

import { encryptSecret, decryptSecret } from './secrets.js';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3';
const SCOPES = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';

export function youtubeConfigured(env) {
  return !!(env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET);
}

export function redirectUri(env) {
  return `${env.APP_URL || 'https://app.usinadotempo.com.br'}/portal/studio/youtube/callback`;
}

export function authorizeUrl(env, state) {
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({
    client_id: env.GOOGLE_OAUTH_CLIENT_ID,
    redirect_uri: redirectUri(env),
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  }).toString();
  return u.toString();
}

async function tokenRequest(env, params) {
  const r = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_OAUTH_CLIENT_ID, client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET, ...params }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Google OAuth ${r.status}: ${data.error || ''} ${data.error_description || ''}`.trim());
  return data;
}

export function exchangeCode(env, code) {
  return tokenRequest(env, { code, grant_type: 'authorization_code', redirect_uri: redirectUri(env) });
}

export async function accessTokenFor(env, channelRow) {
  const refresh = await decryptSecret(env, channelRow.refresh_token);
  if (!refresh) throw new Error('Canal sem autorização; conecte de novo.');
  const t = await tokenRequest(env, { refresh_token: refresh, grant_type: 'refresh_token' });
  return t.access_token;
}

export async function myChannel(accessToken) {
  const r = await fetch(`${API}/channels?part=snippet&mine=true`, { headers: { Authorization: `Bearer ${accessToken}` } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`YouTube ${r.status}: ${data.error?.message || ''}`);
  const ch = data.items?.[0];
  if (!ch) throw new Error('Esta conta Google não tem canal no YouTube.');
  return { id: ch.id, title: ch.snippet?.title || ch.id };
}

export async function saveChannel(env, { workspaceId, channel, refreshToken, userId }) {
  await env.DB.prepare(`
    INSERT INTO studio_channels (workspace_id, platform, channel_id, channel_title, refresh_token, connected_by, connected_at)
    VALUES (?, 'youtube', ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id, platform) DO UPDATE SET channel_id = excluded.channel_id, channel_title = excluded.channel_title,
      refresh_token = excluded.refresh_token, connected_by = excluded.connected_by, connected_at = excluded.connected_at
  `).bind(workspaceId, channel.id, channel.title, await encryptSecret(env, refreshToken), userId, Math.floor(Date.now() / 1000)).run();
}

// Envia o vídeo do R2 em upload "resumable" (um único PUT em streaming).
// publishAt no futuro → o próprio YouTube publica no horário (vídeo fica
// privado até lá). Devolve o id do vídeo no YouTube.
export async function uploadVideo(env, accessToken, { r2Key, title, description, tags, publishAt }) {
  const head = await env.MEDIA.head(r2Key);
  if (!head) throw new Error('Arquivo do vídeo não encontrado no armazenamento.');
  const type = head.httpMetadata?.contentType || 'video/mp4';
  const status = publishAt
    ? { privacyStatus: 'private', publishAt: new Date(publishAt * 1000).toISOString(), selfDeclaredMadeForKids: false }
    : { privacyStatus: 'public', selfDeclaredMadeForKids: false };

  const init = await fetch(`${UPLOAD}/videos?uploadType=resumable&part=snippet,status`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(head.size),
      'X-Upload-Content-Type': type,
    },
    body: JSON.stringify({
      snippet: { title: title.slice(0, 100), description: (description || '').slice(0, 5000), tags: (tags || []).slice(0, 30), categoryId: '22' },
      status,
    }),
  });
  if (!init.ok) {
    const t = await init.text().catch(() => '');
    throw new Error(`YouTube (início do envio) ${init.status}: ${t.slice(0, 300)}`);
  }
  const session = init.headers.get('location');
  if (!session) throw new Error('YouTube não devolveu a sessão de envio.');

  const obj = await env.MEDIA.get(r2Key);
  const { readable, writable } = new FixedLengthStream(head.size);
  obj.body.pipeTo(writable);
  const put = await fetch(session, { method: 'PUT', headers: { 'Content-Type': type }, body: readable });
  const data = await put.json().catch(() => ({}));
  if (!put.ok || !data.id) throw new Error(`YouTube (envio) ${put.status}: ${JSON.stringify(data).slice(0, 300)}`);
  return { id: data.id, privacy: data.status?.privacyStatus || null };
}

export async function setThumbnail(env, accessToken, videoId, r2Key) {
  const obj = await env.MEDIA.get(r2Key);
  if (!obj) return { ok: false, error: 'capa não encontrada' };
  const r = await fetch(`${UPLOAD}/thumbnails/set?videoId=${encodeURIComponent(videoId)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg' },
    body: await obj.arrayBuffer(),
  });
  if (r.ok) return { ok: true };
  const t = await r.text().catch(() => '');
  // Canal não verificado por telefone não pode trocar capa — não derruba a publicação.
  return { ok: false, error: `capa não aplicada (${r.status}): ${t.slice(0, 160)}` };
}
