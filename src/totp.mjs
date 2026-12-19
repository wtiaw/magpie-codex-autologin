import crypto from 'node:crypto';
import { sleep } from './config.mjs';

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input) {
  const clean = String(input || '')
    .toUpperCase()
    .replace(/[\s=-]/g, '');
  if (!clean) throw new Error('TOTP 密钥为空');
  let bits = '';
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`TOTP 密钥包含非法字符: ${ch}`);
    bits += idx.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

export function totpRemainingSeconds(time = Date.now(), step = 30) {
  const epoch = Math.floor(time / 1000);
  return step - (epoch % step);
}

export function generateTotp(secret, { time = Date.now(), step = 30, digits = 6 } = {}) {
  const key = base32Decode(secret);
  const counter = Math.floor(time / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(codeInt).padStart(digits, '0');
}

function parse2faText(text) {
  const raw = String(text || '');
  const codeMatch = raw.match(/当前验证码为[\s\S]{0,80}?(\d{6})/) || raw.match(/(?<!\d)(\d{6})(?!\d)/);
  const countMatch = raw.match(/倒计时\s*(\d+)\s*s/i);
  return {
    code: codeMatch ? codeMatch[1] : '',
    countdown: countMatch ? Number(countMatch[1]) : 99,
    captcha: /滑动验证|拖动滑块/.test(raw),
  };
}

export class TotpService {
  constructor({ getTotpContext, log = () => {} }) {
    this.getTotpContext = getTotpContext;
    this.log = log;
    this.page = null;
  }

  async ensurePage() {
    const ctx = await this.getTotpContext();
    if (!this.page || this.page.isClosed()) {
      this.page = await ctx.newPage();
    }
    return this.page;
  }

  async getCode(account) {
    if (account.totpSecret) {
      const left = totpRemainingSeconds();
      if (left <= 6) {
        this.log(`本地 TOTP 即将过期，等待 ${left + 1} 秒进入下一个周期`);
        await sleep((left + 1) * 1000);
      }
      return generateTotp(account.totpSecret);
    }
    if (account.totpUrl) {
      return this.fetchFrom2faRun(account.totpUrl);
    }
    throw new Error('该账号未配置 2FA（请填写 2fa.run 链接或 Base32 密钥）');
  }

  async solveSlider(page) {
    const handler = page.locator('.slider .handler').first();
    const slider = page.locator('.slider').first();
    if (!(await handler.count())) return false;
    const box = await handler.boundingBox().catch(() => null);
    const sliderBox = await slider.boundingBox().catch(() => null);
    if (!box || !sliderBox) return false;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(sliderBox.x + sliderBox.width - 2, box.y + box.height / 2, { steps: 24 });
    await page.mouse.up();
    // Wait until the page reloads into the code view.
    for (let i = 0; i < 16; i++) {
      await sleep(500);
      const text = await page.locator('body').innerText().catch(() => '');
      if (/\d{6}/.test(text) && !/滑动验证|拖动滑块/.test(text)) return true;
    }
    return false;
  }

  async fetchFrom2faRun(url) {
    const page = await this.ensurePage();
    let lastCode = '';
    for (let attempt = 1; attempt <= 4; attempt++) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleep(900);
      let parsed = parse2faText(await page.locator('body').innerText().catch(() => ''));
      if (parsed.captcha || (await page.locator('.slider .handler').count())) {
        this.log('2fa.run 需要滑动验证，正在自动完成…');
        await this.solveSlider(page);
        await sleep(300);
        parsed = parse2faText(await page.locator('body').innerText().catch(() => ''));
      }
      if (!parsed.code) {
        this.log(`2fa.run 页面未返回验证码（第 ${attempt} 次重试）`);
        await sleep(1200);
        continue;
      }
      if (parsed.countdown <= 8) {
        this.log(`2fa.run 验证码仅剩 ${parsed.countdown}s，等待刷新获取新验证码`);
        await sleep((parsed.countdown + 2) * 1000);
        // Reload directly; the slider cookie is normally valid now.
        parse2faText('');
        continue;
      }
      lastCode = parsed.code;
      return parsed.code;
    }
    if (lastCode) return lastCode;
    throw new Error('无法从 2fa.run 获取 TOTP 验证码');
  }

  async close() {
    if (this.page) {
      await this.page.close().catch(() => {});
      this.page = null;
    }
  }
}
