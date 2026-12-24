import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  loadCredentials,
  parseCredentialsText,
  parseCredentialLine,
  ensureAccountsStore,
  loadAccountsStore,
  upsertAccount,
  removeAccount,
  validateAccountFields,
  publicAccount,
  exportAccountsPayload,
  parseAccountsImport,
  importAccounts,
  renameAccountEmail,
} from '../src/credentials.mjs';
import { generateTotp, base32Decode, totpRemainingSeconds } from '../src/totp.mjs';
import {
  parseRefreshOutput,
  parseAccountConcurrencyOutput,
  readCodexConcurrency,
  normalizeConcurrencyInput,
  summarizeConcurrency,
  buildStatuses,
  decodeJwtPayload,
  subscriptionInfoFromLogin,
  normalizeMagpieUser,
  cleanupDuplicateLogins,
  getLoginAccountId,
} from '../src/magpie.mjs';
import { parseSmsResponse } from '../src/sms.mjs';
import { parseEmailCodeResponse, stripHtml, summarizeMailMessages } from '../src/email.mjs';
import { emailProvider } from '../src/mailbox.mjs';
import { isRetryableLoginFailure, isAccountBannedMessage, LoginRunner } from '../src/login.mjs';
import {
  makeDeviceId,
  buildChangeEmailHeaders,
  findRebindToken,
  describeChangeEmailError,
  updateMagpieLoginEmail,
} from '../src/rebind.mjs';
import {
  parseMailboxesText,
  importMailboxes,
  loadMailboxStore,
  findMailbox,
  removeMailbox,
  mergeMailboxCredentials,
  publicMailbox,
  upsertMailbox,
  markMailboxBound,
  findBoundHistory,
} from '../src/mailboxes.mjs';
import {
  outlookFingerprint,
  extractOutlookCode,
  hasOutlookOAuth,
  pickOutlookApi,
  normalizeOutlookRestMessage,
} from '../src/outlook.mjs';
import { parseImapMessage, extractImapCode, extractImapText } from '../src/imap.mjs';
import {
  UPDATE_EXIT_CODE,
  getAppVersion,
  compareVersions,
  parseVersion,
  parseReleaseTagFromUrl,
  parseExpandedAssetsHtml,
  extractApiAssetDigest,
  getSelfUpdateContext,
  isTrustedDownloadUrl,
  updatesDirFor,
  checkTargetDirWritable,
  verifyDownloadedExe,
  downloadUpdateFile,
  checkForUpdates,
} from '../src/update.mjs';
import { loadConfig, CONFIG_PATH } from '../src/config.mjs';
import {
  normalizeAutoCheckIntervalMin,
  loadAutoReloginState,
  markAutoReloginSkipped,
  clearAutoReloginSkipped,
  renameAutoReloginSkipped,
  selectAutoReloginTargets,
} from '../src/auto-relogin.mjs';

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    console.error('    ' + (e.stack || e.message || e));
    process.exitCode = 1;
  }
}

const asyncTests = [];
function testAsync(name, fn) {
  asyncTests.push(async () => {
    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (e) {
      console.error(`  ✗ ${name}`);
      console.error('    ' + (e.stack || e.message || e));
      process.exitCode = 1;
    }
  });
}

const FAKE_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const SAMPLE_LEGACY = [
  `alice@example.com----pass-a----https://2fa.run/2fa/${FAKE_SECRET} ----+15555550101｜https://sms.example.com/sms?token=demo-a`,
  `bob@example.com----pass-b----http://2fa.run/2fa/${FAKE_SECRET} ----+15555550102｜https://sms.example.com/sms?token=demo-b`,
  `carol@example.com----pass-c----http://2fa.run/2fa/${FAKE_SECRET} ----+15555550103｜https://sms.example.com/sms?token=demo-c`,
  `dave@example.com|pass-d|${FAKE_SECRET}`,
].join('\n');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-codex-test-'));

console.log('定时自动检测配置与跳过状态测试');
test('定时检测间隔只接受 1~1440 分钟的整数', () => {
  for (const raw of [1, 30, 1440, '15']) {
    assert.deepEqual(normalizeAutoCheckIntervalMin(raw), { ok: true, value: Number(raw) });
  }
  for (const raw of [0, -5, 1441, 1.5, 'abc', null]) {
    assert.equal(normalizeAutoCheckIntervalMin(raw).ok, false);
    assert.equal(normalizeAutoCheckIntervalMin(raw).error, '定时检测间隔须为 1~1440 分钟的整数');
  }
});
test('配置默认值与定时检测间隔校验生效', () => {
  const defaults = loadConfig({ autoCheckEnabled: undefined, autoCheckIntervalMin: undefined });
  assert.equal(defaults.autoCheckEnabled, false);
  assert.equal(defaults.autoCheckIntervalMin, 30);
  assert.equal(loadConfig({ autoCheckEnabled: 1, autoCheckIntervalMin: 1440 }).autoCheckEnabled, true);
  assert.equal(loadConfig({ autoCheckIntervalMin: 0 }).autoCheckIntervalMin, 30);
  assert.equal(loadConfig({ autoCheckIntervalMin: 1.5 }).autoCheckIntervalMin, 30);
});
test('自动重登跳过状态可持久化、按邮箱忽略大小写并容忍坏文件', () => {
  const stateFile = path.join(tmpDir, 'auto-state', 'state.json');
  const previous = process.env.CODEX_AUTOLOGIN_AUTO_STATE;
  process.env.CODEX_AUTOLOGIN_AUTO_STATE = stateFile;
  try {
    assert.deepEqual(loadAutoReloginState({}), { version: 1, skipped: {} });
    const saved = markAutoReloginSkipped({}, ' Alice@Example.com ', '登录失败', 1234);
    assert.deepEqual(saved, { email: 'Alice@Example.com', reason: '登录失败', failedAt: 1234 });
    assert.equal(loadAutoReloginState({}).skipped['alice@example.com'].reason, '登录失败');
    assert.equal(clearAutoReloginSkipped({}, 'ALICE@example.com'), true);
    assert.equal(clearAutoReloginSkipped({}, 'alice@example.com'), false);
    markAutoReloginSkipped({}, 'old@example.com', '失败', 1);
    assert.equal(renameAutoReloginSkipped({}, 'OLD@example.com', 'new@example.com'), true);
    assert.equal(loadAutoReloginState({}).skipped['old@example.com'], undefined);
    assert.equal(loadAutoReloginState({}).skipped['new@example.com'].email, 'new@example.com');
    fs.writeFileSync(stateFile, '{bad json', 'utf8');
    assert.deepEqual(loadAutoReloginState({}), { version: 1, skipped: {} });
  } finally {
    if (previous === undefined) delete process.env.CODEX_AUTOLOGIN_AUTO_STATE;
    else process.env.CODEX_AUTOLOGIN_AUTO_STATE = previous;
  }
});
test('定时自动重登只选择未标记的 expired 账号（兼容无 emailLower 的 buildStatuses 输出）', () => {
  const { accounts: builtAccounts } = buildStatuses({
    credentials: {
      accounts: [
        { email: 'Expired-One@example.com', emailLower: 'expired-one@example.com', lineNumber: 1 },
        { email: 'Skipped-One@example.com', emailLower: 'skipped-one@example.com', lineNumber: 2 },
        { email: 'ok@example.com', emailLower: 'ok@example.com', lineNumber: 3 },
        { email: 'missing@example.com', emailLower: 'missing@example.com', lineNumber: 4 },
      ],
    },
    logins: [
      { agent: 'codex', user: 'expired-one@example.com', lapsed: 'expired' },
      { agent: 'codex', user: 'skipped-one@example.com', lapsed: 'expired' },
      { agent: 'codex', user: 'ok@example.com', plan: 'plus' },
    ],
    alerts: {},
  });
  builtAccounts.push({ email: 'banned@example.com', status: 'banned' });
  const selected = selectAutoReloginTargets(builtAccounts, { 'skipped-one@example.com': { email: 'Skipped-One@example.com' } });
  assert.deepEqual(selected.targets.map((account) => account.email), ['Expired-One@example.com']);
  assert.deepEqual(selected.skippedAccounts.map((account) => account.email), ['Skipped-One@example.com']);
});

console.log('凭据解析测试');
test('解析旧格式凭据文件中的 4 个账号', () => {
  const file = path.join(tmpDir, 'legacy.md');
  fs.writeFileSync(file, SAMPLE_LEGACY, 'utf8');
  const creds = loadCredentials(file);
  assert.equal(creds.exists, true);
  assert.equal(creds.accounts.length, 4);
  assert.equal(creds.errors.length, 0);
});
test('前 3 个账号使用 2fa.run 链接 + 手机号 + 短信链接', () => {
  const parsed = parseCredentialsText(SAMPLE_LEGACY);
  for (const acc of parsed.accounts.slice(0, 3)) {
    assert.equal(acc.totpKind, '2fa.run');
    assert.match(acc.totpUrl, /^https:\/\/2fa\.run\/2fa\/[A-Z0-9]+$/);
    assert.equal(acc.totpSecret, acc.totpUrl.split('/2fa/')[1]);
    assert.match(acc.phone, /^\+\d{6,15}$/);
    assert.match(acc.smsUrl, /^https:\/\/sms\.example\.com\/sms\?token=/);
  }
});
test('第 4 个账号解析出 Base32 密钥且没有短信接码', () => {
  const parsed = parseCredentialsText(SAMPLE_LEGACY);
  const acc = parsed.accounts[3];
  assert.equal(acc.email, 'dave@example.com');
  assert.equal(acc.totpKind, 'secret');
  assert.equal(acc.totpSecret, FAKE_SECRET);
  assert.equal(acc.smsUrl, '');
});
test('支持竖线分隔格式与裸 2fa.run token', () => {
  const parsed = parseCredentialsText(
    [
      'a@example.com|pass1|JBSWY3DPEHPK3PXP',
      'b@example.com|pass2|JBSWY3DPEHPK3PXP8JBSWY3DPEHPK3PXP',
      'c@example.com----pass3----+14155550100｜https://sms.example.com/sms?token=abc',
    ].join('\n'),
  );
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.accounts.length, 3);
  assert.equal(parsed.accounts[0].totpKind, 'secret');
  assert.equal(parsed.accounts[1].totpKind, '2fa.run');
  assert.equal(parsed.accounts[1].totpUrl, 'https://2fa.run/2fa/JBSWY3DPEHPK3PXP8JBSWY3DPEHPK3PXP');
  assert.equal(parsed.accounts[2].phone, '+14155550100');
  assert.equal(parsed.accounts[2].smsUrl, 'https://sms.example.com/sms?token=abc');
});
test('忽略空行、注释并报告非法行', () => {
  const parsed = parseCredentialsText('\n# comment\nbadline\nfoo@bar.com|pw\n');
  assert.equal(parsed.accounts.length, 1);
  assert.equal(parsed.errors.length, 1);
});
test('单行解析可直接调用', () => {
  const acc = parseCredentialLine('x@y.com|p@ss|JBSWY3DPEHPK3PXP', 1);
  assert.equal(acc.email, 'x@y.com');
  assert.equal(acc.password, 'p@ss');
});

