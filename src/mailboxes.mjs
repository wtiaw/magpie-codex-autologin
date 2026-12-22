import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_PATH } from './config.mjs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function mailboxProvider(email, mailbox = null) {
  const domain = String(email || '')
    .trim()
    .toLowerCase()
    .split('@')
    .pop();
  if (!domain) return '';
  if (domain === 'gmail.com' || domain === 'googlemail.com') return 'gmail';
  if (
    domain === 'outlook.com' ||
    domain === 'hotmail.com' ||
    domain === 'live.com' ||
    domain === 'msn.com' ||
    domain === 'outlook.office365.com'
  ) {
    return 'outlook';
  }
  if (domain === 'icloud.com' || domain === 'me.com' || domain === 'mac.com') return 'icloud';
  if (mailbox && mailbox.clientId && mailbox.refreshToken) return 'outlook';
  return 'other';
}

export function mailboxesFileFor(cfg) {
  if (process.env.CODEX_AUTOLOGIN_MAILBOXES) return path.resolve(process.env.CODEX_AUTOLOGIN_MAILBOXES);
  if (cfg && cfg.mailboxesPath) {
    return path.resolve(String(cfg.mailboxesPath).replace(/^~(?=$|[\\/])/, ''));
  }
  return path.join(path.dirname(CONFIG_PATH), 'mailboxes.json');
}

function normalizeStoredMailbox(item, index) {
  if (!item || typeof item !== 'object') throw new Error(`第 ${index + 1} 个邮箱记录格式错误`);
  const email = String(item.email || '').trim();
  if (!EMAIL_RE.test(email)) throw new Error(`第 ${index + 1} 个邮箱格式不合法: ${email}`);
  const password = String(item.password || '');
  if (!password) throw new Error(`第 ${index + 1} 个邮箱缺少密码: ${email}`);
  return {
    email,
    emailLower: email.toLowerCase(),
    password,
    clientId: String(item.clientId || '').trim(),
    refreshToken: String(item.refreshToken || '').trim(),
    boundAccount: String(item.boundAccount || '').trim(),
    boundEmail: String(item.boundEmail || '').trim(),
    boundAt: String(item.boundAt || '').trim(),
  };
}

export function loadMailboxStore(cfg) {
  const file = mailboxesFileFor(cfg);
  if (!fs.existsSync(file)) return { filePath: file, exists: false, mailboxes: [], errors: [] };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return {
      filePath: file,
      exists: true,
      mailboxes: [],
      errors: [`邮箱库配置解析失败: ${file} (${e.message})`],
    };
  }
  const list = Array.isArray(data) ? data : Array.isArray(data && data.mailboxes) ? data.mailboxes : [];
  const mailboxes = [];
  const errors = [];
  const seen = new Set();
  list.forEach((item, idx) => {
    try {
      const m = normalizeStoredMailbox(item, idx);
      if (seen.has(m.emailLower)) throw new Error(`邮箱重复: ${m.email}`);
      seen.add(m.emailLower);
      mailboxes.push(m);
    } catch (e) {
      errors.push(e.message || `第 ${idx + 1} 个邮箱记录无效`);
    }
  });
  return { filePath: file, exists: true, mailboxes, errors };
}

