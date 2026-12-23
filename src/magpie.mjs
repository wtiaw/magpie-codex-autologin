import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { magpiePaths } from './config.mjs';
import { publicAccount } from './credentials.mjs';

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value, suffix) {
  const body = JSON.stringify(value, null, 2) + '\n';
  const tmp = `${file}.${suffix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, body, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw new Error('替换 Magpie 登录文件失败');
  }
}

export function readLogins(cfg) {
  const p = magpiePaths(cfg);
  const data = readJson(p.logins, []);
  return Array.isArray(data) ? data : [];
}

export function readAlerts(cfg) {
  const p = magpiePaths(cfg);
  return readJson(p.alerts, {}) || {};
}

export function readProviders(cfg) {
  const p = magpiePaths(cfg);
  return readJson(p.providers, null);
}

export function readCodexConcurrency(cfg) {
  const data = readProviders(cfg);
  const available = data !== null && typeof data === 'object' && !Array.isArray(data);
  const codex = Array.isArray(data?.providers) ? data.providers.find((p) => p && p.id === 'codex') : null;
  const providerLimit = codex?.concurrency ?? codex?.maxConcurrency ?? codex?.maxConcurrent;
  const defaultLimit = Number.isFinite(providerLimit) && providerLimit > 0 ? Math.round(providerLimit) : null;
  const accounts = new Map();
  const accountsLower = new Map();
  const overrides = codex?.accountConcurrency;
  if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
    for (const [user, value] of Object.entries(overrides)) {
      if (!Number.isFinite(value)) continue;
      const entry = { limit: value > 0 ? Math.round(value) : null, own: true };
      accounts.set(user, entry);
      accountsLower.set(user.trim().toLowerCase(), entry);
    }
  }
  return { available, defaultLimit, accounts, accountsLower };
}

export async function getMagpieRuntime(cfg) {
  const p = magpiePaths(cfg);
  const gw = readJson(p.gateway, null);
  let url = gw && gw.addr ? `http://${gw.addr}` : 'http://127.0.0.1:3425';
  try {
    const res = await fetch(url + '/', { signal: AbortSignal.timeout(2000) });
    if (res.ok) {
      const info = await res.json();
      if (info && info.name === 'magpie') {
        return {
          running: true,
          url,
          version: info.version || gw?.version || '',
          pid: info.pid || gw?.pid || 0,
          role: info.serves || gw?.role || '',
        };
      }
    }
  } catch {
    // ignore
  }
  return { running: false, url, version: gw?.version || '', pid: gw?.pid || 0, role: gw?.role || '' };
}

export function runMagpie(cfg, args, { timeoutMs = 60000, input } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(cfg.magpieExe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e.message || e), timedOut: false, spawnError: true });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + String(e.message || e), timedOut, spawnError: true });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    if (input != null) {
      try {
        child.stdin.write(input);
        child.stdin.end();
      } catch {
        // ignore
      }
    } else {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
    }
  });
}

export function parseRefreshOutput(output) {
  const renewed = new Set();
  const failed = new Map();
  const ok = new Set();
  let summary = '';
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^([✓✔✗✘·•])\s+codex\s+(\S+@\S+)\s*(.*)$/);
    if (m) {
      const symbol = m[1];
      const email = normalizeMagpieUser(m[2]);
      const rest = m[3].trim();
      if (symbol === '✗' || symbol === '✘') failed.set(email, rest || '登录已失效');
      else if (symbol === '✓' || symbol === '✔') renewed.add(email);
      else ok.add(email);
    } else if (/^magpie:/i.test(line)) {
      summary = line;
    }
  }
  for (const email of new Set([...renewed, ...ok])) failed.delete(email);
  return { renewed, failed, ok, summary };
}

export async function refreshAccounts(cfg) {
  const res = await runMagpie(cfg, ['accounts', 'refresh'], { timeoutMs: 120000 });
  const output = (res.stdout + '\n' + res.stderr).trim();
  const parsed = parseRefreshOutput(output);
  return { ...res, output, ...parsed };
}

