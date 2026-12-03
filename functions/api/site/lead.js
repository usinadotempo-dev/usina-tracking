// POST /api/site/lead — formulário de contato do site principal
// (usinadotempo.com.br). O lead entra no CRM da Usina (workspace do domínio,
// etapa "Lead novo") com o interesse e a mensagem, e a equipe é avisada no
// Telegram e por e-mail. Público: honeypot, tempo mínimo e limite por IP.

import { resolveHost } from '../../_lib/workspace.js';
import { upsertLead, activityStmt } from '../../_lib/crm.js';
import { lockedFor, hit } from '../../_lib/rate-limit.js';
import { sendTelegram } from '../../_lib/telegram.js';
import { sendEmail, resendConfig } from '../../_lib/resend.js';

const INTERESTS = {
  implementacao: 'Implementação de IA e automações',
  assistentes: 'Assistentes especializados para a empresa',
  marketing: 'Marketing e vendas com IA',
  consultoria: 'Consultoria em IA',
  treinamento: 'Treinamento para equipe',
  mentoria: 'Mentoria Regente (lista de espera)',
  tracking: 'Usina Tracking',
  outro: 'Outro assunto',
};
const FALLBACK_WORKSPACE = 'usina-vendas';
const LIMIT = { max: 5, windowSecs: 3600, lockSecs: 3600 };

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const clean = (v, n) => String(v ?? '').trim().slice(0, n);
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function onRequestPost(context) {
  const { request, env } = context;
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'Dados inválidos.' }, 400); }

  // Robô: campo invisível preenchido ou envio rápido demais → finge sucesso.
  if (clean(body.hp, 100) || Number(body.elapsed_ms) < 2500) return json({ ok: true });

  const name = clean(body.name, 120);
  const email = clean(body.email, 200).toLowerCase();
  const phone = clean(body.phone, 40);
  const company = clean(body.company, 160);
  const interest = INTERESTS[body.interest] ? body.interest : 'outro';
  const message = clean(body.message, 2000);
  if (!name) return json({ ok: false, error: 'Informe seu nome.' }, 400);
  if (!email && phone.replace(/\D/g, '').length < 10) {
    return json({ ok: false, error: 'Informe um WhatsApp com DDD ou um e-mail.' }, 400);
  }
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ ok: false, error: 'E-mail inválido.' }, 400);

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const bucket = `site-lead:${ip}`;
  if (await lockedFor(env, bucket)) return json({ ok: false, error: 'Muitos envios seguidos. Fale com a gente pelo WhatsApp.' }, 429);
  await hit(env, bucket, LIMIT);

  const host = (request.headers.get('host') || '').split(':')[0].toLowerCase();
  const hostInfo = await resolveHost(context).catch(() => null);
  const workspaceId = hostInfo?.workspace?.id || FALLBACK_WORKSPACE;

  let saved = null;
  try {
    const cfg = await env.DB.prepare('SELECT default_country_code FROM workspace_config WHERE workspace_id = ?').bind(workspaceId).first();
    saved = await upsertLead(env.DB, workspaceId, {
      name, email, phone, company, title: INTERESTS[interest], country_code: cfg?.default_country_code,
      utm_source: clean(body.utm_source, 120) || null, utm_medium: clean(body.utm_medium, 120) || null,
      utm_campaign: clean(body.utm_campaign, 160) || null, utm_content: clean(body.utm_content, 160) || null,
      landing_path: `${host}/`,
    }, { source: 'tracker' });
    if (message || company) {
      await env.DB.batch([activityStmt(env.DB, {
        workspace_id: workspaceId, contact_id: saved.contact_id, deal_id: saved.deal_id, kind: 'note',
        body: `Formulário do site — ${INTERESTS[interest]}${company ? `\nEmpresa/órgão: ${company}` : ''}${message ? `\n\n${message}` : ''}`,
      })]);
    }
  } catch (e) {
    console.error('site lead crm:', e.message);
  }

  // Aviso para a equipe (melhor esforço: o lead já está salvo).
  const wa = phone.replace(/\D/g, '');
  const tg = `🟠 <b>Novo contato pelo site</b>\n\n<b>${esc(name)}</b>${company ? ` · ${esc(company)}` : ''}\n` +
    `Interesse: ${esc(INTERESTS[interest])}\n` +
    `${phone ? `WhatsApp: ${esc(phone)}${wa.length >= 10 ? ` — https://wa.me/${wa.length <= 11 ? `55${wa}` : wa}` : ''}\n` : ''}` +
    `${email ? `E-mail: ${esc(email)}\n` : ''}` +
    `${message ? `\n${esc(message.slice(0, 900))}` : ''}`;
  const r = await sendTelegram(env, tg);
  if (!r.ok) console.error('site lead telegram:', r.error);
  const notifyTo = resendConfig(env).notifyTo;
  if (notifyTo) {
    const m = await sendEmail(env, {
      to: notifyTo,
      subject: `Novo contato pelo site — ${name} (${INTERESTS[interest]})`,
      html: `<p><b>${esc(name)}</b>${company ? ` · ${esc(company)}` : ''}</p><p>Interesse: ${esc(INTERESTS[interest])}<br>` +
        `WhatsApp: ${esc(phone || '—')}<br>E-mail: ${esc(email || '—')}</p>${message ? `<p>${esc(message).replace(/\n/g, '<br>')}</p>` : ''}`,
      replyTo: email || undefined,
    });
    if (!m.ok) console.error('site lead email:', m.error);
  }

  return json({ ok: true });
}
