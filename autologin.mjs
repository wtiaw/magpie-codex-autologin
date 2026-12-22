#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline/promises';
import { PROJECT_ROOT, loadConfig } from './src/config.mjs';
import { loadAccountsStore } from './src/credentials.mjs';
import {
  getMagpieRuntime,
  readLogins,
  readAlerts,
  refreshAccounts,
  getAccountsJson,
  buildStatuses,
} from './src/magpie.mjs';
import { LoginRunner } from './src/login.mjs';

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

function dispWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    w += ch.codePointAt(0) >= 0x2e80 ? 2 : 1;
  }
  return w;
}

function padDisplay(s, width) {
  const str = String(s);
  return str + ' '.repeat(Math.max(0, width - dispWidth(str)));
}

function ts() {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function color(code, s) {
  if (!process.stdout.isTTY || process.env.NO_COLOR) return s;
  return `\x1b[${code}m${s}\x1b[0m`;
}

function consoleLog(level, text) {
  const tag =
    level === 'error'
      ? color('31', 'ERR')
      : level === 'warn'
        ? color('33', 'WRN')
        : level === 'success'
          ? color('32', ' OK')
          : level === 'debug'
            ? color('90', ' dbg')
            : color('36', 'info');
  console.log(`[${ts()}] ${tag} ${text}`);
}

function parseArgs(argv) {
  const opts = { showBrowser: false, noOpen: false, credentials: '', port: 0 };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--show-browser') opts.showBrowser = true;
    else if (a === '--no-open') opts.noOpen = true;
    else if (a === '--credentials' && argv[i + 1]) {
      opts.credentials = argv[++i];
    } else if (a === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]) || 0;
    } else if (a === '-h' || a === '--help') opts.help = true;
    else pos.push(a);
  }
  return { opts, pos };
}

function printHelp() {
  console.log(`
Magpie Codex 自动重登工具

用法:
  node autologin.mjs                     启动本地 GUI（默认命令，等价于 gui）
  node autologin.mjs gui [--no-open]     启动 GUI 并自动打开浏览器页面
  node autologin.mjs list                列出凭据文件中的账号与当前状态（读取本地记录）
  node autologin.mjs check               调用 magpie accounts refresh 检测真实登录状态
  node autologin.mjs login <邮箱|expired|all>
                                         在终端中自动登录指定账号 / 所有失效账号 / 全部账号
  node autologin.mjs test                运行内置自检（凭据解析、TOTP 算法、状态判断）

常用参数:
  --show-browser     登录时显示 Chrome 窗口（默认无头运行，不显示任何窗口）
  --credentials <文件>  指定凭据文件路径（默认读取 config.json）
  --port <端口>      GUI 端口（默认 18321）
  --no-open          启动 GUI 后不自动打开浏览器

示例:
  node autologin.mjs list
  node autologin.mjs check
  node autologin.mjs login expired
  node autologin.mjs login user@example.com
`);
}

async function listAccounts(cfg, runCheck) {
  const credentials = loadAccountsStore(cfg);
  if (!credentials.exists) {
    console.error('找不到账号配置: ' + credentials.filePath);
    process.exit(1);
  }
  if (credentials.errors.length) {
    for (const e of credentials.errors) consoleLog('warn', e);
  }
  let refreshFailed = new Map();
  let cliAccounts = [];
  if (runCheck) {
    consoleLog('info', '运行 magpie accounts refresh 检测登录状态…');
    const res = await refreshAccounts(cfg);
    refreshFailed = res.failed;
    cliAccounts = await getAccountsJson(cfg);
    if (res.summary) consoleLog('info', res.summary);
  } else {
    cliAccounts = await getAccountsJson(cfg);
  }
  const { accounts, extraCodexAccounts } = buildStatuses({
    credentials,
    logins: readLogins(cfg),
    alerts: readAlerts(cfg),
    refreshFailed,
    cliAccounts,
  });
  console.log('');
  const emailWidth = Math.min(40, Math.max(12, ...accounts.map((a) => dispWidth(a.email))) + 2);
  console.log(
    padDisplay('账号', emailWidth) +
      padDisplay('状态', 14) +
      padDisplay('2FA', 12) +
      padDisplay('到期', 12) +
      padDisplay('套餐', 8) +
      '配额',
  );
  console.log('-'.repeat(Math.max(82, emailWidth + 70)));
  for (const a of accounts) {
    const statusPad = a.status === 'ok' ? '正常' : a.status === 'expired' ? '登录已失效' : a.status === 'not_added' ? '未添加' : '未知';
    const statusCode =
      a.status === 'ok'
        ? '32'
        : a.status === 'expired'
          ? '31'
          : a.status === 'not_added'
            ? '33'
            : '90';
    const statusText = color(statusCode, padDisplay(statusPad, 14));
    const totp = a.hasTotp ? '已配置' : '无';
    const quota = (a.windows || [])
      .map((w) => `${String(w.name).replace(' hours', 'h').replace(' days', 'd')} 剩余${w.remaining}%`)
      .join(' | ');
    let expiryText;
    const subTime = a.subscriptionUntil ? Date.parse(a.subscriptionUntil) : NaN;
    if (!Number.isNaN(subTime)) {
      const d = new Date(subTime);
      const dateText = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const daysLeft = Math.ceil((subTime - Date.now()) / 86400000);
      expiryText = color(daysLeft < 0 ? '31' : daysLeft <= 7 ? '33' : '37', padDisplay(dateText, 12));
    } else {
      expiryText = color('90', padDisplay('-', 12));
    }
    console.log(
      padDisplay(a.email, emailWidth) +
        statusText +
        padDisplay(totp, 12) +
        expiryText +
        padDisplay(String(a.plan || '-'), 8) +
        quota,
    );
    if (a.status !== 'ok' && a.message) {
      console.log(' '.repeat(emailWidth) + color('90', '↳ ' + a.message));
    }
  }
  if (extraCodexAccounts.length) {
    console.log('');
    consoleLog('info', `magpie 中另有 ${extraCodexAccounts.length} 个未在凭据文件中的 Codex 账号: ${extraCodexAccounts.map((x) => x.email).join(', ')}`);
  }
  console.log('');
  const expired = accounts.filter((a) => a.status === 'expired').length;
  const missing = accounts.filter((a) => a.status === 'not_added').length;
  consoleLog(
    expired + missing ? 'warn' : 'success',
    `共 ${accounts.length} 个凭据账号：正常 ${accounts.length - expired - missing}，失效 ${expired}，未添加 ${missing}`,
  );
}

