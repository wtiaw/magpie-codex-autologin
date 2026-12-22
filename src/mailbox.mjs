import { sleep } from './config.mjs';
import { parseEmailCodeResponse } from './email.mjs';
import { fetchSmsText, pollSmsCode } from './sms.mjs';

const GOOGLE_LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?hl=en&continue=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F0%2F';

export function emailProvider(email) {
  const domain = String(email || '')
    .trim()
    .toLowerCase()
    .split('@')
    .pop();
  if (!domain) return '';
  if (domain === 'gmail.com' || domain === 'googlemail.com') return 'gmail';
  if (domain === 'icloud.com' || domain === 'me.com' || domain === 'mac.com') return 'icloud';
  return 'other';
}

async function pageSnapshot(page) {
  try {
    return await page.evaluate(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      };
      return {
        url: location.href,
        hostname: location.hostname || '',
        title: document.title || '',
        text: (document.body ? document.body.innerText : '').slice(0, 12000),
        inputs: [...document.querySelectorAll('input')]
          .filter(visible)
          .map((el) => ({
            type: el.type || '',
            name: el.name || '',
            id: el.id || '',
            autocomplete: el.getAttribute('autocomplete') || '',
            placeholder: el.placeholder || '',
          })),
        buttons: [...document.querySelectorAll('button,[role=button],a,div[role=link]')]
          .filter(visible)
          .map((el) => (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 120))
          .filter(Boolean),
      };
    });
  } catch {
    return { url: page.url(), hostname: '', title: '', text: '', inputs: [], buttons: [] };
  }
}

async function clickNext(page) {
  const selectors = ['#identifierNext', '#passwordNext', '#totpNext', '#submit', '#next'];
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      await loc.click({ timeout: 6000 }).catch(() => {});
      return true;
    }
  }
  const labels = [/^Next$/i, /^Next\b/i, /^Verify$/i, /^Continue$/i, /^Sign in$/i];
  for (const re of labels) {
    const btn = page.getByRole('button', { name: re }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ timeout: 6000 }).catch(() => {});
      return true;
    }
  }
  return false;
}

async function clickRecaptchaCheckbox(page) {
  for (const frame of page.frames()) {
    if (!/recaptcha\/(?:enterprise\/)?anchor/i.test(frame.url())) continue;
    const box = frame.locator('#recaptcha-anchor, .recaptcha-checkbox').first();
    if (await box.count().catch(() => 0)) {
      await box.click({ timeout: 3000 }).catch(() => {});
      return true;
    }
  }
  return false;
}

async function hasImageChallenge(page) {
  for (const frame of page.frames()) {
    if (!/recaptcha\/(?:enterprise\/)?bframe/i.test(frame.url())) continue;
    const text = await frame.locator('body').innerText().catch(() => '');
    if (/select all|choose all|images matching|click verify|verify you are human/i.test(text)) return true;
  }
  return false;
}

async function clickButtonText(page, text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  for (const candidate of [clean, clean.split('\n')[0].trim()]) {
    if (!candidate) continue;
    const byRole = page.getByRole('button', { name: candidate, exact: false }).first();
    if (await byRole.isVisible().catch(() => false)) {
      await byRole.click({ timeout: 5000 }).catch(() => {});
      return true;
    }
    const byText = page.getByText(candidate, { exact: false }).first();
    if (await byText.isVisible().catch(() => false)) {
      await byText.click({ timeout: 5000 }).catch(() => {});
      return true;
    }
  }
  return false;
}

