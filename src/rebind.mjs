import fs from 'node:fs';
import crypto from 'node:crypto';
import { request } from 'playwright-core';
import { magpiePaths } from './config.mjs';
import { readLogins, decodeJwtPayload } from './magpie.mjs';

const CHAT_ORIGIN = 'https://chatgpt.com';
const ELIGIBILITY_PATH = '/backend-api/accounts/change_email/eligibility';
const BEGIN_PATH = '/backend-api/accounts/change_email/begin';
const VERIFY_PATH = '/backend-api/accounts/change_email/verify';
const CLIENT_VERSION = process.env.OPENAI_CLIENT_VERSION || 'prod-46437587156517d920436051cb9ab60a95f0503a';
const CLIENT_BUILD = process.env.OPENAI_CLIENT_BUILD || '9723596';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function shortBody(text, max = 260) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function makeDeviceId(email) {
  const hash = crypto
    .createHash('sha256')
    .update('magpie-codex-autologin:device:' + String(email || '').toLowerCase())
    .digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

export function findRebindToken(cfg, email) {
  const target = String(email || '').trim().toLowerCase();
  const logins = readLogins(cfg);
  const entry = logins.find(
    (e) => e && e.agent === 'codex' && String(e.user || '').toLowerCase() === target,
  );
  if (!entry) return { ok: false, error: 'Magpie 中找不到该账号，请先完成一次登录' };
  if (entry.lapsed || entry.refused) {
    return { ok: false, error: '该账号当前登录已失效，请先重新登录后再换绑邮箱' };
  }
  const token = String(entry.auth?.tokens?.access_token || '');
  if (!token) return { ok: false, error: '账号缺少 access token，请先重新登录' };
  const claims = decodeJwtPayload(token) || {};
  const exp = Number(claims.exp || 0) * 1000;
  if (exp && exp <= Date.now() + 30000) {
    return { ok: false, error: '账号登录令牌已过期，请先重新登录后再换绑邮箱' };
  }
  const auth = claims['https://api.openai.com/auth'] || {};
  const accountId = String(auth.chatgpt_account_id || entry.auth?.tokens?.account_id || '');
  const currentEmail = String(auth.email || entry.user || email).trim();
  return { ok: true, token, accountId, email: currentEmail, deviceId: makeDeviceId(email) };
}

export function buildChangeEmailHeaders({ token, accountId, pathName, deviceId, sessionId, json = false }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: '*/*',
    Referer: CHAT_ORIGIN + '/',
    'oai-device-id': deviceId,
    'oai-session-id': sessionId,
    'oai-client-version': CLIENT_VERSION,
    'oai-client-build-number': CLIENT_BUILD,
    'oai-language': 'zh-CN',
    'x-openai-target-path': pathName,
    'x-openai-target-route': pathName,
  };
  if (json) {
    headers['Content-Type'] = 'application/json';
    headers.Origin = CHAT_ORIGIN;
  }
  if (accountId && pathName !== ELIGIBILITY_PATH) {
    headers['chatgpt-account-id'] = accountId;
  }
  return headers;
}

