import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PROJECT_ROOT, loadConfig, saveConfig } from './src/config.mjs';
import {
  loadAutoReloginState,
  markAutoReloginSkipped,
  clearAutoReloginSkipped,
  selectAutoReloginTargets,
  normalizeAutoCheckIntervalMin,
} from './src/auto-relogin.mjs';
import {
  loadAccountsStore,
  ensureAccountsStore,
  upsertAccount,
  removeAccount,
  renameAccountEmail,
  exportAccountsPayload,
  importAccounts,
} from './src/credentials.mjs';
import {
  getMagpieRuntime,
  readLogins,
  readAlerts,
  readCodexConcurrency,
  refreshAccounts,
  getAccountsJson,
  getCodexConcurrencyFromCli,
  normalizeConcurrencyInput,
  setAccountConcurrency,
  summarizeConcurrency,
  buildStatuses,
} from './src/magpie.mjs';
import { LoginRunner, isAccountBannedMessage } from './src/login.mjs';
import { beginChangeEmail, verifyChangeEmail, updateMagpieLoginEmail } from './src/rebind.mjs';
import {
  publicMailboxes,
  importMailboxes,
  removeMailbox,
  findMailbox,
  upsertMailbox,
  mergeMailboxCredentials,
  mailboxProvider,
  markMailboxBound,
  findBoundHistory,
} from './src/mailboxes.mjs';
import { hasOutlookOAuth, getOutlookFingerprint, pollOutlookCode } from './src/outlook.mjs';
import { getImapFingerprint, pollImapCode } from './src/imap.mjs';
import {
  UPDATE_EXIT_CODE,
  getAppVersion,
  checkForUpdates,
  getSelfUpdateContext,
  isTrustedDownloadUrl,
  updatesDirFor,
  checkTargetDirWritable,
  downloadUpdateFile,
  verifyDownloadedExe,
  launchSelfUpdater,
} from './src/update.mjs';

const cliArgs = process.argv.slice(2);
const noOpen = cliArgs.includes('--no-open') || process.env.NO_OPEN === '1';
const portArgIdx = cliArgs.indexOf('--port');
let cfg = loadConfig(portArgIdx >= 0 ? { port: Number(cliArgs[portArgIdx + 1]) || 18321 } : {});

const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const MAX_LOGS = 400;

const state = {
  logs: [],
  job: {
    running: false,
    emails: [],
    currentEmail: '',
    step: '',
    message: '',
    startedAt: 0,
    finishedAt: 0,
    ok: null,
    results: [],
    source: 'manual',
  },
  refreshFailed: new Map(),
  refreshInfo: { at: 0, failed: [], summary: '' },
  cliAccounts: [],
  cliConcurrency: new Map(),
  concurrencyBusy: false,
  runtime: null,
  runtimeAt: 0,
  refreshPromise: null,
  starting: false,
  runner: null,
  accountBans: new Map(),
  rebinds: new Map(),
  mailVerifyBusy: false,
  rebindBusy: false,
  rebindProgress: null,
  updateChecking: false,
  update: {
    phase: 'idle', // 'idle' | 'downloading' | 'verifying' | 'installing' | 'error'
    latestVersion: '',
    releaseName: '',
    releaseUrl: '',
    downloadUrl: '',
    sha256: '',
    hasUpdate: false,
    bytesDownloaded: 0,
    totalBytes: 0,
    percent: 0,
    speedBps: 0,
    message: '',
    error: '',
  },
  actualPort: cfg.port,
  autoCheck: { running: false, lastCheckAt: 0, lastResult: '', nextCheckAt: 0 },
};

let autoCheckTimer = null;
let updateAbortController = null;
let updateRunId = 0;
let activeHttpServer = null;

function isUpdateActive() {
  return ['downloading', 'verifying', 'installing'].includes(state.update.phase);
}

function addLog(text, level = 'info') {
  const line = { time: Date.now(), level, text: String(text) };
  state.logs.push(line);
  if (state.logs.length > MAX_LOGS) state.logs.splice(0, state.logs.length - MAX_LOGS);
  if (!isServerMode) {
    const tag = level === 'error' ? 'ERR' : level === 'warn' ? 'WRN' : level === 'success' ? 'OK ' : '   ';
    console.log(`[${new Date(line.time).toLocaleTimeString()}] ${tag} ${line.text}`);
  }
}

function setRebindProgress(patch) {
  state.rebindProgress = { ...(state.rebindProgress || {}), ...patch, updatedAt: Date.now() };
}

function resetRebindProgress({ email = '', newEmail = '', phase = 'begin' } = {}) {
  state.rebindProgress = {
    active: true,
    phase,
    step: 'verify-mailbox',
    email,
    newEmail,
    message: '正在验证新邮箱能否正常收信…',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    ok: null,
    error: '',
  };
}

function failRebindProgress(step, error) {
  setRebindProgress({
    active: false,
    phase: 'error',
    step,
    ok: false,
    error: String(error || '换绑失败'),
    message: String(error || '换绑失败'),
    finishedAt: Date.now(),
  });
}

let isServerMode = true;
let cliConcurrencyRefreshId = 0;

async function updateRuntime() {
  state.runtime = await getMagpieRuntime(cfg);
  state.runtimeAt = Date.now();
  return state.runtime;
}

async function refreshCliConcurrency() {
  const refreshId = ++cliConcurrencyRefreshId;
  const res = await getCodexConcurrencyFromCli(cfg).catch(() => null);
  if (res?.code === 0 && refreshId === cliConcurrencyRefreshId) state.cliConcurrency = res.entries;
}

async function refreshStatus() {
  if (state.refreshPromise) return state.refreshPromise;
  if (state.job.running) return null;
  state.refreshPromise = (async () => {
    await updateRuntime();
    addLog('正在运行 magpie accounts refresh 检测各账号登录状态…', 'info');
    const res = await refreshAccounts(cfg);
    const failed = new Map(res.failed);
    state.refreshFailed = failed;
    state.refreshInfo = {
      at: Date.now(),
      failed: [...failed.keys()],
      summary: res.summary || (failed.size ? `${failed.size} 个账号需要重新登录` : '所有账号登录状态正常'),
    };
    state.cliAccounts = await getAccountsJson(cfg);
    await refreshCliConcurrency();
    if (res.spawnError) {
      addLog(`无法调用 magpie CLI: ${(res.stderr || '').slice(0, 200)}`, 'error');
    } else if (failed.size) {
      addLog(`检测完成: ${failed.size} 个账号登录已失效 → ${[...failed.keys()].join(', ')}`, 'warn');
    } else {
      addLog('检测完成: 所有 Codex 账号登录状态正常', 'success');
    }
    return res;
  })();
  try {
    return await state.refreshPromise;
  } catch (e) {
    addLog('检测登录状态失败: ' + (e.message || e), 'error');
    return null;
  } finally {
    state.refreshPromise = null;
  }
}

function accountKey(account) {
  return String(account?.emailLower || account?.email || '').trim().toLowerCase();
}

function applyAccountBans(accounts) {
  for (const acc of accounts || []) {
    const ban = state.accountBans.get(accountKey(acc));
    if (ban) {
      acc.status = 'banned';
      acc.message = ban;
    }
  }
  return accounts;
}