export function saveMailboxStore(cfg, mailboxes) {
  const file = mailboxesFileFor(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = {
    version: 1,
    mailboxes: (mailboxes || []).map((m) => ({
      email: m.email,
      password: m.password,
      clientId: m.clientId || '',
      refreshToken: m.refreshToken || '',
      boundAccount: m.boundAccount || '',
      boundEmail: m.boundEmail || '',
      boundAt: m.boundAt || '',
    })),
  };
  const body = JSON.stringify(payload, null, 2) + '\n';
  const tmp = `${file}.tmp-${process.pid}`;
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
  return file;
}

export function parseMailboxesText(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const mailboxes = [];
  const errors = [];
  const seen = new Set();
  raw.split(/\r?\n/).forEach((rawLine, idx) => {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) return;
    let parts = line.split(/\s*-{2,}\s*/);
    if (parts.length < 2) parts = line.split(/\s*[|｜]\s*/);
    if (parts.length < 2) parts = line.split(/\t+/);
    if (parts.length < 2) {
      errors.push(`第 ${idx + 1} 行格式无法识别（需要 账号----密码）`);
      return;
    }
    const email = parts[0].trim();
    const password = parts[1] === undefined ? '' : parts[1].trim();
    if (!EMAIL_RE.test(email)) {
      errors.push(`第 ${idx + 1} 行邮箱格式不合法: ${email}`);
      return;
    }
    if (!password) {
      errors.push(`第 ${idx + 1} 行缺少邮箱密码: ${email}`);
      return;
    }
    const emailLower = email.toLowerCase();
    if (seen.has(emailLower)) {
      errors.push(`第 ${idx + 1} 行邮箱重复: ${email}`);
      return;
    }
    seen.add(emailLower);
    mailboxes.push({
      email,
      emailLower,
      password,
      clientId: (parts[2] || '').trim(),
      refreshToken: (parts[3] || '').trim(),
    });
  });
  return { mailboxes, errors };
}

export function importMailboxes(cfg, { content } = {}) {
  let store;
  try {
    store = loadMailboxStore(cfg);
  } catch (e) {
    return { ok: false, added: 0, updated: 0, total: 0, errors: [], error: `无法读取邮箱库: ${e.message}` };
  }
  const parsed = parseMailboxesText(content);
  const errors = [...parsed.errors];
  if (!parsed.mailboxes.length) {
    return {
      ok: false,
      added: 0,
      updated: 0,
      total: store.mailboxes.length,
      errors,
      error: errors[0] || '没有可导入的有效邮箱',
    };
  }
  const mailboxes = store.mailboxes.slice();
  let added = 0;
  let updated = 0;
  for (const incoming of parsed.mailboxes) {
    const idx = mailboxes.findIndex((m) => m.emailLower === incoming.emailLower);
    if (idx >= 0) {
      const base = mailboxes[idx];
      mailboxes[idx] = {
        ...base,
        password: incoming.password || base.password,
        clientId: incoming.clientId || base.clientId,
        refreshToken: incoming.refreshToken || base.refreshToken,
        boundAccount: base.boundAccount || '',
        boundEmail: base.boundEmail || '',
        boundAt: base.boundAt || '',
      };
      updated += 1;
    } else {
      mailboxes.push(incoming);
      added += 1;
    }
  }
  try {
    saveMailboxStore(cfg, mailboxes);
  } catch (e) {
    return {
      ok: false,
      added,
      updated,
      total: store.mailboxes.length,
      errors,
      error: `保存邮箱库失败: ${e.message}`,
    };
  }
  return { ok: true, added, updated, total: mailboxes.length, errors };
}

export function upsertMailbox(cfg, mailbox) {
  const email = String(mailbox && mailbox.email ? mailbox.email : '').trim();
  if (!EMAIL_RE.test(email)) return { ok: false, error: '邮箱格式不正确' };
  const password = String(mailbox.password || '').trim();
  if (!password) return { ok: false, error: '邮箱密码不能为空' };
  const store = loadMailboxStore(cfg);
  const mailboxes = store.mailboxes.slice();
  const rec = {
    email,
    emailLower: email.toLowerCase(),
    password,
    clientId: String(mailbox.clientId || '').trim(),
    refreshToken: String(mailbox.refreshToken || '').trim(),
    boundAccount: '',
    boundEmail: '',
    boundAt: '',
  };
  const idx = mailboxes.findIndex((m) => m.emailLower === rec.emailLower);
  if (idx >= 0) {
    const base = mailboxes[idx];
    mailboxes[idx] = {
      ...rec,
      boundAccount: base.boundAccount || '',
      boundEmail: base.boundEmail || '',
      boundAt: base.boundAt || '',
    };
  }
  else mailboxes.push(rec);
  try {
    saveMailboxStore(cfg, mailboxes);
  } catch (e) {
    return { ok: false, error: `保存邮箱库失败: ${e.message}` };
  }
  return { ok: true, added: idx < 0, updated: idx >= 0, mailbox: rec };
}