async function chatgptJsonRequest(cfg, tokenInfo, pathName, { method = 'GET', data } = {}) {
  const opts = {};
  if (cfg.proxy) opts.proxy = { server: cfg.proxy };
  const ctx = await request.newContext(opts);
  try {
    const res = await ctx.fetch(CHAT_ORIGIN + pathName, {
      method,
      headers: buildChangeEmailHeaders({
        token: tokenInfo.token,
        accountId: tokenInfo.accountId,
        pathName,
        deviceId: tokenInfo.deviceId,
        sessionId: crypto.randomUUID(),
        json: Boolean(data),
      }),
      ...(data ? { data: JSON.stringify(data) } : {}),
      timeout: 30000,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // 非 JSON 响应
    }
    return { status: res.status(), ok: res.ok(), text, json };
  } finally {
    await ctx.dispose().catch(() => {});
  }
}

export async function checkChangeEmailEligibility(cfg, email) {
  const tokenInfo = findRebindToken(cfg, email);
  if (!tokenInfo.ok) return tokenInfo;
  let res;
  try {
    res = await chatgptJsonRequest(cfg, tokenInfo, ELIGIBILITY_PATH);
  } catch (e) {
    return { ok: false, error: `检查换绑资格失败: ${e.message || e}` };
  }
  if (res.status !== 200) {
    return {
      ok: false,
      error: `检查换绑资格失败: HTTP ${res.status}${res.text ? ' ' + shortBody(res.text) : ''}`,
    };
  }
  const data = res.json || {};
  if (data.eligible !== true) {
    const type = data.eligibility_type ? `（${data.eligibility_type}）` : '';
    return { ok: false, error: `该账号当前不支持自助换绑邮箱${type}` };
  }
  return { ok: true, eligibilityType: data.eligibility_type || '' };
}

export async function beginChangeEmail(cfg, email, newEmail) {
  const cleanNew = String(newEmail || '').trim();
  if (!EMAIL_RE.test(cleanNew)) return { ok: false, error: '新邮箱格式不正确' };
  const tokenInfo = findRebindToken(cfg, email);
  if (!tokenInfo.ok) return tokenInfo;
  if (tokenInfo.email.toLowerCase() === cleanNew.toLowerCase()) {
    return { ok: false, error: '新邮箱不能与当前邮箱相同' };
  }
  const eligible = await checkChangeEmailEligibility(cfg, email);
  if (!eligible.ok) return eligible;
  let res;
  try {
    res = await chatgptJsonRequest(cfg, tokenInfo, BEGIN_PATH, { method: 'POST', data: { email: cleanNew } });
  } catch (e) {
    return { ok: false, error: `发送换绑验证码失败: ${e.message || e}` };
  }
  if (res.status !== 200) {
    const body = shortBody(res.text);
    if (res.status === 401 || res.status === 403 || /recent|reauth|re-auth/i.test(body)) {
      return {
        ok: false,
        error: '换绑需要重新验证身份，请先点击“重新登录”完成一次登录后再试',
      };
    }
    return { ok: false, error: `发送换绑验证码失败: HTTP ${res.status}${body ? ' ' + body : ''}` };
  }
  return { ok: true, newEmail: cleanNew };
}

export async function verifyChangeEmail(cfg, email, newEmail, code) {
  const cleanNew = String(newEmail || '').trim();
  const cleanCode = String(code || '').replace(/\D/g, '');
  if (!EMAIL_RE.test(cleanNew)) return { ok: false, error: '新邮箱格式不正确' };
  if (!/^\d{4,8}$/.test(cleanCode)) return { ok: false, error: '请输入新邮箱收到的数字验证码' };
  const tokenInfo = findRebindToken(cfg, email);
  if (!tokenInfo.ok) return tokenInfo;
  let res;
  try {
    res = await chatgptJsonRequest(cfg, tokenInfo, VERIFY_PATH, {
      method: 'POST',
      data: { email: cleanNew, code: cleanCode },
    });
  } catch (e) {
    return { ok: false, error: `确认换绑失败: ${e.message || e}` };
  }
  if (res.status !== 200) {
    const body = shortBody(res.text);
    return { ok: false, error: `确认换绑失败: HTTP ${res.status}${body ? ' ' + body : ''}` };
  }
  return { ok: true, newEmail: cleanNew };
}

export function updateMagpieLoginEmail(cfg, oldEmail, newEmail) {
  const file = magpiePaths(cfg).logins;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data)) return false;
    const target = String(oldEmail || '').toLowerCase();
    let changed = false;
    for (const entry of data) {
      if (entry && entry.agent === 'codex' && String(entry.user || '').toLowerCase() === target) {
        entry.user = newEmail;
        if (typeof entry.email === 'string' && entry.email.toLowerCase() === target) entry.email = newEmail;
        changed = true;
      }
    }
    if (!changed) return false;
    const body = JSON.stringify(data, null, 2) + '\n';
    const tmp = `${file}.email-rename-${process.pid}`;
    fs.writeFileSync(tmp, body, 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, body, 'utf8');
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
    return true;
  } catch {
    return false;
  }
}