async function signInGmail(page, ctx, account, { log, totp, smsBaseline, deadline }) {
  let emailFilled = false;
  let passwordFilled = false;
  let lastRecaptchaAt = 0;
  let recaptchaClicks = 0;
  let anotherClicks = 0;
  let totpSubmitted = 0;
  let smsSubmitted = 0;
  let smsBaselineLocal = smsBaseline;

  while (Date.now() < deadline) {
    const snap = await pageSnapshot(page);
    const url = snap.url || page.url();
    if (/mail\.google\.com$/i.test(snap.hostname) || /^https:\/\/mail\.google\.com\//i.test(url)) {
      return true;
    }
    const text = snap.text || '';
    if (/Wrong password/i.test(text)) {
      throw new Error('Gmail 邮箱密码错误，请在账号编辑里填写正确的「邮箱密码」');
    }
    if (/Couldn.t find your Google Account|Couldn’t find your Google Account/i.test(text)) {
      throw new Error('Google 找不到该 Gmail 账号');
    }
    if (/This browser or app may not be secure|browser or app may not be secure/i.test(text)) {
      throw new Error('Google 拒绝了自动化浏览器登录，可尝试开启“显示登录浏览器”或使用邮箱验证码链接');
    }
    if (!/accounts\.google\.com$/i.test(snap.hostname) && !/accounts\.google\.com/i.test(url)) {
      await sleep(1200);
      continue;
    }

    const emailInput = snap.inputs.find((i) => i.type === 'email' || i.name === 'identifier');
    const passwordInput = snap.inputs.find((i) => i.type === 'password');
    const codeInput = snap.inputs.find(
      (i) =>
        i.name === 'totpPin' ||
        i.name === 'idvPin' ||
        i.name === 'Pin' ||
        i.name === 'code' ||
        i.name === 'ca' ||
        i.type === 'tel' ||
        /one-time-code/i.test(i.autocomplete),
    );

    if (emailInput && !emailFilled && !passwordInput) {
      const loc = page.locator('input[type=email], input[name=identifier]').first();
      await loc.fill(account.email);
      emailFilled = true;
      log('正在登录 Gmail：填写邮箱地址');
      if (!(await clickNext(page))) await loc.press('Enter').catch(() => {});
      await sleep(2500);
      continue;
    }

    if (passwordInput && !passwordFilled) {
      const pwd = account.emailPassword || account.password;
      if (!pwd) throw new Error('账号未配置邮箱密码');
      const loc = page.locator('input[type=password]').first();
      await loc.fill(pwd);
      passwordFilled = true;
      log('正在登录 Gmail：填写邮箱密码');
      if (!(await clickNext(page))) await loc.press('Enter').catch(() => {});
      await sleep(4000);
      continue;
    }

    if (/\/challenge\/recaptcha/i.test(url) || /Confirm you.re not a robot|I.m not a robot/i.test(text)) {
      if (Date.now() - lastRecaptchaAt > 9000) {
        lastRecaptchaAt = Date.now();
        recaptchaClicks += 1;
        log('Gmail 登录出现人机验证，正在勾选“我不是机器人”…');
        const clicked = await clickRecaptchaCheckbox(page);
        if (clicked) {
          await sleep(6000);
          if (/\/challenge\/recaptcha/i.test(page.url()) && (await hasImageChallenge(page))) {
            throw new Error('Google 人机验证要求图片选择，自动登录邮箱失败');
          }
          continue;
        }
        if (recaptchaClicks >= 2) throw new Error('Google 人机验证未能自动通过');
      }
      await sleep(1500);
      continue;
    }

    if (codeInput) {
      const wantsTotp = /\/challenge\/totp/i.test(url) || /totp/i.test(codeInput.name) || /authenticator/i.test(text);
      const wantsSms =
        !wantsTotp &&
        Boolean(account.smsUrl) &&
        (/\/challenge\/(iap|ootp|sms)/i.test(url) || /text message|\bSMS\b|phone number|verification code sent/i.test(text));
      if (wantsTotp) {
        if (totpSubmitted >= 2) throw new Error('Gmail 双重验证未通过');
        let code = '';
        try {
          code = await totp.getCode(account);
        } catch (e) {
          throw new Error('生成 Gmail 验证器验证码失败: ' + (e.message || e));
        }
        const selector =
          'input[name=totpPin], input[name=code], input[name=idvPin], input[name=Pin], input[autocomplete="one-time-code"], input[type=tel]';
        await page.locator(selector).first().fill(String(code));
        totpSubmitted += 1;
        log('Gmail 需要双重验证，已填写验证器验证码');
        if (!(await clickNext(page))) await page.keyboard.press('Enter').catch(() => {});
        await sleep(4000);
        continue;
      }
      if (wantsSms) {
        if (smsSubmitted >= 2) throw new Error('Gmail 短信验证未通过');
        log('Gmail 需要短信验证，正在等待短信验证码…');
        const waitMs = Math.max(20000, Math.min(60000, deadline - Date.now()));
        const code = await pollSmsCode({
          smsUrl: account.smsUrl,
          baseline: smsBaselineLocal,
          timeoutMs: waitMs,
          log,
        });
        smsBaselineLocal = await fetchSmsText(account.smsUrl, { requestContext: ctx.request }).catch(() => smsBaselineLocal);
        const selector =
          'input[name=idvPin], input[name=Pin], input[name=code], input[name=ca], input[autocomplete="one-time-code"], input[type=tel]';
        await page.locator(selector).first().fill(String(code));
        smsSubmitted += 1;
        log('已填写 Gmail 短信验证码');
        if (!(await clickNext(page))) await page.keyboard.press('Enter').catch(() => {});
        await sleep(4000);
        continue;
      }
      const another = page.getByRole('button', { name: /Try another way/i }).first();
      if (await another.isVisible().catch(() => false)) {
        await another.click({ timeout: 5000 }).catch(() => {});
        await sleep(2500);
        continue;
      }
      throw new Error('Gmail 需要额外身份验证，自动登录邮箱失败');
    }

    const authOption = snap.buttons.find((t) => /authenticator|验证器/i.test(t) && !/more options/i.test(t));
    const smsOption = snap.buttons.find(
      (t) => /text message|\bSMS\b|Get a verification code at|verification code at|\+\d/i.test(t) && !/email|recovery/i.test(t),
    );
    if (authOption || smsOption) {
      const target = authOption || smsOption;
      log(`Gmail 要求二次验证，选择验证方式: ${target.slice(0, 40)}`);
      if (await clickButtonText(page, target)) {
        await sleep(3000);
        continue;
      }
    }

    const tryAnother = page.getByRole('button', { name: /Try another way/i }).first();
    if (/Check your phone|Tap Yes|Google prompt|notification.*phone|Verify it.s you|2-Step Verification/i.test(text)) {
      if (await tryAnother.isVisible().catch(() => false)) {
        if (anotherClicks >= 2) throw new Error('Gmail 登录需要人工确认，自动登录邮箱失败');
        anotherClicks += 1;
        log('Gmail 要求其他验证方式，正在切换…');
        await tryAnother.click({ timeout: 5000 }).catch(() => {});
        await sleep(2500);
        continue;
      }
    }

    await sleep(1500);
  }
  throw new Error('自动登录 Gmail 超时');
}

