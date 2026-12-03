// Arquivos do Estúdio no R2 (binding MEDIA, prefixo studio/): vídeo final e
// capa. Não ficam públicos: saem por /sf/<token>, um link assinado (HMAC com
// a SECRETS_KEY) que expira — a Meta busca o vídeo do Reel por ele e a tela
// mostra a capa por ele.

const enc = new TextEncoder();
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function hmacKey(env) {
  if (!env.SECRETS_KEY) throw new Error('SECRETS_KEY não configurada');
  return crypto.subtle.importKey('raw', enc.encode(`studio-files:${env.SECRETS_KEY}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signedFileUrl(env, key, ttlSecs = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSecs;
  const payload = `${b64u(enc.encode(key))}.${exp}`;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(payload)));
  return `${env.APP_URL || 'https://app.usinadotempo.com.br'}/sf/${payload}.${b64u(sig)}`;
}

// Devolve a chave do R2 se o token for válido e não expirado; senão null.
export async function verifyFileToken(env, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [k, exp, sig] = parts;
  if (!/^\d+$/.test(exp) || Number(exp) < Math.floor(Date.now() / 1000)) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), unb64u(sig), enc.encode(`${k}.${exp}`));
    if (!ok) return null;
    const key = new TextDecoder().decode(unb64u(k));
    return key.startsWith('studio/') && !key.includes('..') ? key : null;
  } catch {
    return null;
  }
}

export const VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
export const MAX_VIDEO_BYTES = 4 * 1024 ** 3; // 4 GB
export const PART_BYTES = 20 * 1024 * 1024;   // partes de 20 MB (limite de corpo das Functions)

export async function deleteStudioFile(env, key) {
  if (!key || !env.MEDIA) return;
  try { await env.MEDIA.delete(key); } catch (e) { console.error('studio file delete:', e.message); }
}
