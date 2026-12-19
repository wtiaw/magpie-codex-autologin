import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_PATH } from './config.mjs';

const EMAIL_RE = /^[^\s@|]+@[^\s@|]+\.[^\s@|]+$/;
const BASE32_RE = /^[A-Z2-7]+=*$/i;

function normalizeLine(line) {
  return line
    .replace(/\uFEFF/g, '')
    .replace(/｜/g, '|')
    .replace(/[\u3000]/g, ' ')
    .trim();
}

function tokenizeLine(line) {
  const tokens = [];
  for (const chunk of line.split(/\s*-{2,}\s*/)) {
    for (const piece of chunk.split('|')) {
      const t = piece.trim();
      if (t) tokens.push(t);
    }
  }
  return tokens;
}

function isBase32Secret(s) {
  const v = String(s || '').replace(/=+$/, '');
  return v.length >= 16 && /^[A-Z2-7]+$/i.test(v) && [0, 2, 4, 5, 7].includes(v.length % 8);
}

function classifyToken(raw, ctx) {
  const t = raw.trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) {
    let u;
    try {
      u = new URL(t);
    } catch {
      return { type: 'unknown', value: t };
    }
    if (/2fa/i.test(u.hostname) || /\/2fa\//i.test(u.pathname)) {
      let normalized = t;
      if (u.protocol === 'http:' && /(^|\.)2fa\.run$/i.test(u.hostname)) {
        normalized = 'https://' + t.slice('http://'.length);
      }
      const tokenMatch = u.pathname.match(/\/2fa\/([A-Za-z0-9=_~-]+)/);
      const token = tokenMatch ? tokenMatch[1] : '';
      if (isBase32Secret(token)) {
        return { type: 'totpSecretWithUrl', value: token.toUpperCase(), url: normalized };
      }
      return { type: 'totpUrl', value: normalized };
    }
    if (/sms/i.test(u.hostname) || /sms/i.test(u.pathname)) {
      return { type: 'smsUrl', value: t };
    }
    return { type: 'url', value: t };
  }
  if (/^\+\d{5,15}$/.test(t) || /^1\d{10}$/.test(t)) {
    return { type: 'phone', value: t.startsWith('+') ? t : '+' + t };
  }
  const compact = t.replace(/\s+/g, '');
  const unpadded = compact.replace(/=+$/, '');
  if (BASE32_RE.test(compact) && isBase32Secret(unpadded)) {
    return { type: 'totpSecret', value: unpadded.toUpperCase() };
  }
  // A bare 2fa.run token (a long alphanumeric string)
  if (/^[A-Z0-9]{24,64}$/i.test(compact)) {
    return { type: 'totpToken', value: compact };
  }
  return { type: 'unknown', value: t };
}

export function parseCredentialLine(rawLine, lineNumber) {
  const line = normalizeLine(rawLine);
  if (!line || line.startsWith('#')) return null;
  const tokens = tokenizeLine(line);
  if (tokens.length < 2) {
    throw new Error(`第 ${lineNumber} 行格式无法识别`);
  }
  const email = tokens[0].replace(/^mailto:/i, '');
  if (!EMAIL_RE.test(email)) {
    throw new Error(`第 ${lineNumber} 行邮箱格式不合法: ${email}`);
  }
  const password = tokens[1];
  if (!password) throw new Error(`第 ${lineNumber} 行缺少密码`);

  const account = {
    lineNumber,
    email,
    emailLower: email.toLowerCase(),
    password,
    totpUrl: '',
    totpSecret: '',
    phone: '',
    smsUrl: '',
    rawFields: tokens.length,
  };

  for (const token of tokens.slice(2)) {
    const kind = classifyToken(token);
    if (!kind) continue;
    if (kind.type === 'totpUrl') account.totpUrl = kind.value;
    else if (kind.type === 'totpSecretWithUrl') {
      account.totpUrl = kind.url;
      if (!account.totpSecret) account.totpSecret = kind.value;
    }
    else if (kind.type === 'totpSecret' && !account.totpSecret) account.totpSecret = kind.value;
    else if (kind.type === 'totpToken' && !account.totpUrl) account.totpUrl = `https://2fa.run/2fa/${kind.value}`;
    else if (kind.type === 'phone' && !account.phone) account.phone = kind.value;
    else if (kind.type === 'smsUrl' && !account.smsUrl) account.smsUrl = kind.value;
    else if (kind.type === 'url' && !account.totpUrl && /2fa|totp|otp/i.test(kind.value)) account.totpUrl = kind.value;
  }

  account.totpKind = account.totpUrl ? '2fa.run' : account.totpSecret ? 'secret' : 'none';
  return account;
}