console.log('TOTP 算法测试');
test('Base32 解码与 RFC 6238 测试向量一致', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
  assert.equal(base32Decode(secret).toString('utf8'), '12345678901234567890');
  assert.equal(generateTotp(secret, { time: 59 * 1000, digits: 8 }), '94287082');
  assert.equal(generateTotp(secret, { time: 59 * 1000, digits: 6 }), '287082');
  assert.equal(generateTotp(secret, { time: 1111111109000, digits: 8 }), '07081804');
});
test('本地密钥生成 6 位数字且同周期稳定', () => {
  const t = 1797570000000;
  const a = generateTotp(FAKE_SECRET, { time: t });
  const b = generateTotp(FAKE_SECRET, { time: t + 1000 });
  assert.match(a, /^\d{6}$/);
  assert.equal(a, b);
});
test('剩余秒数在 1..30 之间', () => {
  const left = totpRemainingSeconds(1797570000000);
  assert.ok(left >= 1 && left <= 30);
});

console.log('magpie 状态检测测试');
test('解析 magpie accounts refresh 输出', () => {
  const out = [
    '✓ codex a@example.com renewed',
    "✗ codex b@example.com b@example.com's sign-in has expired — add the account again to use it",
    '· codex c@example.com signed in now · codex renews it itself',
    "magpie: 1 of 3 accounts couldn't be renewed",
  ].join('\n');
  const r = parseRefreshOutput(out);
  assert.ok(r.renewed.has('a@example.com'));
  assert.ok(r.failed.has('b@example.com'));
  assert.ok(r.failed.get('b@example.com').includes('expired'));
  assert.ok(r.ok.has('c@example.com'));
  assert.equal(r.summary, "magpie: 1 of 3 accounts couldn't be renewed");
  const duplicate = parseRefreshOutput(
    [
      "✗ codex same@example.com same@example.com's sign-in has expired",
      '✓ codex same@example.com renewed',
    ].join('\n'),
  );
  assert.equal(duplicate.failed.has('same@example.com'), false);
});

test('解析 Magpie CLI 并发上限，保留账号后缀并区分继承与单独设置', () => {
  const suffixed = 'alice@example.com · bdb7d6ea';
  const output = [
    '',
    `  ${suffixed} · at most 1 at once (its own)  `,
    'bob@example.com · no limit at once',
    'carol@example.com · at most 2 at once',
    'dave@example.com · no limit at once (its own)',
    'magpie: ignored',
  ].join('\r\n');
  assert.deepEqual(parseAccountConcurrencyOutput(output), new Map([
    [suffixed, { user: suffixed, limit: 1, own: true }],
    ['bob@example.com', { user: 'bob@example.com', limit: null, own: false }],
    ['carol@example.com', { user: 'carol@example.com', limit: 2, own: false }],
    ['dave@example.com', { user: 'dave@example.com', limit: null, own: true }],
  ]));
});

test('从 providers.json 读取 Codex 默认上限与单账号设置', () => {
  const magpieConfigDir = fs.mkdtempSync(path.join(tmpDir, 'concurrency-providers-'));
  const file = path.join(magpieConfigDir, 'providers.json');
  const alice = 'Alice@example.com · bdb7d6ea';
  fs.writeFileSync(file, JSON.stringify({ providers: [
    null,
    { id: 'other', concurrency: 10, accountConcurrency: { 'other@example.com': 99 } },
    {
      id: 'codex',
      maxConcurrency: 4.6,
      accountConcurrency: {
        [alice]: 1.6,
        'bob@example.com': 0,
        'carol@example.com': -1,
        'dave@example.com': '9',
        'eve@example.com': null,
      },
    },
  ] }));
  const concurrency = readCodexConcurrency({ magpieConfigDir });
  assert.equal(concurrency.available, true);
  assert.equal(concurrency.defaultLimit, 5);
  assert.deepEqual(concurrency.accounts, new Map([
    [alice, { limit: 2, own: true }],
    ['bob@example.com', { limit: null, own: true }],
    ['carol@example.com', { limit: null, own: true }],
  ]));
  assert.deepEqual(concurrency.accountsLower.get(alice.toLowerCase()), { limit: 2, own: true });
});

test('区分缺失或损坏的 providers.json 与没有 Codex 设置的有效文件', () => {
  const magpieConfigDir = fs.mkdtempSync(path.join(tmpDir, 'concurrency-missing-'));
  const file = path.join(magpieConfigDir, 'providers.json');
  const empty = { available: false, defaultLimit: null, accounts: new Map(), accountsLower: new Map() };
  assert.deepEqual(readCodexConcurrency({ magpieConfigDir }), empty);
  fs.writeFileSync(file, '{invalid');
  assert.deepEqual(readCodexConcurrency({ magpieConfigDir }), empty);
  fs.writeFileSync(file, '{}');
  assert.deepEqual(readCodexConcurrency({ magpieConfigDir }), { ...empty, available: true });
});

test('账号状态保留完整 Magpie 标识，优先使用文件并发设置和有效默认值', () => {
  const magpieConfigDir = fs.mkdtempSync(path.join(tmpDir, 'concurrency-status-'));
  const file = path.join(magpieConfigDir, 'providers.json');
  const alice = 'Alice@example.com · bdb7d6ea';
  const codex = {
    id: 'codex',
    accountConcurrency: {
      [alice]: 2,
      [alice.toLowerCase()]: 7,
      'BOB@example.com': 0,
      'alice@example.com': 99,
    },
  };
  fs.writeFileSync(file, JSON.stringify({ providers: [codex] }));
  const args = {
    credentials: {
      accounts: ['alice', 'bob', 'carol', 'dave', 'eve'].map((user) => ({
        email: `${user}@example.com`,
        emailLower: `${user}@example.com`,
      })),
    },
    logins: [alice, 'bob@example.com', 'carol@example.com', 'dave@example.com']
      .map((user) => ({ agent: 'codex', user })),
    alerts: {},
  };
  const cliEntries = parseAccountConcurrencyOutput([
    `${alice} · at most 9 at once (its own)`,
    'bob@example.com · at most 9 at once',
    'CAROL@example.com · at most 3 at once',
    'DAVE@example.com · at most 9 at once (its own)',
    'eve@example.com · at most 9 at once (its own)',
  ].join('\n'));
  const getStatuses = () => buildStatuses({
    ...args,
    concurrency: { ...readCodexConcurrency({ magpieConfigDir }), cliEntries },
  }).accounts;
  const values = (accounts) => accounts.map((a) => [a.magpieUser, a.concurrencyLimit, a.concurrencyOwn]);
  const configured = getStatuses();
  assert.equal(configured[4].status, 'not_added');
  assert.deepEqual(values(configured), [
    [alice, 2, true],
    ['bob@example.com', null, true],
    ['carol@example.com', 3, false],
    ['dave@example.com', null, false],
    ['', null, false],
  ]);

  fs.writeFileSync(file, JSON.stringify({ providers: [{ ...codex, maxConcurrent: 5 }] }));
  assert.deepEqual(values(getStatuses()).slice(2), [
    ['carol@example.com', 5, false],
    ['dave@example.com', 5, false],
    ['', null, false],
  ]);

  fs.unlinkSync(file);
  assert.deepEqual(values(getStatuses()), [
    [alice, 9, true],
    ['bob@example.com', 9, false],
    ['carol@example.com', 3, false],
    ['dave@example.com', 9, true],
    ['', null, false],
  ]);
  assert.deepEqual(values(buildStatuses(args).accounts)[0], [alice, null, false]);
});

test('汇总 Magpie 账号统一上限、不限、混合及无账号的情况', () => {
  const status = (concurrencyLimit) => ({ inMagpie: true, concurrencyLimit });
  const excluded = { inMagpie: false, concurrencyLimit: 42 };
  assert.deepEqual(summarizeConcurrency([status(2), status(2), excluded], 4), {
    total: 2, limitedCount: 2, unlimitedCount: 0, distinctLimits: [2], uniformLimit: 2, defaultLimit: 4,
  });
  assert.deepEqual(summarizeConcurrency([status(null), status(null)]), {
    total: 2, limitedCount: 0, unlimitedCount: 2, distinctLimits: [], uniformLimit: null, defaultLimit: null,
  });
  assert.deepEqual(summarizeConcurrency([status(12), status(2), status(null), status(12)]), {
    total: 4, limitedCount: 3, unlimitedCount: 1, distinctLimits: [2, 12], uniformLimit: 'mixed', defaultLimit: null,
  });
  assert.equal(summarizeConcurrency([status(2), status(null)]).uniformLimit, 'mixed');
  assert.equal(summarizeConcurrency([status(2), status(12)]).uniformLimit, 'mixed');
  assert.deepEqual(summarizeConcurrency([excluded, null]), {
    total: 0, limitedCount: 0, unlimitedCount: 0, distinctLimits: [], uniformLimit: null, defaultLimit: null,
  });
});

test('校验并发上限输入并转换为 Magpie CLI 参数', () => {
  for (const raw of [null, undefined, '', 'off', 'unlimited', 0, '0']) {
    assert.deepEqual(normalizeConcurrencyInput(raw), { ok: true, mode: 'off', limit: null, cliArg: 'off' });
  }
  assert.deepEqual(normalizeConcurrencyInput('default'), {
    ok: true, mode: 'default', limit: null, cliArg: 'default',
  });
  for (const raw of [1, 100, '1', ' 10 ', '100']) {
    assert.deepEqual(normalizeConcurrencyInput(raw), {
      ok: true, mode: 'limit', limit: Number(raw), cliArg: String(Number(raw)),
    });
  }
  for (const raw of [-1, 101, 1.5, '1.5', NaN, Infinity, 'abc', true, [1], {}]) {
    assert.deepEqual(normalizeConcurrencyInput(raw), {
      ok: false, error: '并发上限须为 1~100 的整数，或设为不限',
    });
  }
});