export async function getAccountsJson(cfg) {
  const res = await runMagpie(cfg, ['accounts', 'codex', '--json'], { timeoutMs: 30000 });
  const text = (res.stdout || '').trim();
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start >= 0 && end > start) {
    try {
      const arr = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(arr)) return arr;
    } catch {
      // ignore
    }
  }
  return [];
}

export function parseAccountConcurrencyOutput(output) {
  const entries = new Map();
  const entryPattern = /^(.*?)\s+·\s+(?:at most (\d+) at once|no limit at once)(?:\s+\((its own)\))?$/i;
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const match = rawLine.trim().match(entryPattern);
    if (!match) continue;
    const [, rawUser, count, own] = match;
    const user = rawUser.trim();
    entries.set(user, { user, limit: count === undefined ? null : Number(count), own: Boolean(own) });
  }
  return entries;
}

export async function getCodexConcurrencyFromCli(cfg) {
  const res = await runMagpie(cfg, ['provider', 'account-concurrency', 'codex'], { timeoutMs: 20000 });
  return { ...res, entries: parseAccountConcurrencyOutput(res.stdout) };
}

export function normalizeConcurrencyInput(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  if (value == null || value === '' || value === 'off' || value === 'unlimited' || value === 0 || value === '0') {
    return { ok: true, mode: 'off', limit: null, cliArg: 'off' };
  }
  if (value === 'default') return { ok: true, mode: 'default', limit: null, cliArg: 'default' };
  const limit = typeof value === 'string' ? Number(value) : value;
  if (Number.isInteger(limit) && limit >= 1 && limit <= 100) {
    return { ok: true, mode: 'limit', limit, cliArg: String(limit) };
  }
  return { ok: false, error: '并发上限须为 1~100 的整数，或设为不限' };
}

export async function setAccountConcurrency(cfg, magpieUser, limit) {
  const user = typeof magpieUser === 'string' ? magpieUser.trim() : '';
  const parsed = normalizeConcurrencyInput(limit);
  if (!user || !parsed.ok) {
    return {
      ok: false,
      code: null,
      output: '',
      error: user ? parsed.error : '缺少 Magpie 账号标识',
      limit: parsed.limit ?? null,
      mode: parsed.mode ?? null,
    };
  }
  const args = ['provider', 'account-concurrency', 'codex', user, parsed.cliArg];
  const res = await runMagpie(cfg, args, { timeoutMs: 20000 });
  const output = (res.stdout + '\n' + res.stderr).trim();
  const ok = res.code === 0 && !res.timedOut;
  let error = '';
  if (res.timedOut) error = '设置并发上限超时';
  else if (!ok) error = res.stderr.trim() || output || '设置并发上限失败';
  return { ok, code: res.code, output, error, limit: parsed.limit, mode: parsed.mode };
}

export function summarizeConcurrency(accounts, defaultLimit = null) {
  const inMagpie = accounts.filter((account) => account && account.inMagpie);
  const limits = inMagpie
    .map((account) => account.concurrencyLimit)
    .filter((limit) => typeof limit === 'number' && limit > 0);
  const total = inMagpie.length;
  const limitedCount = limits.length;
  const unlimitedCount = total - limitedCount;
  const distinctLimits = [...new Set(limits)].sort((a, b) => a - b);
  let uniformLimit = null;
  if (limitedCount) uniformLimit = unlimitedCount === 0 && distinctLimits.length === 1 ? distinctLimits[0] : 'mixed';
  return { total, limitedCount, unlimitedCount, distinctLimits, uniformLimit, defaultLimit: defaultLimit ?? null };
}

export function getLoginAccountId(entry) {
  const tokens = entry?.auth?.tokens || {};
  const explicit = String(tokens.account_id || '').trim();
  if (explicit) return explicit;
  for (const key of ['access_token', 'id_token']) {
    const payload = decodeJwtPayload(tokens[key]);
    const accountId = payload?.['https://api.openai.com/auth']?.chatgpt_account_id;
    if (accountId) return String(accountId).trim();
  }
  return '';
}