function collectState() {
  const credentials = loadAccountsStore(cfg);
  const skippedMap = loadAutoReloginState(cfg).skipped;
  const logins = readLogins(cfg);
  const alerts = readAlerts(cfg);
  const concurrency = { ...readCodexConcurrency(cfg), cliEntries: state.cliConcurrency };
  const { accounts, extraCodexAccounts } = buildStatuses({
    credentials,
    logins,
    alerts,
    refreshFailed: state.refreshFailed,
    cliAccounts: state.cliAccounts,
    concurrency,
  });
  applyAccountBans(accounts);
  for (const account of accounts) {
    const skip = skippedMap[accountKey(account)];
    account.autoReloginSkipped = Boolean(skip);
    account.autoReloginSkipReason = skip ? String(skip.reason || '') : '';
    account.autoReloginSkipAt = skip ? Number(skip.failedAt || 0) : 0;
  }
  const skippedCount = accounts.filter((account) => account.autoReloginSkipped).length;
  return {
    now: Date.now(),
    version: getAppVersion(),
    credentials: {
      filePath: credentials.filePath,
      exists: credentials.exists,
      errors: credentials.errors,
      total: credentials.accounts.length,
    },
    accounts,
    concurrency: { ...summarizeConcurrency(accounts, concurrency.defaultLimit), busy: state.concurrencyBusy },
    mailboxes: publicMailboxes(cfg),
    extraCodexAccounts,
    magpie: state.runtime || { running: false, url: '', version: '' },
    rebindBusy: state.rebindBusy,
    mailVerifyBusy: state.mailVerifyBusy,
    rebindProgress: state.rebindProgress,
    job: {
      ...state.job,
      source: state.job.source || 'manual',
      starting: state.starting,
      results: [...state.job.results],
      awaitingEmailCode: state.runner && state.runner.awaitingEmailCode
        ? {
            email: state.runner.awaitingEmailCode.email || state.job.currentEmail || '',
            requestedAt: state.runner.awaitingEmailCode.requestedAt || 0,
            reason: state.runner.awaitingEmailCode.reason || '',
          }
        : null,
    },
    logs: state.logs.slice(-250),
    lastRefresh: state.refreshInfo,
    settings: {
      showBrowser: cfg.showBrowser,
      autoCheckEnabled: Boolean(cfg.autoCheckEnabled),
      autoCheckIntervalMin: cfg.autoCheckIntervalMin,
      credentialsPath: cfg.credentialsPath,
      magpieExe: cfg.magpieExe,
      proxy: cfg.proxy,
      port: state.actualPort,
    },
    autoCheck: {
      enabled: Boolean(cfg.autoCheckEnabled),
      intervalMin: cfg.autoCheckIntervalMin,
      running: state.autoCheck.running,
      lastCheckAt: state.autoCheck.lastCheckAt,
      lastResult: state.autoCheck.lastResult,
      nextCheckAt: cfg.autoCheckEnabled ? state.autoCheck.nextCheckAt : 0,
      skippedCount,
    },
    update: {
      ...state.update,
      canSelfUpdate: getSelfUpdateContext().canSelfUpdate,
      checking: state.updateChecking,
    },
  };
}

async function runLoginJob(emails, { source = 'manual' } = {}) {
  const creds = loadAccountsStore(cfg);
  const targets = [];
  for (const email of emails) {
    const acc = creds.accounts.find((a) => a.emailLower === String(email).toLowerCase());
    if (acc) targets.push(acc);
    else addLog(`账号配置中找不到账号 ${email}，跳过`, 'warn');
  }
  if (!targets.length) {
    addLog('没有可登录的目标账号', 'warn');
    return [];
  }
  if (state.job.running) {
    addLog('已有登录任务正在进行中，忽略新的请求', 'warn');
    return [];
  }

  state.job = {
    running: true,
    emails: targets.map((a) => a.email),
    currentEmail: '',
    step: 'starting',
    message: '任务启动…',
    startedAt: Date.now(),
    finishedAt: 0,
    ok: null,
    results: [],
    source: source === 'auto' ? 'auto' : 'manual',
  };

  const runner = new LoginRunner(cfg, {
    log: (text, level) => addLog(text, level),
    onStep: (step, message) => {
      state.job.step = step;
      state.job.message = message;
    },
    showBrowser: cfg.showBrowser,
  });
  state.runner = runner;
  addLog('======== 开始自动登录任务 ========', 'info');

  try {
    for (const acc of targets) {
      if (runner.cancelRequested) break;
      state.job.currentEmail = acc.email;
      state.job.step = 'preparing';
      state.job.message = `准备登录 ${acc.email}…`;
      addLog(`-------- 开始处理 ${acc.email} --------`, 'info');
      const result = await runner.loginAccountWithRetry(acc);
      state.job.results.push(result);
      if (result.ok) {
        clearAutoReloginSkipped(cfg, acc.email);
        for (const user of result.removedUsers || []) clearAutoReloginSkipped(cfg, user);
        state.refreshFailed.delete(acc.emailLower);
        for (const user of result.removedUsers || []) state.refreshFailed.delete(String(user).toLowerCase());
        state.accountBans.delete(acc.emailLower);
      } else {
        if (isAccountBannedMessage(result.message)) {
          state.accountBans.set(acc.emailLower, result.message);
        }
        if (source === 'auto' && !runner.cancelRequested) {
          markAutoReloginSkipped(cfg, acc.email, result.message || '自动重登失败');
          addLog(
            `[${acc.email}] 定时自动重登失败，已标记下次不再自动尝试（直到手动点击重新登录）: ${result.message || ''}`,
            'warn',
          );
        }
      }
      if (runner.cancelRequested) break;
    }
    const cancelled = runner.cancelRequested;
    const allOk = !cancelled && state.job.results.length === targets.length && state.job.results.every((r) => r.ok);
    state.job.ok = allOk;
    state.job.step = 'finished';
    state.job.message = cancelled
      ? '任务已取消'
      : allOk
        ? `全部 ${targets.length} 个账号登录成功`
        : '部分账号登录失败，请查看日志';
    addLog(`======== 任务结束: ${state.job.message} ========`, allOk ? 'success' : 'warn');
  } catch (e) {
    state.job.ok = false;
    state.job.step = 'finished';
    state.job.message = '任务异常: ' + (e.message || e);
    addLog('任务异常: ' + (e.message || e), 'error');
  } finally {
    state.job.running = false;
    state.job.finishedAt = Date.now();
    state.runner = null;
    await runner.close().catch(() => {});
    // Keep local view fresh immediately.
    state.cliAccounts = await getAccountsJson(cfg).catch(() => state.cliAccounts);
  }
  return state.job.results;
}

function stopAutoCheckTimer() {
  if (autoCheckTimer) clearTimeout(autoCheckTimer);
  autoCheckTimer = null;
  state.autoCheck.nextCheckAt = 0;
}

function scheduleAutoCheck() {
  stopAutoCheckTimer();
  if (!cfg.autoCheckEnabled || state.autoCheck.running) return;
  const delayMs = cfg.autoCheckIntervalMin * 60 * 1000;
  state.autoCheck.nextCheckAt = Date.now() + delayMs;
  autoCheckTimer = setTimeout(() => {
    runScheduledAutoCheck({ trigger: 'timer' }).catch((e) => addLog('定时检测异常: ' + (e.message || e), 'error'));
  }, delayMs);
}

function autoCheckBusy() {
  return (
    state.autoCheck.running ||
    state.job.running ||
    state.starting ||
    state.rebindBusy ||
    state.mailVerifyBusy ||
    state.concurrencyBusy ||
    state.refreshPromise ||
    isUpdateActive()
  );
}

async function runScheduledAutoCheck({ trigger = 'timer' } = {}) {
  if (trigger === 'timer' && !cfg.autoCheckEnabled) return { started: false, reason: 'disabled' };
  if (autoCheckBusy()) {
    if (trigger === 'timer') {
      addLog('定时检测跳过：当前有其他任务正在进行中', 'info');
      state.autoCheck.lastCheckAt = Date.now();
      state.autoCheck.lastResult = '跳过：当前有其他任务进行中';
      scheduleAutoCheck();
    }
    return { started: false, busy: true, error: '当前已有任务在进行中，请稍后再试' };
  }
  state.autoCheck.running = true;
  state.autoCheck.nextCheckAt = 0;
  try {
    const runtime = await updateRuntime().catch(() => state.runtime);
    if (!runtime || !runtime.running) {
      addLog('定时检测：未检测到运行中的 magpie，跳过本次自动重登', 'warn');
      state.autoCheck.lastCheckAt = Date.now();
      state.autoCheck.lastResult = '未检测到运行中的 magpie';
      return { ok: false, reason: 'magpie_offline' };
    }
    const refreshRes = await refreshStatus();
    if (!refreshRes || refreshRes.spawnError || refreshRes.timedOut) {
      state.autoCheck.lastCheckAt = Date.now();
      state.autoCheck.lastResult = '刷新账号状态失败';
      return { ok: false, reason: 'refresh_failed' };
    }
    const credentials = loadAccountsStore(cfg);
    const { accounts } = buildStatuses({
      credentials,
      logins: readLogins(cfg),
      alerts: readAlerts(cfg),
      refreshFailed: state.refreshFailed,
      cliAccounts: state.cliAccounts,
    });
    applyAccountBans(accounts);
    const currentSkipped = loadAutoReloginState(cfg).skipped;
    for (const account of accounts) {
      if (account.status === 'ok' && currentSkipped[accountKey(account)]) {
        clearAutoReloginSkipped(cfg, account.email);
        addLog(`[${account.email}] 检测到账号已恢复正常，自动解除跳过标记`, 'info');
      }
    }
    const { targets, skippedAccounts } = selectAutoReloginTargets(
      accounts,
      loadAutoReloginState(cfg).skipped,
    );
    if (skippedAccounts.length) {
      addLog(
        `定时检测：跳过 ${skippedAccounts.length} 个已标记失败的账号 → ${skippedAccounts.map((a) => a.email).join(', ')}`,
        'info',
      );
    }
    if (!targets.length) {
      state.autoCheck.lastCheckAt = Date.now();
      state.autoCheck.lastResult = skippedAccounts.length
        ? `无新失效账号（跳过 ${skippedAccounts.length} 个失败账号）`
        : '所有账号登录正常';
      return { ok: true, attempted: 0, skipped: skippedAccounts.length };
    }
    addLog(`定时检测发现 ${targets.length} 个失效账号，开始自动重登 → ${targets.map((a) => a.email).join(', ')}`, 'warn');
    const results = await runLoginJob(targets.map((a) => a.email), { source: 'auto' });
    const cancelled = state.job.message === '任务已取消';
    const okCount = results.filter((result) => result.ok).length;
    const failCount = results.filter((result) => !result.ok).length;
    state.autoCheck.lastCheckAt = Date.now();
    if (cancelled) {
      state.autoCheck.lastResult = okCount > 0 ? `已取消（此前重登成功 ${okCount} 个）` : '定时自动重登已取消';
    } else {
      state.autoCheck.lastResult = failCount > 0
        ? `自动重登成功 ${okCount} 个，失败 ${failCount} 个（已标记跳过）`
        : `自动重登成功 ${okCount} 个`;
    }
    return { ok: !cancelled && failCount === 0, cancelled, attempted: targets.length, okCount, failCount, skipped: skippedAccounts.length };
  } finally {
    state.autoCheck.running = false;
    scheduleAutoCheck();
  }
}