test('通过 Magpie CLI 查询并设置并发上限时完整传递带后缀的账号标识', () => {
  const cliDir = fs.mkdtempSync(path.join(tmpDir, 'concurrency-cli-'));
  const magpieModule = new URL('../src/magpie.mjs', import.meta.url).href;
  const user = 'alice@example.com · bdb7d6ea';
  fs.writeFileSync(path.join(cliDir, 'provider'), `
    const [subcommand, provider, account, value, ...rest] = process.argv.slice(2);
    const user = ${JSON.stringify(user)};
    if (subcommand !== 'account-concurrency' || provider !== 'codex' || rest.length) process.exit(1);
    if (account === undefined) console.log(user + ' · at most 4 at once (its own)');
    else if (account !== user || value !== 'off') {
      console.error('unexpected arguments');
      process.exitCode = 2;
    }
  `);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { getCodexConcurrencyFromCli, setAccountConcurrency } from ${JSON.stringify(magpieModule)};
    const cfg = { magpieExe: process.execPath };
    const user = ${JSON.stringify(user)};
    const queried = await getCodexConcurrencyFromCli(cfg);
    assert.equal(queried.code, 0);
    assert.deepEqual(queried.entries.get(user), { user, limit: 4, own: true });
    assert.deepEqual(await setAccountConcurrency(cfg, user, null), {
      ok: true, code: 0, output: '', error: '', limit: null, mode: 'off',
    });
    assert.equal((await setAccountConcurrency(cfg, 'alice@example.com', null)).error, 'unexpected arguments');
    assert.equal((await setAccountConcurrency(cfg, '  ', 10)).code, null);
    assert.equal((await setAccountConcurrency(cfg, user, 101)).code, null);
  `], { cwd: cliDir, timeout: 10000, windowsHide: true });
});

test('合并 lapsed / refused / 未添加 / refresh 失败状态（不依赖滞后的 signin-alerts）', () => {
  const credentials = {
    accounts: [
      { email: 'ok@example.com', emailLower: 'ok@example.com', lineNumber: 1 },
      { email: 'lapsed@example.com', emailLower: 'lapsed@example.com', lineNumber: 2 },
      { email: 'refused@example.com', emailLower: 'refused@example.com', lineNumber: 3 },
      { email: 'missing@example.com', emailLower: 'missing@example.com', lineNumber: 4 },
      { email: 'refresh@example.com', emailLower: 'refresh@example.com', lineNumber: 5 },
      { email: 'alert@example.com', emailLower: 'alert@example.com', lineNumber: 6 },
    ],
  };
  const logins = [
    { agent: 'codex', user: 'ok@example.com', plan: 'plus' },
    { agent: 'codex', user: 'lapsed@example.com', lapsed: 'expired' },
    { agent: 'codex', user: 'refused@example.com', refused: 'revoked:abc' },
    { agent: 'codex', user: 'refresh@example.com' },
    { agent: 'codex', user: 'alert@example.com' },
  ];
  const alerts = {
    'codex|alert@example.com|gone': { at: '2026-01-01T00:00:00Z' },
    'codex|ok@example.com|gone': { at: '2026-01-01T00:00:00Z', usable: '2026-01-02T00:00:00Z' },
  };
  const cliAccounts = [{ user: 'ok@example.com', plan: 'plus', windows: [{ name: '5 hours', remaining: 80 }] }];
  const { accounts } = buildStatuses({
    credentials,
    logins,
    alerts,
    refreshFailed: new Map([['refresh@example.com', 'expired']]),
    cliAccounts,
  });
  const by = Object.fromEntries(accounts.map((a) => [a.email, a]));
  assert.equal(by['ok@example.com'].status, 'ok');
  assert.equal(by['ok@example.com'].windows.length, 1);
  assert.equal(by['lapsed@example.com'].status, 'expired');
  assert.equal(by['refused@example.com'].status, 'expired');
  assert.equal(by['missing@example.com'].status, 'not_added');
  assert.equal(by['refresh@example.com'].status, 'expired');
  // signin-alerts 里的 gone/usable 更新滞后于实际登录态，状态应以 logins.json 与 refresh 结果为准
  assert.equal(by['alert@example.com'].status, 'ok');
});

test('识别 Magpie 新版本的 user 后缀（邮箱 · accountId）', () => {
  assert.equal(normalizeMagpieUser('TiffanyColeM68793h@outlook.com · 0774f469'), 'tiffanycolem68793h@outlook.com');
  assert.equal(normalizeMagpieUser('plain@example.com'), 'plain@example.com');
  assert.equal(normalizeMagpieUser(''), '');
  const { accounts, extraCodexAccounts } = buildStatuses({
    credentials: {
      accounts: [{ email: 'TiffanyColeM68793h@outlook.com', emailLower: 'tiffanycolem68793h@outlook.com', lineNumber: 1 }],
    },
    logins: [{ agent: 'codex', user: 'tiffanycolem68793h@outlook.com · 0774f469', plan: 'plus' }],
    alerts: {},
    cliAccounts: [{ user: 'tiffanycolem68793h@outlook.com · 0774f469', plan: 'plus', windows: [] }],
  });
  assert.equal(accounts[0].status, 'ok');
  assert.equal(accounts[0].inMagpie, true);
  assert.equal(accounts[0].plan, 'plus');
  assert.equal(extraCodexAccounts.length, 0);
  // refresh 输出中的后缀 user 应还原成邮箱键
  const ref = parseRefreshOutput(
    [
      '✓ codex tiffanycolem68793h@outlook.com · 0774f469 renewed',
      "✗ codex dead@outlook.com · 12345678 dead@outlook.com's sign-in has expired — add the account again to use it",
    ].join('\n'),
  );
  assert.ok(ref.renewed.has('tiffanycolem68793h@outlook.com'));
  assert.ok(ref.failed.has('dead@outlook.com'));
  // 同一邮箱同时存在失效旧记录与未失效后缀记录时，优先采用未失效的一条
  const dup = buildStatuses({
    credentials: {
      accounts: [
        { email: 'TiffanyColeM68793h@outlook.com', emailLower: 'tiffanycolem68793h@outlook.com', lineNumber: 1 },
        { email: 'dup@outlook.com', emailLower: 'dup@outlook.com', lineNumber: 2 },
      ],
    },
    logins: [
      { agent: 'codex', user: 'tiffanycolem68793h@outlook.com', lapsed: 'expired', plan: 'free' },
      { agent: 'codex', user: 'tiffanycolem68793h@outlook.com · 0774f469', plan: 'plus' },
      { agent: 'codex', user: 'dup@outlook.com · 0774f469' },
    ],
    alerts: {},
    cliAccounts: [],
    refreshFailed: new Map([['dup@outlook.com · 0774f469', '登录已失效']]),
  });
  const dupBy = Object.fromEntries(dup.accounts.map((a) => [a.email, a]));
  assert.equal(dupBy['TiffanyColeM68793h@outlook.com'].status, 'ok');
  assert.equal(dupBy['TiffanyColeM68793h@outlook.com'].plan, 'plus');
  assert.equal(dupBy['dup@outlook.com'].status, 'expired');
  assert.equal(dupBy['dup@outlook.com'].message, '登录已失效');
});

test('有效记录优先于 refused 旧记录', () => {
  const { accounts } = buildStatuses({
    credentials: {
      accounts: [{ email: 'refused@example.com', emailLower: 'refused@example.com', lineNumber: 1 }],
    },
    logins: [
      { agent: 'codex', user: 'refused@example.com', refused: 'revoked' },
      { agent: 'codex', user: 'refused@example.com · active', plan: 'plus' },
    ],
    alerts: {},
    cliAccounts: [],
  });
  assert.equal(accounts[0].status, 'ok');
  assert.equal(accounts[0].plan, 'plus');
});

test('从显式 account_id 或 JWT claim 读取 OpenAI 账号 ID', () => {
  const payload = {
    'https://api.openai.com/auth': { chatgpt_account_id: 'jwt-account' },
  };
  const jwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
  assert.equal(getLoginAccountId({ auth: { tokens: { account_id: 'explicit-account', access_token: jwt } } }), 'explicit-account');
  assert.equal(getLoginAccountId({ auth: { tokens: { access_token: jwt } } }), 'jwt-account');
  assert.equal(getLoginAccountId({ auth: { tokens: {} } }), '');
});

test('登录成功后按 account_id 清理跨邮箱的失效重复记录', () => {
  const magpieDir = path.join(tmpDir, 'duplicate-logins-magpie');
  fs.mkdirSync(magpieDir, { recursive: true });
  const loginsFile = path.join(magpieDir, 'logins.json');
  fs.writeFileSync(
    loginsFile,
    JSON.stringify([
      {
        id: 'old-row',
        agent: 'codex',
        user: 'old@example.com',
        lapsed: 'old@example.com sign-in has expired',
        auth: { tokens: { account_id: 'same-account' } },
      },
      {
        id: 'new-row',
        agent: 'codex',
        user: 'new@example.com · same-acc',
        auth: { tokens: { account_id: 'same-account' } },
      },
      {
        id: 'other-row',
        agent: 'codex',
        user: 'other@example.com',
        lapsed: 'revoked',
        auth: { tokens: { account_id: 'other-account' } },
      },
    ]),
    'utf8',
  );
  const result = cleanupDuplicateLogins(
    { magpieConfigDir: magpieDir },
    { accountId: 'same-account', activeUser: 'new@example.com' },
  );
  assert.equal(result.removed, 1);
  assert.deepEqual(result.removedUsers, ['old@example.com']);
  const remaining = JSON.parse(fs.readFileSync(loginsFile, 'utf8'));
  assert.deepEqual(
    remaining.map((entry) => entry.user),
    ['new@example.com · same-acc', 'other@example.com'],
  );
});

test('清理不会删除不同 account_id 或缺少 account_id 的记录', () => {
  const magpieDir = path.join(tmpDir, 'duplicate-logins-protected');
  fs.mkdirSync(magpieDir, { recursive: true });
  const loginsFile = path.join(magpieDir, 'logins.json');
  fs.writeFileSync(
    loginsFile,
    JSON.stringify([
      {
        agent: 'codex',
        user: 'same@example.com',
        lapsed: 'expired',
        auth: { tokens: { account_id: 'other-account' } },
      },
      {
        agent: 'codex',
        user: 'same@example.com · active',
        auth: { tokens: { account_id: 'active-account' } },
      },
      { agent: 'codex', user: 'same@example.com', lapsed: 'legacy', auth: { tokens: {} } },
    ]),
    'utf8',
  );
  const result = cleanupDuplicateLogins(
    { magpieConfigDir: magpieDir },
    { accountId: 'active-account', activeUser: 'same@example.com' },
  );
  assert.equal(result.removed, 0);
  assert.equal(Boolean(result.skipped), false);
  assert.equal(JSON.parse(fs.readFileSync(loginsFile, 'utf8')).length, 3);
});

test('从 JWT 令牌解析账号订阅到期时间', () => {
  const payload = {
    'https://api.openai.com/auth': {
      chatgpt_plan_type: 'plus',
      chatgpt_subscription_active_start: '2026-12-19T00:00:00+00:00',
      chatgpt_subscription_active_until: '2027-02-01T00:00:00+00:00',
    },
  };
  const fakeJwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
  const decoded = decodeJwtPayload(fakeJwt);
  assert.equal(decoded['https://api.openai.com/auth'].chatgpt_plan_type, 'plus');
  const sub = subscriptionInfoFromLogin({ auth: { tokens: { id_token: fakeJwt } } });
  assert.equal(sub.until, '2027-02-01T00:00:00+00:00');
  assert.equal(sub.planType, 'plus');
  assert.equal(subscriptionInfoFromLogin({ auth: { tokens: {} } }), null);
  const { accounts } = buildStatuses({
    credentials: { accounts: [{ email: 'exp@example.com', emailLower: 'exp@example.com', lineNumber: 1 }] },
    logins: [{ agent: 'codex', user: 'exp@example.com', plan: 'plus', auth: { tokens: { id_token: fakeJwt } } }],
    alerts: {},
    cliAccounts: [],
  });
  assert.equal(accounts[0].subscriptionUntil, '2027-02-01T00:00:00+00:00');
});

console.log('短信解析测试');
test('识别无消息响应与验证码消息', () => {
  assert.equal(parseSmsResponse('no|暂时没有消息|2026-12-31 00:00:00').empty, true);
  const r = parseSmsResponse('ok|2026-12-18 13:00:00|【OpenAI】Your verification code is 482913. Do not share it.');
  assert.equal(r.empty, false);
  assert.equal(r.code, '482913');
});

console.log('邮箱验证码测试');
test('解析纯文本、HTML、JSON 和无消息响应', () => {
  assert.equal(parseEmailCodeResponse('no|暂时没有消息|2026-12-31 00:00:00').empty, true);
  assert.equal(parseEmailCodeResponse('<p>Your OpenAI verification code is <b>482913</b>.</p>').code, '482913');
  assert.equal(parseEmailCodeResponse('OpenAI\nYour code is 123456\nSent at 2026-12-22 10:00:00').code, '123456');
  assert.equal(parseEmailCodeResponse(JSON.stringify({ code: '654321' })).code, '654321');
  assert.equal(
    parseEmailCodeResponse(
      JSON.stringify({ emails: [{ subject: 'Your OpenAI verification code', body: 'Code: 111222' }] }),
    ).code,
    '111222',
  );
  assert.equal(parseEmailCodeResponse('phone 13194577108, date 2026-12-22').code, '');
  assert.equal(emailProvider('user@gmail.com'), 'gmail');
  assert.equal(emailProvider('user@googlemail.com'), 'gmail');
  assert.equal(emailProvider('user@icloud.com'), 'icloud');
  assert.equal(emailProvider('user@example.com'), 'other');
});
test('汇总最近邮件时优先 OpenAI 验证码并清理 HTML 摘要', () => {
  const summary = summarizeMailMessages([
    {
      from: 'orders@example.com',
      subject: 'Order confirmation',
      receivedAt: '2026-12-24T10:00:00Z',
      body: 'Your order number is 123456',
    },
    {
      from: 'no-reply@openai.com',
      subject: 'Your verification code',
      receivedAt: '2026-12-24T09:00:00Z',
      body: '<p>Your <b>OpenAI</b> verification code is <strong>482913</strong>.</p>',
    },
  ]);
  assert.equal(summary.code, '482913');
  assert.equal(summary.matchedMessage.subject, 'Your verification code');
  assert.equal(summary.messages[1].snippet, 'Your OpenAI verification code is 482913 .');
  assert.equal(stripHtml(summary.messages[1].snippet).includes('<'), false);
});
test('汇总邮件没有 OpenAI 邮件时回退到首个验证码并支持空数组', () => {
  const fallback = summarizeMailMessages([
    { from: 'shop@example.com', subject: 'Order', body: 'Order number 654321' },
    { from: 'news@example.com', subject: 'Digest', body: 'No code here' },
  ]);
  assert.equal(fallback.code, '654321');
  assert.equal(fallback.matchedMessage.from, 'shop@example.com');
  assert.deepEqual(summarizeMailMessages([]), { code: '', matchedMessage: null, messages: [] });
});

console.log('GUI 账号配置测试');
const testCfg = {
  accountsPath: path.join(tmpDir, 'accounts.json'),
  credentialsPath: path.join(tmpDir, 'legacy.md'),
};

test('首次使用自动从旧凭据文件迁移到 accounts.json', () => {
  fs.writeFileSync(
    testCfg.credentialsPath,
    `legacy@example.com----pass123----http://2fa.run/2fa/${FAKE_SECRET}\n`,
    'utf8',
  );
  const store = ensureAccountsStore(testCfg);
  assert.equal(store.migrated, true);
  assert.equal(store.accounts.length, 1);
  assert.equal(store.accounts[0].email, 'legacy@example.com');
  assert.equal(store.accounts[0].totpSecret, FAKE_SECRET);
  assert.ok(fs.existsSync(testCfg.accountsPath));
  const raw = JSON.parse(fs.readFileSync(testCfg.accountsPath, 'utf8'));
  assert.equal(raw.accounts.length, 1);
  assert.equal(raw.accounts[0].password, 'pass123');
});

