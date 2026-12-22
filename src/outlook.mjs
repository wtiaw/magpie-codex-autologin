import { request } from 'playwright-core';
import { sleep } from './config.mjs';
import { parseEmailCodeResponse } from './email.mjs';
import { updateMailboxTokens } from './mailboxes.mjs';

const TOKEN_URLS = [
  'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
];
const SCOPE = 'https://graph.microsoft.com/Mail.Read offline_access';
const GRAPH_MESSAGES_URL =
  'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=10&$select=id,subject,bodyPreview,body,receivedDateTime,from&$orderby=receivedDateTime%20desc';

const tokenCache = new Map();

export function hasOutlookOAuth(mailbox) {
  return Boolean(mailbox && mailbox.clientId && mailbox.refreshToken);
}

function short(text, max = 200) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

async function newRequestContext(cfg) {
  const opts = {};
  if (cfg && cfg.proxy) opts.proxy = { server: cfg.proxy };
  return request.newContext(opts);
}

function clearTokenCache(email) {
  tokenCache.delete(String(email || '').toLowerCase());
}

async function exchangeRefreshToken(cfg, mailbox) {
  const ctx = await newRequestContext(cfg);
  try {
    const attempts = [];
    for (const url of TOKEN_URLS) {
      attempts.push({ url, form: { client_id: mailbox.clientId, grant_type: 'refresh_token', refresh_token: mailbox.refreshToken } });
      attempts.push({
        url,
        form: {
          client_id: mailbox.clientId,
          grant_type: 'refresh_token',
          refresh_token: mailbox.refreshToken,
          scope: SCOPE,
        },
      });
    }
    let lastError = '刷新令牌失败';
    for (const attempt of attempts) {
      let res;
      try {
        res = await ctx.post(attempt.url, { form: attempt.form, timeout: 20000 });
      } catch (e) {
        lastError = e.message || String(e);
        continue;
      }
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        // ignore
      }
      if (res.ok() && json && json.access_token) {
        const expiresIn = Number(json.expires_in) || 3600;
        const refreshToken = String(json.refresh_token || mailbox.refreshToken);
        if (refreshToken !== mailbox.refreshToken) {
          mailbox.refreshToken = refreshToken;
          updateMailboxTokens(cfg, mailbox.email, { refreshToken });
        }
        tokenCache.set(String(mailbox.email || '').toLowerCase(), {
          accessToken: json.access_token,
          expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
          clientId: mailbox.clientId,
          refreshToken: mailbox.refreshToken,
        });
        return { ok: true, accessToken: json.access_token };
      }
      const err = json && json.error ? `${json.error}${json.error_description ? ': ' + short(json.error_description) : ''}` : short(text);
      lastError = `Outlook OAuth HTTP ${res.status()}${err ? ' ' + err : ''}`;
      if (json && ['invalid_grant', 'interaction_required', 'consent_required'].includes(json.error)) break;
    }
    return { ok: false, error: lastError };
  } finally {
    await ctx.dispose().catch(() => {});
  }
}

async function getAccessToken(cfg, mailbox, { force = false } = {}) {
  const key = String(mailbox.email || '').toLowerCase();
  const cached = tokenCache.get(key);
  if (
    !force &&
    cached &&
    cached.clientId === mailbox.clientId &&
    cached.refreshToken === mailbox.refreshToken &&
    cached.expiresAt > Date.now() + 30000
  ) {
    return { ok: true, accessToken: cached.accessToken };
  }
  return exchangeRefreshToken(cfg, mailbox);
}

function normalizeGraphMessage(m) {
  const sender = m.from && m.from.emailAddress ? m.from.emailAddress : {};
  return {
    id: String(m.id || ''),
    subject: String(m.subject || ''),
    preview: String(m.bodyPreview || ''),
    body: String((m.body && m.body.content) || ''),
    receivedAt: String(m.receivedDateTime || ''),
    from: [sender.name, sender.address].filter(Boolean).join(' '),
  };
}

