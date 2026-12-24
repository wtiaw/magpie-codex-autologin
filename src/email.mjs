import { sleep } from './config.mjs';

function extractSixDigitCodes(text) {
  return [...String(text || '').matchAll(/(?<!\d)(\d{6})(?!\d)/g)].map((m) => m[1]);
}

function extractCodeFromText(text) {
  const raw = String(text || '');
  if (!raw) return '';
  const keywordRe =
    /(?:verification\s*code|one[- ]time\s*(?:code|password)|login\s*code|security\s*code|verification|passcode|code|otp|验证码|校验码|动态码)[^\d]{0,80}(\d{6})(?!\d)/gi;
  const near = [...raw.matchAll(keywordRe)].map((m) => m[1]);
  if (near.length) return near[near.length - 1];
  const lines = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/openai|chatgpt|verification|verify|sign[- ]?in|code|验证码/i.test(lines[i])) {
      const codes = extractSixDigitCodes(lines[i]);
      if (codes.length) return codes[codes.length - 1];
    }
  }
  const all = extractSixDigitCodes(raw);
  return all.length ? all[all.length - 1] : '';
}

export function stripHtml(text) {
  return String(text || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function summarizeMailMessages(rawMessages = []) {
  const source = Array.isArray(rawMessages) ? rawMessages.slice(0, 10) : [];
  const messages = source.map((message) => {
    const m = message && typeof message === 'object' ? message : {};
    const from = String(m.from || '').trim().slice(0, 120);
    const subject = String(m.subject || '').trim().slice(0, 180);
    const receivedAt = String(m.receivedAt || '').trim();
    const snippet = stripHtml(m.preview || m.text || m.body || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    const searchable = `${subject}\n${m.preview || ''}\n${m.text || m.body || ''}`;
    const isOpenAI = /openai|chatgpt|codex|verify|verification|验证码/i.test(`${from} ${subject} ${snippet}`);
    const code = parseEmailCodeResponse(searchable).code || '';
    return { from, subject, receivedAt, snippet, code, isOpenAI };
  });
  const matched = messages.find((message) => message.isOpenAI && message.code) || messages.find((message) => message.code);
  return {
    code: matched ? matched.code : '',
    matchedMessage: matched
      ? {
          from: matched.from,
          subject: matched.subject,
          receivedAt: matched.receivedAt,
          snippet: matched.snippet,
        }
      : null,
    messages,
  };
}

export function parseEmailCodeResponse(text) {
  const raw = String(text || '').trim();
  if (!raw) return { empty: true, code: '' };
  if (/^(no\|)|暂时没有消息|暂无消息|没有消息/i.test(raw)) return { empty: true, code: '' };

  let structuredCandidates = [];
  try {
    const data = JSON.parse(raw);
    const collect = (value, key = '') => {
      if (value == null) return;
      if (typeof value === 'string' || typeof value === 'number') {
        const s = String(value).trim();
        if (/^(code|otp|passcode|verification[_-]?code|verify[_-]?code|验证码)$/i.test(key) && /^\d{4,8}$/.test(s)) {
          structuredCandidates.push(s);
        }
        const found = extractCodeFromText(s);
        if (found) structuredCandidates.push(found);
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) collect(item, key);
        return;
      }
      if (typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) collect(v, k);
      }
    };
    collect(data);
  } catch {
    // 不是 JSON，按纯文本/HTML 解析
  }
  if (structuredCandidates.length) {
    return { empty: false, code: structuredCandidates[structuredCandidates.length - 1] };
  }
  try {
    const data = JSON.parse(raw);
    const msg = String((data && (data.msg || data.message)) || '');
    const dataObj = data && typeof data.data === 'object' && data.data ? data.data : null;
    const dataCode = dataObj ? String(dataObj.code ?? '').trim() : '';
    if (
      /no\s+(verification\s+)?code|not\s+found|no\s+new|暂无|没有/i.test(msg) ||
      (data && (data.code === 0 || data.code === '0') && !dataCode)
    ) {
      return { empty: true, code: '' };
    }
  } catch {
    // 非 JSON 继续按文本解析
  }

  const plain = stripHtml(raw);
  const code = extractCodeFromText(plain);
  return { empty: false, code: code || '' };
}

export async function fetchEmailCodeText(emailCodeUrl, { requestContext } = {}) {
  try {
    const res = await fetch(emailCodeUrl, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } catch (e) {
    if (requestContext) {
      const res = await requestContext.get(emailCodeUrl, { timeout: 20000 });
      if (!res.ok()) throw new Error('邮箱接口 HTTP ' + res.status());
      return await res.text();
    }
    throw e;
  }
}

export async function pollEmailCode({
  emailCodeUrl,
  baseline = '',
  timeoutMs = 180000,
  intervalMs = 3000,
  requestContext,
  log = () => {},
}) {
  if (!emailCodeUrl) throw new Error('该账号未配置邮箱验证码链接');
  const started = Date.now();
  let lastSeen = baseline;
  log('开始轮询邮箱验证码…');
  while (Date.now() - started < timeoutMs) {
    let text = '';
    try {
      text = await fetchEmailCodeText(emailCodeUrl, { requestContext });
    } catch (e) {
      log(`读取邮箱验证码接口失败，稍后重试: ${e.message}`);
    }
    if (text) {
      const parsed = parseEmailCodeResponse(text);
      if (!parsed.empty && text !== baseline && parsed.code) {
        log('已从邮箱接口获取 6 位验证码');
        return parsed.code;
      }
      if (text !== lastSeen) {
        lastSeen = text;
        log(`邮箱接口状态: ${parsed.empty ? '暂无新邮件' : '已读取返回内容（未识别到 6 位验证码）'}`);
      }
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待邮箱验证码超时（${Math.round(timeoutMs / 1000)} 秒）`);
}
