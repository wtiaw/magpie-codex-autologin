import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { PROJECT_ROOT, sleep } from './config.mjs';
import { cleanupDuplicateLogins, findActiveCodexLogin, startAddCodex } from './magpie.mjs';
import { TotpService } from './totp.mjs';
import { fetchSmsText, pollSmsCode } from './sms.mjs';
import {
  fetchEmailCodeText,
  pollEmailCode,
  parseEmailCodeResponse,
  stripHtml,
  summarizeMailMessages,
} from './email.mjs';
import { autoReadMailboxCode, emailProvider, checkGmailAccess } from './mailbox.mjs';
import { findMailbox, mailboxProvider } from './mailboxes.mjs';
import {
  hasOutlookOAuth,
  getOutlookFingerprint,
  pollOutlookCode,
  verifyOutlookMailbox,
  fetchOutlookMessages,
} from './outlook.mjs';
import { getImapFingerprint, pollImapCode, verifyImapMailbox, fetchImapMessages } from './imap.mjs';

const CALLBACK_RE = /^http:\/\/localhost:1455\/auth\/callback/i;

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function readPageInfo(page) {
  try {
    return await page.evaluate(() => {
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      };
      const inputs = [...document.querySelectorAll('input')]
        .filter(isVisible)
        .map((el) => ({
          name: el.name || '',
          type: el.type || '',
          id: el.id || '',
          placeholder: el.placeholder || '',
          value: el.value || '',
          autocomplete: el.getAttribute('autocomplete') || '',
          label: el.getAttribute('aria-label') || '',
          disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
          readOnly: Boolean(el.readOnly),
        }));
      const buttons = [...document.querySelectorAll('button,[role=button],a')]
        .filter(isVisible)
        .map((el) => ({
          tag: el.tagName,
          type: el.getAttribute('type') || '',
          text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 80),
          aria: el.getAttribute('aria-label') || '',
        }));
      return {
        title: document.title || '',
        url: location.href || '',
        bodyText: (document.body ? document.body.innerText : '').slice(0, 5000),
        inputs,
        buttons,
      };
    });
  } catch {
    return { title: '', url: page.url(), bodyText: '', inputs: [], buttons: [] };
  }
}

function findErrorLine(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const pats = [
    /incorrect/i,
    /invalid/i,
    /wrong/i,
    /failed/i,
    /expired/i,
    /try again/i,
    /too many/i,
    /doesn't exist/i,
    /couldn't find/i,
    /not recognized/i,
    /blocked/i,
    /拒绝/,
    /错误/,
    /失败/,
  ];
  for (const line of lines) {
    if (line.length > 160) continue;
    if (pats.some((re) => re.test(line))) return line;
  }
  return '';
}

async function clickContinue(page) {
  const labels = ['Continue', 'Next', 'Verify', 'Submit', 'Authorize', 'Allow', 'Log in', 'Sign in', '继续', '验证'];
  for (const label of labels) {
    const loc = page
      .locator('button[type=submit], button')
      .filter({ hasText: new RegExp('^\\s*' + escapeRegex(label) + '\\s*$', 'i') })
      .first();
    if (await loc.isVisible().catch(() => false)) {
      await loc.click({ timeout: 8000 }).catch(() => {});
      return label;
    }
  }
  const submit = page.locator('button[type=submit]').first();
  if (await submit.isVisible().catch(() => false)) {
    await submit.click({ timeout: 8000 }).catch(() => {});
    return 'submit';
  }
  return '';
}

async function fillInput(page, selector, value, timeout = 8000) {
  try {
    await page.locator(selector).first().fill(String(value ?? ''), { timeout });
    return true;
  } catch {
    return false;
  }
}

async function clickPasswordFallback(page) {
  const re =
    /continue with password|continue using password|use password instead|log ?in with password|sign ?in with password|继续使用密码|使用密码登录|改用密码/i;
  for (const role of ['button', 'link']) {
    const loc = page.getByRole(role, { name: re }).first();
    if (await loc.isVisible().catch(() => false)) {
      await loc.click({ timeout: 5000 }).catch(() => {});
      return true;
    }
  }
  const byText = page.getByText(re).first();
  if (await byText.isVisible().catch(() => false)) {
    await byText.click({ timeout: 5000 }).catch(() => {});
    return true;
  }
  return false;
}

export function isAccountBannedMessage(message) {
  return /账号已被封禁|account_deactivated|account_banned|account_suspended|account_disabled|deleted or deactivated|has been (?:banned|suspended|disabled|deactivated)/i.test(
    String(message || ''),
  );
}

function pickInput(info, kinds) {
  for (const kind of kinds) {
    const hit = info.inputs.find((i) => kind(i));
    if (hit) return hit;
  }
  return null;
}

function errorScreenshotPath(email) {
  const dir = path.join(PROJECT_ROOT, 'logs');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // ignore
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safe = String(email || 'unknown').replace(/[^a-zA-Z0-9._@-]/g, '_');
  return path.join(dir, `error-${safe}-${stamp}.png`);
}

export function isRetryableLoginFailure(message) {
  const m = String(message || '').trim();
  if (!m) return false;
  if (/已取消|取消登录/.test(m)) return false;
  if (
    /邮箱验证码|无法识别验证码类型|凭据文件中没有手机号|凭据文件中没有短信接码链接|获取 2FA 验证码失败|2FA 验证码多次未通过|短信验证码多次未通过/.test(
      m,
    )
  ) {
    return false;
  }
  // 明确的邮箱/密码/手机号被拒绝属于确定性错误，重复提交可能触发风控或锁定。
  if (/^(邮箱步骤失败|密码步骤失败|手机号步骤失败)/.test(m)) {
    if (/incorrect|wrong|invalid|doesn't exist|couldn't find|not recognized|密码错误|账号|账户|locked|锁定/i.test(m)) {
      return false;
    }
    return /try again|稍后再试|稍后重试|temporar|network|connection|timeout|超时|went wrong|请重试|failed/i.test(m);
  }
  return /仍停留在密码页|仍停留在手机号步骤|等待登录回调超时|Cloudflare|安全校验|超时|timeout|net::ERR|Target closed|browser has been closed|页面被关闭|socket hang up|ECONN|ETIMEDOUT|导航|magpie 换取登录令牌失败|等待 magpie 登录链接超时/i.test(
    m,
  );
}