export async function fetchOutlookMessages(cfg, mailbox, { top = 10 } = {}) {
  if (!hasOutlookOAuth(mailbox)) {
    return { ok: false, error: 'Outlook 邮箱未配置 clientid 和刷新令牌' };
  }
  let tokenRes = await getAccessToken(cfg, mailbox);
  if (!tokenRes.ok) return tokenRes;
  const url = top === 10 ? GRAPH_MESSAGES_URL : GRAPH_MESSAGES_URL.replace('$top=10', `$top=${Math.max(1, Math.min(25, top))}`);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ctx = await newRequestContext(cfg);
    try {
      const res = await ctx.get(url, {
        headers: { Authorization: `Bearer ${tokenRes.accessToken}`, Accept: 'application/json' },
        timeout: 25000,
      });
      const text = await res.text();
      if (res.status() === 401 && attempt === 0) {
        clearTokenCache(mailbox.email);
        tokenRes = await getAccessToken(cfg, mailbox, { force: true });
        if (!tokenRes.ok) return tokenRes;
        continue;
      }
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        // ignore
      }
      if (!res.ok()) {
        const msg =
          json && json.error
            ? `${json.error.code || json.error}: ${short(json.error.message || json.error_description || '')}`
            : short(text);
        return { ok: false, error: `Outlook 收件箱读取失败: HTTP ${res.status()}${msg ? ' ' + msg : ''}` };
      }
      const messages = (Array.isArray(json && json.value) ? json.value : [])
        .map(normalizeGraphMessage)
        .sort((a, b) => Date.parse(b.receivedAt || 0) - Date.parse(a.receivedAt || 0));
      return { ok: true, messages };
    } catch (e) {
      if (attempt === 1) return { ok: false, error: `Outlook 收件箱读取失败: ${e.message || e}` };
    } finally {
      await ctx.dispose().catch(() => {});
    }
  }
  return { ok: false, error: 'Outlook 收件箱读取失败' };
}

export function outlookFingerprint(messages) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return 'empty';
  return list
    .slice(0, 5)
    .map((m) => m.id || `${m.receivedAt}|${m.subject}`)
    .join('|');
}

export function extractOutlookCode(messages) {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const preferred = list.filter((m) =>
    /openai|chatgpt|codex|verify|verification/i.test(`${m.from || ''} ${m.subject || ''} ${m.preview || ''} ${m.body || ''}`),
  );
  for (const group of [preferred, list]) {
    for (const m of group) {
      const parsed = parseEmailCodeResponse(`${m.subject || ''}\n${m.preview || ''}\n${m.body || ''}`);
      if (parsed.code) return parsed.code;
    }
  }
  return '';
}

export async function getOutlookFingerprint(cfg, mailbox) {
  try {
    const res = await fetchOutlookMessages(cfg, mailbox, { top: 5 });
    return res.ok ? outlookFingerprint(res.messages) : '';
  } catch {
    return '';
  }
}

export async function verifyOutlookMailbox(cfg, mailbox) {
  const res = await fetchOutlookMessages(cfg, mailbox, { top: 5 });
  if (!res.ok) return { ok: false, error: res.error };
  return {
    ok: true,
    message: `Outlook 邮箱 OAuth 验证成功，收件箱可访问（最近 ${res.messages.length} 封邮件）`,
  };
}

export async function pollOutlookCode(
  cfg,
  mailbox,
  { baseline = '', timeoutMs = 60000, intervalMs = 3000, log = () => {} } = {},
) {
  if (!hasOutlookOAuth(mailbox)) throw new Error('Outlook 邮箱未配置 clientid 和刷新令牌');
  const started = Date.now();
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    const res = await fetchOutlookMessages(cfg, mailbox, { top: 10 });
    if (res.ok) {
      const fp = outlookFingerprint(res.messages);
      if (!baseline || fp !== baseline) {
        const code = extractOutlookCode(res.messages);
        if (code) return code;
      }
    } else {
      lastError = res.error || '读取失败';
      if (!/超时|timeout/i.test(lastError)) log(`读取 Outlook 邮箱失败，稍后重试: ${lastError}`);
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `等待 Outlook 邮箱验证码超时（${Math.round(timeoutMs / 1000)} 秒）${lastError ? ': ' + lastError : ''}`,
  );
}
