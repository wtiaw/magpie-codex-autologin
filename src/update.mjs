import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { request } from 'playwright-core';
import { PROJECT_ROOT, CONFIG_PATH } from './config.mjs';

const REPO_URL = 'https://github.com/wtiaw/magpie-codex-autologin';
const RELEASES_API = 'https://api.github.com/repos/wtiaw/magpie-codex-autologin/releases/latest';
const RELEASES_PAGE = `${REPO_URL}/releases/latest`;
const DEFAULT_ASSET_NAME = 'MagpieCodexAutoLogin.exe';

export const UPDATE_EXIT_CODE = 42;

export function getAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
    const v = String(pkg.version || '').trim().replace(/^v/i, '');
    return v || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function parseVersion(value) {
  const text = String(value || '')
    .trim()
    .replace(/^v/i, '');
  const [main, pre = ''] = text.split('-', 2);
  const parts = main.split('.').map((p) => {
    const n = parseInt(p.replace(/[^\d].*$/, ''), 10);
    return Number.isFinite(n) ? n : 0;
  });
  while (parts.length < 3) parts.push(0);
  return { parts: parts.slice(0, 3), pre: pre || '' };
}

export function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  for (let i = 0; i < 3; i += 1) {
    if (va.parts[i] !== vb.parts[i]) return va.parts[i] > vb.parts[i] ? 1 : -1;
  }
  if (!va.pre && vb.pre) return 1;
  if (va.pre && !vb.pre) return -1;
  if (va.pre && vb.pre) return va.pre.localeCompare(vb.pre);
  return 0;
}

