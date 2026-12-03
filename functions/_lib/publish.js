// Publicador do Estúdio (E2): leva o vídeo do R2 para o YouTube e para o
// Instagram (Reels). Cada publicação é uma máquina de estados em
// studio_publications:
//   scheduled → running → published | waiting (YouTube agendado, publica sozinho)
//   Instagram: scheduled → running → processing (Meta processando) → published
//   falha: volta a scheduled até 3 tentativas, depois failed.
// Roda pelo job studio-publish (Worker, a cada 15 min) e na hora em
// "Publicar agora".

import { loadPlatformConfigFromEnv } from './platform-config.js';
import { createMetaClient } from './meta-graph.js';
import { signedFileUrl } from './studio-files.js';
import { accessTokenFor, uploadVideo, setThumbnail } from './youtube.js';

const MAX_ATTEMPTS = 3;
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setPub(db, id, fields) {
  const keys = Object.keys(fields);
  await db.prepare(`UPDATE studio_publications SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .bind(...keys.map((k) => fields[k]), now(), id).run();
}

// Trava: só um executor pega a publicação (status esperado → running).
async function claim(db, pub, from) {
  const r = await db.prepare(`UPDATE studio_publications SET status = 'running', updated_at = ? WHERE id = ? AND status = ?`)
    .bind(now(), pub.id, from).run();
  return !!r.meta?.changes;
}

async function fail(db, pub, err, retryStatus = 'scheduled') {
  const attempts = (pub.attempts || 0) + 1;
  const msg = String(err?.message || err).replace(/access_token=[^&\s]+/g, '').slice(0, 500);
  console.error(`studio publish ${pub.platform} ${pub.id}:`, msg);
  await setPub(db, pub.id, { status: attempts >= MAX_ATTEMPTS ? 'failed' : retryStatus, attempts, error: msg });
  return { status: attempts >= MAX_ATTEMPTS ? 'failed' : retryStatus, error: msg };
}

async function runYouTube(env, pub, video) {
  const db = env.DB;
  const channel = await db.prepare("SELECT * FROM studio_channels WHERE workspace_id = ? AND platform = 'youtube'").bind(pub.workspace_id).first();
  if (!channel) return fail(db, { ...pub, attempts: MAX_ATTEMPTS }, 'Canal do YouTube não conectado.');
  const seo = video.seo ? JSON.parse(video.seo) : null;
  // Agendamento com folga de 15 min fica com o próprio YouTube (publishAt).
  const publishAt = pub.scheduled_at > now() + 900 ? pub.scheduled_at : null;
  const token = await accessTokenFor(env, channel);
  const up = await uploadVideo(env, token, {
    r2Key: video.video_key, title: pub.title || video.topic, description: pub.description || '',
    tags: seo?.youtube?.tags || [], publishAt,
  });
  let note = null;
  if (video.thumb_key) {
    const t = await setThumbnail(env, token, up.id, video.thumb_key);
    if (!t.ok) note = t.error;
  }
  // Projeto Google ainda não verificado: o YouTube força "privado".
  if (!publishAt && up.privacy === 'private') note = [note, 'o YouTube deixou o vídeo privado (app Google ainda não verificado)'].filter(Boolean).join('; ');
  await setPub(db, pub.id, {
    status: publishAt ? 'waiting' : 'published', external_id: up.id, external_url: `https://youtu.be/${up.id}`, error: note,
  });
  return { status: publishAt ? 'waiting' : 'published' };
}

async function igPublishIfReady(env, meta, pub, igId, maxWaitMs) {
  const db = env.DB;
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    const st = await meta.get(`/${pub.container_id}?fields=status_code,status`);
    if (st.status_code === 'FINISHED') break;
    if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED') {
      return fail(db, { ...pub, attempts: MAX_ATTEMPTS }, `Instagram recusou o vídeo: ${st.status || st.status_code}`);
    }
    if (Date.now() > deadline) {
      await setPub(db, pub.id, { status: 'processing' });
      return { status: 'processing' };
    }
    await sleep(5000);
  }
  const pubRes = await meta.post(`/${igId}/media_publish`, { creation_id: pub.container_id });
  let permalink = null;
  try { permalink = (await meta.get(`/${pubRes.id}?fields=permalink`)).permalink || null; } catch { /* opcional */ }
  await setPub(db, pub.id, { status: 'published', external_id: pubRes.id, external_url: permalink, error: null });
  return { status: 'published' };
}

