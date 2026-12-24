import net from 'node:net';
import tls from 'node:tls';
import { sleep } from './config.mjs';
import { parseEmailCodeResponse } from './email.mjs';

const IMAP_HOST = 'imap.mail.me.com';
const IMAP_PORT = 993;
const CONNECT_TIMEOUT_MS = 20000;
const COMMAND_TIMEOUT_MS = 30000;

function quoteImap(value) {
  return '"' + String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function proxyUrl(cfg) {
  try {
    if (!cfg || !cfg.proxy) return null;
    const u = new URL(cfg.proxy);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u;
  } catch {
    return null;
  }
}

function connectRaw(cfg, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxy = proxyUrl(cfg);
    let sock;
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        sock && sock.destroy();
      } catch {
        // ignore
      }
      done(new Error(proxy ? '通过代理连接 iCloud IMAP 超时' : '连接 iCloud IMAP 超时'));
    }, timeoutMs);
    try {
      if (proxy) {
        sock = net.connect({ host: proxy.hostname, port: Number(proxy.port) || 80 });
        let head = '';
        const onData = (chunk) => {
          head += chunk.toString('latin1');
          const idx = head.indexOf('\r\n\r\n');
          if (idx < 0) return;
          sock.removeListener('data', onData);
          const headerText = head.slice(0, idx);
          if (!/^HTTP\/1\.[01]\s+200\b/i.test(headerText)) {
            sock.destroy();
            done(new Error('代理 CONNECT 失败: ' + headerText.split('\r\n')[0]));
            return;
          }
          const rest = Buffer.from(head.slice(idx + 4), 'latin1');
          if (rest.length) sock.unshift(rest);
          done(null, sock);
        };
        sock.on('data', onData);
        sock.once('connect', () => {
          sock.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Connection: keep-alive\r\n\r\n`);
        });
      } else {
        sock = net.connect({ host, port });
        sock.once('connect', () => done(null, sock));
      }
      sock.once('error', (err) => done(err));
    } catch (e) {
      done(e);
    }
  });
}

async function openImapTls(cfg, host = IMAP_HOST, port = IMAP_PORT, timeoutMs = CONNECT_TIMEOUT_MS) {
  const raw = await connectRaw(cfg, host, port, timeoutMs);
  return await new Promise((resolve, reject) => {
    let settled = false;
    const tlsSock = tls.connect({ socket: raw, servername: host, rejectUnauthorized: true });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        tlsSock.destroy();
      } catch {
        // ignore
      }
      reject(new Error('iCloud IMAP TLS 握手超时'));
    }, timeoutMs);
    tlsSock.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(tlsSock);
    });
    tlsSock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

class ImapSession {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.error = null;
    this.closed = false;
    this.notify = null;
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this._wake();
    });
    socket.on('error', (err) => {
      this.error = err;
      this._wake();
    });
    socket.on('close', () => {
      this.closed = true;
      this._wake();
    });
  }

  _wake() {
    if (this.notify) {
      const fn = this.notify;
      this.notify = null;
      fn();
    }
  }

  async _wait(timeoutMs) {
    if (this.error) throw this.error;
    if (this.closed) throw new Error('IMAP 连接已关闭');
    await new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.notify = null;
        reject(new Error('IMAP 响应超时'));
      }, timeoutMs);
      this.notify = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async readGreeting(timeoutMs = CONNECT_TIMEOUT_MS) {
    const started = Date.now();
    while (true) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx >= 0) {
        const line = this.buffer.subarray(0, idx).toString('latin1');
        this.buffer = this.buffer.subarray(idx + 2);
        if (!/^\*\s+(OK|PREAUTH)\b/i.test(line)) {
          throw new Error('IMAP 服务器拒绝连接: ' + line.slice(0, 120));
        }
        return line;
      }
      if (this.error) throw this.error;
      if (this.closed) throw new Error('IMAP 连接已关闭');
      const left = timeoutMs - (Date.now() - started);
      if (left <= 0) throw new Error('IMAP 等待欢迎消息超时');
      await this._wait(left);
    }
  }

  _tryRead(tag) {
    const buf = this.buffer;
    const prefix = tag + ' ';
    let pos = 0;
    let text = '';
    while (true) {
      const lineEnd = buf.indexOf('\r\n', pos);
      if (lineEnd < 0) return null;
      const line = buf.subarray(pos, lineEnd).toString('latin1');
      const m = line.match(/\{(\d+)\+?\}$/);
      if (m) {
        const len = Number(m[1]);
        const litStart = lineEnd + 2;
        if (buf.length < litStart + len + 2) return null;
        text += line + '\r\n' + buf.subarray(litStart, litStart + len).toString('latin1') + '\r\n';
        pos = litStart + len;
        if (buf.subarray(pos, pos + 2).toString('latin1') === '\r\n') pos += 2;
        continue;
      }
      text += line + '\r\n';
      pos = lineEnd + 2;
      if (line.startsWith(prefix)) {
        this.buffer = buf.subarray(pos);
        return text;
      }
    }
  }

  async command(tag, command, timeoutMs = COMMAND_TIMEOUT_MS) {
    if (this.error) throw this.error;
    if (this.closed) throw new Error('IMAP 连接已关闭');
    this.socket.write(`${tag} ${command}\r\n`);
    const started = Date.now();
    while (true) {
      const text = this._tryRead(tag);
      if (text) {
        const tagged = text.split(/\r?\n/).find((line) => line.startsWith(tag + ' '));
        if (tagged && /^\S+\s+(NO|BAD)\b/i.test(tagged)) {
          throw new Error(tagged.slice(tag.length + 1).trim());
        }
        return text;
      }
      if (this.error) throw this.error;
      if (this.closed) throw new Error('IMAP 连接已关闭');
      const left = timeoutMs - (Date.now() - started);
      if (left <= 0) throw new Error(`IMAP 命令超时: ${command.split(/\s+/)[0]}`);
      await this._wait(left);
    }
  }

  close() {
    try {
      this.socket.end();
    } catch {
      // ignore
    }
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
  }
}

function parseHeaders(headerText) {
  const unfolded = String(headerText || '').replace(/\r?\n[ \t]+/g, ' ');
  const out = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  return out;
}

function splitHeaderBody(raw) {
  const text = String(raw || '');
  let idx = text.indexOf('\r\n\r\n');
  let len = 4;
  if (idx < 0) {
    idx = text.indexOf('\n\n');
    len = 2;
  }
  if (idx < 0) return { headers: {}, body: text };
  return { headers: parseHeaders(text.slice(0, idx)), body: text.slice(idx + len) };
}

function decodeQuotedPrintable(body) {
  const s = String(body || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(s.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeTransfer(body, encoding) {
  const enc = String(encoding || '').toLowerCase();
  if (enc.includes('base64')) {
    try {
      return Buffer.from(String(body || '').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('utf8');
    } catch {
      return String(body || '');
    }
  }
  if (enc.includes('quoted-printable')) return decodeQuotedPrintable(body);
  return String(body || '');
}

function decodeHeaderWords(value) {
  return String(value || '').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (m, charset, enc, text) => {
    try {
      if (/^b$/i.test(enc)) return Buffer.from(text, 'base64').toString('utf8');
      const q = text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      return Buffer.from(q, 'latin1').toString('utf8');
    } catch {
      return m;
    }
  });
}

export function extractImapText(raw, depth = 0) {
  if (!raw || depth > 5) return '';
  const { headers, body } = splitHeaderBody(raw);
  const ct = headers['content-type'] || '';
  const boundaryMatch = ct.match(/boundary\s*=\s*"?([^";]+)"?/i);
  if (/^multipart\//i.test(ct) && boundaryMatch) {
    const boundary = boundaryMatch[1].trim();
    const segments = body.split('--' + boundary);
    const texts = [];
    for (let i = 1; i < segments.length; i += 1) {
      let segment = segments[i];
      if (segment.startsWith('--')) break;
      segment = segment.replace(/^\r?\n/, '');
      if (!segment.trim()) continue;
      const sub = extractImapText(segment, depth + 1);
      if (sub) texts.push(sub);
    }
    return texts.join('\n');
  }
  if (ct && !/^text\//i.test(ct) && !/^message\//i.test(ct)) return '';
  return decodeTransfer(body, headers['content-transfer-encoding']);
}

export function parseImapMessage(raw, uid = 0) {
  const { headers } = splitHeaderBody(raw);
  const subject = decodeHeaderWords(headers.subject || '');
  const from = decodeHeaderWords(headers.from || '');
  let bodyText = extractImapText(raw);
  if (!bodyText) bodyText = decodeTransfer(splitHeaderBody(raw).body, headers['content-transfer-encoding']);
  return {
    uid,
    subject,
    from,
    date: headers.date || '',
    bodyText: String(bodyText || '').slice(0, 200000),
  };
}

export function extractImapCode(messages) {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const preferred = list.filter((m) =>
    /openai|chatgpt|codex|verify|verification/i.test(`${m.from || ''} ${m.subject || ''} ${m.bodyText || ''}`),
  );
  for (const group of [preferred, list]) {
    for (const m of group) {
      const parsed = parseEmailCodeResponse(`${m.subject || ''}\n${m.bodyText || ''}`);
      if (parsed.code) return parsed.code;
    }
  }
  return '';
}

function parseSearchUids(text) {
  const uids = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!/^\*\s+SEARCH\b/i.test(line)) continue;
    for (const token of line.replace(/^\*\s+SEARCH\b/i, '').trim().split(/\s+/)) {
      if (!token) continue;
      const n = Number(token);
      if (Number.isInteger(n) && n > 0) uids.push(n);
    }
  }
  uids.sort((a, b) => a - b);
  return uids;
}

function extractFetchLiteral(text) {
  const m = String(text || '').match(/BODY\[\]\s*\{(\d+)\+?\}/i);
  if (!m) return '';
  let start = m.index + m[0].length;
  const raw = String(text);
  if (raw.slice(start, start + 2) === '\r\n') start += 2;
  return raw.slice(start, start + Number(m[1]));
}

async function withImap(cfg, mailbox, fn) {
  const email = String(mailbox && mailbox.email ? mailbox.email : '').trim();
  const password = String(mailbox && mailbox.password ? mailbox.password : '');
  if (!email || !password) throw new Error('iCloud 邮箱缺少邮箱账号或密码（需填写 Apple ID 的 App 专用密码）');
  let socket;
  try {
    socket = await openImapTls(cfg);
  } catch (e) {
    throw new Error(`连接 iCloud IMAP 失败: ${e.message || e}`);
  }
  const session = new ImapSession(socket);
  let seq = 0;
  const cmd = (command, timeoutMs = COMMAND_TIMEOUT_MS) => session.command(`A${++seq}`, command, timeoutMs);
  try {
    await session.readGreeting();
    try {
      await cmd(`LOGIN ${quoteImap(email)} ${quoteImap(password)}`);
    } catch (e) {
      throw new Error(`iCloud 邮箱登录失败（请确认密码填写的是 Apple ID 的 App 专用密码）: ${e.message || e}`);
    }
    const selectText = await cmd('SELECT INBOX');
    const existsMatch = selectText.match(/\*\s+(\d+)\s+EXISTS/i);
    const messageCount = existsMatch ? Number(existsMatch[1]) : 0;
    return await fn({ cmd, messageCount });
  } finally {
    try {
      if (!session.closed) await cmd('LOGOUT', 3000).catch(() => {});
    } catch {
      // ignore
    }
    session.close();
  }
}

async function searchUids(cmd) {
  const text = await cmd('UID SEARCH ALL');
  return parseSearchUids(text);
}

async function fetchMessage(cmd, uid) {
  const text = await cmd(`UID FETCH ${uid} (BODY.PEEK[])`, 30000);
  const raw = extractFetchLiteral(text);
  if (!raw) return null;
  return parseImapMessage(raw, uid);
}

export async function verifyImapMailbox(cfg, mailbox) {
  try {
    const info = await withImap(cfg, mailbox, async ({ messageCount }) => ({ messageCount }));
    return {
      ok: true,
      message: `iCloud 邮箱 IMAP 验证成功，收件箱可访问（共 ${info.messageCount} 封邮件）`,
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

export async function getImapFingerprint(cfg, mailbox) {
  try {
    return await withImap(cfg, mailbox, async ({ cmd }) => {
      const uids = await searchUids(cmd);
      return uids.length ? uids.slice(-5).join(',') : 'empty';
    });
  } catch {
    return '';
  }
}

export async function fetchImapMessages(cfg, mailbox, { top = 8 } = {}) {
  const limit = Math.max(1, Math.min(20, Number(top) || 8));
  try {
    const messages = await withImap(cfg, mailbox, async ({ cmd }) => {
      const uids = await searchUids(cmd);
      const recent = uids.slice(-limit).reverse();
      const out = [];
      for (const uid of recent) {
        const msg = await fetchMessage(cmd, uid).catch(() => null);
        if (msg) {
          out.push({
            uid,
            subject: msg.subject,
            from: msg.from,
            receivedAt: msg.date || '',
            text: msg.bodyText || '',
          });
        }
      }
      return out;
    });
    return { ok: true, messages };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

export async function pollImapCode(
  cfg,
  mailbox,
  { baseline = '', timeoutMs = 60000, intervalMs = 3500, log = () => {} } = {},
) {
  const started = Date.now();
  let lastError = '';
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await withImap(cfg, mailbox, async ({ cmd }) => {
        while (Date.now() - started < timeoutMs) {
          const uids = await searchUids(cmd);
          const fp = uids.length ? uids.slice(-5).join(',') : 'empty';
          if (!baseline || fp !== baseline) {
            const newest = uids.slice(-6).reverse();
            const messages = [];
            for (const uid of newest) {
              const msg = await fetchMessage(cmd, uid).catch(() => null);
              if (msg) messages.push(msg);
            }
            const code = extractImapCode(messages);
            if (code) return code;
          }
          await sleep(intervalMs);
        }
        throw new Error(`等待 iCloud 邮箱验证码超时（${Math.round(timeoutMs / 1000)} 秒）`);
      });
      if (result) return result;
    } catch (e) {
      lastError = String(e.message || e);
      if (/超时/.test(lastError)) throw new Error(lastError);
      log(`读取 iCloud 邮箱失败，稍后重试: ${lastError}`);
      await sleep(intervalMs);
    }
  }
  throw new Error(
    `等待 iCloud 邮箱验证码超时（${Math.round(timeoutMs / 1000)} 秒）${lastError ? ': ' + lastError : ''}`,
  );
}