async function readGmailCode(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    const query = attempt % 2 === 1 ? 'from:openai newer_than:1d' : 'openai newer_than:1d';
    const searchUrl = 'https://mail.google.com/mail/u/0/#search/' + encodeURIComponent(query);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await sleep(4500);
    const rows = page.locator('tr.zA');
    const count = await rows.count().catch(() => 0);
    if (!count) {
      const mainText = await page.locator('[role="main"]').innerText().catch(() => '');
      const parsed = parseEmailCodeResponse(mainText);
      if (parsed.code) return parsed.code;
      await sleep(2000);
      continue;
    }
    const limit = Math.min(count, 3);
    for (let i = 0; i < limit; i++) {
      const row = page.locator('tr.zA').nth(i);
      const rowText = await row.innerText().catch(() => '');
      await row.click({ timeout: 5000 }).catch(() => {});
      await sleep(2000);
      const subject = await page.locator('h2.hP').first().innerText().catch(() => '');
      const bodies = await page.locator('.a3s').allInnerTexts().catch(() => []);
      const parsed = parseEmailCodeResponse([rowText, subject, ...bodies].join('\n'));
      if (parsed.code) return parsed.code;
      const mainText = await page.locator('[role="main"]').innerText().catch(() => '');
      const fallback = parseEmailCodeResponse(mainText);
      if (fallback.code) return fallback.code;
      await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
      await sleep(1500);
    }
  }
  throw new Error('已登录 Gmail，但未在最近邮件中找到 OpenAI 验证码');
}