export function findActiveCodexLogin(cfg, email) {
  const target = normalizeMagpieUser(email);
  if (!target) return { entry: null, accountId: '', activeUser: '', error: '缺少登录邮箱' };
  const matches = readLogins(cfg).filter(
    (entry) =>
      entry &&
      entry.agent === 'codex' &&
      !entry.lapsed &&
      !entry.refused &&
      normalizeMagpieUser(entry.user) === target,
  );
  matches.sort((a, b) => {
    const aTime = Date.parse(String(a.auth?.last_refresh || a.seen || '')) || 0;
    const bTime = Date.parse(String(b.auth?.last_refresh || b.seen || '')) || 0;
    return bTime - aTime;
  });
  const entry = matches[0] || null;
  const accountId = getLoginAccountId(entry);
  if (!entry) return { entry: null, accountId: '', activeUser: '', error: 'Magpie 未找到新登录的有效记录' };
  if (!accountId) return { entry, accountId: '', activeUser: normalizeMagpieUser(entry.user), error: '新登录记录缺少 account_id' };
  return { entry, accountId, activeUser: normalizeMagpieUser(entry.user), error: '' };
}

export function cleanupDuplicateLogins(cfg, { accountId, activeUser = '' } = {}) {
  const file = magpiePaths(cfg).logins;
  const targetAccountId = String(accountId || '').trim();
  if (!targetAccountId) return { removed: 0, skipped: true, reason: '缺少 account_id' };
  let snapshotText = '';
  let data = null;
  try {
    snapshotText = fs.readFileSync(file, 'utf8');
    data = JSON.parse(snapshotText);
  } catch (e) {
    return { removed: 0, skipped: true, reason: `无法读取 Magpie 登录文件: ${e.message || e}` };
  }
  if (!Array.isArray(data)) return { removed: 0, skipped: true, reason: 'Magpie 登录文件格式不是数组' };

  const activeTarget = normalizeMagpieUser(activeUser);
  const active = data.some(
    (entry) =>
      entry &&
      entry.agent === 'codex' &&
      !entry.lapsed &&
      !entry.refused &&
      getLoginAccountId(entry) === targetAccountId &&
      (!activeTarget || normalizeMagpieUser(entry.user) === activeTarget),
  );
  if (!active) return { removed: 0, skipped: true, reason: '未确认同 account_id 的有效登录记录' };

  const stale = new Set(
    data.filter(
      (entry) =>
        entry &&
        entry.agent === 'codex' &&
        (entry.lapsed || entry.refused) &&
        getLoginAccountId(entry) === targetAccountId,
    ),
  );
  if (!stale.size) return { removed: 0, accountId: targetAccountId, removedUsers: [] };

  try {
    if (fs.readFileSync(file, 'utf8') !== snapshotText) {
      return { removed: 0, skipped: true, reason: 'Magpie 登录文件在清理前已变化，请稍后重试' };
    }
    writeJson(file, data.filter((entry) => !stale.has(entry)), 'dedupe');
    const removedUsers = [...new Set([...stale].map((entry) => normalizeMagpieUser(entry.user)).filter(Boolean))];
    return { removed: stale.size, accountId: targetAccountId, removedUsers };
  } catch (e) {
    return { removed: 0, error: String(e.message || e), accountId: targetAccountId, removedUsers: [] };
  }
}

