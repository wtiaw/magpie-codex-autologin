import fs from 'node:fs';
import path from 'node:path';
import { request } from 'playwright-core';
import { PROJECT_ROOT } from './config.mjs';

const RELEASES_API = 'https://api.github.com/repos/wtiaw/magpie-codex-autologin/releases/latest';
const RELEASES_PAGE = 'https://github.com/wtiaw/magpie-codex-autologin/releases/latest';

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

export async function checkForUpdates(cfg, currentVersion = getAppVersion()) {
  const current = String(currentVersion || getAppVersion()).trim().replace(/^v/i, '');
  const opts = {};
  if (cfg && cfg.proxy) opts.proxy = { server: cfg.proxy };
  let ctx;
  try {
    ctx = await request.newContext(opts);
    const res = await ctx.get(RELEASES_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `magpie-codex-autologin/${current}`,
      },
      timeout: 20000,
    });
    const text = await res.text();
    if (!res.ok()) {
      return { ok: false, error: `检查更新失败: GitHub API HTTP ${res.status()}` };
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, error: '检查更新失败: 返回数据格式不正确' };
    }
    const latest = String(data.tag_name || data.name || '')
      .trim()
      .replace(/^v/i, '');
    if (!latest || !/^\d+\.\d+/.test(latest)) {
      return { ok: false, error: '检查更新失败: 没有找到有效的版本号' };
    }
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const exeAsset = assets.find((a) => /\.exe$/i.test(String(a.name || ''))) || assets[0] || null;
    const hasUpdate = compareVersions(latest, current) > 0;
    return {
      ok: true,
      currentVersion: current,
      latestVersion: latest,
      hasUpdate,
      releaseName: String(data.name || `v${latest}`),
      releaseUrl: String(data.html_url || RELEASES_PAGE),
      downloadUrl: String((exeAsset && exeAsset.browser_download_url) || ''),
      publishedAt: String(data.published_at || ''),
    };
  } catch (e) {
    return { ok: false, error: `检查更新失败: ${(e && e.message) || e}` };
  } finally {
    if (ctx) await ctx.dispose().catch(() => {});
  }
}