test('校验邮箱、密码与 2FA 输入格式', () => {
  assert.equal(validateAccountFields({ email: 'bad', password: 'x', totp: 'JBSWY3DPEHPK3PXP' }).ok, false);
  assert.equal(validateAccountFields({ email: 'a@b.com', password: 'x', totp: 'not-a-secret' }).ok, false);
  assert.equal(validateAccountFields({ email: 'a@b.com', password: 'x', totp: 'https://example.com/x' }).ok, false);
  const ok1 = validateAccountFields({ email: 'a@b.com', password: 'x', totp: `https://2fa.run/2fa/${FAKE_SECRET}` });
  assert.equal(ok1.ok, true);
  assert.equal(ok1.totpKind, 'totpSecretWithUrl');
  const ok2 = validateAccountFields({ email: 'a@b.com', password: 'x', totp: 'JBSWY3DPEHPK3PXP' });
  assert.equal(ok2.ok, true);
  assert.equal(ok2.totpKind, 'totpSecret');
});

test('通过配置添加账号、检测重复与不透出密钥', () => {
  const added = upsertAccount(testCfg, {
    mode: 'add',
    email: 'new@example.com',
    password: 'pw-1',
    totp: `http://2fa.run/2fa/${FAKE_SECRET}`,
  });
  assert.equal(added.ok, true);
  assert.equal(added.action, 'added');
  const dup = upsertAccount(testCfg, {
    mode: 'add',
    email: 'NEW@example.com',
    password: 'pw-2',
    totp: 'JBSWY3DPEHPK3PXP',
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.status, 409);
  const missingTotp = upsertAccount(testCfg, { mode: 'add', email: 'x@example.com', password: 'p', totp: '' });
  assert.equal(missingTotp.ok, false);
  const store = loadAccountsStore(testCfg);
  const acc = store.accounts.find((a) => a.email === 'new@example.com');
  assert.equal(acc.totpKind, '2fa.run');
  assert.equal(acc.totpUrl, `https://2fa.run/2fa/${FAKE_SECRET}`);
  assert.equal(acc.totpSecret, FAKE_SECRET);
  const pub = publicAccount(acc);
  assert.equal(pub.hasPassword, true);
  assert.equal(pub.hasTotp, true);
  assert.equal('password' in pub, false);
  assert.equal('totpSecret' in pub, false);
  assert.equal('totpUrl' in pub, false);
});

test('账号支持可选邮箱验证码链接并校验 URL', () => {
  const mailCfg = {
    accountsPath: path.join(tmpDir, 'mailcode-accounts.json'),
    credentialsPath: path.join(tmpDir, 'mailcode-legacy.md'),
  };
  const parsed = parseCredentialsText(
    `x@example.com|pass|JBSWY3DPEHPK3PXP|https://mail.example.com/inbox?token=abc`,
  );
  assert.equal(parsed.accounts[0].emailCodeUrl, 'https://mail.example.com/inbox?token=abc');
  const bad = validateAccountFields({
    email: 'a@b.com',
    password: 'pw',
    totp: FAKE_SECRET,
    emailCodeUrl: 'ftp://example.com/code',
  });
  assert.equal(bad.ok, false);
  const added = upsertAccount(mailCfg, {
    mode: 'add',
    email: 'mailcode@example.com',
    password: 'pw-mail',
    totp: FAKE_SECRET,
    emailPassword: 'gmail-secret',
    emailCodeUrl: 'https://mail.example.com/inbox?token=xyz',
  });
  assert.equal(added.ok, true);
  const acc = loadAccountsStore(mailCfg).accounts.find((a) => a.email === 'mailcode@example.com');
  assert.equal(acc.emailCodeUrl, 'https://mail.example.com/inbox?token=xyz');
  assert.equal(acc.emailPassword, 'gmail-secret');
  assert.equal(publicAccount(acc).hasEmailCode, true);
  assert.equal(publicAccount(acc).hasEmailPassword, true);
  const kept = upsertAccount(mailCfg, {
    mode: 'update',
    email: 'mailcode@example.com',
    originalEmail: 'mailcode@example.com',
    password: '',
    totp: '',
    emailPassword: '',
    emailCodeUrl: '',
  });
  assert.equal(kept.ok, true);
  const keptAcc = loadAccountsStore(mailCfg).accounts.find((a) => a.email === 'mailcode@example.com');
  assert.equal(keptAcc.emailCodeUrl, 'https://mail.example.com/inbox?token=xyz');
  assert.equal(keptAcc.emailPassword, 'gmail-secret');
});

test('导出账号配置为 JSON 并可原样解析还原', () => {
  const payload = exportAccountsPayload([
    {
      email: 'export@example.com',
      password: 'pw-export',
      emailPassword: 'gmail-pass',
      totpUrl: '',
      totpSecret: FAKE_SECRET,
      phone: '+15555550101',
      smsUrl: 'https://sms.example.com/sms?token=abc',
      emailCodeUrl: 'https://mail.example.com/inbox?token=def',
    },
  ]);
  assert.equal(payload.accounts.length, 1);
  assert.equal(payload.accounts[0].emailPassword, 'gmail-pass');
  assert.equal(payload.accounts[0].emailCodeUrl, 'https://mail.example.com/inbox?token=def');
  const parsed = parseAccountsImport(JSON.stringify(payload));
  assert.equal(parsed.format, 'json');
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.accounts.length, 1);
  assert.equal(parsed.accounts[0].emailCodeUrl, 'https://mail.example.com/inbox?token=def');
  assert.equal(parsed.accounts[0].emailPassword, 'gmail-pass');
  assert.equal(parsed.accounts[0].totpSecret, FAKE_SECRET);
});