export function parseCredentialsText(text) {
  const accounts = [];
  const errors = [];
  const seen = new Set();
  const lines = String(text || '').split(/\r?\n/);
  lines.forEach((raw, idx) => {
    try {
      const acc = parseCredentialLine(raw, idx + 1);
      if (!acc) return;
      if (seen.has(acc.emailLower)) {
        errors.push(`第 ${idx + 1} 行邮箱重复: ${acc.email}`);
        return;
      }
      seen.add(acc.emailLower);
      accounts.push(acc);
    } catch (e) {
      if (String(raw).trim() && !String(raw).trim().startsWith('#')) {
        errors.push(e.message);
      }
    }
  });
  return { accounts, errors };
}

export function loadCredentials(filePath) {
  const resolved = path.resolve(filePath);
  let text = '';
  try {
    text = fs.readFileSync(resolved, 'utf8');
  } catch (e) {
    return { filePath: resolved, accounts: [], errors: [`无法读取凭据文件: ${resolved} (${e.message})`], exists: false };
  }
  const parsed = parseCredentialsText(text);
  return { filePath: resolved, exists: true, ...parsed };
}

export function publicAccount(account) {
  return {
    email: account.email,
    lineNumber: account.lineNumber,
    hasPassword: Boolean(account.password),
    hasTotp: account.totpKind !== 'none',
    totpKind: account.totpKind,
    hasSms: Boolean(account.smsUrl),
    hasPhone: Boolean(account.phone),
    phoneMasked: account.phone ? account.phone.replace(/\d(?=\d{4})/g, '*') : '',
  };
}

export function accountsFileFor(cfg) {
  if (process.env.CODEX_AUTOLOGIN_ACCOUNTS) return path.resolve(process.env.CODEX_AUTOLOGIN_ACCOUNTS);
  if (cfg && cfg.accountsPath) {
    return path.resolve(String(cfg.accountsPath).replace(/^~(?=$|[\\/])/, ''));
  }
  return path.join(path.dirname(CONFIG_PATH), 'accounts.json');
}

function accountFromRecord(item, index) {
  if (!item || typeof item !== 'object') throw new Error(`第 ${index + 1} 个账号记录格式错误`);
  const email = String(item.email || '').trim();
  if (!EMAIL_RE.test(email)) throw new Error(`第 ${index + 1} 个账号邮箱格式不合法: ${email}`);
  const password = String(item.password || '');
  if (!password) throw new Error(`第 ${index + 1} 个账号缺少密码`);
  const acc = {
    lineNumber: index + 1,
    email,
    emailLower: email.toLowerCase(),
    password,
    totpUrl: String(item.totpUrl || '').trim(),
    totpSecret: String(item.totpSecret || '').trim().toUpperCase(),
    phone: String(item.phone || '').trim(),
    smsUrl: String(item.smsUrl || '').trim(),
  };
  acc.totpKind = acc.totpUrl ? '2fa.run' : acc.totpSecret ? 'secret' : 'none';
  return acc;
}

export function loadAccountsStore(cfg) {
  const file = accountsFileFor(cfg);
  if (fs.existsSync(file)) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      return { filePath: file, exists: true, source: 'accounts.json', accounts: [], errors: [`账号配置文件解析失败: ${file} (${e.message})`] };
    }
    const list = Array.isArray(data) ? data : Array.isArray(data && data.accounts) ? data.accounts : [];
    const accounts = [];
    const errors = [];
    const seen = new Set();
    list.forEach((item, idx) => {
      try {
        const acc = accountFromRecord(item, accounts.length);
        if (seen.has(acc.emailLower)) throw new Error(`账号邮箱重复: ${acc.email}`);
        seen.add(acc.emailLower);
        accounts.push(acc);
      } catch (e) {
        errors.push(e.message || `第 ${idx + 1} 个账号记录无效`);
      }
    });
    accounts.forEach((a, i) => {
      a.lineNumber = i + 1;
    });
    return { filePath: file, exists: true, source: 'accounts.json', accounts, errors };
  }
  const legacy = loadCredentials(cfg.credentialsPath);
  return { ...legacy, source: 'legacy', accountsFile: file };
}