export async function autoReadMailboxCode({
  browser,
  account,
  log = () => {},
  totp,
  smsBaseline = '',
  userAgent = '',
  timeoutMs = 120000,
}) {
  const provider = emailProvider(account.email);
  if (provider !== 'gmail') {
    throw new Error(
      provider === 'icloud'
        ? 'iCloud 邮箱请使用 IMAP（Apple ID 的 App 专用密码）自动读取验证码'
        : '暂不支持自动登录该邮箱类型',
    );
  }
  if (!account.emailPassword && !account.password) throw new Error('未配置邮箱密码');
  if (!totp || typeof totp.getCode !== 'function') throw new Error('TOTP 服务不可用');
  const totalMs = Math.max(30000, Number(timeoutMs) || 120000);
  const deadline = Date.now() + totalMs;
  const opts = { viewport: { width: 1280, height: 900 }, locale: 'en-US' };
  if (userAgent) opts.userAgent = userAgent;
  const ctx = await browser.newContext(opts);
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
  const page = await ctx.newPage();
  try {
    log('打开 Gmail 登录页…');
    await page.goto(GOOGLE_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(2500);
    await signInGmail(page, ctx, account, { log, totp, smsBaseline, deadline });
    log('已登录 Gmail，正在查找 OpenAI 验证码邮件…');
    const remaining = Math.max(15000, Math.min(60000, deadline - Date.now()));
    return await readGmailCode(page, remaining);
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function checkGmailAccess({
  browser,
  account,
  log = () => {},
  totp,
  smsBaseline = '',
  userAgent = '',
  timeoutMs = 90000,
}) {
  const provider = emailProvider(account.email);
  if (provider !== 'gmail') {
    throw new Error(
      provider === 'icloud'
        ? 'iCloud 邮箱请使用 IMAP（Apple ID 的 App 专用密码）自动读取验证码'
        : '暂不支持自动登录该邮箱类型',
    );
  }
  if (!account.emailPassword && !account.password) throw new Error('未配置邮箱密码');
  if (!totp || typeof totp.getCode !== 'function') throw new Error('TOTP 服务不可用');
  const totalMs = Math.max(30000, Number(timeoutMs) || 90000);
  const deadline = Date.now() + totalMs;
  const opts = { viewport: { width: 1280, height: 900 }, locale: 'en-US' };
  if (userAgent) opts.userAgent = userAgent;
  const ctx = await browser.newContext(opts);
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
  const page = await ctx.newPage();
  try {
    log('打开 Gmail 登录页验证收信…');
    await page.goto(GOOGLE_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(2500);
    await signInGmail(page, ctx, account, { log, totp, smsBaseline, deadline });
    log('已登录 Gmail，正在确认收件箱可访问…');
    const inboxDeadline = Date.now() + Math.min(30000, Math.max(10000, deadline - Date.now()));
    let lastText = '';
    while (Date.now() < inboxDeadline) {
      const snap = await pageSnapshot(page);
      if (/mail\.google\.com$/i.test(snap.hostname || '') || /^https:\/\/mail\.google\.com\//i.test(snap.url || '')) {
        lastText = snap.text || '';
        const mainCount = await page.locator('div[role="main"], [role="main"]').count().catch(() => 0);
        if (mainCount > 0 && /Inbox|Primary|Compose|Search mail|收件箱|写邮件|搜索邮件/i.test(lastText)) {
          return { ok: true, message: 'Gmail 登录成功，收件箱可正常访问，可以正常收信' };
        }
      }
      await sleep(1000);
    }
    return {
      ok: false,
      message: '已登录 Gmail，但未能确认收件箱页面可访问' + (lastText ? '（页面未显示收件箱内容）' : ''),
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}