async function main() {
  const { opts, pos } = parseArgs(process.argv.slice(2));
  const cmd = pos[0] || 'gui';
  if (opts.help) {
    printHelp();
    return;
  }
  if (cmd === 'gui') {
    // server.mjs parses its own flags (--no-open, --port).
    await import(path.join(PROJECT_ROOT, 'server.mjs'));
    return;
  }
  if (cmd === 'test') {
    await import(path.join(PROJECT_ROOT, 'test', 'unit.mjs'));
    return;
  }

  const overrides = {};
  if (opts.credentials) overrides.credentialsPath = opts.credentials;
  if (opts.showBrowser) overrides.showBrowser = true;
  const cfg = loadConfig(overrides);

  if (cmd === 'list') {
    await listAccounts(cfg, false);
    return;
  }
  if (cmd === 'check') {
    await listAccounts(cfg, true);
    return;
  }
  if (cmd === 'login') {
    const target = pos[1] || 'expired';
    const credentials = loadAccountsStore(cfg);
    if (!credentials.exists) {
      console.error('找不到账号配置: ' + credentials.filePath);
      process.exit(1);
    }
    let targets = [];
    if (target === 'expired') {
      consoleLog('info', '先检测哪些账号需要重新登录…');
      const res = await refreshAccounts(cfg);
      const cliAccounts = await getAccountsJson(cfg);
      const { accounts } = buildStatuses({
        credentials,
        logins: readLogins(cfg),
        alerts: readAlerts(cfg),
        refreshFailed: res.failed,
        cliAccounts,
      });
      targets = accounts.filter((a) => a.status === 'expired' || a.status === 'not_added');
      if (!targets.length) {
        consoleLog('success', '没有需要重新登录的账号');
        return;
      }
      consoleLog('info', `需要重登: ${targets.map((a) => a.email).join(', ')}`);
    } else if (target === 'all') {
      targets = credentials.accounts;
    } else {
      const acc = credentials.accounts.find((a) => a.emailLower === target.toLowerCase());
      if (!acc) {
        console.error(`凭据文件中找不到账号: ${target}`);
        process.exit(1);
      }
      targets = [acc];
    }

    const runtime = await getMagpieRuntime(cfg);
    if (!runtime.running) {
      consoleLog('warn', '未检测到运行中的 magpie，仍会尝试通过 magpie CLI 登录（需要 magpie 已安装）');
    }
    const runner = new LoginRunner(cfg, {
      log: (text, level = 'info') => consoleLog(level, text),
      onStep: () => {},
      showBrowser: cfg.showBrowser,
      requestEmailCode: async ({ email, timeoutMs, reason }) => {
        if (reason) consoleLog('warn', `[${email}] 自动读取邮箱失败: ${reason}`);
        consoleLog('warn', `[${email}] 登录要求邮箱验证码（Check your inbox），请输入邮件中收到的数字验证码…`);
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        let timer = null;
        try {
          const answer = await Promise.race([
            rl.question('邮箱验证码: '),
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`等待邮箱验证码超时（${Math.round(timeoutMs / 1000)} 秒）`)),
                timeoutMs,
              );
            }),
          ]);
          return String(answer || '').trim();
        } finally {
          if (timer) clearTimeout(timer);
          rl.close();
        }
      },
    });
    let cancelled = false;
    const onSig = async () => {
      if (cancelled) return;
      cancelled = true;
      consoleLog('warn', '收到中断信号，正在停止…');
      await runner.cancel().catch(() => {});
      setTimeout(() => process.exit(130), 300);
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    const results = [];
    for (const acc of targets) {
      if (cancelled) break;
      consoleLog('info', `──────── 开始登录 ${acc.email} ────────`);
      const r = await runner.loginAccountWithRetry(acc);
      results.push(r);
      consoleLog(r.ok ? 'success' : 'error', `${acc.email}: ${r.ok ? '登录成功' : '登录失败 - ' + r.message}`);
      if (cancelled) break;
    }
    await runner.close().catch(() => {});
    const okCount = results.filter((r) => r.ok).length;
    consoleLog(okCount === results.length && results.length ? 'success' : 'warn', `完成: ${okCount}/${results.length} 个账号登录成功`);
    process.exit(okCount === results.length ? 0 : 1);
  }

  console.error('未知命令: ' + cmd);
  printHelp();
  process.exit(1);
}

main().catch((e) => {
  console.error('运行失败:', e.message || e);
  process.exit(1);
});
