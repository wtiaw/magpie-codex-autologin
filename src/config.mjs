import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_PATH = process.env.CODEX_AUTOLOGIN_CONFIG || path.join(PROJECT_ROOT, 'config.json');

const DEFAULT_CONFIG = {
  credentialsPath: path.join(os.homedir(), 'Documents', 'GPT.md'),
  magpieExe: '',
  port: 18321,
  showBrowser: false,
  proxy: '',
  loginTimeoutSec: 120,
  loginMaxAttempts: 2,
  smsTimeoutSec: 120,
  emailCodeTimeoutSec: 180,
  autoReadEmailCode: true,
  autoCheckEnabled: false,
  autoCheckIntervalMin: 30,
};

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function findMagpieExe(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.MAGPIE_EXE) candidates.push(process.env.MAGPIE_EXE);
  candidates.push(
    'C:\\Program Files\\magpie\\magpie.exe',
    'C:\\Program Files (x86)\\magpie\\magpie.exe',
    path.join(os.homedir(), '.magpie', 'magpie.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'magpie', 'magpie.exe'),
  );
  for (const c of candidates) {
    if (c && isFile(c)) return c;
  }
  const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
  for (const name of ['magpie.exe', 'magpie']) {
    try {
      const r = spawnSync(lookup, [name], { encoding: 'utf8', windowsHide: true });
      if (r.status === 0) {
        const lines = (r.stdout || '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        for (const line of lines) {
          if (!isFile(line)) continue;
          if (/\.com$/i.test(line)) {
            const sibling = line.replace(/\.com$/i, '.exe');
            if (isFile(sibling)) return sibling;
          }
          return line;
        }
      }
    } catch {
      // ignore
    }
  }
  return explicit || 'magpie.exe';
}

export function findMagpieConfigDir() {
  const candidates = [];
  if (process.env.MAGPIE_CONFIG_DIR) candidates.push(process.env.MAGPIE_CONFIG_DIR);
  candidates.push(
    path.join(os.homedir(), '.config', 'magpie'),
    path.join(process.env.APPDATA || '', 'magpie'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'magpie'),
  );
  for (const c of candidates) {
    try {
      if (c && fs.statSync(c).isDirectory()) return c;
    } catch {
      // ignore
    }
  }
  return candidates[1];
}

function normalizeProxy(raw) {
  let v = String(raw || '').trim();
  if (!v) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'http://' + v;
  if (v.startsWith('socks://')) v = 'socks5://' + v.slice('socks://'.length);
  return v;
}

function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const q = (name) => {
      const r = spawnSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', name], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const m = (r.stdout || '').match(new RegExp(name + '\\s+REG_\\w+\\s+(.+)'));
      return m ? m[1].trim() : '';
    };
    const enabled = q('ProxyEnable');
    if (!/0x1\b/i.test(enabled)) return '';
    const server = q('ProxyServer');
    if (!server) return '';
    if (server.includes('=')) {
      const map = {};
      for (const part of server.split(';')) {
        const [k, val] = part.split('=');
        if (k && val) map[k.toLowerCase()] = val;
      }
      return map.https || map.http || '';
    }
    return server;
  } catch {
    return '';
  }
}

export function resolveProxy(explicit) {
  const env = process.env;
  const raw =
    explicit ||
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy ||
    readWindowsSystemProxy();
  return normalizeProxy(raw);
}

export function loadConfig(overrides = {}) {
  const stored = readJsonFile(CONFIG_PATH, {});
  const cfg = { ...DEFAULT_CONFIG, ...stored, ...overrides };
  cfg.credentialsPath = expandHome(cfg.credentialsPath);
  cfg.magpieExe = findMagpieExe(cfg.magpieExe);
  cfg.magpieConfigDir = findMagpieConfigDir();
  cfg.proxy = resolveProxy(cfg.proxy);
  cfg.port = Number(cfg.port) || 18321;
  cfg.showBrowser = Boolean(cfg.showBrowser);
  cfg.loginTimeoutSec = Number(cfg.loginTimeoutSec) || 120;
  const loginAttempts = Number(cfg.loginMaxAttempts);
  cfg.loginMaxAttempts = Number.isFinite(loginAttempts) && loginAttempts > 0 ? Math.min(5, Math.round(loginAttempts)) : 2;
  cfg.smsTimeoutSec = Number(cfg.smsTimeoutSec) || 120;
  cfg.emailCodeTimeoutSec = Number(cfg.emailCodeTimeoutSec) || 180;
  cfg.autoReadEmailCode = cfg.autoReadEmailCode !== false;
  cfg.autoCheckEnabled = Boolean(cfg.autoCheckEnabled);
  const autoCheckInterval = Number(cfg.autoCheckIntervalMin);
  cfg.autoCheckIntervalMin = Number.isFinite(autoCheckInterval) && Number.isInteger(autoCheckInterval) && autoCheckInterval >= 1 && autoCheckInterval <= 1440
    ? autoCheckInterval
    : 30;
  return cfg;
}

function expandHome(p) {
  if (!p) return p;
  return String(p).replace(/^~(?=$|[\\/])/, os.homedir());
}

export function saveConfig(patch) {
  const stored = readJsonFile(CONFIG_PATH, {});
  const next = { ...stored };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      next[key] = patch[key];
    }
  }
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  } catch {
    // ignore
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

export function magpiePaths(cfg) {
  const dir = cfg.magpieConfigDir || findMagpieConfigDir();
  return {
    dir,
    logins: path.join(dir, 'logins.json'),
    alerts: path.join(dir, 'signin-alerts.json'),
    gateway: path.join(dir, 'gateway.json'),
    providers: path.join(dir, 'providers.json'),
  };
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
