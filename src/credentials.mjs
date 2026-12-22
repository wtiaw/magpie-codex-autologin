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
  let current = '';
  const pushCurrent = () => {
    const t = current.trim();
    if (t) tokens.push(t);
    current = '';
  };
  let i = 0;
  while (i < line.length) {
    const rest = line.slice(i);
    if (/^https?:\/\//i.test(rest)) {
      pushCurrent();
      let j = i;
      while (j < line.length && !/[\s|]/.test(line[j])) j += 1;
      tokens.push(line.slice(i, j));
      i = j;
      continue;
    }
    const dash = rest.match(/^-{2,}/);
    if (dash) {
      pushCurrent();
      i += dash[0].length;
      continue;
    }
    if (line[i] === '|') {
      pushCurrent();
      i += 1;
      continue;
    }
    current += line[i];
    i += 1;
  }
  pushCurrent();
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
    let decoded = '';
    try {
      decoded = decodeURIComponent(u.hostname + u.pathname);
    } catch {
      decoded = u.hostname + u.pathname;
    }
    if (/(^|[./_-])(email|mail|inbox|icapi|oaibx|emailcode|mailcode|verifycode)([./_-]|$)/i.test(decoded)) {
      return { type: 'emailCodeUrl', value: t };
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
    emailPassword: '',
    totpUrl: '',
    totpSecret: '',
    phone: '',
    smsUrl: '',
    emailCodeUrl: '',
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
    else if (kind.type === 'emailCodeUrl' && !account.emailCodeUrl) account.emailCodeUrl = kind.value;
    else if (kind.type === 'url') {
      if (!account.totpUrl && /2fa|totp|otp/i.test(kind.value)) account.totpUrl = kind.value;
      else if (!account.emailCodeUrl) account.emailCodeUrl = kind.value;
    }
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
    hasEmailPassword: Boolean(account.emailPassword),
    hasTotp: account.totpKind !== 'none',
    hasSms: Boolean(account.smsUrl),
    hasEmailCode: Boolean(account.emailCodeUrl),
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
    emailPassword: String(item.emailPassword || ''),
    totpUrl: String(item.totpUrl || '').trim(),
    totpSecret: String(item.totpSecret || '').trim().toUpperCase(),
    phone: String(item.phone || '').trim(),
    smsUrl: String(item.smsUrl || '').trim(),
    emailCodeUrl: String(item.emailCodeUrl || '').trim(),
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
      emailPassword: a.emailPassword || '',
      totpUrl: a.totpUrl || '',
      totpSecret: a.totpSecret || '',
      phone: a.phone || '',
      smsUrl: a.smsUrl || '',
      emailCodeUrl: a.emailCodeUrl || '',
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

export function validateAccountFields({ email, password, totp, emailPassword, emailCodeUrl }) {
  const errors = [];
  const cleanEmail = String(email ?? '').trim();
  if (!cleanEmail) errors.push('请填写邮箱');
  else if (!EMAIL_RE.test(cleanEmail)) errors.push('邮箱格式不正确');
  const pass = password === undefined || password === null ? '' : String(password);
  const mailPass = emailPassword === undefined || emailPassword === null ? '' : String(emailPassword);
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
  const codeUrl = String(emailCodeUrl ?? '').trim();
  if (codeUrl) {
    try {
      const u = new URL(codeUrl);
      if (!/^https?:$/.test(u.protocol)) throw new Error('protocol');
    } catch {
      errors.push('邮箱验证码链接格式不正确，需为 http(s) 链接');
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    email: cleanEmail,
    password: pass,
    emailPassword: mailPass,
    totpRaw,
    totpKind,
    emailCodeUrl: codeUrl,
  };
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

export function upsertAccount(cfg, { mode = 'add', email, originalEmail, password, totp, emailPassword, emailCodeUrl }) {
  let store;
  try {
    store = ensureAccountsStore(cfg);
  } catch (e) {
    return { ok: false, error: `无法读取账号配置: ${e.message}` };
  }
  const accounts = store.accounts.slice();
  const v = validateAccountFields({ email, password, totp, emailPassword, emailCodeUrl });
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
    emailPassword: v.emailPassword || base?.emailPassword || '',
    totpUrl: base?.totpUrl || '',
    totpSecret: base?.totpSecret || '',
    phone: base?.phone || '',
    smsUrl: base?.smsUrl || '',
    emailCodeUrl: v.emailCodeUrl || base?.emailCodeUrl || '',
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

export function exportAccountsPayload(accounts) {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    accounts: (accounts || []).map((a) => ({
      email: a.email,
      password: a.password,
      emailPassword: a.emailPassword || '',
      totpUrl: a.totpUrl || '',
      totpSecret: a.totpSecret || '',
      phone: a.phone || '',
      smsUrl: a.smsUrl || '',
      emailCodeUrl: a.emailCodeUrl || '',
    })),
  };
}

function normalizeImportedRecord(item, index) {
  if (!item || typeof item !== 'object') throw new Error(`第 ${index + 1} 个账号记录格式错误`);
  const email = String(item.email ?? '').trim();
  if (!EMAIL_RE.test(email)) throw new Error(`第 ${index + 1} 个账号邮箱格式不合法: ${email}`);
  const password = String(item.password ?? '');
  if (!password) throw new Error(`第 ${index + 1} 个账号缺少密码`);
  const emailPassword = String(item.emailPassword ?? '');
  let totpUrl = String(item.totpUrl ?? '').trim();
  let totpSecret = String(item.totpSecret ?? '').trim().toUpperCase();
  const rawTotp = String(item.totp ?? '').trim();
  if (rawTotp) {
    const k = classifyToken(rawTotp);
    if (!k || !['totpUrl', 'totpSecretWithUrl', 'totpSecret', 'totpToken'].includes(k.type)) {
      throw new Error(`第 ${index + 1} 个账号 2FA 格式无法识别`);
    }
    if (k.type === 'totpUrl') totpUrl = k.value;
    else if (k.type === 'totpSecretWithUrl') {
      totpUrl = k.url;
      totpSecret = k.value;
    } else if (k.type === 'totpSecret') totpSecret = k.value;
    else if (k.type === 'totpToken') totpUrl = `https://2fa.run/2fa/${k.value}`;
  } else if (totpSecret && !isBase32Secret(totpSecret)) {
    throw new Error(`第 ${index + 1} 个账号 2FA 密钥格式不合法`);
  }
  if (totpUrl) {
    try {
      const u = new URL(totpUrl);
      if (!/^https?:$/.test(u.protocol)) throw new Error('protocol');
    } catch {
      throw new Error(`第 ${index + 1} 个账号 2FA 链接格式不正确`);
    }
  }
  const phoneRaw = String(item.phone ?? '').trim();
  const phone = phoneRaw && (/^\+\d{5,15}$/.test(phoneRaw) || /^1\d{10}$/.test(phoneRaw))
    ? phoneRaw.startsWith('+')
      ? phoneRaw
      : '+' + phoneRaw
    : '';
  const readUrl = (value, label) => {
    const s = String(value ?? '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      if (!/^https?:$/.test(u.protocol)) throw new Error('protocol');
    } catch {
      throw new Error(`第 ${index + 1} 个账号${label}格式不正确`);
    }
    return s;
  };
  return {
    email,
    emailLower: email.toLowerCase(),
    password,
    emailPassword,
    totpUrl,
    totpSecret,
    totpKind: totpUrl ? '2fa.run' : totpSecret ? 'secret' : 'none',
    phone,
    smsUrl: readUrl(item.smsUrl, '短信接码链接'),
    emailCodeUrl: readUrl(item.emailCodeUrl, '邮箱验证码链接'),
  };
}

export function parseAccountsImport(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return { format: 'unknown', accounts: [], errors: ['导入内容为空'] };
  if (raw.startsWith('{') || raw.startsWith('[')) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return { format: 'json', accounts: [], errors: [`JSON 解析失败: ${e.message}`] };
    }
    const list = Array.isArray(data) ? data : data && Array.isArray(data.accounts) ? data.accounts : null;
    if (!list) return { format: 'json', accounts: [], errors: ['JSON 中没有 accounts 数组'] };
    const accounts = [];
    const errors = [];
    const seen = new Set();
    list.forEach((item, idx) => {
      try {
        const acc = normalizeImportedRecord(item, idx);
        if (seen.has(acc.emailLower)) throw new Error(`第 ${idx + 1} 个账号邮箱重复: ${acc.email}`);
        seen.add(acc.emailLower);
        accounts.push(acc);
      } catch (e) {
        errors.push(e.message);
      }
    });
    return { format: 'json', accounts, errors };
  }

  const legacy = parseCredentialsText(raw);
  const accounts = [];
  const errors = [...legacy.errors];
  for (const a of legacy.accounts) {
    accounts.push({
      email: a.email,
      emailLower: a.emailLower,
      password: a.password,
      emailPassword: '',
      totpUrl: a.totpUrl || '',
      totpSecret: a.totpSecret || '',
      totpKind: a.totpKind,
      phone: a.phone || '',
      smsUrl: a.smsUrl || '',
      emailCodeUrl: a.emailCodeUrl || '',
    });
  }
  return { format: 'legacy', accounts, errors };
}

export function importAccounts(cfg, { content } = {}) {
  let store;
  try {
    store = ensureAccountsStore(cfg);
  } catch (e) {
    return { ok: false, added: 0, updated: 0, total: 0, errors: [], error: `无法读取账号配置: ${e.message}` };
  }
  const parsed = parseAccountsImport(content);
  const errors = [...parsed.errors];
  if (!parsed.accounts.length) {
    return {
      ok: false,
      added: 0,
      updated: 0,
      total: store.accounts.length,
      errors,
      error: errors[0] || '没有可导入的有效账号',
    };
  }
  const accounts = store.accounts.slice();
  let added = 0;
  let updated = 0;
  for (const incoming of parsed.accounts) {
    const idx = accounts.findIndex((a) => a.emailLower === incoming.emailLower);
    const rec = { ...incoming, lineNumber: idx >= 0 ? idx + 1 : accounts.length + 1 };
    if (idx >= 0) {
      accounts[idx] = rec;
      updated += 1;
    } else {
      accounts.push(rec);
      added += 1;
    }
  }
  accounts.forEach((a, i) => {
    a.lineNumber = i + 1;
  });
  try {
    saveAccountsStore(cfg, accounts);
  } catch (e) {
    return {
      ok: false,
      added,
      updated,
      total: store.accounts.length,
      errors,
      error: `保存账号配置失败: ${e.message}`,
    };
  }
  return { ok: true, added, updated, total: accounts.length, errors, format: parsed.format };
}

export function renameAccountEmail(cfg, oldEmail, newEmail) {
  let store;
  try {
    store = ensureAccountsStore(cfg);
  } catch (e) {
    return { ok: false, error: `无法读取账号配置: ${e.message}` };
  }
  const cleanNew = String(newEmail || '').trim();
  if (!EMAIL_RE.test(cleanNew)) return { ok: false, error: '新邮箱格式不正确' };
  const oldLower = String(oldEmail || '').trim().toLowerCase();
  const newLower = cleanNew.toLowerCase();
  const accounts = store.accounts.slice();
  const idx = accounts.findIndex((a) => a.emailLower === oldLower);
  if (idx < 0) return { ok: false, error: '账号配置中找不到原账号' };
  if (oldLower === newLower) return { ok: false, error: '新邮箱不能与当前邮箱相同' };
  if (accounts.some((a) => a.emailLower === newLower)) {
    return { ok: false, error: '新邮箱已存在于账号配置中' };
  }
  const previousEmail = accounts[idx].email;
  accounts[idx] = {
    ...accounts[idx],
    email: cleanNew,
    emailLower: newLower,
    // 旧邮箱的取件凭据不再适用于新邮箱
    emailPassword: '',
    emailCodeUrl: '',
  };
  try {
    saveAccountsStore(cfg, accounts);
  } catch (e) {
    return { ok: false, error: `保存账号配置失败: ${e.message}` };
  }
  return { ok: true, oldEmail: previousEmail, email: cleanNew, account: accounts[idx] };
}
