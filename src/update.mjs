import fs from 'node:fs';
import path from 'node:path';
import { request } from 'playwright-core';
import { PROJECT_ROOT } from './config.mjs';

const REPO_URL = 'https://github.com/wtiaw/magpie-codex-autologin';
const RELEASES_API = 'https://api.github.com/repos/wtiaw/magpie-codex-autologin/releases/latest';
const RELEASES_PAGE = `${REPO_URL}/releases/latest`;
const DEFAULT_ASSET_NAME = 'MagpieCodexAutoLogin.exe';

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
  repoUrl = REPO_URL,
}) {
  const parsed = normalizeTagVersion(tag);
  if (!parsed) return null;
  const encodedTag = encodeURIComponent(parsed.tag);
  return {
    ok: true,
    currentVersion: current,
    latestVersion: parsed.latest,
    hasUpdate: compareVersions(parsed.latest, current) > 0,
    releaseName: String(releaseName || parsed.tag),
    releaseUrl: String(releaseUrl || `${repoUrl}/releases/tag/${encodedTag}`),
    downloadUrl: String(downloadUrl || `${repoUrl}/releases/download/${encodedTag}/${DEFAULT_ASSET_NAME}`),
    publishedAt: String(publishedAt || ''),
  };
}

async function checkViaReleasesWeb(ctx, { current, releasesPageUrl, repoUrl, userAgent }) {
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
  if (status >= 300 && status < 400) {
    const location = headers.location || '';
    const tag = parseReleaseTagFromUrl(location);
    if (!tag) return { ok: false, error: `检查更新失败: 无法解析最新版本号 (${status})` };
    const releaseUrl = /^https?:\/\//i.test(location) ? location : `${repoUrl}/releases/tag/${encodeURIComponent(tag)}`;
    const payload = buildUpdatePayload({ current, tag, releaseUrl, repoUrl });
    return payload || { ok: false, error: '检查更新失败: 没有找到有效的版本号' };
  }
  if (!res.ok()) {
    return { ok: false, status, error: `检查更新失败: GitHub Releases HTTP ${status}` };
  }
  const urlTag = parseReleaseTagFromUrl(res.url());
  if (urlTag) {
    const payload = buildUpdatePayload({ current, tag: urlTag, releaseUrl: res.url(), repoUrl });
    if (payload) return payload;
  }
  const text = await res.text();
  try {
    const data = JSON.parse(text);
    const payload = buildUpdatePayload({
      current,
      tag: data.tag_name || data.name || '',
      releaseName: data.name || '',
      releaseUrl: data.html_url || '',
      publishedAt: data.published_at || '',
      repoUrl,
    });
    if (payload) return payload;
  } catch {
    // HTML fallback
  }
  const htmlTag = parseReleaseTagFromUrl(text);
  if (htmlTag) {
    const payload = buildUpdatePayload({ current, tag: htmlTag, repoUrl });
    if (payload) return payload;
  }
  return { ok: false, error: '检查更新失败: 未能从 GitHub Releases 解析最新版本号' };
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
    repoUrl,
  });
  return payload || { ok: false, error: '检查更新失败: 没有找到有效的版本号' };
}

export async function checkForUpdates(cfg, currentVersion = getAppVersion(), options = {}) {
  const current = String(currentVersion || getAppVersion()).trim().replace(/^v/i, '');
  const releasesPageUrl = options.releasesPageUrl || RELEASES_PAGE;
  const releasesApiUrl = options.releasesApiUrl || RELEASES_API;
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
      const webRes = await checkViaReleasesWeb(ctx, { current, releasesPageUrl, repoUrl, userAgent });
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