test('导入 JSON/旧格式文本并按邮箱合并账号', () => {
  const importCfg = {
    accountsPath: path.join(tmpDir, 'import-accounts.json'),
    credentialsPath: path.join(tmpDir, 'import-legacy.md'),
  };
  let res = importAccounts(importCfg, { content: `old@example.com|pw-old|${FAKE_SECRET}` });
  assert.equal(res.ok, true);
  assert.equal(res.added, 1);
  assert.equal(res.updated, 0);
  const exported = JSON.stringify({
    version: 1,
    accounts: [
      {
        email: 'old@example.com',
        password: 'pw-new',
        emailPassword: 'gmail-new',
        totpUrl: '',
        totpSecret: FAKE_SECRET,
        phone: '',
        smsUrl: '',
        emailCodeUrl: 'https://mail.example.com/inbox',
      },
      {
        email: 'new@example.com',
        password: 'pw2',
        totp: `https://2fa.run/2fa/${FAKE_SECRET}`,
        emailCodeUrl: '',
      },
    ],
  });
  res = importAccounts(importCfg, { content: exported });
  assert.equal(res.ok, true);
  assert.equal(res.updated, 1);
  assert.equal(res.added, 1);
  assert.equal(res.total, 2);
  let store = loadAccountsStore(importCfg);
  assert.equal(store.accounts.length, 2);
  assert.equal(store.accounts.find((a) => a.email === 'old@example.com').password, 'pw-new');
  assert.equal(store.accounts.find((a) => a.email === 'old@example.com').emailPassword, 'gmail-new');
  assert.equal(store.accounts.find((a) => a.email === 'old@example.com').emailCodeUrl, 'https://mail.example.com/inbox');
  res = importAccounts(importCfg, {
    content: `legacy2@example.com----pw3----http://2fa.run/2fa/${FAKE_SECRET}`,
  });
  assert.equal(res.ok, true);
  assert.equal(res.added, 1);
  assert.equal(res.updated, 0);
  store = loadAccountsStore(importCfg);
  assert.equal(store.accounts.length, 3);
  res = importAccounts(importCfg, { content: 'no2fa@example.com----pw4' });
  assert.equal(res.ok, true);
  assert.equal(res.added, 1);
  assert.equal(loadAccountsStore(importCfg).accounts.find((a) => a.email === 'no2fa@example.com').totpKind, 'none');
  const bad = importAccounts(importCfg, { content: 'not a valid account' });
  assert.equal(bad.ok, false);
});

test('换绑邮箱时重命名本地账号并清理旧邮箱取件凭据', () => {
  const rebindCfg = {
    accountsPath: path.join(tmpDir, 'rebind-accounts.json'),
    credentialsPath: path.join(tmpDir, 'rebind-legacy.md'),
  };
  let res = upsertAccount(rebindCfg, {
    mode: 'add',
    email: 'old-mail@example.com',
    password: 'pw',
    totp: FAKE_SECRET,
    emailPassword: 'old-gmail-pass',
    emailCodeUrl: 'https://mail.example.com/inbox',
  });
  assert.equal(res.ok, true);
  const renamed = renameAccountEmail(rebindCfg, 'old-mail@example.com', 'new-mail@example.com');
  assert.equal(renamed.ok, true);
  assert.equal(renamed.oldEmail, 'old-mail@example.com');
  assert.equal(renamed.email, 'new-mail@example.com');
  const acc = loadAccountsStore(rebindCfg).accounts[0];
  assert.equal(acc.email, 'new-mail@example.com');
  assert.equal(acc.emailLower, 'new-mail@example.com');
  assert.equal(acc.password, 'pw');
  assert.equal(acc.totpSecret, FAKE_SECRET);
  assert.equal(acc.emailPassword, '');
  assert.equal(acc.emailCodeUrl, '');
  assert.equal(renameAccountEmail(rebindCfg, 'new-mail@example.com', 'same@example.com').ok, true);
  assert.equal(renameAccountEmail(rebindCfg, 'same@example.com', 'same@example.com').ok, false);
});