export function updateMailboxTokens(cfg, email, patch = {}) {
  const store = loadMailboxStore(cfg);
  const target = String(email || '').trim().toLowerCase();
  const mailboxes = store.mailboxes.slice();
  const idx = mailboxes.findIndex((m) => m.emailLower === target);
  if (idx < 0) return false;
  const base = mailboxes[idx];
  let changed = false;
  if (patch.refreshToken && patch.refreshToken !== base.refreshToken) {
    base.refreshToken = patch.refreshToken;
    changed = true;
  }
  if (patch.clientId && patch.clientId !== base.clientId) {
    base.clientId = patch.clientId;
    changed = true;
  }
  if (!changed) return true;
  try {
    saveMailboxStore(cfg, mailboxes);
    return true;
  } catch {
    return false;
  }
}

export function removeMailbox(cfg, email) {
  const target = String(email || '').trim().toLowerCase();
  const store = loadMailboxStore(cfg);
  const mailboxes = store.mailboxes.filter((m) => m.emailLower !== target);
  if (mailboxes.length === store.mailboxes.length) return { ok: false, error: '邮箱不存在' };
  try {
    saveMailboxStore(cfg, mailboxes);
  } catch (e) {
    return { ok: false, error: `保存邮箱库失败: ${e.message}` };
  }
  return { ok: true, email: String(email || '').trim() };
}

export function findMailbox(cfg, email) {
  const target = String(email || '').trim().toLowerCase();
  const store = loadMailboxStore(cfg);
  return store.mailboxes.find((m) => m.emailLower === target) || null;
}

export function publicMailbox(mailbox) {
  return {
    email: mailbox.email,
    provider: mailboxProvider(mailbox.email, mailbox),
    hasPassword: Boolean(mailbox.password),
    hasClientId: Boolean(mailbox.clientId),
    hasRefreshToken: Boolean(mailbox.refreshToken),
    canOAuth: Boolean(mailbox.clientId && mailbox.refreshToken),
    boundAccount: mailbox.boundAccount || '',
    boundEmail: mailbox.boundEmail || '',
    boundAt: mailbox.boundAt || '',
    inUse: Boolean(mailbox.boundAccount),
  };
}

export function publicMailboxes(cfg) {
  return loadMailboxStore(cfg).mailboxes.map(publicMailbox);
}

export function mergeMailboxCredentials(cfg, email, input = {}) {
  const cleanEmail = String(email || '').trim();
  const existing = findMailbox(cfg, cleanEmail);
  const pick = (value, fallback) => {
    const s = String(value || '').trim();
    return s || fallback || '';
  };
  return {
    email: cleanEmail,
    emailLower: cleanEmail.toLowerCase(),
    password: pick(input.password, existing && existing.password),
    clientId: pick(input.clientId, existing && existing.clientId),
    refreshToken: pick(input.refreshToken, existing && existing.refreshToken),
  };
}

export function markMailboxBound(cfg, email, { boundAccount, boundEmail } = {}) {
  const target = String(email || '').trim().toLowerCase();
  const account = String(boundAccount || '').trim();
  if (!target || !account) return { ok: false, error: '缺少邮箱或绑定账号信息' };
  const store = loadMailboxStore(cfg);
  const mailboxes = store.mailboxes.slice();
  const idx = mailboxes.findIndex((m) => m.emailLower === target);
  if (idx < 0) return { ok: false, error: '邮箱库中找不到该邮箱' };
  const base = mailboxes[idx];
  if (base.boundAccount && base.boundAccount.toLowerCase() !== account.toLowerCase()) {
    return { ok: false, error: `该邮箱已绑定账号 ${base.boundAccount}` };
  }
  mailboxes[idx] = {
    ...base,
    boundAccount: account,
    boundEmail: String(boundEmail || base.email || '').trim(),
    boundAt: base.boundAt || new Date().toISOString(),
  };
  try {
    saveMailboxStore(cfg, mailboxes);
  } catch (e) {
    return { ok: false, error: `保存邮箱库失败: ${e.message}` };
  }
  return { ok: true, mailbox: mailboxes[idx] };
}
