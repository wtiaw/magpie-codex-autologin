import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_PATH } from './config.mjs';

const EMPTY_STATE = () => ({ version: 1, skipped: {} });
const INTERVAL_ERROR = '定时检测间隔须为 1~1440 分钟的整数';

export function autoReloginStateFileFor(cfg) {
  if (process.env.CODEX_AUTOLOGIN_AUTO_STATE) return path.resolve(process.env.CODEX_AUTOLOGIN_AUTO_STATE);
  if (cfg && cfg.autoReloginStatePath) return path.resolve(String(cfg.autoReloginStatePath));
  return path.join(path.dirname(CONFIG_PATH), 'auto-relogin-state.json');
}

export function normalizeAutoCheckIntervalMin(raw) {
  let value;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) {
    value = Number(raw.trim());
  } else {
    return { ok: false, error: INTERVAL_ERROR };
  }
  if (!Number.isInteger(value) || value < 1 || value > 1440) return { ok: false, error: INTERVAL_ERROR };
  return { ok: true, value };
}

function normalizeState(raw) {
  const state = EMPTY_STATE();
  if (!raw || typeof raw !== 'object' || !raw.skipped || typeof raw.skipped !== 'object') return state;
  for (const [rawKey, rawRecord] of Object.entries(raw.skipped)) {
    if (!rawRecord || typeof rawRecord !== 'object') continue;
    const email = String(rawRecord.email || rawKey || '').trim();
    const emailLower = email.toLowerCase();
    if (!emailLower) continue;
    state.skipped[emailLower] = {
      email,
      reason: String(rawRecord.reason || ''),
      failedAt: Number(rawRecord.failedAt) || 0,
    };
  }
  return state;
}

export function loadAutoReloginState(cfg) {
  try {
    return normalizeState(JSON.parse(fs.readFileSync(autoReloginStateFileFor(cfg), 'utf8')));
  } catch {
    return EMPTY_STATE();
  }
}

export function saveAutoReloginState(cfg, state) {
  const file = autoReloginStateFileFor(cfg);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(normalizeState(state), null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup failure */ }
    throw e;
  }
}

export function markAutoReloginSkipped(cfg, email, reason = '', failedAt = Date.now()) {
  const value = String(email || '').trim();
  const emailLower = value.toLowerCase();
  if (!emailLower) return null;
  const state = loadAutoReloginState(cfg);
  const record = {
    email: value,
    reason: String(reason || '自动重登失败').slice(0, 300),
    failedAt: Number(failedAt) || Date.now(),
  };
  state.skipped[emailLower] = record;
  saveAutoReloginState(cfg, state);
  return record;
}

export function clearAutoReloginSkipped(cfg, email) {
  const emailLower = String(email || '').trim().toLowerCase();
  if (!emailLower) return false;
  const state = loadAutoReloginState(cfg);
  if (!Object.prototype.hasOwnProperty.call(state.skipped, emailLower)) return false;
  delete state.skipped[emailLower];
  saveAutoReloginState(cfg, state);
  return true;
}

export function renameAutoReloginSkipped(cfg, oldEmail, newEmail) {
  const oldKey = String(oldEmail || '').trim().toLowerCase();
  const newValue = String(newEmail || '').trim();
  const newKey = newValue.toLowerCase();
  if (!oldKey || !newKey) return false;
  const state = loadAutoReloginState(cfg);
  const record = state.skipped[oldKey];
  if (!record) return false;
  delete state.skipped[oldKey];
  state.skipped[newKey] = { ...record, email: newValue };
  saveAutoReloginState(cfg, state);
  return true;
}

export function selectAutoReloginTargets(accounts, skippedMap = {}) {
  const targets = [];
  const skippedAccounts = [];
  for (const account of accounts || []) {
    if (!account || account.status !== 'expired') continue;
    const key = String(account.emailLower || account.email || '').trim().toLowerCase();
    if (key && skippedMap[key]) skippedAccounts.push(account);
    else targets.push(account);
  }
  return { targets, skippedAccounts };
}