test('构建换绑邮箱请求头并检查 Magpie 令牌状态', () => {
  const headerEligibility = buildChangeEmailHeaders({
    token: 'tok',
    accountId: 'acct-1',
    pathName: '/backend-api/accounts/change_email/eligibility',
    deviceId: 'dev-1',
    sessionId: 'sess-1',
  });
  assert.equal(headerEligibility.Authorization, 'Bearer tok');
  assert.equal(headerEligibility['oai-device-id'], 'dev-1');
  assert.equal('chatgpt-account-id' in headerEligibility, false);
  const headerBegin = buildChangeEmailHeaders({
    token: 'tok',
    accountId: 'acct-1',
    pathName: '/backend-api/accounts/change_email/begin',
    deviceId: 'dev-1',
    sessionId: 'sess-1',
    json: true,
  });
  assert.equal(headerBegin['chatgpt-account-id'], 'acct-1');
  assert.equal(headerBegin['Content-Type'], 'application/json');
  assert.match(makeDeviceId('user@example.com'), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const magpieDir = path.join(tmpDir, 'rebind-magpie');
  fs.mkdirSync(magpieDir, { recursive: true });
  const fakeJwt = `eyJhbGciOiJub25lIn0.${Buffer.from(
    JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + 3600,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-123', email: 'token@example.com' },
    }),
  ).toString('base64url')}.sig`;
  fs.writeFileSync(
    path.join(magpieDir, 'logins.json'),
    JSON.stringify([
      {
        agent: 'codex',
        user: 'valid@example.com',
        auth: { tokens: { access_token: fakeJwt, account_id: 'acct-123' } },
      },
      {
        agent: 'codex',
        user: 'lapsed@example.com',
        lapsed: 'expired',
        auth: { tokens: { access_token: fakeJwt } },
      },
      {
        agent: 'codex',
        user: 'suffix@example.com · 0774f469',
        auth: { tokens: { access_token: fakeJwt, account_id: 'acct-123' } },
      },
    ]),
    'utf8',
  );
  const cfg = { magpieConfigDir: magpieDir };
  const ok = findRebindToken(cfg, 'valid@example.com');
  assert.equal(ok.ok, true);
  assert.equal(ok.accountId, 'acct-123');
  assert.equal(findRebindToken(cfg, 'lapsed@example.com').ok, false);
  assert.equal(findRebindToken(cfg, 'missing@example.com').ok, false);
  const suffixed = findRebindToken(cfg, 'suffix@example.com');
  assert.equal(suffixed.ok, true);
  assert.equal(updateMagpieLoginEmail(cfg, 'suffix@example.com', 'renamed@example.com'), true);
  const after = JSON.parse(fs.readFileSync(path.join(magpieDir, 'logins.json'), 'utf8'));
  const renamed = after.find((e) => /renamed/i.test(e.user || ''));
  assert.equal(renamed.user, 'renamed@example.com · 0774f469');
});

test('换绑接口错误区分 24 小时冷却与重新验证身份', () => {
  const cooldown = describeChangeEmailError(
    403,
    {
      detail: {
        code: 'sensitive_action_cooldown',
        message: '为保护账户安全，本次电子邮箱更改将暂缓 24 小时。',
        param: '1798023024573',
      },
    },
    '',
  );
  assert.equal(cooldown.code, 'sensitive_action_cooldown');
  assert.match(cooldown.error, /24 小时/);
  assert.match(cooldown.error, /与当前登录状态无关/);
  assert.ok(cooldown.cooldownUntil);
  const reauth = describeChangeEmailError(403, { detail: { code: 'reauth_required', message: 'recent auth required' } }, '');
  assert.match(reauth.error, /重新验证身份/);
  const other = describeChangeEmailError(400, { detail: { code: 'email_in_use', message: 'Email already in use' } }, '');
  assert.match(other.error, /Email already in use/);
});

test('识别账号封禁提示', () => {
  assert.equal(isAccountBannedMessage('OpenAI 登录被拒绝（account_deactivated）: 账号已被封禁或停用'), true);
  assert.equal(isAccountBannedMessage('Your account has been suspended'), true);
  assert.equal(isAccountBannedMessage('提交密码后页面仍停留在密码页'), false);
});

console.log('版本与检查更新测试');
test('版本号解析与比较', () => {
  assert.deepEqual(parseVersion('v1.6.0').parts, [1, 6, 0]);
  assert.equal(compareVersions('1.6.0', '1.5.0'), 1);
  assert.equal(compareVersions('v1.5.0', '1.5.0'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('1.5.0', '1.5.1'), -1);
  assert.equal(compareVersions('1.5.0-beta', '1.5.0'), -1);
  assert.equal(parseReleaseTagFromUrl('https://github.com/wtiaw/magpie-codex-autologin/releases/tag/v1.9.4'), 'v1.9.4');
  assert.equal(parseReleaseTagFromUrl('https://github.com/wtiaw/magpie-codex-autologin/releases/latest'), '');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(getAppVersion(), String(pkg.version));
});

test('解析 GitHub expanded_assets HTML 中的 EXE 下载链接与 SHA-256 摘要', () => {
  const exeDigest = 'CC86AFB01234567890ABCDEF1234567890ABCDEF1234567890ABCDEF12345678';
  const zipDigest = '1111111111111111111111111111111111111111111111111111111111111111';
  const html = `
    <ul>
      <li class="Box-row d-flex">
        <a href="/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/MagpieCodexAutoLogin.exe" class="Truncate">
          <span>MagpieCodexAutoLogin.exe</span>
        </a>
        <span>sha256:cc86afb0...</span>
        <clipboard-copy value="sha256:${exeDigest}" aria-label="Copy digest"></clipboard-copy>
      </li>
      <li class="Box-row d-flex">
        <a href="/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/notes.zip">notes.zip</a>
        <clipboard-copy value="sha256:${zipDigest}"></clipboard-copy>
      </li>
    </ul>
  `;
  const parsed = parseExpandedAssetsHtml(html);
  assert.equal(
    parsed.downloadUrl,
    'https://github.com/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/MagpieCodexAutoLogin.exe',
  );
  assert.equal(parsed.sha256, exeDigest.toLowerCase());

  // 文本节点形式 >sha256:...<
  const inlineHtml = `
    <div>
      <a href="/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/CustomApp.exe">CustomApp.exe</a>
      <code>sha256:${zipDigest}</code>
    </div>
  `;
  const inlineParsed = parseExpandedAssetsHtml(inlineHtml);
  assert.equal(
    inlineParsed.downloadUrl,
    'https://github.com/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/CustomApp.exe',
  );
  assert.equal(inlineParsed.sha256, zipDigest);

  // EXE 所在项缺少摘要时不能串读其他资产的摘要
  const missingDigestHtml = `
    <ul>
      <li class="Box-row">
        <a href="/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/MagpieCodexAutoLogin.exe">MagpieCodexAutoLogin.exe</a>
      </li>
      <li class="Box-row">
        <a href="/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/other.zip">other.zip</a>
        <clipboard-copy value="sha256:${zipDigest}"></clipboard-copy>
      </li>
    </ul>
  `;
  const missingParsed = parseExpandedAssetsHtml(missingDigestHtml);
  assert.equal(
    missingParsed.downloadUrl,
    'https://github.com/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/MagpieCodexAutoLogin.exe',
  );
  assert.equal(missingParsed.sha256, '');
  assert.deepEqual(parseExpandedAssetsHtml('<html>no assets</html>'), { downloadUrl: '', sha256: '' });

  assert.equal(extractApiAssetDigest({ digest: `sha256:${exeDigest}` }), exeDigest.toLowerCase());
  assert.equal(extractApiAssetDigest({ digest: 'md5:1234' }), '');
  assert.equal(extractApiAssetDigest(null), '');
});

test('校验受信任的更新下载地址', () => {
  assert.equal(
    isTrustedDownloadUrl('https://github.com/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/MagpieCodexAutoLogin.exe'),
    true,
  );
  assert.equal(isTrustedDownloadUrl('https://evil.example.com/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/a.exe'), false);
  assert.equal(isTrustedDownloadUrl('https://github.com/other/repo/releases/download/v1.9.6/MagpieCodexAutoLogin.exe'), false);
  assert.equal(isTrustedDownloadUrl('https://github.com/wtiaw/magpie-codex-autologin/releases/download/../../evil/a.exe'), false);
  assert.equal(isTrustedDownloadUrl('http://github.com/wtiaw/magpie-codex-autologin/releases/download/v1.9.6/a.exe'), false);
  assert.equal(isTrustedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123'), false);
  assert.equal(
    isTrustedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123', undefined, {
      allowRedirectHost: true,
    }),
    true,
  );
  assert.equal(isTrustedDownloadUrl('javascript:alert(1)'), false);
  assert.equal(isTrustedDownloadUrl(''), false);
});

test('自更新运行上下文、更新目录与目标目录可写性检查', () => {
  assert.equal(UPDATE_EXIT_CODE, 42);
  assert.deepEqual(
    getSelfUpdateContext({
      CODEX_AUTOLOGIN_APP_EXE: 'C:\\Apps\\MagpieCodexAutoLogin.exe',
      CODEX_AUTOLOGIN_PARENT_PID: '12345',
    }),
    { canSelfUpdate: true, appExe: 'C:\\Apps\\MagpieCodexAutoLogin.exe', parentPid: 12345 },
  );
  assert.equal(
    getSelfUpdateContext({
      CODEX_AUTOLOGIN_APP_EXE: 'C:\\Apps\\MagpieCodexAutoLogin.EXE',
      CODEX_AUTOLOGIN_PARENT_PID: '99',
    }).canSelfUpdate,
    true,
  );
  assert.equal(
    getSelfUpdateContext({
      CODEX_AUTOLOGIN_APP_EXE: 'C:\\Apps\\server.mjs',
      CODEX_AUTOLOGIN_PARENT_PID: '12345',
    }).canSelfUpdate,
    false,
  );
  assert.equal(
    getSelfUpdateContext({
      CODEX_AUTOLOGIN_APP_EXE: 'C:\\Apps\\MagpieCodexAutoLogin.exe',
      CODEX_AUTOLOGIN_PARENT_PID: '0',
    }).canSelfUpdate,
    false,
  );
  assert.equal(
    getSelfUpdateContext({
      CODEX_AUTOLOGIN_APP_EXE: 'C:\\Apps\\MagpieCodexAutoLogin.exe',
      CODEX_AUTOLOGIN_PARENT_PID: '-5',
    }).canSelfUpdate,
    false,
  );
  assert.equal(getSelfUpdateContext({}).canSelfUpdate, false);

  const customUpdatesDir = path.join(tmpDir, 'custom-updates');
  assert.equal(updatesDirFor({ updatesDir: customUpdatesDir }), customUpdatesDir);
  assert.equal(updatesDirFor({}), path.join(path.dirname(CONFIG_PATH), 'updates'));

  const writableDir = path.join(tmpDir, 'writable-app');
  fs.mkdirSync(writableDir, { recursive: true });
  assert.deepEqual(checkTargetDirWritable(path.join(writableDir, 'MagpieCodexAutoLogin.exe')), { ok: true });
  assert.equal(fs.readdirSync(writableDir).length, 0);
  const unwritable = checkTargetDirWritable(path.join(tmpDir, 'does-not-exist-dir', 'MagpieCodexAutoLogin.exe'));
  assert.equal(unwritable.ok, false);
  assert.match(unwritable.error, /没有写入权限/);
});

testAsync('检查更新优先走 Releases 重定向与 expanded_assets 摘要，避开 GitHub API 403 限流', async () => {
  let apiHits = 0;
  let webMode = 'redirect';
  let apiMode = 'rate-limit';
  const expectedSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const apiSha = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
  const srv = http.createServer((req, res) => {
    if (req.url === '/releases/latest') {
      if (webMode === 'redirect') {
        res.writeHead(302, { Location: 'https://github.com/wtiaw/magpie-codex-autologin/releases/tag/v1.9.5' });
        res.end();
        return;
      }
      if (webMode === 'json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tag_name: 'v1.9.6' }));
        return;
      }
      res.writeHead(502);
      res.end('bad gateway');
      return;
    }
    if (req.url === '/expanded_assets') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<ul><li><a href="/wtiaw/magpie-codex-autologin/releases/download/v1.9.5/MagpieCodexAutoLogin.exe">MagpieCodexAutoLogin.exe</a><clipboard-copy value="sha256:${expectedSha}"></clipboard-copy></li></ul>`,
      );
      return;
    }
    if (req.url === '/api/latest') {
      apiHits += 1;
      if (apiMode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v1.9.7',
            name: 'v1.9.7',
            html_url: 'https://github.com/wtiaw/magpie-codex-autologin/releases/tag/v1.9.7',
            assets: [
              {
                name: 'MagpieCodexAutoLogin.exe',
                browser_download_url:
                  'https://github.com/wtiaw/magpie-codex-autologin/releases/download/v1.9.7/MagpieCodexAutoLogin.exe',
                digest: `sha256:${apiSha}`,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const opts = {
    releasesPageUrl: `http://127.0.0.1:${port}/releases/latest`,
    releasesApiUrl: `http://127.0.0.1:${port}/api/latest`,
    expandedAssetsUrl: `http://127.0.0.1:${port}/expanded_assets`,
  };
  try {
    const r1 = await checkForUpdates({}, '1.9.4', opts);
    assert.equal(r1.ok, true);
    assert.equal(r1.latestVersion, '1.9.5');
    assert.equal(r1.hasUpdate, true);
    assert.equal(
      r1.downloadUrl,
      'https://github.com/wtiaw/magpie-codex-autologin/releases/download/v1.9.5/MagpieCodexAutoLogin.exe',
    );
    assert.equal(r1.sha256, expectedSha);
    assert.equal(apiHits, 0);

    webMode = 'json';
    const r2 = await checkForUpdates({}, '1.9.6', {
      ...opts,
      expandedAssetsUrl: `http://127.0.0.1:${port}/missing_expanded_assets`,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.latestVersion, '1.9.6');
    assert.equal(r2.hasUpdate, false);
    assert.equal(r2.sha256, '');
    assert.equal(apiHits, 0);

    webMode = 'fail';
    const r3 = await checkForUpdates({}, '1.9.4', opts);
    assert.equal(r3.ok, false);
    assert.equal(apiHits, 1);
    assert.match(r3.error, /403/);
    assert.match(r3.error, /限流/);

    apiMode = 'ok';
    const r4 = await checkForUpdates({}, '1.9.4', opts);
    assert.equal(r4.ok, true);
    assert.equal(r4.latestVersion, '1.9.7');
    assert.equal(r4.sha256, apiSha);
    assert.equal(apiHits, 2);
  } finally {
    srv.close();
  }
});

testAsync('流式下载更新包：跟踪 302 重定向、上报进度并通过 PE 头与 SHA-256 校验', async () => {
  const payload = Buffer.alloc(64 * 1024, 0x41);
  payload[0] = 0x4d; // 'M'
  payload[1] = 0x5a; // 'Z'
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  const nonPePayload = Buffer.alloc(32 * 1024, 0x42);
  let slowTimer = null;

  const srv = http.createServer((req, res) => {
    if (req.url === '/redirect.exe') {
      res.writeHead(302, { Location: '/real/MagpieCodexAutoLogin.exe' });
      res.end();
      return;
    }
    if (req.url === '/real/MagpieCodexAutoLogin.exe') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
      });
      const half = Math.floor(payload.length / 2);
      res.write(payload.subarray(0, half));
      setTimeout(() => res.end(payload.subarray(half)), 25);
      return;
    }
    if (req.url === '/not-pe.exe') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(nonPePayload.length),
      });
      res.end(nonPePayload);
      return;
    }
    if (req.url === '/slow.exe') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(10 * 1024 * 1024),
      });
      const chunk = Buffer.alloc(16 * 1024, 0x5a);
      chunk[0] = 0x4d;
      chunk[1] = 0x5a;
      res.write(chunk);
      slowTimer = setInterval(() => {
        if (!res.destroyed) res.write(chunk);
      }, 40);
      res.on('close', () => {
        if (slowTimer) {
          clearInterval(slowTimer);
          slowTimer = null;
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const dlDir = path.join(tmpDir, 'update-downloads');

  try {
    // 1. 302 重定向 + 进度回调 + 完整校验通过
    const dest1 = path.join(dlDir, 'MagpieCodexAutoLogin-1.9.6.exe');
    const progressEvents = [];
    const dl1 = await downloadUpdateFile({
      url: `http://127.0.0.1:${port}/redirect.exe`,
      destPath: dest1,
      onProgress: (p) => progressEvents.push(p),
    });
    assert.equal(dl1.partPath, `${dest1}.part`);
    assert.equal(dl1.bytesDownloaded, payload.length);
    assert.equal(dl1.totalBytes, payload.length);
    assert.ok(progressEvents.length >= 2);
    assert.equal(progressEvents[progressEvents.length - 1].percent, 100);
    assert.equal(progressEvents[progressEvents.length - 1].bytesDownloaded, payload.length);

    const okVerify = await verifyDownloadedExe(dl1.partPath, {
      expectedBytes: payload.length,
      expectedSha256: expectedSha,
      minBytes: 1024,
    });
    assert.equal(okVerify.ok, true);
    assert.equal(okVerify.size, payload.length);
    assert.equal(okVerify.sha256, expectedSha);

    // 2. 拒绝 SHA-256 不匹配
    const badSha = await verifyDownloadedExe(dl1.partPath, {
      expectedBytes: payload.length,
      expectedSha256: '0'.repeat(64),
      minBytes: 1024,
    });
    assert.equal(badSha.ok, false);
    assert.match(badSha.error, /SHA-256/);

    // 3. 拒绝文件大小不匹配 / 过小
    const badSize = await verifyDownloadedExe(dl1.partPath, {
      expectedBytes: payload.length + 100,
      minBytes: 1024,
    });
    assert.equal(badSize.ok, false);
    assert.match(badSize.error, /大小不匹配/);

    const tooSmall = await verifyDownloadedExe(dl1.partPath, { minBytes: payload.length + 1 });
    assert.equal(tooSmall.ok, false);
    assert.match(tooSmall.error, /过小/);

    // 4. 拒绝非 PE（缺少 MZ 头）文件
    const dest2 = path.join(dlDir, 'not-pe.exe');
    const dl2 = await downloadUpdateFile({
      url: `http://127.0.0.1:${port}/not-pe.exe`,
      destPath: dest2,
    });
    const badPe = await verifyDownloadedExe(dl2.partPath, {
      expectedBytes: nonPePayload.length,
      minBytes: 1024,
    });
    assert.equal(badPe.ok, false);
    assert.match(badPe.error, /MZ/);

    // 5. 支持 AbortController 取消下载并清理 .part 临时文件
    const dest3 = path.join(dlDir, 'aborted.exe');
    const ac = new AbortController();
    let abortErr = null;
    try {
      await downloadUpdateFile({
        url: `http://127.0.0.1:${port}/slow.exe`,
        destPath: dest3,
        signal: ac.signal,
        onProgress: (p) => {
          if (p.bytesDownloaded > 0 && !ac.signal.aborted) {
            ac.abort();
          }
        },
      });
    } catch (e) {
      abortErr = e;
    }
    assert.ok(abortErr, '取消下载应抛出 AbortError');
    assert.equal(abortErr.name, 'AbortError');
    assert.equal(fs.existsSync(`${dest3}.part`), false, '取消后应清理 .part 临时文件');

    // 6. 支持通过 HTTP 代理绝对路径形式转发下载
    let proxiedUrl = '';
    const proxySrv = http.createServer((req, res) => {
      proxiedUrl = req.url;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
      });
      res.end(payload);
    });
    await new Promise((resolve) => proxySrv.listen(0, '127.0.0.1', resolve));
    const proxyPort = proxySrv.address().port;
    try {
      const dest4 = path.join(dlDir, 'proxied.exe');
      const targetUrl = `http://example.invalid/downloads/MagpieCodexAutoLogin.exe`;
      const dl4 = await downloadUpdateFile({
        url: targetUrl,
        destPath: dest4,
        proxy: `http://127.0.0.1:${proxyPort}`,
      });
      assert.equal(proxiedUrl, targetUrl);
      assert.equal(dl4.bytesDownloaded, payload.length);
      const proxiedVerify = await verifyDownloadedExe(dl4.partPath, {
        expectedBytes: payload.length,
        expectedSha256: expectedSha,
        minBytes: 1024,
      });
      assert.equal(proxiedVerify.ok, true);
    } finally {
      proxySrv.close();
    }
  } finally {
    if (slowTimer) clearInterval(slowTimer);
    srv.close();
  }
});