export function parseReleaseTagFromUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const match = raw.match(/\/releases\/tag\/([^/?#]+)/i);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

function normalizeSha256(value) {
  const clean = String(value || '').trim().replace(/^sha256:/i, '');
  return /^[0-9a-f]{64}$/i.test(clean) ? clean.toLowerCase() : '';
}

export function extractApiAssetDigest(asset) {
  const raw = String(asset?.digest || '').trim();
  const match = raw.match(/^sha256:([0-9a-f]{64})$/i);
  return match ? match[1].toLowerCase() : '';
}

export function parseExpandedAssetsHtml(html, repoUrl = REPO_URL) {
  const text = String(html || '');
  if (!text) return { downloadUrl: '', sha256: '' };
  const repoBase = String(repoUrl || REPO_URL).trim().replace(/\/+$/, '');
  let origin = 'https://github.com';
  try {
    origin = new URL(repoBase).origin;
  } catch {
    // keep default origin
  }

  const hrefRegex = /href=["']([^"']*\/releases\/download\/[^"']+\.exe(?:\?[^"']*)?)["']/gi;
  const matches = [];
  let m;
  while ((m = hrefRegex.exec(text)) !== null) {
    matches.push({ href: m[1].replace(/&amp;/g, '&'), index: m.index });
  }
  if (!matches.length) return { downloadUrl: '', sha256: '' };

  const preferred =
    matches.find((item) => /\/MagpieCodexAutoLogin\.exe(?:$|\?)/i.test(item.href)) || matches[0];
  const downloadUrl = /^https?:\/\//i.test(preferred.href)
    ? preferred.href
    : `${origin}${preferred.href.startsWith('/') ? '' : '/'}${preferred.href}`;

  let scope = '';
  const liRegex = /<li\b[^>]*>[\s\S]*?<\/li>/gi;
  let liMatch;
  while ((liMatch = liRegex.exec(text)) !== null) {
    const start = liMatch.index;
    const end = start + liMatch[0].length;
    if (preferred.index >= start && preferred.index < end) {
      scope = liMatch[0];
      break;
    }
  }

  if (!scope) {
    const afterStart = preferred.index;
    const nextAssetIdx = text.indexOf('/releases/download/', afterStart + preferred.href.length);
    const sliceEnd = nextAssetIdx > afterStart ? Math.min(nextAssetIdx, afterStart + 4000) : afterStart + 4000;
    scope = text.slice(afterStart, sliceEnd);
  }

  const digestMatch = scope.match(/sha256:\s*([0-9a-f]{64})(?![0-9a-f])/i);
  return {
    downloadUrl,
    sha256: digestMatch ? digestMatch[1].toLowerCase() : '',
  };
}

export function getSelfUpdateContext(env = process.env) {
  const appExe = String(env?.CODEX_AUTOLOGIN_APP_EXE || '').trim();
  const rawPid = Number(env?.CODEX_AUTOLOGIN_PARENT_PID || 0);
  const parentPid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : 0;
  const canSelfUpdate = Boolean(appExe && parentPid > 0 && /\.exe$/i.test(appExe));
  return { canSelfUpdate, appExe, parentPid };
}

export function isTrustedDownloadUrl(url, repoUrl = REPO_URL, { allowRedirectHost = false } = {}) {
  const raw = String(url || '').trim();
  if (!raw) return false;
  let parsed;
  let repoParsed;
  try {
    parsed = new URL(raw);
    repoParsed = new URL(String(repoUrl || REPO_URL).trim().replace(/\/+$/, ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  if (/%2e%2e/i.test(parsed.pathname)) return false;

  const expectedPrefix = `${repoParsed.origin}${repoParsed.pathname.replace(/\/+$/, '')}/releases/download/`;
  const normalized = `${parsed.origin}${parsed.pathname}`;
  if (
    parsed.protocol === repoParsed.protocol &&
    normalized.startsWith(expectedPrefix) &&
    normalized.length > expectedPrefix.length
  ) {
    return true;
  }

  if (allowRedirectHost && parsed.protocol === 'https:') {
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'objects.githubusercontent.com' ||
      host === 'release-assets.githubusercontent.com' ||
      host === 'github-releases.githubusercontent.com'
    ) {
      return true;
    }
  }
  return false;
}

export function updatesDirFor(cfg) {
  if (cfg && typeof cfg.updatesDir === 'string' && cfg.updatesDir.trim()) {
    return cfg.updatesDir.trim();
  }
  return path.join(path.dirname(CONFIG_PATH), 'updates');
}

export function checkTargetDirWritable(targetExe) {
  const errMsg = '当前程序所在目录没有写入权限，无法自动替换，请手动下载更新或将程序移动到可写目录';
  const raw = String(targetExe || '').trim();
  if (!raw) return { ok: false, error: errMsg };
  const dir = path.dirname(raw);
  const probe = path.join(
    dir,
    `.magpie-update-probe-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    const fd = fs.openSync(probe, 'wx');
    try {
      fs.writeSync(fd, 'ok');
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.unlinkSync(probe);
    } catch {
      // ignore cleanup error
    }
    return { ok: true };
  } catch {
    try {
      if (fs.existsSync(probe)) fs.unlinkSync(probe);
    } catch {
      // ignore
    }
    return { ok: false, error: errMsg };
  }
}

export async function verifyDownloadedExe(
  filePath,
  { expectedBytes = 0, expectedSha256 = '', requireSha256 = false, minBytes = 1024 * 1024 } = {},
) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return { ok: false, error: '校验失败：下载的安装包文件不存在' };
  }
  if (!stat.isFile()) {
    return { ok: false, error: '校验失败：下载的目标不是有效文件' };
  }

  const size = stat.size;
  const min = Number.isFinite(minBytes) && minBytes >= 0 ? minBytes : 1024 * 1024;
  if (size < min) {
    return { ok: false, error: `校验失败：安装包文件过小（${size} 字节），可能下载不完整或被拦截` };
  }

  const expBytes = Number(expectedBytes) || 0;
  if (expBytes > 0 && size !== expBytes) {
    return { ok: false, error: `校验失败：安装包大小不匹配（预期 ${expBytes} 字节，实际 ${size} 字节）` };
  }

  if (size < 2) {
    return { ok: false, error: '校验失败：下载文件不是有效的 Windows EXE 安装包（缺少 MZ 文件头）' };
  }

  let headerBuf;
  try {
    const fh = await fs.promises.open(filePath, 'r');
    try {
      headerBuf = Buffer.alloc(2);
      const { bytesRead } = await fh.read(headerBuf, 0, 2, 0);
      if (bytesRead < 2) {
        return { ok: false, error: '校验失败：无法读取安装包文件头' };
      }
    } finally {
      await fh.close();
    }
  } catch (e) {
    return { ok: false, error: `校验失败：读取安装包失败（${(e && e.message) || e}）` };
  }

  if (headerBuf[0] !== 0x4d || headerBuf[1] !== 0x5a) {
    return { ok: false, error: '校验失败：下载文件不是有效的 Windows EXE 安装包（缺少 MZ 文件头）' };
  }

  let actualSha256;
  try {
    actualSha256 = await new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const rs = fs.createReadStream(filePath);
      rs.on('error', reject);
      rs.on('data', (chunk) => hash.update(chunk));
      rs.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    });
  } catch (e) {
    return { ok: false, error: `校验失败：计算安装包 SHA-256 失败（${(e && e.message) || e}）` };
  }

  const rawExpected = String(expectedSha256 || '').trim();
  const cleanExpected = normalizeSha256(rawExpected);
  if (rawExpected && !cleanExpected) {
    return { ok: false, error: '校验失败：预期的 SHA-256 校验摘要格式无效' };
  }
  if (requireSha256 && !cleanExpected) {
    return { ok: false, error: '校验失败：未能获取官方 SHA-256 校验摘要，请前往 GitHub Releases 手动下载' };
  }
  if (cleanExpected && actualSha256 !== cleanExpected) {
    return {
      ok: false,
      error: `校验失败：安装包 SHA-256 校验和不匹配（预期 ${cleanExpected.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`,
    };
  }

  return { ok: true, size, sha256: actualSha256 };
}

function makeAbortError(message = '下载已取消') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

function closeStreamAndUnlink(ws, partPath) {
  return new Promise((resolve) => {
    if (!ws) {
      safeUnlink(partPath);
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      safeUnlink(partPath);
      resolve();
    };
    if (ws.closed) {
      finish();
      return;
    }
    ws.once('close', finish);
    try {
      ws.destroy();
    } catch {
      finish();
      return;
    }
    setTimeout(finish, 1000).unref();
  });
}

function createProgressReporter(onProgress) {
  let lastEmitAt = 0;
  let lastSampleAt = Date.now();
  let lastSampleBytes = 0;
  let smoothedSpeed = 0;
  return (bytesDownloaded, totalBytes, force = false) => {
    if (typeof onProgress !== 'function') return;
    const now = Date.now();
    if (!force && lastEmitAt > 0 && now - lastEmitAt < 150) return;
    const dtMs = now - lastSampleAt;
    if (dtMs >= 100 || (force && dtMs > 0)) {
      const instant = ((bytesDownloaded - lastSampleBytes) * 1000) / dtMs;
      smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.7 + instant * 0.3 : instant;
      lastSampleAt = now;
      lastSampleBytes = bytesDownloaded;
    }
    lastEmitAt = now;
    const percent =
      totalBytes > 0 ? Math.min(100, Math.max(0, Math.round((bytesDownloaded / totalBytes) * 1000) / 10)) : 0;
    try {
      onProgress({
        bytesDownloaded,
        totalBytes,
        percent,
        speedBps: Math.max(0, Math.round(smoothedSpeed)),
      });
    } catch {
      // ignore callback errors
    }
  };
}

function downloadViaCurl({ url, partPath, proxy, signal, reportProgress, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    safeUnlink(partPath);
    const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const maxTimeSec = String(Math.max(10, Math.ceil((Number(timeoutMs) || 300000) / 1000)));
    const args = ['-fsSL', '--max-redirs', '10', '--proto', '=https', '--proxy', proxy, '--max-time', maxTimeSec, '-o', partPath, '--', url];
    const child = spawn(curlBin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });

    let stderr = '';
    let settled = false;
    let aborted = false;

    const pollTimer = setInterval(() => {
      if (settled) return;
      fs.promises
        .stat(partPath)
        .then((st) => {
          if (!settled) reportProgress(st.size, 0, false);
        })
        .catch(() => {});
    }, 200);

    const cleanup = () => {
      clearInterval(pollTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      aborted = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 2000) stderr += chunk.toString('utf8');
      });
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      safeUnlink(partPath);
      reject(new Error(`调用 curl 通过代理下载失败: ${(err && err.message) || err}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted || signal?.aborted) {
        safeUnlink(partPath);
        reject(makeAbortError());
        return;
      }
      if (code !== 0) {
        safeUnlink(partPath);
        const detail = stderr.trim();
        reject(new Error(`代理下载失败 (curl 退出码 ${code})${detail ? `: ${detail}` : ''}`));
        return;
      }
      try {
        const st = fs.statSync(partPath);
        reportProgress(st.size, st.size, true);
        resolve({ partPath, bytesDownloaded: st.size, totalBytes: st.size });
      } catch (err) {
        safeUnlink(partPath);
        reject(new Error(`读取已下载文件失败: ${(err && err.message) || err}`));
      }
    });
  });
}

export async function downloadUpdateFile({
  url,
  destPath,
  proxy = '',
  signal,
  onProgress,
  maxRedirects = 10,
  timeoutMs = 300000,
  validateRedirect = null,
}) {
  if (!url) throw new Error('缺少更新下载地址');
  if (!destPath) throw new Error('缺少目标保存路径');
  if (signal?.aborted) throw makeAbortError();

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  const reportProgress = createProgressReporter(onProgress);
  const cleanProxy = String(proxy || '').trim();

  if (/^socks(?:4a?|5h?)?:\/\//i.test(cleanProxy)) {
    return downloadViaCurl({ url, partPath, proxy: cleanProxy, signal, reportProgress, timeoutMs });
  }

  let parsedProxy = null;
  let proxyAuth = '';
  if (cleanProxy) {
    try {
      parsedProxy = new URL(cleanProxy);
      if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
        throw new Error(`不支持的代理协议: ${parsedProxy.protocol}`);
      }
      if (parsedProxy.username || parsedProxy.password) {
        const creds = `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`;
        proxyAuth = `Basic ${Buffer.from(creds).toString('base64')}`;
      }
    } catch (e) {
      throw new Error(`代理地址无效: ${(e && e.message) || e}`);
    }
  }

  const userAgent = `magpie-codex-autologin/${getAppVersion()}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let aborted = false;
    let activeConnectReq = null;
    let activeReq = null;
    let activeRes = null;
    let activeTlsSocket = null;
    let activeRawSocket = null;
    let activeWriteStream = null;

    const timer =
      Number(timeoutMs) > 0
        ? setTimeout(() => {
            fail(new Error('下载超时，请检查网络连接后重试'));
          }, Number(timeoutMs))
        : null;

    const destroyNetwork = () => {
      try {
        activeConnectReq?.destroy();
      } catch {
        // ignore
      }
      try {
        activeReq?.destroy();
      } catch {
        // ignore
      }
      try {
        activeRes?.destroy();
      } catch {
        // ignore
      }
      try {
        activeTlsSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        activeRawSocket?.destroy();
      } catch {
        // ignore
      }
      activeConnectReq = null;
      activeReq = null;
      activeRes = null;
      activeTlsSocket = null;
      activeRawSocket = null;
    };

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyNetwork();
      const ws = activeWriteStream;
      activeWriteStream = null;
      closeStreamAndUnlink(ws, partPath).then(() => reject(err));
    };

    const succeed = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      fail(makeAbortError());
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleResponse = (res, currentUrl, targetUrl, redirects) => {
      if (settled || aborted) {
        res.resume();
        return;
      }
      activeRes = res;
      const status = res.statusCode || 0;

      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if (redirects >= maxRedirects) {
          fail(new Error('下载重定向次数过多'));
          return;
        }
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, currentUrl);
        } catch {
          fail(new Error('下载重定向地址无效'));
          return;
        }
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          fail(new Error(`不支持的重定向协议: ${nextUrl.protocol}`));
          return;
        }
        if (targetUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
          fail(new Error('拒绝从 HTTPS 降级重定向到 HTTP'));
          return;
        }
        if (typeof validateRedirect === 'function' && !validateRedirect(nextUrl.href)) {
          fail(new Error(`拒绝不受信任的重定向目标: ${nextUrl.origin}`));
          return;
        }
        activeReq = null;
        activeRes = null;
        activeTlsSocket = null;
        activeRawSocket = null;
        requestHop(nextUrl.href, redirects + 1);
        return;
      }

      if (status < 200 || status >= 300) {
        res.resume();
        fail(new Error(`下载失败: HTTP ${status}`));
        return;
      }

      const contentLen = Number(res.headers['content-length'] || 0);
      const totalBytes = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : 0;
      let bytesDownloaded = 0;
      let resEnded = false;

      safeUnlink(partPath);
      const ws = fs.createWriteStream(partPath);
      activeWriteStream = ws;

      reportProgress(0, totalBytes, true);

      res.on('data', (chunk) => {
        if (settled || aborted) return;
        bytesDownloaded += chunk.length;
        reportProgress(bytesDownloaded, totalBytes, false);
      });

      res.on('end', () => {
        resEnded = true;
      });

      res.on('aborted', () => {
        if (!settled && !aborted) {
          fail(new Error('下载连接被远端中断'));
        }
      });

      res.on('close', () => {
        if (!settled && !aborted && !res.complete) {
          fail(new Error('下载连接意外中断'));
        }
      });

      res.on('error', (err) => {
        fail(aborted ? makeAbortError() : new Error(`读取下载流失败: ${(err && err.message) || err}`));
      });

      ws.on('error', (err) => {
        fail(aborted ? makeAbortError() : new Error(`写入临时更新文件失败: ${(err && err.message) || err}`));
      });

      ws.on('close', () => {
        if (settled) return;
        if (aborted || signal?.aborted) {
          fail(makeAbortError());
          return;
        }
        if (!resEnded || !res.complete) {
          fail(new Error('下载连接意外中断'));
          return;
        }
        if (totalBytes > 0 && bytesDownloaded !== totalBytes) {
          fail(new Error(`下载不完整（已下载 ${bytesDownloaded} / ${totalBytes} 字节）`));
          return;
        }
        activeWriteStream = null;
        reportProgress(bytesDownloaded, totalBytes || bytesDownloaded, true);
        succeed({ partPath, bytesDownloaded, totalBytes });
      });

      res.pipe(ws);
    };

    const requestHop = (currentUrl, redirects) => {
      if (settled || aborted) return;
      let targetUrl;
      try {
        targetUrl = new URL(currentUrl);
      } catch {
        fail(new Error('无效的下载地址'));
        return;
      }
      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        fail(new Error(`不支持的下载协议: ${targetUrl.protocol}`));
        return;
      }

      const baseHeaders = {
        'User-Agent': userAgent,
        Accept: 'application/octet-stream, */*',
      };

      if (!parsedProxy) {
        const mod = targetUrl.protocol === 'https:' ? https : http;
        const req = mod.request(targetUrl, { method: 'GET', headers: baseHeaders }, (res) => {
          handleResponse(res, currentUrl, targetUrl, redirects);
        });
        activeReq = req;
        req.on('error', (err) => {
          fail(aborted ? makeAbortError() : new Error(`下载请求失败: ${(err && err.message) || err}`));
        });
        req.end();
        return;
      }

      const proxyMod = parsedProxy.protocol === 'https:' ? https : http;
      const proxyPort = Number(parsedProxy.port) || (parsedProxy.protocol === 'https:' ? 443 : 80);

      if (targetUrl.protocol === 'http:') {
        const reqHeaders = { ...baseHeaders, Host: targetUrl.host };
        if (proxyAuth) reqHeaders['Proxy-Authorization'] = proxyAuth;
        const req = proxyMod.request(
          {
            host: parsedProxy.hostname,
            port: proxyPort,
            method: 'GET',
            path: targetUrl.href,
            headers: reqHeaders,
          },
          (res) => {
            handleResponse(res, currentUrl, targetUrl, redirects);
          },
        );
        activeReq = req;
        req.on('error', (err) => {
          fail(aborted ? makeAbortError() : new Error(`通过代理下载失败: ${(err && err.message) || err}`));
        });
        req.end();
        return;
      }

      const targetPort = Number(targetUrl.port) || 443;
      const targetAuthority = `${targetUrl.hostname}:${targetPort}`;
      const connectHeaders = { Host: targetAuthority };
      if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;

      const connectReq = proxyMod.request({
        host: parsedProxy.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: targetAuthority,
        headers: connectHeaders,
      });
      activeConnectReq = connectReq;

      connectReq.on('connect', (connectRes, socket, head) => {
        activeConnectReq = null;
        if (settled || aborted) {
          socket.destroy();
          return;
        }
        if (connectRes.statusCode !== 200) {
          socket.destroy();
          fail(new Error(`代理 CONNECT 隧道建立失败: HTTP ${connectRes.statusCode}`));
          return;
        }
        if (head && head.length > 0) {
          socket.unshift(head);
        }
        activeRawSocket = socket;
        const tlsSocket = tls.connect({ socket, servername: targetUrl.hostname });
        activeTlsSocket = tlsSocket;
        tlsSocket.on('error', (err) => {
          fail(aborted ? makeAbortError() : new Error(`代理 TLS 连接失败: ${(err && err.message) || err}`));
        });

        const req = https.request(
          {
            hostname: targetUrl.hostname,
            port: targetPort,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: 'GET',
            headers: baseHeaders,
            agent: false,
            createConnection: () => tlsSocket,
          },
          (res) => {
            handleResponse(res, currentUrl, targetUrl, redirects);
          },
        );
        activeReq = req;
        req.on('error', (err) => {
          fail(aborted ? makeAbortError() : new Error(`代理 HTTPS 下载失败: ${(err && err.message) || err}`));
        });
        req.end();
      });

      connectReq.on('response', (connectRes) => {
        activeConnectReq = null;
        connectRes.resume();
        fail(new Error(`代理 CONNECT 隧道被拒绝: HTTP ${connectRes.statusCode}`));
      });

      connectReq.on('error', (err) => {
        activeConnectReq = null;
        fail(aborted ? makeAbortError() : new Error(`连接代理失败: ${(err && err.message) || err}`));
      });

      connectReq.end();
    };

    requestHop(url, 0);
  });
}

export function launchSelfUpdater({ downloadedExe, targetExe, parentPid }) {
  const child = spawn(
    downloadedExe,
    ['--apply-update', '--target', targetExe, '--pid', String(parentPid)],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    },
  );
  child.unref();
  return child;
}

function normalizeTagVersion(tag) {
  const cleanTag = String(tag || '').trim();
  const latest = cleanTag.replace(/^v/i, '');
  if (!latest || !/^\d+\.\d+/.test(latest)) return null;
  return { tag: cleanTag, latest };
}

function buildUpdatePayload({
  current,
  tag,
  releaseName = '',
  releaseUrl = '',
  downloadUrl = '',
  publishedAt = '',
  sha256 = '',
  repoUrl = REPO_URL,
}) {
  const parsed = normalizeTagVersion(tag);
  if (!parsed) return null;
  const encodedTag = encodeURIComponent(parsed.tag);
  const cleanRepo = String(repoUrl || REPO_URL).replace(/\/+$/, '');
  return {
    ok: true,
    currentVersion: current,
    latestVersion: parsed.latest,
    hasUpdate: compareVersions(parsed.latest, current) > 0,
    releaseName: String(releaseName || parsed.tag),
    releaseUrl: String(releaseUrl || `${cleanRepo}/releases/tag/${encodedTag}`),
    downloadUrl: String(downloadUrl || `${cleanRepo}/releases/download/${encodedTag}/${DEFAULT_ASSET_NAME}`),
    publishedAt: String(publishedAt || ''),
    sha256: normalizeSha256(sha256),
  };
}

async function fetchExpandedAssets(ctx, { expandedAssetsUrl, repoUrl, userAgent }) {
  if (!expandedAssetsUrl) return { downloadUrl: '', sha256: '' };
  try {
    const res = await ctx.get(expandedAssetsUrl, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': userAgent,
      },
      timeout: 12000,
    });
    if (!res.ok()) return { downloadUrl: '', sha256: '' };
    const html = await res.text();
    return parseExpandedAssetsHtml(html, repoUrl);
  } catch {
    return { downloadUrl: '', sha256: '' };
  }
}

async function checkViaReleasesWeb(ctx, { current, releasesPageUrl, expandedAssetsUrl, repoUrl, userAgent }) {
  const res = await ctx.get(releasesPageUrl, {
    maxRedirects: 0,
    headers: {
      Accept: 'application/json',
      'User-Agent': userAgent,
    },
    timeout: 20000,
  });
  const status = res.status();
  const headers = res.headers();
  let resolvedTag = '';
  let payload = null;

  if (status >= 300 && status < 400) {
    const location = headers.location || '';
    const tag = parseReleaseTagFromUrl(location);
    if (!tag) return { ok: false, error: `检查更新失败: 无法解析最新版本号 (${status})` };
    const releaseUrl = /^https?:\/\//i.test(location)
      ? location
      : `${repoUrl.replace(/\/+$/, '')}/releases/tag/${encodeURIComponent(tag)}`;
    resolvedTag = tag;
    payload = buildUpdatePayload({ current, tag, releaseUrl, repoUrl });
    if (!payload) return { ok: false, error: '检查更新失败: 没有找到有效的版本号' };
  } else if (!res.ok()) {
    return { ok: false, status, error: `检查更新失败: GitHub Releases HTTP ${status}` };
  } else {
    const urlTag = parseReleaseTagFromUrl(res.url());
    if (urlTag) {
      resolvedTag = urlTag;
      payload = buildUpdatePayload({ current, tag: urlTag, releaseUrl: res.url(), repoUrl });
    }
    if (!payload) {
      const text = await res.text();
      try {
        const data = JSON.parse(text);
        const tag = data.tag_name || data.name || '';
        payload = buildUpdatePayload({
          current,
          tag,
          releaseName: data.name || '',
          releaseUrl: data.html_url || '',
          publishedAt: data.published_at || '',
          repoUrl,
        });
        if (payload) resolvedTag = String(tag).trim();
      } catch {
        // HTML fallback
      }
      if (!payload) {
        const htmlTag = parseReleaseTagFromUrl(text);
        if (htmlTag) {
          resolvedTag = htmlTag;
          payload = buildUpdatePayload({ current, tag: htmlTag, repoUrl });
        }
      }
    }
  }

  if (!payload) {
    return { ok: false, error: '检查更新失败: 未能从 GitHub Releases 解析最新版本号' };
  }

  if (resolvedTag) {
    const expUrl =
      expandedAssetsUrl || `${String(repoUrl || REPO_URL).replace(/\/+$/, '')}/releases/expanded_assets/${encodeURIComponent(resolvedTag)}`;
    const extra = await fetchExpandedAssets(ctx, { expandedAssetsUrl: expUrl, repoUrl, userAgent });
    if (extra.downloadUrl) payload.downloadUrl = extra.downloadUrl;
    if (extra.sha256) payload.sha256 = extra.sha256;
  }

  return payload;
}

async function checkViaReleasesApi(ctx, { current, releasesApiUrl, repoUrl, userAgent }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': userAgent,
  };
  const res = await ctx.get(releasesApiUrl, { headers, timeout: 20000 });
  const status = res.status();
  const text = await res.text();
  if (!res.ok()) {
    if (status === 403 || status === 429) {
      return {
        ok: false,
        status,
        error: `检查更新失败: GitHub API 访问受限 (HTTP ${status}，可能触发共享 IP 限流)，请稍后重试或直接访问 Releases 页面`,
      };
    }
    return { ok: false, status, error: `检查更新失败: GitHub API HTTP ${status}` };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: '检查更新失败: 返回数据格式不正确' };
  }
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const exeAsset = assets.find((a) => /\.exe$/i.test(String(a.name || ''))) || assets[0] || null;
  const payload = buildUpdatePayload({
    current,
    tag: data.tag_name || data.name || '',
    releaseName: data.name || '',
    releaseUrl: data.html_url || RELEASES_PAGE,
    downloadUrl: (exeAsset && exeAsset.browser_download_url) || '',
    publishedAt: data.published_at || '',
    sha256: extractApiAssetDigest(exeAsset),
    repoUrl,
  });
  return payload || { ok: false, error: '检查更新失败: 没有找到有效的版本号' };
}

export async function checkForUpdates(cfg, currentVersion = getAppVersion(), options = {}) {
  const current = String(currentVersion || getAppVersion()).trim().replace(/^v/i, '');
  const releasesPageUrl = options.releasesPageUrl || RELEASES_PAGE;
  const releasesApiUrl = options.releasesApiUrl || RELEASES_API;
  const expandedAssetsUrl = options.expandedAssetsUrl || '';
  const repoUrl = options.repoUrl || REPO_URL;
  const userAgent = `magpie-codex-autologin/${current}`;
  const opts = {};
  if (cfg && cfg.proxy) opts.proxy = { server: cfg.proxy };
  let ctx;
  try {
    ctx = await request.newContext(opts);
    // 优先请求 github.com/releases/latest（不走 api.github.com，不会触发未认证 60 次/小时共享 IP 403 限流）。
    let webErr = '';
    try {
      const webRes = await checkViaReleasesWeb(ctx, {
        current,
        releasesPageUrl,
        expandedAssetsUrl,
        repoUrl,
        userAgent,
      });
      if (webRes.ok) return webRes;
      webErr = webRes.error || '';
    } catch (e) {
      webErr = `检查更新失败: ${(e && e.message) || e}`;
    }

    try {
      const apiRes = await checkViaReleasesApi(ctx, { current, releasesApiUrl, repoUrl, userAgent });
      if (apiRes.ok) return apiRes;
      return apiRes.error ? apiRes : { ok: false, error: webErr || '检查更新失败' };
    } catch (e) {
      return { ok: false, error: webErr || `检查更新失败: ${(e && e.message) || e}` };
    }
  } catch (e) {
    return { ok: false, error: `检查更新失败: ${(e && e.message) || e}` };
  } finally {
    if (ctx) await ctx.dispose().catch(() => {});
  }
}