// magpie accounts add 会在后台尝试用 BROWSER（或系统默认浏览器）打开授权链接；
// 我们用内置无头 Chrome 接管登录，所以把 BROWSER 指向一个静默退出的占位程序，
// 避免用户桌面上弹出 ChatGPT 登录页。
function resolveNoopBrowser(cfg) {
  const candidates = [
    process.env.CODEX_AUTOLOGIN_NOOP_BROWSER,
    cfg.noopBrowser,
    path.join(PROJECT_ROOT, 'Magpie Codex 自动重登.exe'),
    path.join(PROJECT_ROOT, 'MagpieCodexAutoLogin.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // try next
    }
  }
  try {
    const dir = path.join(os.tmpdir(), 'magpie-codex-autologin');
    fs.mkdirSync(dir, { recursive: true });
    const cmd = path.join(dir, 'noop-browser.cmd');
    if (!fs.existsSync(cmd)) {
      fs.writeFileSync(cmd, '@echo off\r\nexit /b 0\r\n', 'ascii');
    }
    return cmd;
  } catch {
    return '';
  }
}

export class LoginRunner {
  constructor(cfg, { log = () => {}, onStep = () => {}, showBrowser, requestEmailCode } = {}) {
    this.cfg = cfg;
    this.log = log;
    this.onStep = onStep;
    this.requestEmailCode = typeof requestEmailCode === 'function' ? requestEmailCode : null;
    this.showBrowser = showBrowser === undefined ? cfg.showBrowser : showBrowser;
    this.proxy = cfg.proxy ? { server: cfg.proxy, bypass: 'localhost,127.0.0.1,::1' } : undefined;
    this.browser = null;
    this.browserName = '';
    this.isHeadless = false;
    this.loginUserAgent = '';
    this.totpCtx = null;
    this.totp = new TotpService({ getTotpContext: () => this.getTotpContext(), log: (m) => this.log(m) });
    this.addSession = null;
    this.cancelRequested = false;
    this.awaitingEmailCode = null;
    const configuredAttempts = Number(cfg.loginMaxAttempts);
    this.loginMaxAttempts = Number.isFinite(configuredAttempts) && configuredAttempts > 0
      ? Math.min(5, Math.round(configuredAttempts))
      : 2;
  }

  setLogger(fn) {
    this.log = fn;
    this.totp.log = fn;
  }