console.log('邮箱库与 Outlook 收信测试');
test('解析邮箱库粘贴文本：前两项必填并支持多种分隔符', () => {
  const parsed = parseMailboxesText(
    [
      'a@outlook.com----pass-a----client-a----refresh-a',
      'b@gmail.com|pass-b',
      'c@icloud.com\tpass-c\tcid-c',
      'missing-pass@outlook.com----',
      'bad@example.com',
      '# comment',
    ].join('\n'),
  );
  assert.equal(parsed.mailboxes.length, 3);
  assert.equal(parsed.mailboxes[0].email, 'a@outlook.com');
  assert.equal(parsed.mailboxes[0].password, 'pass-a');
  assert.equal(parsed.mailboxes[0].clientId, 'client-a');
  assert.equal(parsed.mailboxes[0].refreshToken, 'refresh-a');
  assert.equal(parsed.mailboxes[1].password, 'pass-b');
  assert.equal(parsed.mailboxes[1].clientId, '');
  assert.equal(parsed.mailboxes[2].clientId, 'cid-c');
  assert.equal(parsed.mailboxes[2].refreshToken, '');
  assert.equal(parsed.errors.length, 2);
});

test('邮箱库导入、更新保留 OAuth 字段、合并凭据与移除', () => {
  const mailCfg = { mailboxesPath: path.join(tmpDir, 'mailboxes.json') };
  let res = importMailboxes(mailCfg, {
    content: 'a@outlook.com----pw1----cid1----rt1\nb@gmail.com----pw2',
  });
  assert.equal(res.ok, true);
  assert.equal(res.added, 2);
  assert.equal(loadMailboxStore(mailCfg).mailboxes.length, 2);
  res = importMailboxes(mailCfg, { content: 'a@outlook.com----pw1-new' });
  assert.equal(res.ok, true);
  assert.equal(res.updated, 1);
  const a = loadMailboxStore(mailCfg).mailboxes.find((m) => m.email === 'a@outlook.com');
  assert.equal(a.password, 'pw1-new');
  assert.equal(a.clientId, 'cid1');
  assert.equal(a.refreshToken, 'rt1');
  const merged = mergeMailboxCredentials(mailCfg, 'a@outlook.com', {});
  assert.equal(merged.password, 'pw1-new');
  assert.equal(merged.clientId, 'cid1');
  assert.equal(merged.refreshToken, 'rt1');
  const pub = publicMailbox(a);
  assert.equal(pub.provider, 'outlook');
  assert.equal(pub.canOAuth, true);
  const manual = mergeMailboxCredentials(mailCfg, 'c@outlook.com', {
    password: 'pw3',
    clientId: 'cid3',
    refreshToken: 'rt3',
  });
  assert.equal(manual.emailLower, 'c@outlook.com');
  assert.equal(manual.refreshToken, 'rt3');
  const bound = markMailboxBound(mailCfg, 'a@outlook.com', {
    boundAccount: 'old-account@gmail.com',
    boundEmail: 'a@outlook.com',
  });
  assert.equal(bound.ok, true);
  const pubBound = publicMailbox(findMailbox(mailCfg, 'a@outlook.com'));
  assert.equal(pubBound.inUse, true);
  assert.equal(pubBound.boundAccount, 'old-account@gmail.com');
  assert.equal(
    upsertMailbox(mailCfg, { email: 'a@outlook.com', password: 'pw-updated', clientId: 'cid1', refreshToken: 'rt1' }).ok,
    true,
  );
  const keptBound = findMailbox(mailCfg, 'a@outlook.com');
  assert.equal(keptBound.password, 'pw-updated');
  assert.equal(keptBound.boundAccount, 'old-account@gmail.com');
  importMailboxes(mailCfg, { content: 'a@outlook.com----pw-last' });
  assert.equal(findMailbox(mailCfg, 'a@outlook.com').boundAccount, 'old-account@gmail.com');
  assert.equal(
    markMailboxBound(mailCfg, 'a@outlook.com', { boundAccount: 'other@gmail.com' }).ok,
    false,
  );
  assert.equal(removeMailbox(mailCfg, 'b@gmail.com').ok, true);
  assert.equal(loadMailboxStore(mailCfg).mailboxes.length, 1);
  assert.equal(findMailbox(mailCfg, 'a@outlook.com').email, 'a@outlook.com');
  assert.equal(importMailboxes(mailCfg, { content: 'badline' }).ok, false);
  // 已绑定邮箱可以移除，但会保留已使用记录并阻止再次用于换绑
  const removedBound = removeMailbox(mailCfg, 'a@outlook.com');
  assert.equal(removedBound.ok, true);
  assert.equal(removedBound.historyKept, true);
  assert.equal(removedBound.boundAccount, 'old-account@gmail.com');
  assert.equal(findMailbox(mailCfg, 'a@outlook.com'), null);
  const hist = findBoundHistory(mailCfg, 'a@outlook.com');
  assert.equal(hist.boundAccount, 'old-account@gmail.com');
  assert.ok(hist.removedAt);
  // 重新导入该邮箱会恢复绑定标记，但已使用记录不会清除
  const reimport = importMailboxes(mailCfg, { content: 'a@outlook.com----pw-reimport' });
  assert.equal(reimport.ok, true);
  assert.equal(reimport.added, 1);
  const restored = findMailbox(mailCfg, 'a@outlook.com');
  assert.equal(restored.boundAccount, 'old-account@gmail.com');
  assert.equal(restored.password, 'pw-reimport');
  assert.equal(findBoundHistory(mailCfg, 'a@outlook.com').boundAccount, 'old-account@gmail.com');
});

test('从 Outlook 邮件提取验证码与指纹', () => {
  const openaiMsg = {
    id: 'm1',
    subject: 'Your OpenAI verification code',
    preview: '',
    body: '<p>Code: <b>123456</b></p>',
    receivedAt: '2026-12-22T10:00:00Z',
    from: 'OpenAI noreply@tm.openai.com',
  };
  const otherMsg = {
    id: 'm2',
    subject: 'Welcome',
    preview: 'Hello',
    body: 'Some other mail 999999',
    receivedAt: '2026-12-22T09:00:00Z',
    from: 'someone@example.com',
  };
  assert.equal(extractOutlookCode([otherMsg, openaiMsg]), '123456');
  assert.equal(hasOutlookOAuth({ clientId: 'c', refreshToken: 'r' }), true);
  assert.equal(hasOutlookOAuth({ clientId: 'c' }), false);
  assert.notEqual(outlookFingerprint([openaiMsg, otherMsg]), outlookFingerprint([openaiMsg]));
});

test('按刷新令牌 scope 选择 Graph 或 Outlook REST 接口', () => {
  assert.equal(pickOutlookApi('https://graph.microsoft.com/Mail.Read').kind, 'graph');
  const consumer = pickOutlookApi('https://outlook.office.com/Mail.ReadWrite https://outlook.office.com/IMAP.AccessAsUser.All');
  assert.equal(consumer.kind, 'rest');
  assert.equal(consumer.base, 'https://outlook.office.com');
  const business = pickOutlookApi('https://outlook.office365.com/Mail.Read');
  assert.equal(business.base, 'https://outlook.office365.com');
  const restMsg = normalizeOutlookRestMessage({
    Id: 'abc',
    Subject: 'Your temporary ChatGPT verification code',
    BodyPreview: 'Enter this code',
    Body: { ContentType: 'HTML', Content: '<p>Your code is 246810</p>' },
    ReceivedDateTime: '2026-12-23T01:00:00Z',
    From: { EmailAddress: { Name: 'ChatGPT', Address: 'noreply@tm.openai.com' } },
  });
  assert.equal(restMsg.id, 'abc');
  assert.equal(restMsg.from, 'ChatGPT noreply@tm.openai.com');
  assert.match(restMsg.body, /246810/);
  assert.equal(extractOutlookCode([restMsg]), '246810');
});