export function decodeJwtPayload(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

// Magpie 新版本会把 codex 账号的 user 写成 "<email> · <accountId 前缀>"，
// 匹配账号配置与登录记录时统一取邮箱部分再比较。
export function normalizeMagpieUser(user) {
  return String(user || '')
    .trim()
    .split(/\s+/)[0]
    .toLowerCase();
}

export function subscriptionInfoFromLogin(entry) {
  const tokens = (entry && entry.auth && entry.auth.tokens) || {};
  for (const key of ['id_token', 'access_token']) {
    const payload = decodeJwtPayload(tokens[key]);
    const auth = payload && payload['https://api.openai.com/auth'];
    if (auth && auth.chatgpt_subscription_active_until) {
      return {
        until: String(auth.chatgpt_subscription_active_until),
        start: String(auth.chatgpt_subscription_active_start || ''),
        planType: String(auth.chatgpt_plan_type || ''),
        lastChecked: String(auth.chatgpt_subscription_last_checked || ''),
      };
    }
  }
  return null;
}

export function buildStatuses({
  credentials,
  logins,
  alerts,
  refreshFailed = new Map(),
  cliAccounts = [],
  concurrency = null,
}) {
  const loginMap = new Map();
  for (const e of logins) {
    if (e && e.agent === 'codex' && e.user) {
      const key = normalizeMagpieUser(e.user);
      if (!key) continue;
      const prev = loginMap.get(key);
      // 同一邮箱若同时存在多条记录（例如旧的无后缀记录与新版 \"邮箱 · accountId\" 记录），
      // 优先保留未失效的那一条。
      const prevInvalid = Boolean(prev && (prev.lapsed || prev.refused));
      const nextInvalid = Boolean(e.lapsed || e.refused);
      if (!prev || (prevInvalid && !nextInvalid)) loginMap.set(key, e);
    }
  }
  const cliMap = new Map();
  for (const a of cliAccounts) {
    const key = normalizeMagpieUser(a && a.user);
    if (key) cliMap.set(key, a);
  }
  const cliConcurrencyLower = new Map();
  for (const [user, entry] of concurrency?.cliEntries ?? []) {
    cliConcurrencyLower.set(user.trim().toLowerCase(), entry);
  }
  const failedMap = new Map();
  for (const [key, value] of refreshFailed || []) {
    const norm = normalizeMagpieUser(key);
    if (norm) failedMap.set(norm, value);
  }
  const accounts = credentials.accounts.map((acc) => {
    const emailLower = acc.emailLower;
    const entry = loginMap.get(emailLower);
    const cli = cliMap.get(emailLower);
    const subscription = entry ? subscriptionInfoFromLogin(entry) : null;
    const magpieUser = entry ? String(entry.user || '').trim() : '';
    let concurrencyLimit = null;
    let concurrencyOwn = false;
    if (entry && concurrency) {
      const userLower = magpieUser.toLowerCase();
      const override = concurrency.accounts?.get(magpieUser) ?? concurrency.accountsLower?.get(userLower);
      if (override) {
        concurrencyLimit = override.limit;
        concurrencyOwn = override.own;
      } else {
        const cliEntry = concurrency.cliEntries?.get(magpieUser) ?? cliConcurrencyLower.get(userLower);
        if (concurrency.available) {
          concurrencyLimit = concurrency.defaultLimit ?? (cliEntry && !cliEntry.own && cliEntry.limit > 0 ? cliEntry.limit : null);
        } else if (cliEntry) {
          concurrencyLimit = cliEntry.limit;
          concurrencyOwn = cliEntry.own;
        }
      }
    }
    let status = 'ok';
    let message = '';
    if (!entry) {
      status = 'not_added';
      message = 'magpie 中尚未添加该账号';
    } else if (entry.lapsed) {
      status = 'expired';
      message = String(entry.lapsed);
    } else if (entry.refused) {
      status = 'expired';
      message = '登录已被拒绝: ' + String(entry.refused);
    } else if (failedMap.has(emailLower)) {
      status = 'expired';
      message = failedMap.get(emailLower) || '登录已失效';
    }
    return {
      ...publicAccount(acc),
      status,
      message,
      plan: cli?.plan || entry?.plan || '',
      windows: Array.isArray(cli?.windows) ? cli.windows : [],
      on: entry?.on !== false,
      seen: entry?.seen || '',
      lastRefresh: entry?.auth?.last_refresh || '',
      inMagpie: Boolean(entry),
      magpieUser,
      concurrencyLimit,
      concurrencyOwn,
      subscriptionUntil: subscription ? subscription.until : '',
      subscriptionStart: subscription ? subscription.start : '',
      subscriptionPlanType: subscription ? subscription.planType : '',
    };
  });

  const credEmails = new Set(credentials.accounts.map((a) => a.emailLower));
  const extraCodexAccounts = logins
    .filter((e) => e && e.agent === 'codex' && e.user && !credEmails.has(normalizeMagpieUser(e.user)))
    .map((e) => ({
      email: normalizeMagpieUser(e.user) || String(e.user),
      rawUser: String(e.user),
      plan: e.plan || '',
      lapsed: Boolean(e.lapsed),
    }));

  return { accounts, extraCodexAccounts };
}

export function startAddCodex(cfg, { onOutput = () => {}, env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cfg.magpieExe, ['accounts', 'add', 'codex'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: env ? { ...process.env, ...env } : process.env,
      });
    } catch (e) {
      reject(new Error('无法启动 magpie: ' + e.message));
      return;
    }

    let output = '';
    let url = '';
    let resolved = false;
    let exited = false;
    let finalResult = null;
    const exitWaiters = [];
    let outPending = '';
    let errPending = '';

    const emitLines = (chunk, isErr) => {
      let pending = isErr ? errPending : outPending;
      pending += chunk;
      const parts = pending.split(/\r?\n/);
      pending = parts.pop() || '';
      if (isErr) errPending = pending;
      else outPending = pending;
      for (const line of parts) {
        const t = line.trim();
        if (t) onOutput(t, isErr ? 'stderr' : 'stdout');
      }
    };

    const timer = setTimeout(() => {
      if (!resolved) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        reject(new Error('等待 magpie 登录链接超时: ' + output.slice(0, 300)));
      }
    }, 25000);

    const session = {
      get url() {
        return url;
      },
      get exited() {
        return exited;
      },
      get output() {
        return output;
      },
      submitCallback(callbackUrl) {
        if (exited) return false;
        try {
          child.stdin.write(String(callbackUrl).trim() + '\n');
          return true;
        } catch {
          return false;
        }
      },
      waitDone(timeoutMs = 60000) {
        if (finalResult) return Promise.resolve(finalResult);
        return new Promise((resolveDone) => {
          let done = false;
          const t = setTimeout(() => {
            if (done) return;
            done = true;
            resolveDone({ ok: false, timeout: true, code: null, output, addedEmail: '' });
          }, timeoutMs);
          exitWaiters.push((r) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            resolveDone(r);
          });
        });
      },
      kill() {
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        try {
          child.kill();
        } catch {
          // ignore
        }
      },
    };

    const finish = (code, signal) => {
      exited = true;
      if (outPending.trim()) onOutput(outPending.trim(), 'stdout');
      if (errPending.trim()) onOutput(errPending.trim(), 'stderr');
      const addedMatch =
        output.match(/(?:✓|✔)\s*added\s+(\S+@\S+)/i) ||
        output.match(/(?:✓|✔)\s*codex\s+is signed in as\s+(\S+@\S+)/i) ||
        output.match(/\b(?:added|signed in as)\s+(\S+@\S+)/i);
      const ok = code === 0 && (Boolean(addedMatch) || /(?:^|\n)\s*[✓✔]/m.test(output));
      finalResult = {
        ok,
        code,
        signal,
        output,
        addedEmail: addedMatch ? addedMatch[1].replace(/[.,;:]+$/, '') : '',
      };
      for (const w of exitWaiters) w(finalResult);
    };

    child.stdout.on('data', (d) => {
      const s = d.toString();
      output += s;
      emitLines(s, false);
      if (!url) {
        const m = output.match(/https:\/\/auth\.openai\.com\/oauth\/authorize\?\S+/);
        if (m) {
          url = m[0];
          if (!resolved) {
            resolved = true;
            clearTimeout(timer);
            resolve(session);
          }
        }
      }
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      output += s;
      emitLines(s, true);
    });
    child.on('error', (err) => {
      if (!resolved) {
        clearTimeout(timer);
        reject(new Error('magpie 启动失败: ' + err.message));
      } else {
        finalResult = finalResult || { ok: false, code: -1, output: output + String(err.message), addedEmail: '' };
        for (const w of exitWaiters) w(finalResult);
      }
    });
    child.on('close', (code, signal) => {
      finish(code, signal);
      if (!resolved) {
        clearTimeout(timer);
        reject(new Error('magpie accounts add codex 未输出登录链接: ' + output.slice(0, 400)));
      }
    });
  });
}
