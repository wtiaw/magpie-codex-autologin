import { sleep } from './config.mjs';

export function parseSmsResponse(text) {
  const raw = String(text || '').trim();
  if (!raw) return { empty: true, code: '' };
  if (/^(no\|)|暂时没有消息|暂无消息|没有消息/i.test(raw)) return { empty: true, code: '' };
  const withoutDates = raw.replace(/\d{4}[-/]\d{1,2}[-/]\d{1,2}/g, ' ').replace(/\d{1,2}:\d{2}(:\d{2})?/g, ' ');
  const matches = [...withoutDates.matchAll(/(?<!\d)(\d{6})(?!\d)/g)].map((m) => m[1]);
  if (!matches.length) return { empty: false, code: '' };
  return { empty: false, code: matches[matches.length - 1] };
}

export async function fetchSmsText(smsUrl, { requestContext } = {}) {
  try {
    const res = await fetch(smsUrl, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } catch (e) {
    if (requestContext) {
      const res = await requestContext.get(smsUrl, { timeout: 20000 });
      if (!res.ok()) throw new Error('SMS HTTP ' + res.status());
      return await res.text();
    }
    throw e;
  }
}

export async function pollSmsCode({ smsUrl, baseline = '', timeoutMs = 120000, intervalMs = 3000, requestContext, log = () => {} }) {
  if (!smsUrl) throw new Error('该账号未配置短信接码链接');
  const started = Date.now();
  let lastSeen = baseline;
  log('开始轮询短信验证码…');
  while (Date.now() - started < timeoutMs) {
    let text = '';
    try {
      text = await fetchSmsText(smsUrl, { requestContext });
    } catch (e) {
      log(`读取短信接口失败，稍后重试: ${e.message}`);
    }
    if (text) {
      const parsed = parseSmsResponse(text);
      if (!parsed.empty && text !== baseline && parsed.code) {
        log(`已从短信接口获取验证码 ${parsed.code}`);
        return parsed.code;
      }
      if (text !== lastSeen) {
        lastSeen = text;
        log(`短信接口状态: ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待短信验证码超时（${Math.round(timeoutMs / 1000)} 秒）`);
}