async function runInstagram(env, pub, video, { maxWaitMs }) {
  const db = env.DB;
  const cfg = await db.prepare('SELECT meta_ig_account_id FROM workspace_config WHERE workspace_id = ?').bind(pub.workspace_id).first();
  const igId = cfg?.meta_ig_account_id;
  if (!igId) return fail(db, { ...pub, attempts: MAX_ATTEMPTS }, 'Conta do Instagram não configurada neste workspace.');
  const platform = await loadPlatformConfigFromEnv(env);
  if (!platform.meta_long_lived_token) return fail(db, { ...pub, attempts: MAX_ATTEMPTS }, 'Token da Meta não configurado.');
  const meta = createMetaClient(platform.meta_long_lived_token);

  if (!pub.container_id) {
    const params = {
      media_type: 'REELS',
      video_url: await signedFileUrl(env, video.video_key, 6 * 3600),
      caption: (pub.description || '').slice(0, 2200),
      share_to_feed: true,
    };
    if (video.thumb_key) params.cover_url = await signedFileUrl(env, video.thumb_key, 6 * 3600);
    const c = await meta.post(`/${igId}/media`, params);
    pub = { ...pub, container_id: c.id };
    await setPub(db, pub.id, { container_id: c.id });
  }
  return igPublishIfReady(env, meta, pub, igId, maxWaitMs);
}

// Executa uma publicação (já carregada). `from` = status atual esperado.
export async function runPublication(env, pub, { maxWaitMs = 60000 } = {}) {
  const db = env.DB;
  if (!(await claim(db, pub, pub.status))) return { status: 'busy' };
  const video = await db.prepare('SELECT * FROM studio_videos WHERE id = ?').bind(pub.video_id).first();
  if (!video?.video_key) return fail(db, { ...pub, attempts: MAX_ATTEMPTS }, 'O vídeo não tem arquivo enviado.');
  try {
    if (pub.platform === 'youtube') return await runYouTube(env, pub, video);
    return await runInstagram(env, pub, video, { maxWaitMs });
  } catch (e) {
    // Instagram com contêiner já criado volta para "processing" (não recria).
    const cur = await db.prepare('SELECT container_id FROM studio_publications WHERE id = ?').bind(pub.id).first();
    return fail(db, pub, e, cur?.container_id ? 'processing' : 'scheduled');
  }
}

// Job: destrava execuções presas, depois roda o que venceu.
export async function runDuePublications(env) {
  const db = env.DB;
  const t = now();
  await db.prepare(`UPDATE studio_publications SET status = CASE WHEN container_id IS NULL THEN 'scheduled' ELSE 'processing' END,
                      attempts = attempts + 1 WHERE status = 'running' AND updated_at < ?`).bind(t - 1800).run();
  const { results } = await db.prepare(`
    SELECT * FROM studio_publications
     WHERE (status = 'scheduled' AND platform = 'youtube' AND scheduled_at <= ?)
        OR (status = 'scheduled' AND platform = 'instagram' AND scheduled_at <= ?)
        OR status = 'processing'
     ORDER BY scheduled_at LIMIT 8
  `).bind(t + 2 * 3600, t).all();
  const out = [];
  let youtubeRuns = 0;
  for (const pub of results || []) {
    if (pub.platform === 'youtube' && ++youtubeRuns > 2) continue; // envio pesado: 2 por rodada
    out.push({ id: pub.id, platform: pub.platform, ...(await runPublication(env, pub, { maxWaitMs: 20000 })) });
  }
  return out;
}