  async ensureBrowser() {
    if (this.browser) return this.browser;
    const headless = !this.showBrowser;
    const baseArgs = ['--disable-blink-features=AutomationControlled'];
    if (headless) baseArgs.push('--lang=en-US');
    else baseArgs.push('--window-size=1280,900');
    const baseOpts = {
      headless,
      args: baseArgs,
      ...(this.proxy ? { proxy: this.proxy } : {}),
    };
    const attempts = [
      { channel: 'chrome' },
      { channel: 'msedge' },
      {},
    ];
    const errors = [];
    for (const extra of attempts) {
      try {
        this.browser = await chromium.launch({ ...baseOpts, ...extra });
        this.browserName = extra.channel || 'chromium';
        this.isHeadless = headless;
        if (headless) {
          let major = '130';
          try {
            major = String(this.browser.version()).split('.')[0] || major;
          } catch {
            // ignore
          }
          const platformPart =
            process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'Windows NT 10.0; Win64; x64';
          this.loginUserAgent = `Mozilla/5.0 (${platformPart}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
        } else {
          this.loginUserAgent = '';
        }
        this.log(
          `已启动 ${this.browserName} 浏览器（${headless ? '无头模式，不显示任何浏览器窗口' : '显示窗口'}）`,
          'debug',
        );
        return this.browser;
      } catch (e) {
        errors.push(`${extra.channel || 'chromium'}: ${String(e.message || e).split('\n')[0]}`);
      }
    }
    throw new Error('无法启动浏览器（需要安装 Chrome 或 Edge）: ' + errors.join(' | '));
  }

  async getTotpContext() {
    if (this.totpCtx) return this.totpCtx;
    const browser = await this.ensureBrowser();
    this.totpCtx = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'en-US' });
    return this.totpCtx;
  }

  async cancel() {
    this.cancelRequested = true;
    if (this.awaitingEmailCode) {
      const pending = this.awaitingEmailCode;
      this.awaitingEmailCode = null;
      clearTimeout(pending.timer);
      pending.reject(new Error('已取消登录'));
    }
    if (this.addSession) {
      try {
        this.addSession.kill();
      } catch {
        // ignore
      }
    }
    if (this.browser) {
      const b = this.browser;
      this.browser = null;
      this.totpCtx = null;
      await b.close().catch(() => {});
    }
  }

  async close() {
    await this.totp.close().catch(() => {});
    if (this.totpCtx) {
      await this.totpCtx.close().catch(() => {});
      this.totpCtx = null;
    }
    if (this.browser) {
      const b = this.browser;
      this.browser = null;
      await b.close().catch(() => {});
    }
  }

  async loginAccountWithRetry(account) {
    const total = Math.max(1, Math.min(5, Math.floor(Number(this.loginMaxAttempts) || 2)));
    let last = null;
    for (let attempt = 1; attempt <= total; attempt++) {
      if (attempt > 1) {
        this.log(`[${account.email}] 第 ${attempt - 1} 次尝试失败，1.5 秒后自动重试（第 ${attempt}/${total} 次）…`, 'warn');
        this.onStep('retrying', `自动重试（第 ${attempt}/${total} 次）…`);
        await sleep(1500);
        if (this.cancelRequested) {
          return { ok: false, email: account.email, message: '已取消登录' };
        }
      }
      const result = await this.loginAccount(account);
      last = result;
      if (result && result.ok) return result;
      if (this.cancelRequested) break;
      if (!result || !isRetryableLoginFailure(result.message)) break;
    }
    return last;
  }

  async verifyMailbox(account) {
    const email = account.email;
    if (account.emailCodeUrl) {
      try {
        const text = await fetchEmailCodeText(account.emailCodeUrl);
        if (!String(text || '').trim()) {
          return { ok: false, email, message: '邮箱取件接口返回为空，无法确认收信' };
        }
        const parsed = parseEmailCodeResponse(text);
        if (parsed.empty) {
          return { ok: true, email, message: '邮箱取件接口可正常访问（当前暂无新邮件）' };
        }
        if (parsed.code) {
          return { ok: true, email, message: '邮箱取件接口可正常访问，已读取到 6 位验证码' };
        }
        return { ok: true, email, message: '邮箱取件接口可正常访问（已读取返回内容，未识别到验证码）' };
      } catch (e) {
        return { ok: false, email, message: `邮箱取件接口访问失败: ${e.message || e}` };
      }
    }
    let mailbox = findMailbox(this.cfg, email);
    if (!mailbox && account.emailPassword && emailProvider(email) === 'icloud') {
      mailbox = {
        email: account.email,
        emailLower: email.toLowerCase(),
        password: account.emailPassword,
        clientId: '',
        refreshToken: '',
      };
    }
    const mailboxProv = mailbox ? mailboxProvider(mailbox.email, mailbox) : '';
    if (mailbox && mailboxProv === 'outlook' && hasOutlookOAuth(mailbox)) {
      return this.verifyMailboxEntry(mailbox);
    }
    if (mailbox && mailboxProv === 'icloud') {
      return this.verifyMailboxEntry(mailbox);
    }
    const provider = emailProvider(email);
    if (provider !== 'gmail' && mailboxProv !== 'gmail') {
      return {
        ok: false,
        email,
        message:
          provider === 'icloud'
            ? 'iCloud 邮箱需要在账号编辑的「邮箱密码」或邮箱库中填写 Apple ID 的 App 专用密码后才能自动验证收信（也可配置邮箱验证码链接）'
            : '暂不支持自动验证该邮箱收信，请在账号编辑中配置邮箱验证码链接',
      };
    }
    try {
      const browser = await this.ensureBrowser();
      const mailPassword = (mailbox && mailbox.password) || account.emailPassword || '';
      const mailAccount =
        mailPassword && mailPassword !== (account.emailPassword || '')
          ? { ...account, emailPassword: mailPassword }
          : account;
      const res = await checkGmailAccess({
        browser,
        account: mailAccount,
        log: (m) => this.log(`[${email}] ${m}`),
        totp: this.totp,
        smsBaseline: '',
        userAgent: this.isHeadless ? this.loginUserAgent : '',
        timeoutMs: Math.max(30000, Math.min(120000, (this.cfg.emailCodeTimeoutSec || 180) * 1000)),
      });
      return { ok: Boolean(res.ok), email, message: res.message || 'Gmail 收件箱访问验证完成' };
    } catch (e) {
      return { ok: false, email, message: String(e.message || e) };
    }
  }

  async verifyMailboxEntry(mailbox) {
    const provider = mailboxProvider(mailbox.email, mailbox);
    if (provider === 'outlook') {
      if (!hasOutlookOAuth(mailbox)) {
        return {
          ok: false,
          email: mailbox.email,
          message: 'Outlook/Hotmail 邮箱需要填写 clientid 和刷新令牌才能自动验证收信',
        };
      }
      const res = await verifyOutlookMailbox(this.cfg, mailbox);
      return {
        ok: Boolean(res.ok),
        email: mailbox.email,
        message: res.message || res.error || (res.ok ? 'Outlook 邮箱收信验证通过' : 'Outlook 邮箱验证失败'),
      };
    }
    if (provider === 'gmail') {
      if (!mailbox.password) return { ok: false, email: mailbox.email, message: '邮箱密码为空，无法验证 Gmail' };
      try {
        const browser = await this.ensureBrowser();
        const res = await checkGmailAccess({
          browser,
          account: {
            email: mailbox.email,
            password: mailbox.password,
            emailPassword: mailbox.password,
            totpUrl: '',
            totpSecret: '',
          },
          log: (m) => this.log(`[${mailbox.email}] ${m}`),
          totp: this.totp,
          smsBaseline: '',
          userAgent: this.isHeadless ? this.loginUserAgent : '',
          timeoutMs: Math.max(30000, Math.min(120000, (this.cfg.emailCodeTimeoutSec || 180) * 1000)),
        });
        return { ok: Boolean(res.ok), email: mailbox.email, message: res.message || 'Gmail 收件箱访问验证完成' };
      } catch (e) {
        return { ok: false, email: mailbox.email, message: String(e.message || e) };
      }
    }
    if (provider === 'icloud') {
      if (!mailbox.password) {
        return {
          ok: false,
          email: mailbox.email,
          message: 'iCloud 邮箱密码为空（需填写 Apple ID 的 App 专用密码）',
        };
      }
      const res = await verifyImapMailbox(this.cfg, mailbox);
      return {
        ok: Boolean(res.ok),
        email: mailbox.email,
        message: res.message || res.error || (res.ok ? 'iCloud 邮箱收信验证通过' : 'iCloud 邮箱验证失败'),
      };
    }
    return {
      ok: false,
      email: mailbox.email,
      message: '暂不支持自动验证该邮箱类型，请使用 Gmail / iCloud / Outlook 邮箱库凭据',
    };
  }

  async autoReadMailboxEntryCode(mailbox, { timeoutMs = 45000 } = {}) {
    const provider = mailboxProvider(mailbox.email, mailbox);
    if (provider !== 'gmail') throw new Error('仅 Gmail 支持自动登录读取验证码');
    if (!mailbox.password) throw new Error('邮箱密码为空');
    const browser = await this.ensureBrowser();
    return await autoReadMailboxCode({
      browser,
      account: {
        email: mailbox.email,
        password: mailbox.password,
        emailPassword: mailbox.password,
        totpUrl: '',
        totpSecret: '',
      },
      log: (m) => this.log(`[${mailbox.email}] ${m}`),
      totp: this.totp,
      smsBaseline: '',
      userAgent: this.isHeadless ? this.loginUserAgent : '',
      timeoutMs,
    });
  }

  async readMailboxEntryCode(mailbox) {
    const email = mailbox.email;
    const provider = mailboxProvider(email, mailbox);
    if (provider === 'outlook') {
      if (!hasOutlookOAuth(mailbox)) {
        return {
          ok: false,
          email,
          error: 'Outlook/Hotmail 邮箱需要填写 clientid 和刷新令牌才能读取邮件验证码',
        };
      }
      const res = await fetchOutlookMessages(this.cfg, mailbox, { top: 8 });
      if (!res.ok) return { ok: false, email, error: res.error || 'Outlook 读取邮件失败' };
      const summary = summarizeMailMessages(res.messages);
      return {
        ok: true,
        email,
        provider: 'outlook',
        ...summary,
        message: summary.code
          ? `已识别最新验证码（共读取最近 ${summary.messages.length} 封邮件）`
          : `最近 ${summary.messages.length} 封邮件中暂未识别到 6 位验证码`,
      };
    }
    if (provider === 'icloud') {
      if (!mailbox.password) {
        return { ok: false, email, error: 'iCloud 邮箱密码为空（需填写 Apple ID 的 App 专用密码）' };
      }
      const res = await fetchImapMessages(this.cfg, mailbox, { top: 8 });
      if (!res.ok) return { ok: false, email, error: res.error || 'iCloud 读取邮件失败' };
      const summary = summarizeMailMessages(res.messages);
      return {
        ok: true,
        email,
        provider: 'icloud',
        ...summary,
        message: summary.code
          ? `已识别最新验证码（共读取最近 ${summary.messages.length} 封邮件）`
          : `最近 ${summary.messages.length} 封邮件中暂未识别到 6 位验证码`,
      };
    }
    if (provider === 'gmail') {
      if (!mailbox.password) return { ok: false, email, error: 'Gmail 邮箱密码为空，无法读取验证码' };
      try {
        const code = await this.autoReadMailboxEntryCode(mailbox, { timeoutMs: 45000 });
        return {
          ok: true,
          email,
          provider: 'gmail',
          code,
          matchedMessage: code
            ? { from: 'Gmail', subject: 'OpenAI 验证码邮件', receivedAt: '', snippet: '' }
            : null,
          messages: [],
          message: code ? '已从 Gmail 读取到最新 OpenAI 验证码' : '已登录 Gmail，暂未找到 OpenAI 验证码',
        };
      } catch (e) {
        if (/未在最近邮件中找到.*验证码/.test(String(e.message || e))) {
          return {
            ok: true,
            email,
            provider: 'gmail',
            code: '',
            matchedMessage: null,
            messages: [],
            message: '已登录 Gmail，最近 24 小时邮件中暂未找到 OpenAI 验证码',
          };
        }
        return { ok: false, email, error: String(e.message || e) };
      }
    }
    return {
      ok: false,
      email,
      error: '暂不支持自动读取该邮箱类型的验证码，请使用 Outlook OAuth / iCloud IMAP / Gmail',
    };
  }

  async readAccountMailCode(account) {
    const email = account.email;
    if (account.emailCodeUrl) {
      let text;
      try {
        text = await fetchEmailCodeText(account.emailCodeUrl);
      } catch (firstError) {
        try {
          const context = this.totpCtx || (this.browser ? await this.getTotpContext() : null);
          if (!context?.request) throw firstError;
          text = await fetchEmailCodeText(account.emailCodeUrl, { requestContext: context.request });
        } catch (e) {
          return { ok: false, email, error: String(e.message || e) };
        }
      }
      const parsed = parseEmailCodeResponse(text);
      const snippet = stripHtml(text).slice(0, 200);
      return {
        ok: true,
        email,
        provider: 'link',
        code: parsed.code || '',
        matchedMessage: parsed.code
          ? { from: '邮箱取件接口', subject: '最新取件返回', receivedAt: '', snippet }
          : null,
        messages: snippet
          ? [
              {
                from: '邮箱取件接口',
                subject: parsed.empty ? '暂无新邮件' : '最新取件内容',
                receivedAt: '',
                snippet,
                code: parsed.code || '',
                isOpenAI: true,
              },
            ]
          : [],
        message: parsed.code
          ? '已从邮箱取件链接读取到验证码'
          : parsed.empty
            ? '邮箱取件接口返回暂无新邮件'
            : '已读取邮箱取件接口，暂未识别到 6 位验证码',
      };
    }

    let mailbox = findMailbox(this.cfg, email);
    if (!mailbox && account.emailPassword && emailProvider(email) === 'icloud') {
      mailbox = {
        email,
        emailLower: email.toLowerCase(),
        password: account.emailPassword,
        clientId: '',
        refreshToken: '',
      };
    }
    const mailboxProv = mailbox ? mailboxProvider(mailbox.email, mailbox) : '';
    if (mailbox && (mailboxProv === 'outlook' || mailboxProv === 'icloud')) {
      return this.readMailboxEntryCode(mailbox);
    }
    if (emailProvider(email) === 'gmail' || mailboxProv === 'gmail') {
      const mailPassword = (mailbox && mailbox.password) || account.emailPassword || account.password || '';
      if (!mailPassword) {
        return { ok: false, email, error: 'Gmail 邮箱密码为空，无法读取验证码' };
      }
      try {
        const code = await this.autoReadMailboxEntryCode(
          { email, emailLower: email.toLowerCase(), password: mailPassword, clientId: '', refreshToken: '' },
          { timeoutMs: 45000 },
        );
        return {
          ok: true,
          email,
          provider: 'gmail',
          code,
          matchedMessage: code
            ? { from: 'Gmail', subject: 'OpenAI 验证码邮件', receivedAt: '', snippet: '' }
            : null,
          messages: [],
          message: code ? '已从 Gmail 读取到最新 OpenAI 验证码' : '已登录 Gmail，暂未找到 OpenAI 验证码',
        };
      } catch (e) {
        if (/未在最近邮件中找到.*验证码/.test(String(e.message || e))) {
          return {
            ok: true,
            email,
            provider: 'gmail',
            code: '',
            matchedMessage: null,
            messages: [],
            message: '已登录 Gmail，最近 24 小时邮件中暂未找到 OpenAI 验证码',
          };
        }
        return { ok: false, email, error: String(e.message || e) };
      }
    }
    return {
      ok: false,
      email,
      error: '请配置 iCloud Apple ID 的 App 专用密码、Outlook OAuth，或账号邮箱验证码链接后再读取验证码',
    };
  }

  waitForEmailCode(email, timeoutMs, reason = '') {
    if (this.awaitingEmailCode) {
      const previous = this.awaitingEmailCode;
      this.awaitingEmailCode = null;
      clearTimeout(previous.timer);
      previous.reject(new Error('新的邮箱验证码请求已开始'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.awaitingEmailCode && this.awaitingEmailCode.timer === timer) {
          this.awaitingEmailCode = null;
        }
        reject(new Error(`等待邮箱验证码超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }, timeoutMs);
      this.awaitingEmailCode = { email, requestedAt: Date.now(), reason: String(reason || ''), timer, resolve, reject };
    });
  }

  submitEmailCode(code) {
    const clean = String(code == null ? '' : code).replace(/\D/g, '');
    if (!/^\d{4,8}$/.test(clean)) return { ok: false, error: '请输入邮箱中收到的数字验证码' };
    const pending = this.awaitingEmailCode;
    if (!pending) return { ok: false, error: '当前没有等待输入的邮箱验证码' };
    this.awaitingEmailCode = null;
    clearTimeout(pending.timer);
    pending.resolve(clean);
    return { ok: true };
  }

  async loginAccount(account) {
    const email = account.email;
    this.cancelRequested = false;
    this.onStep('preparing', `准备登录 ${email}`);
    let ctx = null;
    let page = null;
    let add = null;
    try {
      const browser = await this.ensureBrowser();
      let mailboxEntry = findMailbox(this.cfg, email);
      if (!mailboxEntry && account.emailPassword && emailProvider(email) === 'icloud') {
        mailboxEntry = {
          email: account.email,
          emailLower: email.toLowerCase(),
          password: account.emailPassword,
          clientId: '',
          refreshToken: '',
        };
      }
      const mailboxProv = mailboxEntry ? mailboxProvider(mailboxEntry.email, mailboxEntry) : '';
      let outlookBaseline = '';
      let imapBaseline = '';
      if (mailboxEntry && mailboxProv === 'outlook' && hasOutlookOAuth(mailboxEntry)) {
        outlookBaseline = await getOutlookFingerprint(this.cfg, mailboxEntry).catch(() => '');
      }
      if (mailboxEntry && mailboxProv === 'icloud') {
        imapBaseline = await getImapFingerprint(this.cfg, mailboxEntry).catch(() => '');
      }
      this.log(`[${email}] 启动 magpie 登录流程…`);
      this.onStep('requesting-url', '向 magpie 请求登录链接…');
      const noopBrowser = resolveNoopBrowser(this.cfg);
      if (noopBrowser) {
        this.log(`[${email}] 已禁止 magpie 弹出系统默认浏览器，仅由内置自动化浏览器完成登录`, 'debug');
      }
      add = await startAddCodex(this.cfg, {
        env: noopBrowser ? { BROWSER: noopBrowser } : undefined,
        onOutput: (line) => {
          if (/^https:\/\/auth\.openai\.com\/oauth\/authorize/i.test(line)) {
            this.log(`[${email}] magpie 已生成 OpenAI 授权链接`, 'debug');
          } else if (/Paste its whole address|Finish signing in/i.test(line)) {
            this.log(`[${email}] ${line}`, 'debug');
          } else if (/added|signed in|error|failed/i.test(line)) {
            this.log(`[${email}] magpie: ${line}`, 'debug');
          }
        },
      });
      this.addSession = add;
      this.log(`[${email}] 已获取授权链接，正在打开登录页…`);
      this.onStep('opening', '打开 OpenAI 登录页…');

      const contextOptions = { viewport: { width: 1280, height: 900 }, locale: 'en-US' };
      if (this.isHeadless && this.loginUserAgent) contextOptions.userAgent = this.loginUserAgent;
      ctx = await browser.newContext(contextOptions);
      await ctx.addInitScript(() => {
        try {
          Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
          Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
          Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
          Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
        } catch {
          // ignore
        }
      });
      page = await ctx.newPage();

      let smsBaseline = '';
      if (account.smsUrl) {
        smsBaseline = await fetchSmsText(account.smsUrl, { requestContext: ctx.request }).catch(() => '');
      }
      let emailCodeBaseline = '';
      if (account.emailCodeUrl) {
        emailCodeBaseline = await fetchEmailCodeText(account.emailCodeUrl, { requestContext: ctx.request }).catch(() => '');
      }

      let callbackUrl = '';
      const onRequest = (req) => {
        const u = req.url();
        if (!callbackUrl && CALLBACK_RE.test(u) && u.includes('code=')) {
          callbackUrl = u;
          this.log(`[${email}] 已捕获 localhost 回调地址`, 'success');
          this.onStep('callback', '已捕获 localhost 回调地址');
        }
      };
      page.on('request', onRequest);

      await page.goto(add.url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => {
        this.log(`[${email}] 打开授权页时出现导航提示: ${String(e.message || e).split('\n')[0]}`, 'debug');
      });

      const timeoutMs = Math.max(60, this.cfg.loginTimeoutSec || 120) * 1000;
      let deadline = Date.now() + timeoutMs;

      let emailSubmitted = false;
      let emailSubmittedAt = 0;
      let passwordSubmitted = false;
      let passwordSubmittedAt = 0;
      let passwordAttempts = 0;
      let lastTotpSubmitAt = 0;
      let totpAttempts = 0;
      let smsAttempts = 0;
      let lastSmsSubmitAt = 0;
      let emailCodeAttempts = 0;
      let lastEmailCodeSubmitAt = 0;
      let mailboxAutoAttempted = false;
      let phoneSubmitted = false;
      let phoneSubmittedAt = 0;
      let phoneAttempts = 0;
      let lastCfClickAt = 0;
      let lastPasswordFallbackAt = 0;
      let passwordFallbackClicks = 0;
      let consentClicks = 0;
      let lastNotice = '';
      let lastNoticeAt = 0;
      let lastInfo = { title: '', url: page.url(), bodyText: '', inputs: [], buttons: [] };
      let resumeNote = '';

      const notice = (msg, level = 'info') => {
        const now = Date.now();
        if (msg === lastNotice && now - lastNoticeAt < 12000) return;
        lastNotice = msg;
        lastNoticeAt = now;
        this.log(`[${email}] ${msg}`, level);
      };

      while (!callbackUrl && Date.now() < deadline) {
        if (this.cancelRequested) throw new Error('已取消登录');
        if (page.isClosed()) throw new Error('登录页面被关闭');
        const info = await readPageInfo(page);
        lastInfo = info;
        const curUrl = info.url || page.url();
        if (!callbackUrl && CALLBACK_RE.test(curUrl) && curUrl.includes('code=')) {
          callbackUrl = curUrl;
          this.log(`[${email}] 已从当前页面地址捕获 localhost 回调`, 'success');
          break;
        }
        const text = info.bodyText || '';
        const title = info.title || '';
        const hay = `${title}\n${text}`;

        const emailInput = pickInput(info, [(i) => i.type === 'email', (i) => i.name === 'email', (i) => i.autocomplete === 'email']);
        const passwordInput = pickInput(info, [(i) => i.type === 'password', (i) => i.name === 'current-password']);
        const codeInput = pickInput(info, [(i) => i.name === 'code', (i) => i.autocomplete === 'one-time-code']);
        const phoneInput = pickInput(info, [(i) => i.type === 'tel', (i) => /phone/i.test(i.name), (i) => /phone/i.test(i.placeholder)]);

        // 0) OpenAI 认证错误页（例如账号被停用/删除、登录被撤销）
        if (
          !emailInput &&
          !passwordInput &&
          (/Authentication Error/i.test(hay) ||
            /error_code:/i.test(hay) ||
            /account_deactivated|deleted or deactivated|You do not have an account|has been (?:banned|suspended|disabled|deactivated)/i.test(
              hay,
            ))
        ) {
          const codeMatch = text.match(/error_code:\s*([a-z0-9_]+)/i);
          const errorCode = codeMatch ? codeMatch[1] : '';
          const combined = `${errorCode} ${text}`;
          let reason = '当前账号无法完成登录';
          if (
            errorCode === 'account_deactivated' ||
            /deleted or deactivated|You do not have an account/i.test(combined)
          ) {
            reason = '账号已被封禁或停用（账号已删除/停用）';
          } else if (
            /account_banned|account_suspended|account_disabled|has been (?:banned|suspended|disabled)/i.test(combined)
          ) {
            reason = '账号已被封禁或停用';
          } else if (/revoked/i.test(combined)) {
            reason = '登录已被撤销';
          }
          throw new Error(`OpenAI 登录被拒绝${errorCode ? '（' + errorCode + '）' : ''}: ${reason}`);
        }

        // 1) Cloudflare / security verification interstitial
        if (!emailInput && !passwordInput && /Just a moment|Performing security verification|Verify you are human|Checking your browser|Cloudflare/i.test(hay)) {
          notice('OpenAI 正在进行 Cloudflare 安全校验，等待自动通过…');
          this.onStep('cloudflare', '等待 Cloudflare 安全校验通过…');
          if (Date.now() - lastCfClickAt > 4000) {
            lastCfClickAt = Date.now();
            for (const frame of page.frames()) {
              if (!/challenges\.cloudflare\.com/i.test(frame.url())) continue;
              const box = frame.locator('input[type=checkbox], label').first();
              if (await box.count().catch(() => 0)) {
                await box.click({ timeout: 1500 }).catch(() => {});
              }
            }
          }
          await sleep(700);
          continue;
        }

        // 2) Email step
        const passwordFallbackRe =
          /continue with password|continue using password|use password instead|log ?in with password|sign ?in with password|继续使用密码|使用密码登录|改用密码/i;
        const hasPasswordFallback = (info.buttons || []).some((b) =>
          passwordFallbackRe.test(`${b.text || ''} ${b.aria || ''}`),
        );
        if (
          hasPasswordFallback &&
          !emailInput &&
          !passwordInput &&
          passwordFallbackClicks < 2 &&
          Date.now() - lastPasswordFallbackAt > 3000
        ) {
          lastPasswordFallbackAt = Date.now();
          this.log(`[${email}] 检测到“继续使用密码”选项，切换到密码登录…`, 'info');
          this.onStep('password-fallback', '切换到密码登录');
          if (await clickPasswordFallback(page)) {
            passwordFallbackClicks += 1;
            passwordSubmitted = false;
            passwordAttempts = 0;
            passwordSubmittedAt = 0;
            totpAttempts = 0;
            lastTotpSubmitAt = 0;
            emailCodeAttempts = 0;
            lastEmailCodeSubmitAt = 0;
            mailboxAutoAttempted = false;
            await sleep(1500);
            continue;
          }
        }

        if (emailInput && !passwordInput) {
          if (!emailSubmitted) {
            await page.locator('input[type=email], input[name=email], input[autocomplete=email]').first().fill(email);
            await clickContinue(page);
            emailSubmitted = true;
            emailSubmittedAt = Date.now();
            this.log(`[${email}] 已填写邮箱，等待密码页…`, 'info');
            this.onStep('email', '已填写邮箱');
            await sleep(1000);
            continue;
          }
          if (Date.now() - emailSubmittedAt > 6000) {
            const err = findErrorLine(text);
            if (err) throw new Error('邮箱步骤失败: ' + err);
          }
          await sleep(600);
          continue;
        }

        // 3) Password step
        if (passwordInput) {
          if (!passwordSubmitted) {
            await page.locator('input[type=password]').first().fill(account.password);
            await clickContinue(page);
            passwordSubmitted = true;
            passwordSubmittedAt = Date.now();
            passwordAttempts = 1;
            this.log(`[${email}] 已填写密码，等待 2FA 验证…`, 'info');
            this.onStep('password', '已填写密码');
            await sleep(1200);
            continue;
          }
          const sincePassword = Date.now() - passwordSubmittedAt;
          if (sincePassword > 5000) {
            const err = findErrorLine(text);
            if (err) throw new Error('密码步骤失败: ' + err);
            // 提交后页面没有报错却仍停在密码输入框，可能是页面加载/遮罩导致首次点击未生效，再提交一次
            if (passwordAttempts < 2) {
              await page.locator('input[type=password]').first().fill(account.password);
              await clickContinue(page);
              passwordAttempts += 1;
              passwordSubmittedAt = Date.now();
              this.log(`[${email}] 密码提交后页面未跳转，重新提交密码（第 ${passwordAttempts} 次尝试）…`, 'warn');
              this.onStep('password', '重新提交密码');
              await sleep(1000);
              continue;
            }
            if (sincePassword > 12000) {
              throw new Error('提交密码后页面仍停留在密码页，可能密码错误或需要人工处理');
            }
          }
          await sleep(600);
          continue;
        }

        // 4) Phone number step
        if (phoneInput && !codeInput) {
          if (!account.phone) throw new Error('登录需要填写手机号，但凭据文件中没有手机号');
          const digits = account.phone.replace(/\D/g, '');
          const phoneCandidates = [account.phone];
          if (digits.startsWith('1') && digits.length === 11) phoneCandidates.push(digits.slice(1));
          phoneCandidates.push(digits);
          if (!phoneSubmitted || (Date.now() - phoneSubmittedAt > 5000 && phoneAttempts < phoneCandidates.length)) {
            if (phoneSubmitted) {
              const err = findErrorLine(text);
              this.log(`[${email}] 手机号提交后页面未跳转${err ? ': ' + err : ''}，尝试其他格式…`, 'warn');
            }
            const value = phoneCandidates[Math.min(phoneAttempts, phoneCandidates.length - 1)];
            await page.locator('input[type=tel], input[name*=phone i], input[placeholder*=phone i]').first().fill(value);
            await clickContinue(page);
            phoneAttempts += 1;
            phoneSubmitted = true;
            phoneSubmittedAt = Date.now();
            this.log(`[${email}] 已提交手机号，等待短信验证码…`, 'info');
            this.onStep('phone', '已提交手机号');
            await sleep(1200);
            continue;
          }
          if (phoneSubmitted && phoneAttempts >= phoneCandidates.length && Date.now() - phoneSubmittedAt > 8000) {
            const err = findErrorLine(text);
            if (err) throw new Error('手机号步骤失败: ' + err);
            if (Date.now() - phoneSubmittedAt > 15000) {
              throw new Error('提交手机号后页面仍停留在手机号步骤');
            }
          }
          await sleep(600);
          continue;
        }

        // 5) One-time / MFA code step
        if (codeInput || /mfa-challenge/i.test(curUrl) || /Check your authenticator app|Enter the current 6-digit code/i.test(hay)) {
          const isAuthenticator =
            /authenticator app|authenticator|google authenticator|身份验证器|验证器/i.test(hay) ||
            /mfa-challenge/i.test(curUrl) ||
            /Check your authenticator/i.test(title);
          if (isAuthenticator) {
            if (!codeInput) {
              notice('等待 2FA 验证结果（页面切换中）…');
              await sleep(500);
              continue;
            }
            if (codeInput.disabled || codeInput.readOnly) {
              notice('OpenAI 正在验证 2FA 验证码，等待页面跳转…');
              await sleep(600);
              continue;
            }
            if (Date.now() - lastTotpSubmitAt < 3500) {
              await sleep(500);
              continue;
            }
            const err = findErrorLine(text);
            if (totpAttempts > 0) {
              if (!err) {
                notice('OpenAI 正在验证 2FA 验证码，等待页面跳转…');
                await sleep(700);
                continue;
              }
              this.log(`[${email}] 上次 2FA 验证码未通过: ${err}`, 'warn');
            }
            if (totpAttempts >= 4) throw new Error(`2FA 验证码多次未通过${err ? ': ' + err : ''}`);
            this.onStep('totp', '获取 2FA 验证码…');
            let code;
            try {
              code = await this.totp.getCode(account);
            } catch (e) {
              throw new Error('获取 2FA 验证码失败: ' + e.message);
            }
            if (this.cancelRequested) throw new Error('已取消登录');
            const filled = await fillInput(page, 'input[name=code], input[autocomplete=one-time-code]', code);
            if (!filled) {
              notice('2FA 验证码输入框暂不可用，等待页面恢复…');
              await sleep(700);
              continue;
            }
            await clickContinue(page);
            totpAttempts += 1;
            lastTotpSubmitAt = Date.now();
            this.log(`[${email}] 已填写 2FA 验证码（第 ${totpAttempts} 次尝试），等待跳转…`, 'info');
            this.onStep('totp-submitted', '已提交 2FA 验证码');
            await sleep(900);
            continue;
          }

          // Not an authenticator code: decide between SMS / email code
          const smsLike =
            /text message|SMS|sent .*phone|sent to your phone|phone number|手机|短信/i.test(hay) ||
            (Boolean(account.smsUrl) && !/email|inbox|邮箱|邮件/i.test(hay));
          const emailLike = /email|inbox|邮箱|邮件/i.test(hay);
          if (smsLike && !emailLike) {
            if (!account.smsUrl) throw new Error('登录需要短信验证码，但凭据文件中没有短信接码链接');
            if (!codeInput) {
              notice('等待短信验证码输入框…');
              await sleep(500);
              continue;
            }
            if (codeInput.disabled || codeInput.readOnly) {
              notice('OpenAI 正在验证短信验证码，等待页面跳转…');
              await sleep(600);
              continue;
            }
            if (Date.now() - lastSmsSubmitAt < 5000) {
              await sleep(500);
              continue;
            }
            if (smsAttempts > 0) {
              const err = findErrorLine(text);
              if (!err) {
                notice('OpenAI 正在验证短信验证码，等待页面跳转…');
                await sleep(700);
                continue;
              }
              this.log(`[${email}] 上次短信验证码未通过: ${err}`, 'warn');
            }
            if (smsAttempts >= 3) throw new Error('短信验证码多次未通过');
            this.onStep('sms', '等待短信验证码…');
            const code = await pollSmsCode({
              smsUrl: account.smsUrl,
              baseline: smsBaseline,
              timeoutMs: (this.cfg.smsTimeoutSec || 120) * 1000,
              requestContext: ctx.request,
              log: (m) => this.log(`[${email}] ${m}`),
            });
            const filled = await fillInput(page, 'input[name=code], input[autocomplete=one-time-code]', code);
            if (!filled) {
              notice('短信验证码输入框暂不可用，等待页面恢复…');
              await sleep(700);
              continue;
            }
            await clickContinue(page);
            smsAttempts += 1;
            lastSmsSubmitAt = Date.now();
            // 让下一次重试忽略已经消费过的这条短信
            smsBaseline = await fetchSmsText(account.smsUrl, { requestContext: ctx.request }).catch(() => smsBaseline);
            this.log(`[${email}] 已填写短信验证码（第 ${smsAttempts} 次尝试）`, 'info');
            this.onStep('sms-submitted', '已提交短信验证码');
            await sleep(900);
            continue;
          }
          if (emailLike) {
            if (!codeInput) {
              notice('等待邮箱验证码输入框…');
              await sleep(500);
              continue;
            }
            if (codeInput.disabled || codeInput.readOnly) {
              notice('OpenAI 正在验证邮箱验证码，等待页面跳转…');
              await sleep(600);
              continue;
            }
            if (Date.now() - lastEmailCodeSubmitAt < 5000) {
              await sleep(500);
              continue;
            }
            const err = findErrorLine(text);
            if (emailCodeAttempts > 0) {
              if (!err) {
                notice('OpenAI 正在验证邮箱验证码，等待页面跳转…');
                await sleep(700);
                continue;
              }
              this.log(`[${email}] 上次邮箱验证码未通过: ${err}`, 'warn');
            }
            if (emailCodeAttempts >= 3) throw new Error('邮箱验证码多次未通过');
            const emailTimeoutMs = Math.max(30, this.cfg.emailCodeTimeoutSec || 180) * 1000;
            this.onStep('email-code', '等待邮箱验证码…');
            let code = '';
            let autoError = '';
            if (account.emailCodeUrl) {
              this.log(`[${email}] 正在通过邮箱验证码链接自动获取验证码…`, 'info');
              code = await pollEmailCode({
                emailCodeUrl: account.emailCodeUrl,
                baseline: emailCodeBaseline,
                timeoutMs: emailTimeoutMs,
                requestContext: ctx.request,
                log: (m) => this.log(`[${email}] ${m}`),
              });
              emailCodeBaseline = await fetchEmailCodeText(account.emailCodeUrl, { requestContext: ctx.request }).catch(
                () => emailCodeBaseline,
              );
            } else {
              let outlookTried = false;
              let imapTried = false;
              if (mailboxEntry && mailboxProv === 'outlook' && hasOutlookOAuth(mailboxEntry)) {
                outlookTried = true;
                try {
                  this.log(`[${email}] 正在通过邮箱库 Outlook OAuth 自动读取验证码…`, 'info');
                  this.onStep('email-code', '正在通过 Outlook 邮箱读取验证码…');
                  code = await pollOutlookCode(this.cfg, mailboxEntry, {
                    baseline: outlookBaseline,
                    timeoutMs: emailTimeoutMs,
                    log: (m) => this.log(`[${email}] ${m}`),
                  });
                  outlookBaseline = await getOutlookFingerprint(this.cfg, mailboxEntry).catch(() => outlookBaseline);
                  if (code) {
                    this.log(`[${email}] 已从 Outlook 邮箱读取到验证码`, 'success');
                    this.onStep('email-code', '已自动读取邮箱验证码');
                  }
                } catch (e) {
                  autoError = String(e.message || e);
                  this.log(`[${email}] 通过 Outlook 邮箱自动读取验证码失败: ${autoError}，改为手动输入验证码`, 'warn');
                }
              }
              if (!code && mailboxEntry && mailboxProv === 'icloud') {
                imapTried = true;
                try {
                  this.log(`[${email}] 正在通过邮箱库 iCloud IMAP 自动读取验证码…`, 'info');
                  this.onStep('email-code', '正在通过 iCloud 邮箱读取验证码…');
                  code = await pollImapCode(this.cfg, mailboxEntry, {
                    baseline: imapBaseline,
                    timeoutMs: emailTimeoutMs,
                    log: (m) => this.log(`[${email}] ${m}`),
                  });
                  imapBaseline = await getImapFingerprint(this.cfg, mailboxEntry).catch(() => imapBaseline);
                  if (code) {
                    this.log(`[${email}] 已从 iCloud 邮箱读取到验证码`, 'success');
                    this.onStep('email-code', '已自动读取邮箱验证码');
                  }
                } catch (e) {
                  autoError = String(e.message || e);
                  this.log(`[${email}] 通过 iCloud 邮箱自动读取验证码失败: ${autoError}，改为手动输入验证码`, 'warn');
                }
              }
              if (!code && this.cfg.autoReadEmailCode !== false && !mailboxAutoAttempted) {
                mailboxAutoAttempted = true;
                const provider = emailProvider(account.email);
                if (provider === 'gmail' || mailboxProv === 'gmail') {
                  try {
                    this.log(`[${email}] 默认自动模式：正在自动登录 Gmail 邮箱获取验证码…`, 'info');
                    this.onStep('email-code', '正在自动登录 Gmail 获取验证码…');
                    const mailAccount =
                      mailboxEntry && mailboxEntry.password && mailboxProv === 'gmail'
                        ? { ...account, emailPassword: mailboxEntry.password }
                        : account;
                    code = await autoReadMailboxCode({
                      browser,
                      account: mailAccount,
                      log: (m) => this.log(`[${email}] ${m}`),
                      totp: this.totp,
                      smsBaseline,
                      userAgent: this.isHeadless ? this.loginUserAgent : '',
                      timeoutMs: emailTimeoutMs,
                    });
                    if (code) {
                      this.log(`[${email}] 已自动从 Gmail 读取到验证码`, 'success');
                      this.onStep('email-code', '已自动读取邮箱验证码');
                    }
                  } catch (e) {
                    autoError = String(e.message || e);
                    this.log(`[${email}] 自动登录 Gmail 获取验证码失败: ${autoError}，改为手动输入验证码`, 'warn');
                  }
                } else if (!outlookTried && !imapTried && provider) {
                  autoError =
                    mailboxProv === 'outlook'
                      ? 'Outlook 邮箱需要填写 clientid 和刷新令牌才能自动读取验证码'
                      : provider === 'icloud'
                        ? 'iCloud 邮箱需要在邮箱库或账号邮箱密码中填写 Apple ID 的 App 专用密码才能自动读取验证码'
                        : '暂不支持自动登录该邮箱类型';
                  this.log(`[${email}] ${autoError}，改为手动输入验证码`, 'warn');
                }
              }
              if (!code) {
                this.log(`[${email}] 登录要求邮箱验证码（Check your inbox），请在界面输入收到的数字验证码…`, 'warn');
                this.onStep('email-code', '等待输入邮箱验证码…');
                code = this.requestEmailCode
                  ? await this.requestEmailCode({
                      email,
                      account,
                      attempt: emailCodeAttempts + 1,
                      timeoutMs: emailTimeoutMs,
                      reason: autoError,
                    })
                  : await this.waitForEmailCode(email, emailTimeoutMs, autoError);
              }
            }
            if (this.cancelRequested) throw new Error('已取消登录');
            const cleanCode = String(code || '').replace(/\D/g, '');
            if (!/^\d{4,8}$/.test(cleanCode)) throw new Error('邮箱验证码格式无效');
            // 等待人工输入可能超过常规登录超时，提交前把剩余时间补回来
            deadline = Math.max(deadline, Date.now() + 90000);
            const filled = await fillInput(page, 'input[name=code], input[autocomplete=one-time-code]', cleanCode);
            if (!filled) {
              notice('邮箱验证码输入框暂不可用，等待页面恢复…');
              await sleep(700);
              continue;
            }
            await clickContinue(page);
            emailCodeAttempts += 1;
            lastEmailCodeSubmitAt = Date.now();
            this.log(`[${email}] 已填写邮箱验证码（第 ${emailCodeAttempts} 次尝试），等待跳转…`, 'info');
            this.onStep('email-code-submitted', '已提交邮箱验证码');
            await sleep(900);
            continue;
          }
          throw new Error(`登录要求输入验证码，但无法识别验证码类型（${title || curUrl}）`);
        }

        // 6) Consent / authorization page
        if (/authorize|consent|授权/i.test(curUrl) && consentClicks < 4) {
          const clicked = await clickContinue(page);
          if (clicked) {
            consentClicks += 1;
            this.log(`[${email}] 已点击授权页按钮 "${clicked}"，等待回调…`, 'info');
            await sleep(1200);
            continue;
          }
        }

        // 7) Something else: surface a hint now and then
        notice(`等待页面变化（${title || '无标题'}）`, 'debug');
        await sleep(700);
      }

      if (!callbackUrl) {
        if (page) {
          await page.screenshot({ path: errorScreenshotPath(email) }).catch(() => {});
        }
        const err = findErrorLine(lastInfo.bodyText);
        throw new Error(
          `等待登录回调超时，当前页面「${lastInfo.title || '未知'}」${err ? ': ' + err : ''}${resumeNote}`,
        );
      }

      this.onStep('exchanging', '把回调地址回填给 magpie，等待换取令牌…');
      add.submitCallback(callbackUrl);
      this.log(`[${email}] 已将 localhost 回调地址回填给 magpie，等待其完成登录…`, 'info');
      const done = await add.waitDone(60000);
      if (!done.ok) {
        const tail = String(done.output || '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => s && !/^https?:\/\//i.test(s) && !/OAuth|Finish signing in/i.test(s))
          .slice(-3)
          .join(' | ');
        throw new Error(`magpie 换取登录令牌失败${done.timeout ? '（超时）' : ''}${tail ? ': ' + tail : ''}`);
      }
      this.log(`[${email}] 登录成功，magpie 已更新账号${done.addedEmail ? ': ' + done.addedEmail : ''}`, 'success');
      const active = findActiveCodexLogin(this.cfg, done.addedEmail || email);
      const cleanup = active.accountId
        ? cleanupDuplicateLogins(this.cfg, { accountId: active.accountId, activeUser: active.activeUser })
        : { removed: 0, skipped: true, reason: active.error || '无法确认新登录账号' };
      if (cleanup.removed) {
        this.log(`[${email}] 已清理 ${cleanup.removed} 条同账号的旧失效记录，Magpie 将使用当前登录`, 'info');
      } else if (cleanup.error) {
        this.log(`[${email}] 清理 Magpie 旧失效记录失败: ${cleanup.error}`, 'warn');
      } else if (cleanup.skipped) {
        this.log(`[${email}] 已登录，但未清理旧记录: ${cleanup.reason}`, 'warn');
      }
      this.onStep('done', '登录成功');
      return {
        ok: true,
        email,
        addedEmail: done.addedEmail || email,
        message: '登录成功',
        removedUsers: cleanup.removedUsers || [],
      };
    } catch (e) {
      const message = String(e.message || e);
      this.log(`[${email}] 登录失败: ${message}`, 'error');
      this.onStep('error', message);
      if (add && !add.exited) {
        try {
          add.kill();
        } catch {
          // ignore
        }
      }
      return { ok: false, email, message };
    } finally {
      if (this.awaitingEmailCode) {
        const pending = this.awaitingEmailCode;
        this.awaitingEmailCode = null;
        clearTimeout(pending.timer);
        pending.reject(new Error('登录已结束'));
      }
      if (this.addSession === add) this.addSession = null;
      if (ctx) await ctx.close().catch(() => {});
    }
  }
}