function buildSampleImapMail(code) {
  const htmlBase64 = Buffer.from(`<html><body><p>Your OpenAI verification code is <b>${code}</b></p></body></html>`).toString(
    'base64',
  );
  return [
    'From: OpenAI <noreply@tm.openai.com>',
    'Subject: =?UTF-8?B?WW91ciBPcGVuQUkgY29kZQ==?=',
    'Date: Tue, 22 Dec 2026 12:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    `Your verification code is ${code}=0A`,
    '--b1',
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    htmlBase64,
    '--b1--',
    '',
  ].join('\r\n');
}

test('解析 iCloud IMAP 原始邮件并提取验证码', () => {
  assert.equal(emailProvider('someone@icloud.com'), 'icloud');
  const raw = buildSampleImapMail('654321');
  const msg = parseImapMessage(raw, 101);
  assert.equal(msg.uid, 101);
  assert.equal(msg.subject, 'Your OpenAI code');
  assert.match(msg.from, /OpenAI/);
  assert.match(extractImapText(raw), /654321/);
  assert.match(msg.bodyText, /654321/);
  assert.equal(extractImapCode([msg]), '654321');
  const html = extractImapText(
    [
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      '<p>Use code =3D=3D 112233 to verify</p>',
    ].join('\r\n'),
  );
  assert.match(html, /112233/);
});

test('解析含邮箱取件链接的账号行并支持协议内 --', () => {
  const line = `demo@icloud.com---DemoPass+1---${FAKE_SECRET}---https://icapi.oaibx.com/api?token=abc19-o--fdSn_demo`;
  const parsed = parseCredentialLine(line, 1);
  assert.equal(parsed.email, 'demo@icloud.com');
  assert.equal(parsed.password, 'DemoPass+1');
  assert.equal(parsed.totpSecret, FAKE_SECRET);
  assert.equal(parsed.totpKind, 'secret');
  assert.equal(parsed.emailCodeUrl, 'https://icapi.oaibx.com/api?token=abc19-o--fdSn_demo');
  assert.equal(parsed.smsUrl, '');
  const imported = parseAccountsImport(line);
  assert.equal(imported.accounts.length, 1);
  assert.equal(imported.accounts[0].emailCodeUrl, 'https://icapi.oaibx.com/api?token=abc19-o--fdSn_demo');
});

test('解析邮箱取件接口 JSON：暂无验证码与有验证码', () => {
  const empty = parseEmailCodeResponse(
    '{"code":0,"msg":"No verification code","data":{"code":"","code_time":"","email":"","expired_date":""}}',
  );
  assert.equal(empty.empty, true);
  assert.equal(empty.code, '');
  const got = parseEmailCodeResponse(
    '{"code":0,"msg":"ok","data":{"code":"654321","code_time":"2026-12-22 21:00:00","email":"x@icloud.com","expired_date":""}}',
  );
  assert.equal(got.empty, false);
  assert.equal(got.code, '654321');
});

test('编辑账号时留空密码/2FA 保持原值，修改 2FA 后类型更新', () => {
  const keep = upsertAccount(testCfg, {
    mode: 'update',
    email: 'new@example.com',
    originalEmail: 'new@example.com',
    password: '',
    totp: '',
  });
  assert.equal(keep.ok, true);
  let acc = loadAccountsStore(testCfg).accounts.find((a) => a.email === 'new@example.com');
  assert.equal(acc.password, 'pw-1');
  assert.equal(acc.totpSecret, FAKE_SECRET);

  const change = upsertAccount(testCfg, {
    mode: 'update',
    email: 'new2@example.com',
    originalEmail: 'new@example.com',
    password: 'pw-new',
    totp: 'JBSWY3DPEHPK3PXP',
  });
  assert.equal(change.ok, true);
  acc = loadAccountsStore(testCfg).accounts.find((a) => a.email === 'new2@example.com');
  assert.equal(acc.password, 'pw-new');
  assert.equal(acc.totpKind, 'secret');
  assert.equal(acc.totpUrl, '');
  assert.equal(acc.totpSecret, 'JBSWY3DPEHPK3PXP');
});

test('移除账号并保留其他账号', () => {
  const removed = removeAccount(testCfg, 'new2@example.com');
  assert.equal(removed.ok, true);
  const store = loadAccountsStore(testCfg);
  assert.equal(store.accounts.length, 1);
  assert.equal(store.accounts[0].email, 'legacy@example.com');
  const missing = removeAccount(testCfg, 'nobody@example.com');
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
});

console.log('登录自动重试测试');
test('区分可重试的临时失败与确定性凭据错误', () => {
  assert.equal(isRetryableLoginFailure('提交密码后页面仍停留在密码页，可能密码错误或需要人工处理'), true);
  assert.equal(isRetryableLoginFailure('等待登录回调超时，当前页面「Sign in」'), true);
  assert.equal(isRetryableLoginFailure('密码步骤失败: Incorrect email or password.'), false);
  assert.equal(
    isRetryableLoginFailure('登录要求邮箱验证码（Check your inbox），当前未配置邮箱读取，无法自动完成'),
    false,
  );
  assert.equal(isRetryableLoginFailure('2FA 验证码多次未通过: Incorrect code'), false);
  assert.equal(isRetryableLoginFailure('已取消登录'), false);
  assert.equal(isRetryableLoginFailure('OpenAI 登录被拒绝（account_deactivated）: 账号已被停用或删除'), false);
});
testAsync('临时失败后自动重新发起一次登录', async () => {
  const logs = [];
  let calls = 0;
  const fake = {
    loginMaxAttempts: 2,
    cancelRequested: false,
    log: (line) => logs.push(line),
    onStep: () => {},
    async loginAccount() {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          email: 'retry@example.com',
          message: '提交密码后页面仍停留在密码页，可能密码错误或需要人工处理',
        };
      }
      return { ok: true, email: 'retry@example.com', message: '登录成功' };
    },
  };
  const result = await LoginRunner.prototype.loginAccountWithRetry.call(fake, { email: 'retry@example.com' });
  assert.equal(result.ok, true);
  assert.equal(calls, 2);
  assert.ok(logs.some((line) => /自动重试（第 2\/2 次）/.test(line)));
});
testAsync('密码错误等确定性失败不自动重试', async () => {
  let calls = 0;
  const fake = {
    loginMaxAttempts: 2,
    cancelRequested: false,
    log: () => {},
    onStep: () => {},
    async loginAccount() {
      calls += 1;
      return { ok: false, email: 'wrong@example.com', message: '密码步骤失败: Incorrect email or password.' };
    },
  };
  const result = await LoginRunner.prototype.loginAccountWithRetry.call(fake, { email: 'wrong@example.com' });
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
});
testAsync('等待邮箱验证码时可由界面提交并恢复登录流程', async () => {
  const fake = { awaitingEmailCode: null };
  const pending = LoginRunner.prototype.waitForEmailCode.call(
    fake,
    'mail@example.com',
    1000,
    'Gmail 邮箱密码错误',
  );
  assert.equal(fake.awaitingEmailCode.email, 'mail@example.com');
  assert.equal(fake.awaitingEmailCode.reason, 'Gmail 邮箱密码错误');
  const invalid = LoginRunner.prototype.submitEmailCode.call(fake, 'abc');
  assert.equal(invalid.ok, false);
  const submitted = LoginRunner.prototype.submitEmailCode.call(fake, ' 123 456 ');
  assert.equal(submitted.ok, true);
  assert.equal(await pending, '123456');
  assert.equal(fake.awaitingEmailCode, null);
});
testAsync('验证收信：邮箱取件链接可读取时返回成功', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('OpenAI verification code is 482913');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const fake = {
      ensureBrowser: async () => {
        throw new Error('不应启动浏览器');
      },
      log: () => {},
      isHeadless: true,
      loginUserAgent: '',
      cfg: { emailCodeTimeoutSec: 30 },
      totp: null,
    };
    const res = await LoginRunner.prototype.verifyMailbox.call(fake, {
      email: 'mail@example.com',
      password: 'pw',
      emailCodeUrl: `http://127.0.0.1:${port}/inbox`,
    });
    assert.equal(res.ok, true);
    assert.match(res.message, /可正常访问/);
    assert.match(res.message, /验证码/);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
testAsync('验证收信：非 Gmail 且无取件链接时给出提示', async () => {
  const fake = {
    ensureBrowser: async () => {
      throw new Error('不应启动浏览器');
    },
    log: () => {},
    isHeadless: true,
    loginUserAgent: '',
    cfg: { emailCodeTimeoutSec: 30 },
    totp: null,
  };
  const res = await LoginRunner.prototype.verifyMailbox.call(fake, {
    email: 'user@icloud.com',
    password: 'pw',
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /暂不支持|验证码链接/);
});
testAsync('读取账号验证码：邮箱取件链接提取 HTML 验证码并处理暂无消息', async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/empty') {
      res.end('<p>暂无消息</p>');
      return;
    }
    res.end('<div><b>OpenAI</b> verification code is <strong>482913</strong></div>');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const fake = { cfg: {}, browser: null, totpCtx: null };
    const result = await LoginRunner.prototype.readAccountMailCode.call(fake, {
      email: 'mail@example.com',
      emailCodeUrl: `http://127.0.0.1:${port}/code`,
    });
    assert.equal(result.ok, true);
    assert.equal(result.code, '482913');
    assert.equal(result.messages[0].snippet, 'OpenAI verification code is 482913');
    assert.equal(result.messages[0].snippet.includes('<'), false);

    const empty = await LoginRunner.prototype.readAccountMailCode.call(fake, {
      email: 'mail@example.com',
      emailCodeUrl: `http://127.0.0.1:${port}/empty`,
    });
    assert.equal(empty.ok, true);
    assert.equal(empty.code, '');
    assert.equal(empty.message, '邮箱取件接口返回暂无新邮件');
    assert.equal(empty.messages[0].subject, '暂无新邮件');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
for (const run of asyncTests) await run();

fs.rmSync(tmpDir, { recursive: true, force: true });

if (!process.exitCode) {
  console.log(`\n全部 ${passed} 项测试通过 ✓`);
} else {
  console.error('\n存在失败测试 ✗');
}