async function startExpiredJob() {
  if (isUpdateActive()) {
    return { error: '正在下载或安装更新，请稍后再试', status: 409 };
  }
  if (state.autoCheck.running || state.job.running || state.starting || state.concurrencyBusy || state.rebindBusy || state.mailVerifyBusy) {
    return { error: state.concurrencyBusy ? '正在设置并发上限，请稍后再试' : '当前已有任务在进行中，请稍后再试', status: 409 };
  }
  state.starting = true;
  try {
    await refreshStatus();
    const credentials = loadAccountsStore(cfg);
    const { accounts } = buildStatuses({
      credentials,
      logins: readLogins(cfg),
      alerts: readAlerts(cfg),
      refreshFailed: state.refreshFailed,
      cliAccounts: state.cliAccounts,
    });
    applyAccountBans(accounts);
    const banned = accounts.filter((a) => a.status === 'banned');
    const skippedMap = loadAutoReloginState(cfg).skipped;
    const skipped = accounts.filter((a) => (a.status === 'expired' || a.status === 'not_added') && skippedMap[accountKey(a)]);
    if (banned.length) {
      addLog(`以下账号已被封禁或停用，跳过自动重登: ${banned.map((a) => a.email).join(', ')}`, 'warn');
    }
    if (skipped.length) {
      addLog(`以下账号上次自动重登失败已跳过，请手动点击对应账号的「重新登录」恢复: ${skipped.map((a) => a.email).join(', ')}`, 'warn');
    }
    const targets = accounts
      .filter((a) => (a.status === 'expired' || a.status === 'not_added') && !skippedMap[accountKey(a)])
      .map((a) => a.email);
    if (!targets.length) {
      addLog('没有检测到需要重新登录的账号 🎉', 'success');
      return {
        started: false,
        emails: [],
        message: skipped.length
          ? `另有 ${skipped.length} 个失效账号已标记跳过自动重登，请手动点击对应账号的「重新登录」`
          : '没有需要重新登录的账号',
      };
    }
    addLog(`待重登账号 (${targets.length}): ${targets.join(', ')}`, 'info');
    runLoginJob(targets, { source: 'manual' }).catch((e) => addLog('登录任务异常: ' + (e.message || e), 'error'));
    return { started: true, emails: targets };
  } finally {
    state.starting = false;
  }
}

async function startSingleJob(email) {
  if (isUpdateActive()) {
    return { error: '正在下载或安装更新，请稍后再试', status: 409 };
  }
  if (state.autoCheck.running || state.job.running || state.starting || state.concurrencyBusy || state.rebindBusy || state.mailVerifyBusy) {
    return { error: state.concurrencyBusy ? '正在设置并发上限，请稍后再试' : '当前已有任务在进行中，请稍后再试', status: 409 };
  }
  const creds = loadAccountsStore(cfg);
  const acc = creds.accounts.find((a) => a.emailLower === String(email || '').toLowerCase());
  if (!acc) return { error: '账号配置中找不到该账号', status: 404 };
  if (clearAutoReloginSkipped(cfg, acc.email)) {
    addLog(`[${acc.email}] 已解除自动重登跳过标记，开始手动重新登录`, 'info');
  }
  runLoginJob([acc.email], { source: 'manual' }).catch((e) => addLog('登录任务异常: ' + (e.message || e), 'error'));
  return { started: true, emails: [acc.email] };
}