export function saveAccountsStore(cfg, accounts) {
  const file = accountsFileFor(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = {
    version: 1,
    accounts: accounts.map((a) => ({
      email: a.email,
      password: a.password,
      totpUrl: a.totpUrl || '',
      totpSecret: a.totpSecret || '',
      phone: a.phone || '',
      smsUrl: a.smsUrl || '',
    })),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
  return file;
}

export function ensureAccountsStore(cfg) {
  const file = accountsFileFor(cfg);
  if (fs.existsSync(file)) return loadAccountsStore(cfg);
  const legacy = loadCredentials(cfg.credentialsPath);
  if (legacy.exists && legacy.accounts.length) {
    try {
      saveAccountsStore(cfg, legacy.accounts);
      const store = loadAccountsStore(cfg);
      return { ...store, migrated: true, migratedFrom: legacy.filePath };
    } catch (e) {
      return { ...legacy, source: 'legacy', accountsFile: file, errors: [...legacy.errors, `迁移账号配置失败: ${e.message}`] };
    }
  }
  try {
    saveAccountsStore(cfg, []);
  } catch (e) {
    return { filePath: file, exists: false, source: 'accounts.json', accounts: [], errors: [`创建账号配置文件失败: ${e.message}`] };
  }
  return loadAccountsStore(cfg);
}

export function validateAccountFields({ email, password, totp }) {
  const errors = [];
  const cleanEmail = String(email ?? '').trim();
  if (!cleanEmail) errors.push('请填写邮箱');
  else if (!EMAIL_RE.test(cleanEmail)) errors.push('邮箱格式不正确');
  const pass = password === undefined || password === null ? '' : String(password);
  const totpRaw = String(totp ?? '').trim();
  let totpKind = null;
  if (totpRaw) {
    const k = classifyToken(totpRaw);
    if (!k || !['totpUrl', 'totpSecretWithUrl', 'totpSecret', 'totpToken'].includes(k.type)) {
      errors.push('2FA 格式无法识别，请填写 2fa.run 链接或 Base32 密钥');
    } else {
      totpKind = k.type;
    }
  }
  return { ok: errors.length === 0, errors, email: cleanEmail, password: pass, totpRaw, totpKind };
}

function applyTotpInput(acc, totpRaw) {
  if (!totpRaw) return;
  const k = classifyToken(totpRaw);
  acc.totpUrl = '';
  acc.totpSecret = '';
  if (!k) return;
  if (k.type === 'totpUrl') acc.totpUrl = k.value;
  else if (k.type === 'totpSecretWithUrl') {
    acc.totpUrl = k.url;
    acc.totpSecret = k.value;
  } else if (k.type === 'totpSecret') acc.totpSecret = k.value;
  else if (k.type === 'totpToken') acc.totpUrl = `https://2fa.run/2fa/${k.value}`;
}

export function upsertAccount(cfg, { mode = 'add', email, originalEmail, password, totp }) {
  let store;
  try {
    store = ensureAccountsStore(cfg);
  } catch (e) {
    return { ok: false, error: `无法读取账号配置: ${e.message}` };
  }
  const accounts = store.accounts.slice();
  const v = validateAccountFields({ email, password, totp });
  const isUpdate = mode === 'update';
  if (!v.ok) return { ok: false, error: v.errors.join('；') };
  const idx = isUpdate ? accounts.findIndex((a) => a.emailLower === String(originalEmail ?? '').toLowerCase()) : -1;
  if (isUpdate && idx < 0) return { ok: false, status: 404, error: '找不到要编辑的账号' };
  if (!isUpdate && !v.password) return { ok: false, error: '请填写密码' };
  if (!isUpdate && !v.totpRaw) return { ok: false, error: '请填写 2FA（2fa.run 链接或 Base32 密钥）' };
  const base = idx >= 0 ? accounts[idx] : null;
  if (isUpdate && !v.totpRaw && base.totpKind === 'none') {
    return { ok: false, error: '请填写 2FA（2fa.run 链接或 Base32 密钥）' };
  }
  const duplicate = accounts.findIndex((a, i) => a.emailLower === v.email.toLowerCase() && i !== idx);
  if (duplicate >= 0) return { ok: false, status: 409, error: '该邮箱已存在于账号配置中' };
  const rec = {
    lineNumber: idx >= 0 ? idx + 1 : accounts.length + 1,
    email: v.email,
    emailLower: v.email.toLowerCase(),
    password: v.password || base?.password || '',
    totpUrl: base?.totpUrl || '',
    totpSecret: base?.totpSecret || '',
    phone: base?.phone || '',
    smsUrl: base?.smsUrl || '',
  };
  applyTotpInput(rec, v.totpRaw);
  rec.totpKind = rec.totpUrl ? '2fa.run' : rec.totpSecret ? 'secret' : 'none';
  if (idx >= 0) accounts[idx] = rec;
  else accounts.push(rec);
  accounts.forEach((a, i) => {
    a.lineNumber = i + 1;
  });
  try {
    saveAccountsStore(cfg, accounts);
  } catch (e) {
    return { ok: false, error: `保存账号配置失败: ${e.message}` };
  }
  return { ok: true, action: idx >= 0 ? 'updated' : 'added', email: rec.email, previousEmail: base?.email || '' };
}

export function removeAccount(cfg, email) {
  let store;
  try {
    store = ensureAccountsStore(cfg);
  } catch (e) {
    return { ok: false, error: `无法读取账号配置: ${e.message}` };
  }
  const target = String(email || '').trim().toLowerCase();
  const accounts = store.accounts.filter((a) => a.emailLower !== target);
  if (accounts.length === store.accounts.length) return { ok: false, status: 404, error: '账号不存在' };
  accounts.forEach((a, i) => {
    a.lineNumber = i + 1;
  });
  try {
    saveAccountsStore(cfg, accounts);
  } catch (e) {
    return { ok: false, error: `保存账号配置失败: ${e.message}` };
  }
  return { ok: true, email: String(email).trim() };
}