async function completeRebind(pendingRebind, code) {
  const oldKey = pendingRebind.oldEmail.toLowerCase();
  const verified = await verifyChangeEmail(cfg, pendingRebind.oldEmail, pendingRebind.newEmail, code);
  if (!verified.ok) {
    const err = verified.error || '确认换绑失败';
    failRebindProgress('confirm', err);
    return { ok: false, error: err };
  }
  state.rebinds.delete(oldKey);
  const renamed = renameAccountEmail(cfg, pendingRebind.oldEmail, pendingRebind.newEmail);
  const magpieUpdated = updateMagpieLoginEmail(cfg, pendingRebind.oldEmail, pendingRebind.newEmail);
  const bound = markMailboxBound(cfg, pendingRebind.newEmail, {
    boundAccount: pendingRebind.oldEmail,
    boundEmail: pendingRebind.newEmail,
  });
  state.refreshFailed.delete(oldKey);
  state.accountBans.delete(oldKey);
  clearAutoReloginSkipped(cfg, pendingRebind.oldEmail);
  clearAutoReloginSkipped(cfg, pendingRebind.newEmail);
  const newKey = pendingRebind.newEmail.toLowerCase();
  state.accountBans.delete(newKey);
  state.rebinds.delete(newKey);
  let message = `邮箱已换绑为 ${pendingRebind.newEmail}（OpenAI 账号本身、密码与 2FA 不变，登录邮箱已更新）`;
  if (!renamed.ok) {
    message += `；更新本地账号配置失败: ${renamed.error}`;
    addLog(`[${pendingRebind.oldEmail}] 换绑成功但更新本地账号配置失败: ${renamed.error}`, 'warn');
  }
  if (!magpieUpdated) {
    message += '；请在 Magpie 中重新登录新邮箱';
  }
  if (bound.ok) {
    addLog(`邮箱库已标记绑定: ${pendingRebind.newEmail} → 账号 ${pendingRebind.oldEmail}（不可重复使用）`, 'success');
  } else {
    addLog(`[${pendingRebind.oldEmail}] 换绑成功但标记邮箱库绑定失败: ${bound.error}`, 'warn');
  }
  addLog(
    `[${pendingRebind.oldEmail}] 换绑邮箱成功: ${pendingRebind.newEmail}${magpieUpdated ? '（Magpie 账号已同步）' : '（请重新登录 Magpie）'}`,
    'success',
  );
  setRebindProgress({
    active: false,
    phase: 'done',
    step: 'done',
    ok: true,
    error: '',
    message,
    finishedAt: Date.now(),
  });
  return {
    ok: true,
    oldEmail: pendingRebind.oldEmail,
    email: pendingRebind.newEmail,
    magpieUpdated,
    localUpdated: renamed.ok,
    message,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (d) => {
      raw += d;
      if (raw.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function handleAccountConcurrency(req, res) {
  const isBusy = () =>
    state.autoCheck.running ||
    state.job.running ||
    state.starting ||
    state.rebindBusy ||
    state.mailVerifyBusy ||
    state.concurrencyBusy ||
    isUpdateActive();
  const busyError = { error: isUpdateActive() ? '正在下载或安装更新，请稍后再设置并发上限' : '当前已有任务在进行中，请稍后再设置并发上限' };
  if (isBusy()) return sendJson(res, 409, busyError);
  const body = (await readBody(req)) ?? {};
  if (isBusy()) return sendJson(res, 409, busyError);

  if (!Object.prototype.hasOwnProperty.call(body, 'limit')) {
    return sendJson(res, 400, { error: '缺少 limit 参数' });
  }
  const normalized = normalizeConcurrencyInput(body.limit);
  if (!normalized.ok) return sendJson(res, 400, { error: normalized.error });

  if (body.scope !== undefined && body.scope !== 'all' && body.scope !== 'single') {
    return sendJson(res, 400, { error: 'scope 参数无效' });
  }
  const all = body.scope === 'all';
  if (!all && (typeof body.email !== 'string' || !body.email.trim())) {
    return sendJson(res, 400, { error: '缺少 email 或 scope=all' });
  }
  const { accounts } = collectState();
  let targets;
  if (all) {
    targets = accounts.filter((account) => account.inMagpie && account.magpieUser);
    if (!targets.length) return sendJson(res, 400, { error: '当前没有已添加到 magpie 的 Codex 账号' });
  } else {
    const email = String(body.email).trim().toLowerCase();
    const account = accounts.find((candidate) => candidate.email.toLowerCase() === email);
    if (!account) return sendJson(res, 404, { error: '账号配置中找不到该账号' });
    if (!account.inMagpie || !account.magpieUser) {
      return sendJson(res, 400, { error: '该账号尚未添加到 magpie，无法设置并发上限' });
    }
    targets = [account];
  }

  const updated = [];
  const failed = [];
  const label = normalized.mode === 'default' ? '默认值' : normalized.limit ?? '不限';
  try {
    state.concurrencyBusy = true;
    for (const target of targets) {
      const result = await setAccountConcurrency(cfg, target.magpieUser, body.limit);
      if (result.ok) {
        updated.push(target.email);
        addLog(`[${target.email}] 并发上限已设为 ${label}`, 'success');
      } else {
        const error = result.error || '设置并发上限失败';
        failed.push({ email: target.email, error });
        addLog(`[${target.email}] 设置并发上限失败：${error}`, 'warn');
      }
    }
    await refreshCliConcurrency();
  } finally {
    state.concurrencyBusy = false;
  }

  if (!all && failed.length) return sendJson(res, 400, { error: failed[0].error || '设置并发上限失败' });
  if (!updated.length && failed.length) {
    return sendJson(res, 400, { error: failed[0].error || '批量设置并发上限失败', failed });
  }
  return sendJson(res, 200, {
    ok: true,
    scope: all ? 'all' : 'single',
    limit: normalized.limit,
    mode: normalized.mode,
    updated,
    failed,
    state: collectState(),
  });
}

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && STATIC_FILES[url.pathname]) {
      const [file, type] = STATIC_FILES[url.pathname];
      const full = path.join(PUBLIC_DIR, file);
      const data = await fs.promises.readFile(full);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(data);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      if (!state.runtime || Date.now() - state.runtimeAt > 5000) {
        await updateRuntime().catch(() => {});
      }
      sendJson(res, 200, collectState());
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      if (state.autoCheck.running || state.job.running || isUpdateActive()) {
        sendJson(res, 409, { error: isUpdateActive() ? '正在下载或安装更新，请稍后再检测' : '登录任务进行中，请稍后再检测' });
        return;
      }
      await refreshStatus();
      sendJson(res, 200, { ok: true, state: collectState() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const body = await readBody(req);
      if (body.scope === 'expired') {
        const r = await startExpiredJob();
        if (r.error) {
          sendJson(res, r.status || 400, { error: r.error });
          return;
        }
        sendJson(res, 200, r);
        return;
      }
      if (body.email) {
        const r = await startSingleJob(body.email);
        if (r.error) {
          sendJson(res, r.status || 400, { error: r.error });
          return;
        }
        sendJson(res, 200, r);
        return;
      }
      sendJson(res, 400, { error: '缺少 email 或 scope=expired' });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/email-code') {
      const body = await readBody(req);
      if (!state.runner || !state.job.running) {
        sendJson(res, 409, { error: '当前没有进行中的登录任务' });
        return;
      }
      const result = state.runner.submitEmailCode(body.code);
      if (!result.ok) {
        sendJson(res, 400, { error: result.error || '邮箱验证码无效' });
        return;
      }
      addLog(`已提交邮箱验证码，等待页面跳转…`, 'info');
      sendJson(res, 200, { ok: true, state: collectState() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts') {
      const body = await readBody(req);
      if (state.autoCheck.running || state.job.running || isUpdateActive()) {
        sendJson(res, 409, {
          error: isUpdateActive() ? '正在下载或安装更新，请稍后再修改账号' : '登录任务进行中，请先等待完成或取消后再修改账号',
        });
        return;
      }
      const mode = body.mode === 'update' ? 'update' : 'add';
      const result = upsertAccount(cfg, {
        mode,
        email: body.email,
        originalEmail: body.originalEmail,
        password: body.password,
        totp: body.totp,
        emailPassword: body.emailPassword,
        emailCodeUrl: body.emailCodeUrl,
      });
      if (!result.ok) {
        sendJson(res, result.status || 400, { error: result.error || '保存失败' });
        return;
      }
      const oldEmail = String(result.previousEmail || '').toLowerCase();
      clearAutoReloginSkipped(cfg, body.originalEmail);
      clearAutoReloginSkipped(cfg, result.email);
      state.accountBans.delete(String(body.originalEmail || body.email || '').trim().toLowerCase());
      if (oldEmail && oldEmail !== result.email.toLowerCase()) {
        state.refreshFailed.delete(oldEmail);
        state.accountBans.delete(oldEmail);
      }
      addLog(
        mode === 'update' ? `GUI 已更新账号配置: ${result.email}` : `GUI 已添加账号: ${result.email}`,
        'success',
      );
      sendJson(res, 200, { ok: true, action: result.action, state: collectState() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts/concurrency') {
      await handleAccountConcurrency(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/mailboxes/import') {
      if (state.autoCheck.running || state.job.running || isUpdateActive()) {
        sendJson(res, 409, {
          error: isUpdateActive() ? '正在下载或安装更新，请稍后再导入邮箱库' : '登录任务进行中，请先等待完成后再导入邮箱库',
        });
        return;
      }
      const body = await readBody(req);
      const result = importMailboxes(cfg, { content: body.content });
      if (!result.ok) {
        sendJson(res, 400, { error: result.error || '导入邮箱失败', errors: result.errors || [] });
        return;
      }
      addLog(`已导入邮箱库: 新增 ${result.added} 个，更新 ${result.updated} 个，当前共 ${result.total} 个`, 'success');
      for (const err of result.errors || []) addLog(`邮箱库导入提示: ${err}`, 'warn');
      sendJson(res, 200, { ok: true, ...result, state: collectState() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/mailboxes/verify') {
      if (state.autoCheck.running || state.job.running || state.rebindBusy || state.concurrencyBusy || isUpdateActive()) {
        sendJson(res, 409, { error: isUpdateActive() ? '正在下载或安装更新，请稍后再验证邮箱' : '当前已有任务在进行中，请稍后再验证邮箱' });
        return;
      }
      if (state.mailVerifyBusy) {
        sendJson(res, 409, { error: '正在验证其他邮箱，请稍候' });
        return;
      }
      const body = await readBody(req);
      const mailbox = findMailbox(cfg, body.email);
      if (!mailbox) {
        sendJson(res, 404, { error: '邮箱库中找不到该邮箱' });
        return;
      }
      state.mailVerifyBusy = true;
      addLog(`[${mailbox.email}] 开始验证邮箱库邮箱收信…`, 'info');
      const runner = new LoginRunner(cfg, {
        log: (text) => addLog(text, 'info'),
        onStep: () => {},
        showBrowser: cfg.showBrowser,
      });
      try {
        const result = await runner.verifyMailboxEntry(mailbox);
        addLog(
          `[${mailbox.email}] 邮箱收信验证${result.ok ? '通过' : '失败'}: ${result.message}`,
          result.ok ? 'success' : 'warn',
        );
        sendJson(res, 200, {
          ok: Boolean(result.ok),
          email: mailbox.email,
          message: result.message || (result.ok ? '邮箱可以正常收信' : '邮箱验证失败'),
        });
      } catch (e) {
        const message = String(e.message || e);
        addLog(`[${mailbox.email}] 邮箱收信验证异常: ${message}`, 'error');
        sendJson(res, 500, { error: message });
      } finally {
        state.mailVerifyBusy = false;
        await runner.close().catch(() => {});
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/mailboxes/read-code') {
      const readCodeBusy = () => isUpdateActive() || state.autoCheck.running || state.job.running || state.rebindBusy || state.concurrencyBusy;
      if (readCodeBusy()) {
        sendJson(res, 409, { error: '当前已有任务在进行中，请稍后再读取验证码' });
        return;
      }
      if (state.mailVerifyBusy) {
        sendJson(res, 409, { error: '正在读取或验证其他邮箱，请稍候' });
        return;
      }
      const body = await readBody(req);
      if (readCodeBusy()) {
        sendJson(res, 409, { error: '当前已有任务在进行中，请稍后再读取验证码' });
        return;
      }
      if (state.mailVerifyBusy) {
        sendJson(res, 409, { error: '正在读取或验证其他邮箱，请稍候' });
        return;
      }
      const mailbox = findMailbox(cfg, body.email);
      if (!mailbox) {
        sendJson(res, 404, { error: '邮箱库中找不到该邮箱' });
        return;
      }
      state.mailVerifyBusy = true;
      const runner = new LoginRunner(cfg, {
        log: (text, level) => addLog(text, level || 'info'),
        onStep: () => {},
        showBrowser: cfg.showBrowser,
      });
      try {
        const result = await runner.readMailboxEntryCode(mailbox);
        addLog(
          `[${mailbox.email}] 邮件验证码读取完成（${result.code ? '已识别到验证码' : '暂未识别到验证码'}）`,
          result.ok ? 'success' : 'warn',
        );
        if (!result.ok) {
          sendJson(res, 400, { error: result.error || '读取邮件验证码失败' });
          return;
        }
        sendJson(res, 200, result);
      } catch {
        addLog(`[${mailbox.email}] 邮件验证码读取异常`, 'error');
        sendJson(res, 500, { error: '读取邮件验证码失败' });
      } finally {
        await runner.close().catch(() => {});
        state.mailVerifyBusy = false;
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/mailboxes/delete') {
      if (state.job.running || isUpdateActive()) {
        sendJson(res, 409, {
          error: isUpdateActive() ? '正在下载或安装更新，请稍后再修改邮箱库' : '登录任务进行中，请先等待完成后再修改邮箱库',
        });
        return;
      }
      const body = await readBody(req);
      const result = removeMailbox(cfg, body.email);
      if (!result.ok) {
        sendJson(res, 400, { error: result.error || '移除失败' });
        return;
      }
      if (result.boundAccount) {
        addLog(
          `已从邮箱库移除: ${result.email}（保留已使用记录 → 账号 ${result.boundAccount}，不能再次用于换绑）`,
          'info',
        );
      } else {
        addLog(`已从邮箱库移除: ${result.email}`, 'info');
      }
      sendJson(res, 200, {
        ok: true,
        email: result.email,
        boundAccount: result.boundAccount || '',
        historyKept: Boolean(result.historyKept),
        state: collectState(),
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts/rebind/begin') {
      if (state.autoCheck.running || state.job.running || state.rebindBusy || state.mailVerifyBusy || state.concurrencyBusy || isUpdateActive()) {
        sendJson(res, 409, {
          error: isUpdateActive() ? '正在下载或安装更新，请稍后再换绑邮箱' : '当前已有任务在进行中，请先等待完成后再换绑邮箱',
        });
        return;
      }
      const body = await readBody(req);
      const oldEmail = String(body.email || '').trim();
      const newEmail = String(body.newEmail || '').trim();
      if (!oldEmail || !newEmail) {
        sendJson(res, 400, { error: '请填写新邮箱' });
        return;
      }
      const creds = loadAccountsStore(cfg);
      const acc = creds.accounts.find((a) => a.emailLower === oldEmail.toLowerCase());
      if (!acc) {
        sendJson(res, 404, { error: '账号配置中找不到该账号' });
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
        sendJson(res, 400, { error: '新邮箱格式不正确' });
        return;
      }
      if (acc.emailLower === newEmail.toLowerCase()) {
        sendJson(res, 400, { error: '新邮箱不能与当前邮箱相同' });
        return;
      }
      if (creds.accounts.some((a) => a.emailLower === newEmail.toLowerCase())) {
        sendJson(res, 409, { error: '新邮箱已存在于账号配置中' });
        return;
      }
      const existingMailbox = findMailbox(cfg, newEmail);
      if (existingMailbox && existingMailbox.boundAccount) {
        sendJson(res, 409, {
          error: `该邮箱已绑定账号 ${existingMailbox.boundAccount}，不能重复用于换绑`,
        });
        return;
      }
      const boundRecord = findBoundHistory(cfg, newEmail);
      if (boundRecord && boundRecord.boundAccount) {
        sendJson(res, 409, {
          error: `该邮箱曾绑定账号 ${boundRecord.boundAccount}，已标记为已使用，不能再次用于换绑`,
        });
        return;
      }
      const mailbox = mergeMailboxCredentials(cfg, newEmail, {
        password: body.emailPassword,
        clientId: body.clientId,
        refreshToken: body.refreshToken,
      });
      if (!mailbox.password) {
        sendJson(res, 400, { error: '请填写新邮箱密码（或在邮箱库中保存该邮箱后再选择）' });
        return;
      }
      state.rebindBusy = true;
      resetRebindProgress({ email: acc.email, newEmail });
      const runner = new LoginRunner(cfg, {
        log: (text) => addLog(text, 'info'),
        onStep: () => {},
        showBrowser: cfg.showBrowser,
      });
      try {
        addLog(`[${acc.email}] 换绑前先验证新邮箱 ${newEmail} 是否能正常收信…`, 'info');
        const mailboxCheck = await runner.verifyMailboxEntry(mailbox);
        if (!mailboxCheck.ok) {
          failRebindProgress('verify-mailbox', `新邮箱验证失败: ${mailboxCheck.message || '无法收信'}`);
          addLog(`[${acc.email}] 新邮箱验证失败: ${mailboxCheck.message}`, 'error');
          sendJson(res, 400, { error: `新邮箱验证失败: ${mailboxCheck.message || '无法收信'}` });
          return;
        }
        const saved = upsertMailbox(cfg, mailbox);
        if (saved.ok) addLog(`[${acc.email}] 新邮箱已验证并保存到邮箱库: ${newEmail}`, 'info');
        addLog(`[${acc.email}] 新邮箱验证通过: ${mailboxCheck.message}`, 'success');
        setRebindProgress({
          step: 'send-code',
          message: '新邮箱收信验证通过，正在向 OpenAI 发送换绑验证码…',
        });
        const newProvider = mailboxProvider(mailbox.email, mailbox);
        let outlookBaseline = '';
        let imapBaseline = '';
        if (newProvider === 'outlook' && hasOutlookOAuth(mailbox)) {
          outlookBaseline = await getOutlookFingerprint(cfg, mailbox).catch(() => '');
        }
        if (newProvider === 'icloud') {
          imapBaseline = await getImapFingerprint(cfg, mailbox).catch(() => '');
        }
        addLog(`[${acc.email}] 正在向新邮箱 ${newEmail} 发送换绑验证码…`, 'info');
        const result = await beginChangeEmail(cfg, acc.email, newEmail);
        if (!result.ok) {
          failRebindProgress('send-code', result.error || '发送换绑验证码失败');
          addLog(`[${acc.email}] 换绑邮箱失败: ${result.error}`, 'error');
          sendJson(res, 400, { error: result.error || '发送换绑验证码失败' });
          return;
        }
        const pendingRebind = {
          oldEmail: acc.email,
          newEmail: result.newEmail || newEmail,
          mailbox,
          startedAt: Date.now(),
        };
        state.rebinds.set(acc.emailLower, pendingRebind);
        addLog(`[${acc.email}] 已向新邮箱 ${newEmail} 发送换绑验证码，正在尝试自动读取…`, 'info');
        setRebindProgress({
          step: 'read-code',
          newEmail: pendingRebind.newEmail,
          message: `换绑验证码已发送到 ${pendingRebind.newEmail}，正在自动读取新邮箱验证码…`,
        });
        let autoCode = '';
        try {
          if (newProvider === 'outlook' && hasOutlookOAuth(mailbox)) {
            autoCode = await pollOutlookCode(cfg, mailbox, {
              baseline: outlookBaseline,
              timeoutMs: 30000,
              log: (m) => addLog(`[${acc.email}] ${m}`, 'info'),
            });
          } else if (newProvider === 'icloud') {
            autoCode = await pollImapCode(cfg, mailbox, {
              baseline: imapBaseline,
              timeoutMs: 30000,
              log: (m) => addLog(`[${acc.email}] ${m}`, 'info'),
            });
          } else if (newProvider === 'gmail') {
            autoCode = await runner.autoReadMailboxEntryCode(mailbox, { timeoutMs: 40000 });
          }
        } catch (e) {
          addLog(`[${acc.email}] 自动读取新邮箱验证码失败: ${e.message || e}，改为手动输入`, 'warn');
        }
        if (autoCode) {
          addLog(`[${acc.email}] 已自动读取新邮箱验证码，正在确认换绑…`, 'info');
          setRebindProgress({ step: 'confirm', message: '已自动读取到新邮箱验证码，正在确认换绑并同步账号…' });
          const done = await completeRebind(pendingRebind, autoCode);
          if (done.ok) {
            sendJson(res, 200, { ok: true, completed: true, needsCode: false, ...done, state: collectState() });
            return;
          }
          addLog(`[${acc.email}] 自动读取的验证码确认失败: ${done.error}，请手动输入验证码`, 'warn');
        }
        setRebindProgress({
          active: false,
          phase: 'needs-code',
          step: 'needs-code',
          ok: null,
          message: `验证码已发送到 ${pendingRebind.newEmail}，请手动输入新邮箱收到的 6 位验证码`,
        });
        sendJson(res, 200, {
          ok: true,
          completed: false,
          needsCode: true,
          email: acc.email,
          newEmail: pendingRebind.newEmail,
          message: `新邮箱验证通过，换绑验证码已发送到 ${newEmail}，请查收并输入验证码`,
          state: collectState(),
        });
      } catch (e) {
        const message = String(e.message || e);
        failRebindProgress(state.rebindProgress?.step || 'error', message);
        addLog(`[${acc.email}] 换绑邮箱异常: ${message}`, 'error');
        sendJson(res, 400, { error: message });
      } finally {
        state.rebindBusy = false;
        await runner.close().catch(() => {});
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts/verify-mailbox') {
      if (state.autoCheck.running || state.job.running || state.rebindBusy || state.concurrencyBusy || isUpdateActive()) {
        sendJson(res, 409, { error: isUpdateActive() ? '正在下载或安装更新，请稍后再验证邮箱' : '当前已有任务在进行中，请稍后再验证邮箱' });
        return;
      }
      if (state.mailVerifyBusy) {
        sendJson(res, 409, { error: '正在验证其他账号的邮箱，请稍候' });
        return;
      }
      const body = await readBody(req);
      const creds = loadAccountsStore(cfg);
      const acc = creds.accounts.find((a) => a.emailLower === String(body.email || '').toLowerCase());
      if (!acc) {
        sendJson(res, 404, { error: '账号配置中找不到该账号' });
        return;
      }
      state.mailVerifyBusy = true;
      addLog(`[${acc.email}] 开始验证邮箱收信（登录邮箱 / 读取取件接口）…`, 'info');
      const runner = new LoginRunner(cfg, {
        log: (text) => addLog(text, 'info'),
        onStep: () => {},
        showBrowser: cfg.showBrowser,
      });
      try {
        const result = await runner.verifyMailbox(acc);
        addLog(
          `[${acc.email}] 邮箱收信验证${result.ok ? '通过' : '失败'}: ${result.message}`,
          result.ok ? 'success' : 'warn',
        );
        sendJson(res, 200, {
          ok: Boolean(result.ok),
          email: acc.email,
          message: result.message || (result.ok ? '邮箱可以正常收信' : '邮箱验证失败'),
        });
      } catch (e) {
        const message = String(e.message || e);
        addLog(`[${acc.email}] 邮箱收信验证异常: ${message}`, 'error');
        sendJson(res, 500, { error: message });
      } finally {
        state.mailVerifyBusy = false;
        await runner.close().catch(() => {});
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts/read-code') {
      const readCodeBusy = () => isUpdateActive() || state.autoCheck.running || state.job.running || state.rebindBusy || state.concurrencyBusy;
      if (readCodeBusy()) {
        sendJson(res, 409, { error: '当前已有任务在进行中，请稍后再读取验证码' });
        return;
      }
      if (state.mailVerifyBusy) {
        sendJson(res, 409, { error: '正在读取或验证其他账号的邮箱，请稍候' });
        return;
      }
      const body = await readBody(req);
      if (readCodeBusy()) {
        sendJson(res, 409, { error: '当前已有任务在进行中，请稍后再读取验证码' });
        return;
      }
      if (state.mailVerifyBusy) {
        sendJson(res, 409, { error: '正在读取或验证其他账号的邮箱，请稍候' });
        return;
      }
      const creds = loadAccountsStore(cfg);
      const acc = creds.accounts.find((a) => a.emailLower === String(body.email || '').toLowerCase());
      if (!acc) {
        sendJson(res, 404, { error: '账号配置中找不到该账号' });
        return;
      }
      state.mailVerifyBusy = true;
      const runner = new LoginRunner(cfg, {
        log: (text, level) => addLog(text, level || 'info'),
        onStep: () => {},
        showBrowser: cfg.showBrowser,
      });
      try {
        const result = await runner.readAccountMailCode(acc);
        addLog(
          `[${acc.email}] 邮件验证码读取完成（${result.code ? '已识别到验证码' : '暂未识别到验证码'}）`,
          result.ok ? 'success' : 'warn',
        );
        if (!result.ok) {
          sendJson(res, 400, { error: result.error || '读取邮件验证码失败' });
          return;
        }
        sendJson(res, 200, result);
      } catch {
        addLog(`[${acc.email}] 邮件验证码读取异常`, 'error');
        sendJson(res, 500, { error: '读取邮件验证码失败' });
      } finally {
        await runner.close().catch(() => {});
        state.mailVerifyBusy = false;
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts/rebind/verify') {
      if (state.autoCheck.running || state.job.running || state.rebindBusy || state.mailVerifyBusy || isUpdateActive()) {
        sendJson(res, 409, { error: isUpdateActive() ? '正在下载或安装更新，请稍后再确认换绑' : '当前已有任务在进行中，请稍后再确认换绑' });
        return;
      }
      const body = await readBody(req);
      const oldKey = String(body.email || '').trim().toLowerCase();
      const pendingRebind = state.rebinds.get(oldKey);
      if (!pendingRebind) {
        sendJson(res, 400, { error: '请先点击“验证邮箱并发送验证码”获取新邮箱验证码' });
        return;
      }
      const newEmail = String(body.newEmail || pendingRebind.newEmail).trim();
      if (newEmail.toLowerCase() !== pendingRebind.newEmail.toLowerCase()) {
        sendJson(res, 400, { error: '新邮箱与待验证邮箱不一致，请重新发送验证码' });
        return;
      }
      const code = String(body.code || '').replace(/\D/g, '');
      if (!/^\d{4,8}$/.test(code)) {
        sendJson(res, 400, { error: '请输入新邮箱收到的数字验证码' });
        return;
      }
      addLog(`[${pendingRebind.oldEmail}] 正在确认换绑新邮箱 ${pendingRebind.newEmail}…`, 'info');
      setRebindProgress({
        active: true,
        phase: 'verify',
        step: 'confirm',
        email: pendingRebind.oldEmail,
        newEmail: pendingRebind.newEmail,
        message: '正在确认换绑验证码并同步账号…',
        startedAt: Date.now(),
        ok: null,
        error: '',
      });
      const done = await completeRebind(pendingRebind, code);
      if (!done.ok) {
        addLog(`[${pendingRebind.oldEmail}] 换绑邮箱失败: ${done.error}`, 'error');
        sendJson(res, 400, { error: done.error || '确认换绑失败' });
        return;
      }
      sendJson(res, 200, { ok: true, completed: true, ...done, state: collectState() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/accounts/export') {
      const store = loadAccountsStore(cfg);
      const payload = exportAccountsPayload(store.accounts);
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const filename = `magpie-codex-accounts-${stamp}.json`;
      const body = JSON.stringify(payload, null, 2) + '\n';
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      addLog(`已导出 ${payload.accounts.length} 个账号（文件包含明文密码与 2FA，请妥善保管）`, 'info');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts/import') {
      if (state.autoCheck.running || state.job.running || isUpdateActive()) {
        sendJson(res, 409, {
          error: isUpdateActive() ? '正在下载或安装更新，请稍后再导入账号' : '登录任务进行中，请先等待完成或取消后再导入账号',
        });
        return;
      }
      const body = await readBody(req);
      const result = importAccounts(cfg, { content: body.content });
      if (!result.ok) {
        sendJson(res, 400, { error: result.error || '导入失败', errors: result.errors || [] });
        return;
      }
      addLog(`已导入账号: 新增 ${result.added} 个，更新 ${result.updated} 个，当前共 ${result.total} 个`, 'success');
      for (const err of result.errors || []) addLog(`导入提示: ${err}`, 'warn');
      sendJson(res, 200, { ok: true, ...result, state: collectState() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/accounts/delete') {
      const body = await readBody(req);
      if (state.autoCheck.running || state.job.running || isUpdateActive()) {
        sendJson(res, 409, {
          error: isUpdateActive() ? '正在下载或安装更新，请稍后再修改账号' : '登录任务进行中，请先等待完成或取消后再修改账号',
        });
        return;
      }
      const result = removeAccount(cfg, body.email);
      if (!result.ok) {
        sendJson(res, result.status || 400, { error: result.error || '移除失败' });
        return;
      }
      clearAutoReloginSkipped(cfg, body.email);
      state.refreshFailed.delete(String(body.email || '').trim().toLowerCase());
      state.accountBans.delete(String(body.email || '').trim().toLowerCase());
      state.rebinds.delete(String(body.email || '').trim().toLowerCase());
      addLog(`GUI 已从账号配置中移除: ${result.email}（不影响 magpie 中已登录的账号）`, 'info');
      sendJson(res, 200, { ok: true, state: collectState() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/auto-check/run') {
      if (autoCheckBusy()) {
        sendJson(res, 409, { error: isUpdateActive() ? '正在下载或安装更新，请稍后再试' : '当前已有任务在进行中，请稍后再试' });
        return;
      }
      runScheduledAutoCheck({ trigger: 'manual' }).catch((e) => addLog('手动触发定时检测异常: ' + (e.message || e), 'error'));
      sendJson(res, 200, { ok: true, started: true, state: collectState() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readBody(req);
      const patch = {};
      if (typeof body.showBrowser === 'boolean') patch.showBrowser = body.showBrowser;
      if (typeof body.autoCheckEnabled === 'boolean') patch.autoCheckEnabled = body.autoCheckEnabled;
      if (Object.prototype.hasOwnProperty.call(body, 'autoCheckIntervalMin')) {
        const normalized = normalizeAutoCheckIntervalMin(body.autoCheckIntervalMin);
        if (!normalized.ok) {
          sendJson(res, 400, { error: normalized.error });
          return;
        }
        patch.autoCheckIntervalMin = normalized.value;
      }
      if (Object.keys(patch).length) {
        const previousEnabled = Boolean(cfg.autoCheckEnabled);
        const previousInterval = cfg.autoCheckIntervalMin;
        saveConfig(patch);
        const actualPort = state.actualPort;
        cfg = loadConfig(patch);
        state.actualPort = actualPort;
        if (Object.prototype.hasOwnProperty.call(patch, 'showBrowser')) {
          addLog(`设置已更新: ${patch.showBrowser ? '登录时显示浏览器窗口' : '登录时无头运行浏览器（不显示任何窗口）'}`, 'info');
        }
        if (previousEnabled !== Boolean(cfg.autoCheckEnabled) || previousInterval !== cfg.autoCheckIntervalMin) {
          scheduleAutoCheck();
          addLog(
            cfg.autoCheckEnabled
              ? `定时自动检测设置已更新：已开启，每 ${cfg.autoCheckIntervalMin} 分钟检测一次`
              : '定时自动检测设置已更新：已关闭',
            'info',
          );
        }
      }
      sendJson(res, 200, { ok: true, state: collectState() });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/update/check') {
      if (state.updateChecking) {
        sendJson(res, 409, { ok: false, error: '正在检查更新，请稍候' });
        return;
      }
      if (isUpdateActive()) {
        sendJson(res, 409, { ok: false, error: '正在下载或安装更新，请稍候' });
        return;
      }
      state.updateChecking = true;
      try {
        const result = await checkForUpdates(cfg);
        if (!result.ok) {
          addLog(result.error || '检查更新失败', 'warn');
        } else {
          state.update.latestVersion = result.latestVersion || '';
          state.update.releaseName = result.releaseName || '';
          state.update.releaseUrl = result.releaseUrl || '';
          state.update.downloadUrl = result.downloadUrl || '';
          state.update.sha256 = result.sha256 || '';
          state.update.hasUpdate = Boolean(result.hasUpdate);
          if (result.hasUpdate) {
            addLog(`发现新版本 v${result.latestVersion}（当前 v${result.currentVersion}）`, 'success');
          } else {
            addLog(`已是最新版本 v${result.currentVersion}`, 'info');
          }
        }
        state.updateChecking = false;
        sendJson(res, 200, {
          ...result,
          canSelfUpdate: getSelfUpdateContext().canSelfUpdate,
          state: collectState(),
        });
      } finally {
        state.updateChecking = false;
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/update/install') {
      const ctx = getSelfUpdateContext();
      if (!ctx.canSelfUpdate) {
        sendJson(res, 400, { error: '当前以开发模式运行，无法自动替换程序；请点击「下载新版本」手动更新' });
        return;
      }
      if (isUpdateActive() || state.updateChecking) {
        sendJson(res, 409, { error: state.updateChecking ? '正在检查更新，请稍候' : '正在下载或安装更新，请稍候' });
        return;
      }
      const otherBusy = () =>
        state.autoCheck.running ||
        state.job.running ||
        state.starting ||
        state.rebindBusy ||
        state.mailVerifyBusy ||
        state.concurrencyBusy ||
        state.refreshPromise;
      if (otherBusy()) {
        sendJson(res, 409, { error: '当前有登录或账号任务正在进行中，请等待完成或取消后再更新' });
        return;
      }

      const body = (await readBody(req)) ?? {};
      if (isUpdateActive() || state.updateChecking) {
        sendJson(res, 409, { error: state.updateChecking ? '正在检查更新，请稍候' : '正在下载或安装更新，请稍候' });
        return;
      }
      if (otherBusy()) {
        sendJson(res, 409, { error: '当前有登录或账号任务正在进行中，请等待完成或取消后再更新' });
        return;
      }

      let downloadUrl = '';
      let latestVersion = '';
      let sha256 = '';
      const bodyUrl = typeof body.downloadUrl === 'string' ? body.downloadUrl.trim() : '';

      if (bodyUrl) {
        if (!isTrustedDownloadUrl(bodyUrl)) {
          sendJson(res, 400, { error: '更新下载地址不受信任，已拒绝下载' });
          return;
        }
        downloadUrl = bodyUrl;
        latestVersion = String(body.latestVersion || state.update.latestVersion || '').trim();
        sha256 = String(
          body.sha256 || (bodyUrl === state.update.downloadUrl ? state.update.sha256 : '') || '',
        ).trim();
      } else if (state.update.hasUpdate && state.update.downloadUrl && state.update.latestVersion) {
        downloadUrl = state.update.downloadUrl;
        latestVersion = state.update.latestVersion;
        sha256 = state.update.sha256 || '';
      } else {
        if (state.updateChecking) {
          sendJson(res, 409, { error: '正在检查更新，请稍候' });
          return;
        }
        state.updateChecking = true;
        let checked;
        try {
          checked = await checkForUpdates(cfg);
          if (checked.ok) {
            state.update.latestVersion = checked.latestVersion || '';
            state.update.releaseName = checked.releaseName || '';
            state.update.releaseUrl = checked.releaseUrl || '';
            state.update.downloadUrl = checked.downloadUrl || '';
            state.update.sha256 = checked.sha256 || '';
            state.update.hasUpdate = Boolean(checked.hasUpdate);
          }
        } finally {
          state.updateChecking = false;
        }
        if (isUpdateActive()) {
          sendJson(res, 409, { error: '正在下载或安装更新，请稍候' });
          return;
        }
        if (otherBusy()) {
          sendJson(res, 409, { error: '当前有登录或账号任务正在进行中，请等待完成或取消后再更新' });
          return;
        }
        if (!checked.ok) {
          sendJson(res, 400, { error: checked.error || '检查更新失败' });
          return;
        }
        if (!checked.hasUpdate || !checked.downloadUrl) {
          sendJson(res, 400, { error: '当前没有可安装的新版本，请先点击「检查更新」' });
          return;
        }
        downloadUrl = checked.downloadUrl;
        latestVersion = checked.latestVersion || '';
        sha256 = checked.sha256 || '';
      }

      if (!downloadUrl) {
        sendJson(res, 400, { error: '当前没有可安装的新版本，请先点击「检查更新」' });
        return;
      }
      if (!isTrustedDownloadUrl(downloadUrl)) {
        sendJson(res, 400, { error: '更新下载地址不受信任，已拒绝下载' });
        return;
      }

      const writable = checkTargetDirWritable(ctx.appExe);
      if (!writable.ok) {
        sendJson(res, 400, { error: writable.error });
        return;
      }

      const runId = ++updateRunId;
      const controller = new AbortController();
      updateAbortController = controller;
      state.update = {
        ...state.update,
        latestVersion: latestVersion || state.update.latestVersion,
        downloadUrl,
        sha256,
        hasUpdate: true,
        phase: 'downloading',
        bytesDownloaded: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
        message: '正在下载新版本…',
        error: '',
      };
      addLog(`开始下载新版本${latestVersion ? ` v${latestVersion}` : ''}…`, 'info');
      sendJson(res, 200, { ok: true, started: true, state: collectState() });

      (async () => {
        let partPath = '';
        try {
          const safeVersion =
            String(latestVersion || 'latest')
              .trim()
              .replace(/^v/i, '')
              .replace(/[^0-9A-Za-z._-]/g, '_') || 'latest';
          const destPath = path.join(updatesDirFor(cfg), `MagpieCodexAutoLogin-${safeVersion}.exe`);
          const dl = await downloadUpdateFile({
            url: downloadUrl,
            destPath,
            proxy: cfg.proxy,
            signal: controller.signal,
            validateRedirect: (nextUrl) => isTrustedDownloadUrl(nextUrl, undefined, { allowRedirectHost: true }),
            onProgress: ({ bytesDownloaded, totalBytes, percent, speedBps }) => {
              if (runId !== updateRunId || state.update.phase !== 'downloading') return;
              state.update.bytesDownloaded = bytesDownloaded;
              state.update.totalBytes = totalBytes;
              state.update.percent = percent;
              state.update.speedBps = speedBps;
            },
          });
          partPath = dl.partPath;
          if (controller.signal.aborted || runId !== updateRunId) {
            try {
              if (partPath && fs.existsSync(partPath)) fs.unlinkSync(partPath);
            } catch {
              // ignore
            }
            const err = new Error('下载已取消');
            err.name = 'AbortError';
            throw err;
          }

          state.update.phase = 'verifying';
          state.update.bytesDownloaded = dl.bytesDownloaded;
          state.update.totalBytes = dl.totalBytes || dl.bytesDownloaded;
          state.update.percent = 100;
          state.update.speedBps = 0;
          state.update.message = '正在校验安装包完整性…';
          addLog('安装包下载完成，正在校验完整性…', 'info');

          const verified = await verifyDownloadedExe(partPath, {
            expectedBytes: dl.totalBytes,
            expectedSha256: sha256,
            requireSha256: true,
          });
          if (runId !== updateRunId) return;
          if (!verified.ok) {
            try {
              if (partPath && fs.existsSync(partPath)) fs.unlinkSync(partPath);
            } catch {
              // ignore
            }
            state.update.phase = 'error';
            state.update.error = verified.error;
            state.update.message = verified.error;
            addLog(`更新校验失败: ${verified.error}`, 'error');
            return;
          }

          if (fs.existsSync(destPath)) {
            try {
              fs.unlinkSync(destPath);
            } catch {
              // ignore
            }
          }
          fs.renameSync(partPath, destPath);
          partPath = '';

          state.update.phase = 'installing';
          state.update.percent = 100;
          state.update.message = '下载校验完成，正在替换并重启程序…';

          const updaterChild = launchSelfUpdater({
            downloadedExe: destPath,
            targetExe: ctx.appExe,
            parentPid: ctx.parentPid,
          });
          let exitTimer = null;
          if (updaterChild && typeof updaterChild.on === 'function') {
            updaterChild.on('error', (err) => {
              if (exitTimer) {
                clearTimeout(exitTimer);
                exitTimer = null;
              }
              if (runId !== updateRunId) return;
              const msg = `启动更新程序失败: ${(err && err.message) || err}`;
              state.update.phase = 'error';
              state.update.error = msg;
              state.update.message = msg;
              addLog(msg, 'error');
            });
          }
          addLog(`已启动新版更新程序（v${latestVersion || safeVersion}），即将自动关闭并重启…`, 'success');

          exitTimer = setTimeout(() => {
            stopAutoCheckTimer();
            try {
              if (activeHttpServer) {
                activeHttpServer.close(() => process.exit(UPDATE_EXIT_CODE));
              } else {
                process.exit(UPDATE_EXIT_CODE);
              }
            } catch {
              process.exit(UPDATE_EXIT_CODE);
            }
            setTimeout(() => process.exit(UPDATE_EXIT_CODE), 1500).unref();
          }, 450);
        } catch (e) {
          if (partPath) {
            try {
              if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
            } catch {
              // ignore
            }
          }
          if (runId !== updateRunId) return;
          if (e && e.name === 'AbortError') {
            state.update.phase = 'idle';
            state.update.bytesDownloaded = 0;
            state.update.totalBytes = 0;
            state.update.percent = 0;
            state.update.speedBps = 0;
            state.update.message = '';
            state.update.error = '';
            addLog('已取消下载更新', 'info');
          } else {
            const msg = String((e && e.message) || e || '更新失败');
            state.update.phase = 'error';
            state.update.speedBps = 0;
            state.update.error = msg;
            state.update.message = msg;
            addLog(`下载或安装更新失败: ${msg}`, 'error');
          }
        } finally {
          if (updateAbortController === controller) {
            updateAbortController = null;
          }
        }
      })();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/update/cancel') {
      if (state.update.phase === 'downloading' && updateAbortController) {
        const controller = updateAbortController;
        updateAbortController = null;
        state.update.phase = 'idle';
        state.update.bytesDownloaded = 0;
        state.update.totalBytes = 0;
        state.update.percent = 0;
        state.update.speedBps = 0;
        state.update.message = '';
        state.update.error = '';
        controller.abort();
        sendJson(res, 200, { ok: true, cancelled: true, state: collectState() });
      } else {
        sendJson(res, 200, { ok: false, message: '当前没有正在下载的更新', state: collectState() });
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/cancel') {
      if (state.runner && state.job.running) {
        addLog('收到取消请求，正在停止当前登录任务…', 'warn');
        state.runner.cancel().catch(() => {});
        sendJson(res, 200, { ok: true });
      } else {
        sendJson(res, 200, { ok: false, message: '当前没有进行中的任务' });
      }
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    sendJson(res, 500, { error: String(e.message || e) });
  }
}

function listenOn(port) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      handleRequest(req, res).catch((e) => {
        try {
          sendJson(res, 500, { error: String(e.message || e) });
        } catch {
          // ignore
        }
      });
    });
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

function openInBrowser(url) {
  if (noOpen) return;
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // ignore
  }
}

async function main() {
  let storeInfo = null;
  try {
    storeInfo = ensureAccountsStore(cfg);
  } catch (e) {
    console.error('初始化账号配置失败:', e.message || e);
  }
  let port = Number(cfg.port) || 18321;
  let server = null;
  let lastErr = null;
  for (let i = 0; i < 12; i++) {
    try {
      server = await listenOn(port);
      break;
    } catch (e) {
      lastErr = e;
      if (e.code === 'EADDRINUSE') {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(1500) });
          if (r.ok) {
            const info = await r.json();
            if (info && info.settings && info.settings.port === port) {
              console.log(`Magpie Codex 自动重登 GUI 已在运行: http://127.0.0.1:${port}`);
              openInBrowser(`http://127.0.0.1:${port}`);
              return;
            }
          }
        } catch {
          // not our server
        }
      }
      port += 1;
    }
  }
  if (!server) throw lastErr || new Error('无法启动 GUI 服务');
  activeHttpServer = server;

  state.actualPort = port;
  isServerMode = true;
  const url = `http://127.0.0.1:${port}`;
  console.log(`\nMagpie Codex 自动重登 GUI 已启动: ${url}`);
  console.log(`凭据文件: ${cfg.credentialsPath}`);
  console.log(`magpie: ${cfg.magpieExe}`);
  console.log('按 Ctrl+C 可退出\n');
  addLog(`GUI 服务已启动: ${url}`, 'success');
  scheduleAutoCheck();
  if (cfg.autoCheckEnabled) {
    addLog(`定时自动检测已开启：每 ${cfg.autoCheckIntervalMin} 分钟检测一次`, 'info');
  }
  if (storeInfo && storeInfo.migrated) {
    addLog(`已从 ${storeInfo.migratedFrom} 导入 ${storeInfo.accounts.length} 个账号到 GUI 账号配置`, 'success');
  } else if (storeInfo && storeInfo.errors && storeInfo.errors.length) {
    addLog(`账号配置提示: ${storeInfo.errors.join('；')}`, 'warn');
  }
  openInBrowser(url);

  // Initial status check in the background.
  (async () => {
    await updateRuntime().catch(() => {});
    if (state.runtime && !state.runtime.running) {
      addLog('未检测到正在运行的 magpie，请先启动 magpie', 'warn');
    } else {
      addLog(`已连接 magpie ${state.runtime?.version || ''}（${state.runtime?.url || ''}）`, 'success');
    }
    await refreshStatus();
  })().catch(() => {});

  const shutdown = async () => {
    stopAutoCheckTimer();
    try {
      if (updateAbortController) updateAbortController.abort();
    } catch {
      // ignore
    }
    try {
      if (state.runner) await state.runner.cancel().catch(() => {});
    } catch {
      // ignore
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const parentPid = Number(process.env.CODEX_AUTOLOGIN_PARENT_PID || 0);
  if (parentPid > 0) {
    const watchdog = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch {
        clearInterval(watchdog);
        shutdown();
      }
    }, 3000);
  }
}

main().catch((e) => {
  console.error('启动失败:', e.message || e);
  process.exit(1);
});
