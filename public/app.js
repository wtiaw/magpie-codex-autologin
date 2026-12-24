(() => {
  const $ = (id) => document.getElementById(id);
  let data = null;
  let logsHiddenBefore = 0;
  let lastLogKey = '';
  let pollTimer = null;
  let toastTimer = null;
  let confirmState = { type: '', email: '' };
  let concurrencyContext = { scope: 'all', email: '', requiresSelection: false, dirty: false };
  let concurrencyModalToken = 0;
  let concurrencySaving = false;
  let stateEpoch = 0;
  let updateDismissedVersion = '';
  let updateDismissedErrorKey = '';
  let updateCheckPending = false;
  let updateInstallPending = false;
  let updateCancelPending = false;
  let rebindContext = { email: '', newEmail: '' };
  const REBIND_STEPS = ['verify-mailbox', 'send-code', 'read-code', 'confirm'];
  let rebindWatchTimer = null;
  let rebindWatchActive = false;
  const mailChecks = new Set();
  const mailboxChecks = new Set();
  const MAILBOXES_COLLAPSED_KEY = 'magpie_mailboxes_collapsed';
  let mailboxesCollapsed = false;
  try {
    mailboxesCollapsed = localStorage.getItem(MAILBOXES_COLLAPSED_KEY) === '1';
  } catch {
    // ignore
  }
  let mailCodeContext = { kind: 'mailbox', email: '', loading: false };
  let mailCodeRequestToken = 0;

  function escapeHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function fmtReset(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtDateOnly(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function fmtBytes(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let idx = 0;
    let val = num;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    if (idx === 0) return `${Math.round(val)} B`;
    return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
  }

  function isUpdateActive(update) {
    return Boolean(update && ['downloading', 'verifying', 'installing'].includes(update.phase));
  }

  function isUiBusy(st) {
    if (!st) return false;
    return Boolean(
      (st.job && st.job.running) ||
        (st.job && st.job.starting) ||
        (st.autoCheck && st.autoCheck.running) ||
        isUpdateActive(st.update),
    );
  }

  function windowName(name) {
    return String(name || '')
      .replace(/hours?/gi, '小时')
      .replace(/days?/gi, '天')
      .replace(/minutes?/gi, '分钟');
  }

  function toast(message, kind = '', duration = 3200) {
    const el = $('toast');
    el.textContent = message;
    el.className = 'toast show ' + kind;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.className = 'toast ' + kind;
    }, duration);
  }

  async function api(path, method = 'GET', body) {
    const opts = { method, cache: 'no-store', headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    let json = {};
    try {
      json = await res.json();
    } catch {
      // ignore
    }
    if (!res.ok) throw new Error(json.error || `请求失败 (${res.status})`);
    return json;
  }

  function statusOf(acc, job) {
    if (job && job.running && job.currentEmail && job.currentEmail.toLowerCase() === acc.email.toLowerCase()) {
      return { cls: 'logging', label: job.message || '登录中…' };
    }
    if (acc.status === 'ok') return { cls: 'ok', label: '登录正常' };
    if (acc.status === 'expired') return { cls: 'expired', label: '登录已失效' };
    if (acc.status === 'banned') return { cls: 'expired', label: '账号已封禁' };
    if (acc.status === 'not_added') return { cls: 'not_added', label: '未添加到 magpie' };
    return { cls: 'unknown', label: '状态未知' };
  }

  function renderQuota(acc) {
    const windows = Array.isArray(acc.windows) ? acc.windows : [];
    if (!windows.length) {
      return `<div class="quota-empty">${acc.status === 'ok' ? '配额信息暂未同步' : '暂无配额缓存'}</div>`;
    }
    return windows
      .map((w) => {
        const remaining = Math.max(0, Math.min(100, Number(w.remaining) || 0));
        const cls = remaining < 10 ? 'crit' : remaining < 30 ? 'low' : '';
        const reset = fmtReset(w.resetsAt);
        return `
          <div class="quota-row">
            <div class="quota-top">
              <span class="quota-name">${escapeHtml(windowName(w.name))}</span>
              <span class="quota-val">剩余 ${remaining}%${reset ? ' · 重置 ' + escapeHtml(reset) : ''}</span>
            </div>
            <div class="quota-bar"><div class="quota-fill ${cls}" style="width:${remaining}%"></div></div>
          </div>`;
      })
      .join('');
  }

  function renderAccount(acc, job, isConcurrencyBusy = false, isExtraBusy = false) {
    const st = statusOf(acc, job);
    const isJobRunning = Boolean(job && job.running);
    const isBusy = isJobRunning || Boolean(isExtraBusy);
    const isActive = isJobRunning && job.currentEmail && job.currentEmail.toLowerCase() === acc.email.toLowerCase();
    const totpBadge =
      acc.hasTotp
        ? '<span class="badge badge-blue">2FA</span>'
        : '<span class="badge badge-line">无 2FA</span>';
    const emailCodeBadge = acc.hasEmailCode
      ? '<span class="badge badge-blue" title="已配置邮箱验证码读取链接，可自动获取邮箱验证码">邮箱码</span>'
      : '';
    const planBadge = acc.plan ? `<span class="badge badge-orange">${escapeHtml(acc.plan)}</span>` : '';
    let expiryBadge = '<span class="badge badge-line">到期 未知</span>';
    const subTime = acc.subscriptionUntil ? Date.parse(acc.subscriptionUntil) : NaN;
    if (!Number.isNaN(subTime)) {
      const subDate = new Date(subTime);
      const daysLeft = Math.ceil((subTime - Date.now()) / 86400000);
      const dateText = fmtDateOnly(acc.subscriptionUntil);
      const label = daysLeft < 0 ? `已到期 ${dateText}` : `到期 ${dateText}`;
      const cls = daysLeft < 0 ? 'badge-red' : daysLeft <= 7 ? 'badge-orange' : 'badge-line';
      const tip = `账号订阅有效期至 ${subDate.toLocaleString('zh-CN', { hour12: false })}（剩余 ${daysLeft} 天）`;
      expiryBadge = `<span class="badge ${cls}" title="${escapeHtml(tip)}">${escapeHtml(label)}</span>`;
    }
    let concurrencyBadge = '';
    if (acc.inMagpie) {
      if (typeof acc.concurrencyLimit === 'number' && acc.concurrencyLimit > 0) {
        concurrencyBadge = `<span class="badge badge-blue" title="Magpie 并发上限：同时最多 ${acc.concurrencyLimit} 个请求">并发上限 ${acc.concurrencyLimit}</span>`;
      } else {
        concurrencyBadge = '<span class="badge badge-line" title="Magpie 当前未限制该账号的并发请求数">并发不限</span>';
      }
    }
    let skipBadge = '';
    if (acc.autoReloginSkipped) {
      const skipTime = acc.autoReloginSkipAt ? fmtReset(acc.autoReloginSkipAt) : '';
      const skipReason = acc.autoReloginSkipReason || '自动重登失败';
      const skipTip = `上次定时自动重登失败${skipTime ? `（${skipTime}）` : ''}：${skipReason}。已标记下次不再自动尝试，请手动点击「重新登录」解除`;
      skipBadge = `<span class="badge badge-warn" title="${escapeHtml(skipTip)}">自动重登已跳过</span>`;
    }
    const msg = acc.message
      ? `<div class="acc-message ${acc.status === 'expired' ? 'bad' : ''}" title="${escapeHtml(acc.message)}">${escapeHtml(acc.message)}</div>`
      : '';
    const needsLogin = acc.status === 'expired' || acc.status === 'not_added';
    const btnCls = needsLogin ? 'btn btn-primary login-btn' : 'btn btn-secondary login-btn';
    const btnLabel = isJobRunning ? (isActive ? '登录中…' : '等待中…') : needsLogin ? '重新登录' : '重新登录';
    const loginTitle = acc.autoReloginSkipped ? ' title="手动重新登录（将解除自动重登跳过标记）"' : '';
    const isCheckingMail = mailChecks.has(acc.email);
    const isMailVerifyBusy = Boolean(data && data.mailVerifyBusy);
    return `
      <div class="account ${isActive ? 'active' : ''}" data-email="${escapeHtml(acc.email)}">
        <div class="acc-main">
          <div class="acc-email">${escapeHtml(acc.email)}</div>
          <div class="acc-meta">
            ${planBadge}
            ${totpBadge}
            ${emailCodeBadge}
            ${expiryBadge}
            ${concurrencyBadge}
            ${skipBadge}
          </div>
        </div>
        <div class="acc-status">
          <span class="status-pill status-${st.cls}">${escapeHtml(st.label)}</span>
          ${msg}
        </div>
        <div class="acc-quota">${renderQuota(acc)}</div>
        <div class="acc-actions">
          <button type="button" class="${btnCls}" data-login="${escapeHtml(acc.email)}"${loginTitle} ${isBusy ? 'disabled' : ''}>${btnLabel}</button>
          <button type="button" class="btn btn-sm" data-concurrency="${escapeHtml(acc.email)}" ${isBusy || isConcurrencyBusy || !acc.inMagpie ? 'disabled' : ''} title="${acc.inMagpie ? '设置该账号在 Magpie 中的并发上限' : '请先将该账号添加到 magpie'}">设置并发</button>
          <button type="button" class="btn btn-sm" data-mailcheck="${escapeHtml(acc.email)}" ${isBusy || isCheckingMail ? 'disabled' : ''} title="验证当前邮箱登录/取件接口和收件箱是否可访问">${isCheckingMail ? '验证中…' : '验证收信'}</button>
          <button type="button" class="btn btn-sm" data-account-code="${escapeHtml(acc.email)}" ${isBusy || isCheckingMail || isMailVerifyBusy ? 'disabled' : ''} title="查看该账号邮箱最近收到的邮件与验证码">查看验证码</button>
          <button type="button" class="btn btn-sm" data-rebind="${escapeHtml(acc.email)}" ${isBusy ? 'disabled' : ''} title="将 OpenAI 账号绑定邮箱更换为你的个人邮箱">换绑邮箱</button>
          <button type="button" class="btn btn-sm" data-edit="${escapeHtml(acc.email)}" ${isBusy ? 'disabled' : ''}>编辑</button>
          <button type="button" class="btn btn-remove btn-sm" data-delete="${escapeHtml(acc.email)}" ${isBusy ? 'disabled' : ''}>移除</button>
        </div>
      </div>`;
  }

  function setHtmlIfChanged(el, html) {
    if (!el) return;
    if (el._lastHtml === html) return;
    el._lastHtml = html;
    el.innerHTML = html;
  }

  function renderMailboxes(busy) {
    const list = (data && data.mailboxes) || [];
    const sub = $('mailboxesSub');
    if (sub) {
      sub.textContent = list.length
        ? `${list.length} 个邮箱 · 用于换绑邮箱与自动读取验证码（账号----密码----clientid----刷新令牌）`
        : '暂无邮箱，点击右上角粘贴添加（账号----密码----clientid----刷新令牌）';
    }
    const el = $('mailboxes');
    if (!el) return;
    if (!list.length) {
      setHtmlIfChanged(el, '<div class="empty">还没有邮箱，点击右上角「粘贴添加邮箱」。</div>');
      return;
    }
    const isMailVerifyBusy = Boolean(data && data.mailVerifyBusy);
    const html = list
      .map((m) => {
        const providerLabel =
          m.provider === 'gmail'
            ? 'Gmail'
            : m.provider === 'outlook'
              ? m.canOAuth
                ? 'Outlook OAuth'
                : 'Outlook'
              : m.provider === 'icloud'
                ? 'iCloud'
                : '其他';
        const badges = [
          `<span class="badge badge-line">${escapeHtml(providerLabel)}</span>`,
          m.hasPassword ? '<span class="badge badge-blue">密码</span>' : '',
          m.canOAuth ? '<span class="badge badge-blue">OAuth</span>' : '',
          m.boundAccount ? `<span class="badge badge-orange" title="已绑定 OpenAI 账号，不能再次用于换绑">已绑定 → ${escapeHtml(m.boundAccount)}</span>` : '',
        ]
          .filter(Boolean)
          .join('');
        const checking = mailboxChecks.has(m.email);
        return `
          <div class="mailbox" data-mailbox="${escapeHtml(m.email)}">
            <div class="mailbox-main">
              <div class="mailbox-email">${escapeHtml(m.email)}</div>
              <div class="mailbox-meta">${badges}</div>
            </div>
            <div class="mailbox-actions">
              <button type="button" class="btn btn-sm" data-mailbox-verify="${escapeHtml(m.email)}" ${busy || checking ? 'disabled' : ''}>${checking ? '验证中…' : '验证收信'}</button>
              <button type="button" class="btn btn-sm" data-mailbox-code="${escapeHtml(m.email)}" ${busy || checking || isMailVerifyBusy ? 'disabled' : ''} title="查看该邮箱最近收到的邮件与验证码">查看验证码</button>
              <button type="button" class="btn btn-sm btn-remove" data-mailbox-delete="${escapeHtml(m.email)}" ${busy ? 'disabled' : ''}>移除</button>
            </div>
          </div>`;
      })
      .join('');
    setHtmlIfChanged(el, html);
  }

  function renderJob(job) {
    const banner = $('jobBanner');
    if (!job || !job.startedAt) {
      banner.className = 'job-banner hidden';
      return;
    }
    banner.className = 'job-banner ' + (job.running ? '' : job.ok ? 'ok' : 'bad');
    $('jobSpinner').classList.toggle('hidden', !job.running);
    $('btnCancel').classList.toggle('hidden', !job.running);
    if (job.running) {
      if (job.source === 'auto') {
        $('jobTitle').textContent = job.currentEmail ? `定时自动登录 ${job.currentEmail}` : '正在准备定时自动登录…';
      } else {
        $('jobTitle').textContent = job.currentEmail ? `正在自动登录 ${job.currentEmail}` : '正在准备登录任务…';
      }
      $('jobStep').textContent = job.message || '处理中…';
    } else {
      $('jobTitle').textContent = job.ok ? `任务完成 · ${job.message}` : `任务结束 · ${job.message}`;
      $('jobStep').textContent = job.emails && job.emails.length ? `本次目标: ${job.emails.join('、')}` : '';
    }
    const pendingCode = job.running ? job.awaitingEmailCode : null;
    const codeBox = $('emailCodeBox');
    const wasHidden = codeBox.classList.contains('hidden');
    codeBox.classList.toggle('hidden', !pendingCode);
    if (pendingCode) {
      const email = pendingCode.email || job.currentEmail || '';
      const reason = pendingCode.reason ? `自动读取邮箱失败：${pendingCode.reason}。` : '';
      $('emailCodeHint').textContent = `${reason}已向 ${email} 发送验证码，请查收邮件后在下方输入 6 位数字验证码`;
      if (wasHidden) {
        setTimeout(() => {
          const input = $('emailCodeInput');
          if (input) input.focus();
        }, 30);
      }
    } else if (!job.running) {
      $('emailCodeInput').value = '';
    }
    const results = Array.isArray(job.results) ? job.results : [];
    $('jobResults').innerHTML = results
      .map(
        (r) =>
          `<div class="job-result"><span class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✗'}</span><span>${escapeHtml(r.email)}</span><span>${escapeHtml(r.message || '')}</span></div>`,
      )
      .join('');
  }

  function renderLogs(logs) {
    const el = $('logs');
    const list = (logs || []).filter((l) => l.time > logsHiddenBefore);
    const last = list[list.length - 1];
    const key = `${list.length}:${last ? last.time + last.text.slice(0, 20) : ''}`;
    if (key === lastLogKey) return;
    lastLogKey = key;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (!list.length) {
      el.innerHTML = '<div class="log-empty">暂无日志</div>';
      return;
    }
    el.innerHTML = list
      .map(
        (l) =>
          `<div class="log-line ${escapeHtml(l.level || 'info')}"><span class="log-time">${escapeHtml(fmtTime(l.time))}</span><span class="log-text">${escapeHtml(l.text)}</span></div>`,
      )
      .join('');
    if (atBottom || !el.dataset.initialized) {
      el.scrollTop = el.scrollHeight;
      el.dataset.initialized = '1';
    }
  }

  function render() {
    if (!data) return;
    const accounts = data.accounts || [];
    const job = data.job || {};
    const total = accounts.length;
    const okCount = accounts.filter((a) => a.status === 'ok').length;
    const expiredCount = accounts.filter((a) => a.status === 'expired' || a.status === 'banned').length;
    const missingCount = accounts.filter((a) => a.status === 'not_added').length;

    $('statTotal').textContent = String(total);
    $('statOk').textContent = String(okCount);
    $('statExpired').textContent = String(expiredCount);
    $('statMissing').textContent = String(missingCount);
    const fileEl = $('statFile');
    fileEl.textContent = data.credentials.filePath || '';
    fileEl.title = data.credentials.filePath || '';

    const magpieEl = $('magpieStatus');
    if (data.magpie && data.magpie.running) {
      magpieEl.className = 'pill pill-ok';
      magpieEl.textContent = `magpie 运行中${data.magpie.version ? ' · v' + data.magpie.version : ''}`;
    } else {
      magpieEl.className = 'pill pill-bad';
      magpieEl.textContent = '未检测到运行中的 magpie';
    }
    const versionEl = $('appVersion');
    if (versionEl) {
      const ver = data.version ? `v${data.version}` : 'v–';
      versionEl.textContent = ver;
      versionEl.title = `当前软件版本 ${ver}`;
    }

    const warnings = [];
    if (data.credentials && data.credentials.errors && data.credentials.errors.length) {
      warnings.push('账号配置提示: ' + data.credentials.errors.join('；'));
    }
    if (!data.credentials.exists) {
      warnings.push(`找不到账号配置文件: ${data.credentials.filePath}`);
    }
    if (data.magpie && !data.magpie.running) {
      warnings.push('未检测到正在运行的 magpie，请先打开 magpie 再执行自动重登。');
    }
    if (job.running && data.settings && !data.settings.showBrowser) {
      warnings.push('登录正在无头浏览器中运行（不显示任何窗口，也不占用鼠标）；若长时间停在 Cloudflare 验证，可勾选右上角「显示登录浏览器」后重试。');
    }
    setHtmlIfChanged($('warnings'), warnings.map((w) => `<div class="warning-item">${escapeHtml(w)}</div>`).join(''));

    const showBrowserEl = $('showBrowser');
    if (document.activeElement !== showBrowserEl) {
      showBrowserEl.checked = Boolean(data.settings && data.settings.showBrowser);
    }

    const stamps = [];
    if (data.lastRefresh && data.lastRefresh.at) stamps.push(`上次检测 ${fmtTime(data.lastRefresh.at)}`);
    $('refreshStamp').textContent = stamps.join(' · ');

    const extras = data.extraCodexAccounts || [];
    $('accountsSub').textContent = `${total} 个已配置账号${extras.length ? ` · magpie 里另有 ${extras.length} 个未在账号配置中的 Codex 账号` : ''}`;

    const autoCheck = data.autoCheck || {};
    const autoCheckEnabled = Boolean(
      autoCheck.enabled !== undefined
        ? autoCheck.enabled
        : data.settings && data.settings.autoCheckEnabled,
    );
    const autoCheckIntervalMin = Number(
      autoCheck.intervalMin || (data.settings && data.settings.autoCheckIntervalMin) || 30,
    );
    const autoCheckRunning = Boolean(autoCheck.running);

    const autoCheckEnabledEl = $('autoCheckEnabled');
    if (autoCheckEnabledEl && document.activeElement !== autoCheckEnabledEl) {
      autoCheckEnabledEl.checked = autoCheckEnabled;
    }

    const autoCheckIntervalEl = $('autoCheckInterval');
    if (autoCheckIntervalEl && document.activeElement !== autoCheckIntervalEl) {
      const valStr = String(autoCheckIntervalMin);
      autoCheckIntervalEl.querySelectorAll('option[data-custom-interval="1"]').forEach((opt) => {
        if (opt.value !== valStr) opt.remove();
      });
      if (!Array.from(autoCheckIntervalEl.options).some((opt) => opt.value === valStr)) {
        const opt = document.createElement('option');
        opt.value = valStr;
        opt.textContent = `每 ${autoCheckIntervalMin} 分钟`;
        opt.setAttribute('data-custom-interval', '1');
        autoCheckIntervalEl.appendChild(opt);
      }
      autoCheckIntervalEl.value = valStr;
    }

    const autoCheckStatusEl = $('autoCheckStatus');
    if (autoCheckStatusEl) {
      const lastCheckAt = Number(autoCheck.lastCheckAt) || 0;
      const nextCheckAt = Number(autoCheck.nextCheckAt) || 0;
      const lastResult = autoCheck.lastResult || '';
      const lastPart = lastCheckAt > 0 && lastResult ? ` · 上次 ${fmtTime(lastCheckAt)}：${lastResult}` : '';
      if (autoCheckRunning) {
        autoCheckStatusEl.textContent = '正在定时检测失效账号…';
      } else if (autoCheckEnabled) {
        const nextPart = nextCheckAt > 0 ? ` · 下次检测 ${fmtTime(nextCheckAt)}` : '';
        autoCheckStatusEl.textContent = `已开启${nextPart}${lastPart}`;
      } else {
        autoCheckStatusEl.textContent = `已关闭 · 开启后定时检测失效账号并自动重登，失败账号自动跳过直到手动重登${lastPart}`;
      }
    }

    const skippedAccounts = accounts.filter((a) => a.autoReloginSkipped);
    const skippedCount = typeof autoCheck.skippedCount === 'number' ? autoCheck.skippedCount : skippedAccounts.length;
    const skippedPillEl = $('autoCheckSkippedPill');
    if (skippedPillEl) {
      if (skippedCount > 0) {
        skippedPillEl.classList.remove('hidden');
        skippedPillEl.textContent = `已跳过 ${skippedCount} 个失败账号`;
        const skippedEmails = skippedAccounts.map((a) => a.email).join('、');
        skippedPillEl.title = skippedEmails
          ? `自动重登失败已跳过：${skippedEmails}。点击对应账号的「重新登录」可解除`
          : '自动重登失败已跳过，点击对应账号的「重新登录」可解除';
      } else {
        skippedPillEl.classList.add('hidden');
        skippedPillEl.textContent = '';
        skippedPillEl.title = '';
      }
    }

    const update = data.update || {};
    const updateActive = isUpdateActive(update);
    const busy = isUiBusy(data);
    renderUpdateNotice(update, busy);
    const conc = data.concurrency || {};
    const inMagpieAccounts = accounts.filter((a) => a.inMagpie);
    const concTotal = typeof conc.total === 'number' ? conc.total : inMagpieAccounts.length;
    const concLimited = typeof conc.limitedCount === 'number'
      ? conc.limitedCount
      : inMagpieAccounts.filter((a) => typeof a.concurrencyLimit === 'number' && a.concurrencyLimit > 0).length;
    const uniformLimit = conc.uniformLimit === undefined ? (concTotal === 0 ? null : undefined) : conc.uniformLimit;
    const distinctLimits = Array.isArray(conc.distinctLimits)
      ? [...conc.distinctLimits].filter((n) => typeof n === 'number').sort((a, b) => a - b)
      : [];
    const concurrencyBusy = Boolean(conc.busy);

    const summaryEl = $('concurrencySummary');
    if (summaryEl) {
      if (concTotal === 0) {
        summaryEl.className = 'pill pill-muted';
        summaryEl.textContent = '并发上限: 暂无账号';
        summaryEl.title = '当前没有已添加到 Magpie 的 Codex 账号';
      } else {
        if (uniformLimit === null) {
          summaryEl.className = 'pill pill-muted';
          summaryEl.textContent = '当前并发上限: 不限';
        } else if (typeof uniformLimit === 'number') {
          summaryEl.className = 'pill pill-blue';
          summaryEl.textContent = `当前并发上限: ${uniformLimit}`;
        } else {
          summaryEl.className = 'pill pill-warn';
          if (distinctLimits.length === 1) {
            summaryEl.textContent = `当前并发上限: ${distinctLimits[0]}（${concLimited}/${concTotal} 已设）`;
          } else if (distinctLimits.length > 1) {
            summaryEl.textContent = `当前并发上限: ${distinctLimits[0]}~${distinctLimits[distinctLimits.length - 1]}（${concLimited}/${concTotal} 已设）`;
          } else {
            summaryEl.textContent = `当前并发上限: 混合（${concLimited}/${concTotal} 已设）`;
          }
        }
        const breakdown = inMagpieAccounts.map((a) => {
          const lim = typeof a.concurrencyLimit === 'number' && a.concurrencyLimit > 0
            ? `并发上限 ${a.concurrencyLimit}`
            : '并发不限';
          return `${a.email}: ${lim}`;
        });
        if (concTotal > inMagpieAccounts.length) {
          breakdown.push(`另有 ${concTotal - inMagpieAccounts.length} 个未在账号配置中的 Magpie 账号`);
        }
        summaryEl.title = breakdown.length ? `Magpie 并发上限明细：\n${breakdown.join('\n')}` : 'Magpie 中暂无 Codex 账号';
      }
    }

    const accountsEl = $('accounts');
    if (!accounts.length) {
      setHtmlIfChanged(accountsEl, '<div class="empty">还没有配置账号，点击右上角「添加账号」添加邮箱、密码和 2FA 密钥。</div>');
    } else {
      setHtmlIfChanged(accountsEl, accounts.map((a) => renderAccount(a, job, concurrencyBusy, busy)).join(''));
    }

    renderJob(job);
    renderMailboxes(busy);
    renderLogs(data.logs || []);
    $('btnRefresh').disabled = busy;
    $('btnLoginExpired').disabled = busy || Boolean(data.rebindBusy) || Boolean(data.mailVerifyBusy) || concurrencyBusy;
    $('btnRunAutoCheck').disabled = busy || Boolean(data.rebindBusy) || Boolean(data.mailVerifyBusy) || concurrencyBusy;
    $('btnCancel').disabled = !job.running;
    $('btnSetConcurrency').disabled = busy || concurrencyBusy || concTotal === 0;
    $('btnAddAccount').disabled = busy;
    $('btnPasteAccounts').disabled = busy;
    $('btnAddMailbox').disabled = busy;
    $('btnImportAccounts').disabled = busy;
    $('btnExportAccounts').disabled = busy;
    if ($('btnCheckUpdate')) {
      $('btnCheckUpdate').disabled = updateActive || updateCheckPending || Boolean(update.checking);
    }

    $('footMeta').textContent = [
      data.settings && data.settings.magpieExe ? `magpie: ${data.settings.magpieExe}` : '',
      data.settings && data.settings.proxy ? `代理: ${data.settings.proxy}` : '代理: 系统默认',
    ]
      .filter(Boolean)
      .join(' · ');
    document.title = job.running ? `● 正在登录 ${job.currentEmail || ''} · Magpie Codex 自动重登` : 'Magpie Codex 自动重登';
  }

  async function poll() {
    const epoch = stateEpoch;
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const next = await res.json();
      if (epoch === stateEpoch) {
        data = next;
        render();
      }
    } catch {
      const el = $('magpieStatus');
      if (data && data.update && data.update.phase === 'installing') {
        el.className = 'pill pill-blue';
        el.textContent = '正在重启更新…';
      } else {
        el.className = 'pill pill-bad';
        el.textContent = 'GUI 服务连接中断';
      }
    } finally {
      const updateActive = isUpdateActive(data && data.update);
      const fast = Boolean(
        updateActive ||
          (data &&
            ((data.job && data.job.running) ||
              (data.autoCheck && data.autoCheck.running) ||
              data.rebindBusy ||
              data.mailVerifyBusy ||
              (data.concurrency && data.concurrency.busy))),
      );
      pollTimer = setTimeout(poll, fast ? 400 : 1100);
    }
  }

  async function refreshStatus() {
    const btn = $('btnRefresh');
    if (btn.disabled) return;
    const old = btn.innerHTML;
    btn.classList.add('loading');
    btn.disabled = true;
    btn.innerHTML = '<span class="btn-icon">⟳</span> 检测中…';
    try {
      const res = await api('/api/refresh', 'POST', {});
      if (res.state) {
        stateEpoch += 1;
        data = res.state;
        render();
      }
      const failed = res.state && res.state.lastRefresh ? res.state.lastRefresh.failed.length : 0;
      toast(failed ? `检测完成，${failed} 个账号需要重新登录` : '检测完成，所有账号登录状态正常', failed ? '' : 'ok');
    } catch (e) {
      toast(e.message || '检测失败', 'bad');
    } finally {
      btn.classList.remove('loading');
      btn.innerHTML = old;
      btn.disabled = isUiBusy(data);
    }
  }

  async function loginExpired() {
    const btn = $('btnLoginExpired');
    if (btn.disabled) return;
    const old = btn.innerHTML;
    btn.classList.add('loading');
    btn.disabled = true;
    btn.innerHTML = '<span class="btn-icon">✦</span> 检测并登录中…';
    try {
      const res = await api('/api/login', 'POST', { scope: 'expired' });
      if (res.started) {
        toast(`已开始自动重登: ${res.emails.join('、')}`, 'ok');
      } else {
        toast(res.message || '没有需要重新登录的账号', 'ok');
      }
    } catch (e) {
      toast(e.message || '启动失败', 'bad');
    } finally {
      btn.classList.remove('loading');
      btn.innerHTML = old;
      btn.disabled = false;
      setTimeout(pollOnce, 200);
    }
  }

  async function loginOne(email) {
    try {
      const res = await api('/api/login', 'POST', { email });
      if (res.started) toast(`已开始登录 ${email}`, 'ok');
    } catch (e) {
      toast(e.message || '启动失败', 'bad');
    }
    setTimeout(pollOnce, 200);
  }

  async function pollOnce() {
    clearTimeout(pollTimer);
    await poll();
  }

  async function submitEmailCode() {
    const input = $('emailCodeInput');
    const code = String(input.value || '').replace(/\D/g, '');
    if (!/^\d{4,8}$/.test(code)) {
      toast('请输入邮件中收到的数字验证码', 'bad');
      input.focus();
      return;
    }
    const btn = $('btnSubmitEmailCode');
    if (btn.disabled) return;
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '提交中…';
    try {
      const res = await api('/api/email-code', 'POST', { code });
      input.value = '';
      if (res.state) {
        data = res.state;
        render();
      }
      toast('已提交邮箱验证码，继续登录…', 'ok');
    } catch (e) {
      toast(e.message || '提交邮箱验证码失败', 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  async function exportAccounts() {
    if ($('btnExportAccounts').disabled) return;
    try {
      const res = await fetch('/api/accounts/export', { cache: 'no-store' });
      if (!res.ok) {
        let message = '导出失败';
        try {
          const j = await res.json();
          if (j && j.error) message = j.error;
        } catch {
          // ignore
        }
        throw new Error(message);
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const m = /filename="?([^";]+)"?/i.exec(cd);
      const filename = m ? m[1] : 'magpie-codex-accounts.json';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast(`已导出到下载文件夹（${filename}），文件包含明文密码与 2FA，请妥善保管`, 'ok');
    } catch (e) {
      toast(e.message || '导出失败', 'bad');
    }
  }

  async function handleImportFile(ev) {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    if (file.size > 1024 * 1024) {
      toast('导入文件过大（最大 1MB）', 'bad');
      return;
    }
    let content = '';
    try {
      content = await file.text();
    } catch {
      toast('读取导入文件失败', 'bad');
      return;
    }
    const btn = $('btnImportAccounts');
    if (btn.disabled) return;
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '导入中…';
    try {
      const res = await api('/api/accounts/import', 'POST', { content, filename: file.name });
      if (res.state) {
        data = res.state;
        render();
      }
      const warn = res.errors && res.errors.length ? `，忽略 ${res.errors.length} 条无效记录（详见日志）` : '';
      toast(`已导入账号：新增 ${res.added} 个，更新 ${res.updated} 个${warn}`, 'ok');
    } catch (e) {
      toast(e.message || '导入失败', 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  function showAccountError(message) {
    const el = $('accError');
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function openAccountModal(mode, acc) {
    const isAdd = mode === 'add';
    $('accMode').value = isAdd ? 'add' : 'update';
    $('accOriginalEmail').value = acc ? acc.email : '';
    $('accountModalTitle').textContent = isAdd ? '添加账号' : '编辑账号';
    $('accEmail').value = acc ? acc.email : '';
    $('accPassword').value = '';
    $('accTotp').value = '';
    $('accEmailPassword').value = '';
    $('accEmailCode').value = '';
    $('accPassword').required = isAdd;
    $('accTotp').required = isAdd;
    $('accPassword').placeholder = isAdd ? '登录密码' : '留空则保持原密码不变';
    $('accTotp').placeholder =
      isAdd ? 'https://2fa.run/2fa/xxxx 或 Base32 密钥' : '留空保持原 2FA（已配置）';
    $('accEmailPassword').placeholder =
      isAdd || !acc || !acc.hasEmailPassword
        ? '自动登录 Gmail 用；留空默认使用上面的登录密码'
        : '留空保持已配置的邮箱密码';
    $('accEmailCode').placeholder =
      isAdd || !acc || !acc.hasEmailCode
        ? '可选：邮箱取件 API 链接；留空则登录时手动输入验证码'
        : '留空保持已配置的邮箱验证码链接';
    $('accHint').textContent =
      isAdd
        ? '默认自动登录 Gmail 邮箱读取验证码；若 Gmail 邮箱密码与登录密码不同，请填写「邮箱密码」。也可以填写邮箱验证码链接优先自动轮询；都不可用时会在任务横幅提示手动输入。'
        : '邮箱可修改；密码、2FA、邮箱密码和邮箱验证码链接留空表示保持原值。自动读取邮箱验证码失败时会回退到手动输入。';
    $('accError').classList.add('hidden');
    $('accError').textContent = '';
    $('accSubmit').disabled = false;
    $('accSubmit').textContent = isAdd ? '添加' : '保存';
    $('accountModal').classList.remove('hidden');
    setTimeout(() => $('accEmail').focus(), 30);
  }

  function closeAccountModal() {
    $('accountModal').classList.add('hidden');
  }

  async function submitAccountForm(ev) {
    ev.preventDefault();
    const mode = $('accMode').value;
    const body = {
      mode,
      email: $('accEmail').value.trim(),
      originalEmail: $('accOriginalEmail').value,
      password: $('accPassword').value,
      totp: $('accTotp').value.trim(),
      emailPassword: $('accEmailPassword').value,
      emailCodeUrl: $('accEmailCode').value.trim(),
    };
    if (!body.email) {
      showAccountError('请填写邮箱');
      return;
    }
    if (mode === 'add' && !body.password) {
      showAccountError('请填写密码');
      return;
    }
    if (mode === 'add' && !body.totp) {
      showAccountError('请填写 2FA（2fa.run 链接或 Base32 密钥）');
      return;
    }
    if (body.emailCodeUrl && !/^https?:\/\//i.test(body.emailCodeUrl)) {
      showAccountError('邮箱验证码链接需以 http:// 或 https:// 开头');
      return;
    }
    $('accError').classList.add('hidden');
    const btn = $('accSubmit');
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '保存中…';
    try {
      const res = await api('/api/accounts', 'POST', body);
      if (res.state) {
        data = res.state;
        render();
      }
      closeAccountModal();
      toast(mode === 'add' ? `已添加账号 ${body.email}` : `已更新账号 ${body.email}`, 'ok');
    } catch (e) {
      showAccountError(e.message || '保存失败');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  function askDeleteAccount(email) {
    $('confirmText').innerHTML = `确定要从账号配置中移除 <strong>${escapeHtml(email)}</strong> 吗？`;
    $('confirmTitle').textContent = '移除账号';
    $('confirmHint').textContent = '仅从本工具的账号配置中移除，不会删除 magpie 中已经登录的账号。';
    $('confirmOk').textContent = '移除';
    confirmState = { type: 'account', email };
    $('confirmModal').classList.remove('hidden');
  }

  function askDeleteMailbox(email) {
    const m = ((data && data.mailboxes) || []).find((x) => x.email.toLowerCase() === String(email || '').toLowerCase());
    const bound = m && m.boundAccount;
    $('confirmTitle').textContent = '移除邮箱';
    $('confirmText').innerHTML =
      `确定要从邮箱库中移除 <strong>${escapeHtml(email)}</strong> 吗？` +
      (bound
        ? `<br><span class="confirm-extra">该邮箱已绑定账号 <strong>${escapeHtml(m.boundAccount)}</strong>，移除后会保留“已使用”记录，仍不能再次用于其他账号换绑。</span>`
        : '');
    $('confirmHint').textContent = '仅从本工具邮箱库中移除，不影响已登录的 OpenAI 账号。';
    $('confirmOk').textContent = '移除';
    confirmState = { type: 'mailbox', email };
    $('confirmModal').classList.remove('hidden');
  }

  function closeConfirmModal() {
    confirmState = { type: '', email: '' };
    $('confirmModal').classList.add('hidden');
  }

  function showConcurrencyError(message) {
    const el = $('concurrencyError');
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('hidden', !message);
  }

  function syncConcurrencyPresetButtons(rawValue, allowOffHighlight = true) {
    const val = String(rawValue == null ? '' : rawValue).trim();
    const targetPreset = val === '' ? (allowOffHighlight ? 'off' : '') : val;
    document.querySelectorAll('#concurrencyModal [data-concurrency-preset]').forEach((btn) => {
      const preset = btn.getAttribute('data-concurrency-preset');
      btn.classList.toggle('active', Boolean(targetPreset) && preset === targetPreset);
    });
  }

  function openConcurrencyModal(scope, acc) {
    if (concurrencySaving) return;
    concurrencyModalToken += 1;
    const conc = (data && data.concurrency) || {};
    const accounts = (data && data.accounts) || [];
    const inMagpieAccounts = accounts.filter((a) => a.inMagpie);
    showConcurrencyError('');
    $('concurrencySubmit').disabled = false;
    $('concurrencySubmit').textContent = '保存';
    $('concurrencyCancel').disabled = false;
    $('concurrencyModalClose').disabled = false;

    if (scope === 'single' && acc) {
      concurrencyContext = { scope: 'single', email: acc.email, requiresSelection: false, dirty: true };
      $('concurrencyModalTitle').textContent = '设置账号并发上限';
      const hasLimit = typeof acc.concurrencyLimit === 'number' && acc.concurrencyLimit > 0;
      $('concurrencyTargetInfo').textContent = `目标账号：${acc.email}（当前：${hasLimit ? `并发上限 ${acc.concurrencyLimit}` : '不限'}）`;
      const initial = hasLimit ? String(acc.concurrencyLimit) : '';
      $('concurrencyInput').value = initial;
      syncConcurrencyPresetButtons(initial, true);
    } else {
      const concTotal = typeof conc.total === 'number' ? conc.total : inMagpieAccounts.length;
      const concLimited = typeof conc.limitedCount === 'number'
        ? conc.limitedCount
        : inMagpieAccounts.filter((a) => typeof a.concurrencyLimit === 'number' && a.concurrencyLimit > 0).length;
      const concUnlimited = typeof conc.unlimitedCount === 'number'
        ? conc.unlimitedCount
        : Math.max(0, concTotal - concLimited);
      const uniformLimit = conc.uniformLimit;
      const isMixed = uniformLimit !== null && typeof uniformLimit !== 'number';
      concurrencyContext = { scope: 'all', email: '', requiresSelection: isMixed, dirty: !isMixed };
      $('concurrencyModalTitle').textContent = '批量设置并发上限';
      if (typeof uniformLimit === 'number') {
        $('concurrencyTargetInfo').textContent = `将统一设置当前列表中 ${concTotal} 个已加入 Magpie 的 Codex 账号的并发上限（当前统一上限：${uniformLimit}）`;
        $('concurrencyInput').value = String(uniformLimit);
        syncConcurrencyPresetButtons(String(uniformLimit), true);
      } else if (uniformLimit === null) {
        $('concurrencyTargetInfo').textContent = `将统一设置当前列表中 ${concTotal} 个已加入 Magpie 的 Codex 账号的并发上限（当前统一为：不限）`;
        $('concurrencyInput').value = '';
        syncConcurrencyPresetButtons('', true);
      } else {
        $('concurrencyTargetInfo').textContent = `将统一设置当前列表中 ${concTotal} 个已加入 Magpie 的 Codex 账号的并发上限（当前：${concLimited} 个已设上限，${concUnlimited} 个不限；请选择目标并发数或点击「不限」）`;
        $('concurrencyInput').value = '';
        syncConcurrencyPresetButtons('', false);
      }
    }

    $('concurrencyModal').classList.remove('hidden');
    setTimeout(() => $('concurrencyInput').focus(), 30);
  }

  function closeConcurrencyModal(force = false) {
    if (concurrencySaving && !force) return;
    concurrencyModalToken += 1;
    $('concurrencyModal').classList.add('hidden');
    showConcurrencyError('');
    concurrencyContext = { scope: 'all', email: '', requiresSelection: false, dirty: false };
  }

  async function submitConcurrencyModal() {
    const btn = $('concurrencySubmit');
    if (btn.disabled || concurrencySaving) return;
    const input = $('concurrencyInput');
    const raw = input.value.trim();
    if (concurrencyContext.requiresSelection && !concurrencyContext.dirty && raw === '') {
      showConcurrencyError('当前各账号并发上限不一致，请先选择预设值或输入并发数量（点击「不限」可取消限制）');
      input.focus();
      return;
    }
    if (input.validity && input.validity.badInput) {
      showConcurrencyError('并发数量必须是 1 到 100 之间的整数，或留空表示不限');
      input.focus();
      return;
    }
    let limit = null;
    if (raw !== '') {
      if (!/^\d+$/.test(raw)) {
        showConcurrencyError('并发数量必须是 1 到 100 之间的整数，或留空表示不限');
        input.focus();
        return;
      }
      const num = Number(raw);
      if (!Number.isInteger(num) || num < 1 || num > 100) {
        showConcurrencyError('并发数量必须在 1 到 100 之间');
        input.focus();
        return;
      }
      limit = num;
    }

    showConcurrencyError('');
    const token = concurrencyModalToken;
    const scope = concurrencyContext.scope;
    const targetEmail = concurrencyContext.email;
    const oldText = btn.textContent;
    concurrencySaving = true;
    btn.disabled = true;
    btn.textContent = '保存中…';
    $('concurrencyCancel').disabled = true;
    $('concurrencyModalClose').disabled = true;
    const payload = scope === 'single' ? { email: targetEmail, limit } : { scope: 'all', limit };

    try {
      const res = await api('/api/accounts/concurrency', 'POST', payload);
      if (res.state) {
        stateEpoch += 1;
        data = res.state;
      }
      render();
      if (token === concurrencyModalToken) {
        closeConcurrencyModal(true);
      }

      const limitText = limit === null ? '不限' : String(limit);
      const failed = Array.isArray(res.failed) ? res.failed : [];
      const updated = Array.isArray(res.updated) ? res.updated : [];
      if (failed.length > 0) {
        const firstErr = failed[0] && failed[0].error ? `：${failed[0].error}` : '';
        if (scope === 'single') {
          toast(`设置 ${targetEmail} 并发上限失败${firstErr}`, 'bad', 6000);
        } else {
          toast(`已更新 ${updated.length} 个账号并发为「${limitText}」，${failed.length} 个失败${firstErr}`, 'bad', 7000);
        }
      } else if (scope === 'single') {
        toast(`已将 ${targetEmail} 的并发上限设为「${limitText}」`, 'ok');
      } else {
        const countPart = updated.length ? ` ${updated.length} 个` : '全部';
        toast(`已将${countPart} Magpie 账号的并发上限设为「${limitText}」`, 'ok');
      }
    } catch (e) {
      const msg = e.message || '设置并发上限失败';
      if (token === concurrencyModalToken) {
        showConcurrencyError(msg);
      } else {
        toast(msg, 'bad', 6000);
      }
    } finally {
      concurrencySaving = false;
      btn.disabled = false;
      btn.textContent = oldText;
      $('concurrencyCancel').disabled = false;
      $('concurrencyModalClose').disabled = false;
    }
  }

  function showRebindError(message) {
    const el = $('rebindError');
    el.textContent = message || '';
    el.classList.toggle('hidden', !message);
  }

  function resetRebindProgressView() {
    const panel = $('rebindProgress');
    if (!panel) return;
    panel.classList.add('hidden');
    $('rebindProgressText').textContent = '准备中…';
    $('rebindProgressTime').textContent = '';
    $('rebindSpinner').classList.remove('hidden');
    $('rebindSteps')
      .querySelectorAll('li')
      .forEach((li) => li.classList.remove('done', 'active', 'error', 'skipped'));
  }

  function renderRebindProgress(p) {
    const panel = $('rebindProgress');
    if (!panel) return;
    if (!p) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');
    const active = Boolean(p.active);
    const spinner = $('rebindSpinner');
    if (spinner) spinner.classList.toggle('hidden', !active);
    $('rebindProgressText').textContent = p.message || (active ? '处理中…' : '');
    const started = Number(p.startedAt) || 0;
    const ended = Number(p.finishedAt) || Date.now();
    $('rebindProgressTime').textContent = started ? `${Math.max(0, Math.round((ended - started) / 1000))}s` : '';
    let cur = REBIND_STEPS.indexOf(p.step);
    if (p.phase === 'done') cur = REBIND_STEPS.length;
    const needManual = p.phase === 'needs-code';
    if (needManual) cur = REBIND_STEPS.indexOf('read-code');
    if (p.phase === 'error') cur = Math.max(0, cur);
    $('rebindSteps')
      .querySelectorAll('li')
      .forEach((li) => {
        const idx = REBIND_STEPS.indexOf(li.getAttribute('data-step'));
        li.classList.remove('done', 'active', 'error', 'skipped');
        if (p.phase === 'done') li.classList.add('done');
        else if (p.phase === 'error' && idx === cur) li.classList.add('error');
        else if (needManual && idx < cur) li.classList.add('done');
        else if (needManual && idx === cur) li.classList.add('skipped');
        else if (idx < cur) li.classList.add('done');
        else if (idx === cur) li.classList.add(active ? 'active' : 'done');
      });
  }

  async function rebindWatchLoop() {
    if (rebindWatchActive) return;
    rebindWatchActive = true;
    try {
      while (rebindWatchActive) {
        const epoch = stateEpoch;
        try {
          const res = await fetch('/api/state', { cache: 'no-store' });
          if (res.ok) {
            const st = await res.json();
            if (epoch === stateEpoch) {
              data = st;
              if (st.rebindProgress) renderRebindProgress(st.rebindProgress);
            }
          }
        } catch {
          // ignore
        }
        if (!rebindWatchActive) break;
        await new Promise((r) => setTimeout(r, 450));
      }
    } finally {
      rebindWatchActive = false;
    }
  }

  function startRebindWatch() {
    if (rebindWatchTimer) clearInterval(rebindWatchTimer);
    rebindWatchTimer = setInterval(() => {
      if (data && data.rebindProgress) renderRebindProgress(data.rebindProgress);
    }, 200);
    rebindWatchLoop();
  }

  function stopRebindWatch() {
    rebindWatchActive = false;
    if (rebindWatchTimer) clearInterval(rebindWatchTimer);
    rebindWatchTimer = null;
  }

  function populateRebindMailboxSelect() {
    const sel = $('rebindMailboxSelect');
    if (!sel) return;
    const list = (data && data.mailboxes) || [];
    sel.innerHTML =
      '<option value="">手动填写 / 不选择邮箱库</option>' +
      list
        .filter((m) => !m.boundAccount)
        .map((m) => {
          const tag = m.provider === 'gmail' ? 'Gmail' : m.provider === 'outlook' ? (m.canOAuth ? 'Outlook OAuth' : 'Outlook') : m.provider === 'icloud' ? 'iCloud' : '其他';
          return `<option value="${escapeHtml(m.email)}">${escapeHtml(m.email)}（${escapeHtml(tag)}）</option>`;
        })
        .join('');
  }

  function fillRebindFromMailbox() {
    const sel = $('rebindMailboxSelect');
    const email = sel ? sel.value : '';
    const m = (data && data.mailboxes || []).find((x) => x.email.toLowerCase() === email.toLowerCase());
    if (email) $('rebindNewEmail').value = email;
    $('rebindEmailPassword').value = '';
    $('rebindClientId').value = '';
    $('rebindRefreshToken').value = '';
    if (m) {
      $('rebindEmailPassword').placeholder = m.hasPassword ? '留空使用邮箱库中保存的密码' : '新邮箱登录密码';
      $('rebindClientId').placeholder = m.hasClientId ? '留空使用邮箱库中保存的 Client ID' : 'Outlook OAuth 客户端 ID；Gmail 可留空';
      $('rebindRefreshToken').placeholder = m.hasRefreshToken ? '留空使用邮箱库中保存的刷新令牌' : 'Outlook OAuth 刷新令牌；填了可自动读取验证码';
    } else {
      $('rebindEmailPassword').placeholder = '新邮箱登录密码';
      $('rebindClientId').placeholder = 'Outlook OAuth 客户端 ID；Gmail 可留空';
      $('rebindRefreshToken').placeholder = 'Outlook OAuth 刷新令牌；填了可自动读取验证码';
    }
  }

  function openRebindModal(acc) {
    rebindContext = { email: acc.email, newEmail: '' };
    $('rebindOldEmail').textContent = acc.email;
    $('rebindNewEmail').value = '';
    $('rebindEmailPassword').value = '';
    $('rebindClientId').value = '';
    $('rebindRefreshToken').value = '';
    $('rebindNewEmailShow').textContent = '';
    $('rebindCode').value = '';
    populateRebindMailboxSelect();
    if ($('rebindMailboxSelect')) $('rebindMailboxSelect').value = '';
    fillRebindFromMailbox();
    $('rebindStep1').classList.remove('hidden');
    $('rebindStep2').classList.add('hidden');
    $('rebindSend').disabled = false;
    $('rebindVerify').disabled = false;
    resetRebindProgressView();
    showRebindError('');
    $('rebindModal').classList.remove('hidden');
    setTimeout(() => $('rebindNewEmail').focus(), 30);
  }

  function closeRebindModal() {
    stopRebindWatch();
    $('rebindModal').classList.add('hidden');
    showRebindError('');
    resetRebindProgressView();
    rebindContext = { email: '', newEmail: '' };
  }

  async function sendRebindCode() {
    const btn = $('rebindSend');
    if (btn.disabled) return;
    const newEmail = $('rebindNewEmail').value.trim();
    if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      showRebindError('请填写正确的新邮箱地址');
      $('rebindNewEmail').focus();
      return;
    }
    const emailPassword = $('rebindEmailPassword').value;
    const clientId = $('rebindClientId').value.trim();
    const refreshToken = $('rebindRefreshToken').value.trim();
    const lib = (data && data.mailboxes || []).find((m) => m.email.toLowerCase() === newEmail.toLowerCase());
    if (!emailPassword && !(lib && lib.hasPassword)) {
      showRebindError('请填写新邮箱密码（或先从邮箱库选择已保存密码的邮箱）');
      $('rebindEmailPassword').focus();
      return;
    }
    showRebindError('');
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '验证邮箱并发送中…';
    resetRebindProgressView();
    renderRebindProgress({
      active: true,
      phase: 'begin',
      step: 'verify-mailbox',
      message: '正在验证新邮箱能否正常收信…',
      startedAt: Date.now(),
    });
    startRebindWatch();
    toast('正在验证新邮箱能否正常收信，请稍候…', '', 6000);
    try {
      const res = await api('/api/accounts/rebind/begin', 'POST', {
        email: rebindContext.email,
        newEmail,
        emailPassword,
        clientId,
        refreshToken,
      });
      if (res.state) {
        data = res.state;
        render();
        renderRebindProgress(res.state.rebindProgress);
      }
      if (res.completed) {
        closeRebindModal();
        toast(res.message || `邮箱已换绑为 ${res.email}（OpenAI 账号本身不变，登录邮箱已更新）`, 'ok', 9000);
        return;
      }
      rebindContext.newEmail = res.newEmail || newEmail;
      $('rebindNewEmailShow').textContent = rebindContext.newEmail;
      $('rebindStep1').classList.add('hidden');
      $('rebindStep2').classList.remove('hidden');
      $('rebindCode').value = '';
      setTimeout(() => $('rebindCode').focus(), 30);
      toast(res.message || '新邮箱验证通过，验证码已发送', 'ok', 6000);
    } catch (e) {
      showRebindError(e.message || '换绑邮箱失败');
      try {
        const res = await fetch('/api/state', { cache: 'no-store' });
        if (res.ok) {
          data = await res.json();
          renderRebindProgress(data.rebindProgress);
        }
      } catch {
        // ignore
      }
    } finally {
      stopRebindWatch();
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  async function verifyRebind() {
    const btn = $('rebindVerify');
    if (btn.disabled || !rebindContext.email) return;
    const code = String($('rebindCode').value || '').replace(/\D/g, '');
    if (!/^\d{4,8}$/.test(code)) {
      showRebindError('请输入新邮箱收到的数字验证码');
      $('rebindCode').focus();
      return;
    }
    showRebindError('');
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '确认中…';
    renderRebindProgress({
      active: true,
      phase: 'verify',
      step: 'confirm',
      message: '正在确认换绑验证码并同步账号…',
      startedAt: Date.now(),
    });
    startRebindWatch();
    try {
      const res = await api('/api/accounts/rebind/verify', 'POST', {
        email: rebindContext.email,
        newEmail: rebindContext.newEmail,
        code,
      });
      if (res.state) {
        data = res.state;
        render();
        renderRebindProgress(res.state.rebindProgress);
      }
      closeRebindModal();
      toast(res.message || `邮箱已换绑为 ${res.email}（OpenAI 账号本身不变，登录邮箱已更新）`, 'ok', 9000);
    } catch (e) {
      showRebindError(e.message || '确认换绑失败');
      try {
        const res = await fetch('/api/state', { cache: 'no-store' });
        if (res.ok) {
          data = await res.json();
          renderRebindProgress(data.rebindProgress);
        }
      } catch {
        // ignore
      }
    } finally {
      stopRebindWatch();
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  async function verifyMailbox(email, btn) {
    if (mailChecks.has(email)) return;
    mailChecks.add(email);
    const oldText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '验证中…';
    }
    toast(`正在验证 ${email} 的邮箱收信，请稍候…`, '', 6000);
    try {
      const res = await api('/api/accounts/verify-mailbox', 'POST', { email });
      toast(res.message || (res.ok ? '邮箱可以正常收信' : '邮箱验证失败'), res.ok ? 'ok' : 'bad', 8000);
    } catch (e) {
      toast(e.message || '邮箱验证失败', 'bad', 8000);
    } finally {
      mailChecks.delete(email);
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    }
  }

  function renderUpdateNotice(update, busy) {
    const el = $('updateNotice');
    if (!el) return;
    const u = update || {};
    const phase = u.phase || 'idle';
    if (phase !== 'error') {
      updateDismissedErrorKey = '';
    }

    const setNotice = (cls, html, nextPhase) => {
      if (el.className !== cls) el.className = cls;
      el.dataset.updatePhase = nextPhase;
      setHtmlIfChanged(el, html);
    };

    if (phase === 'downloading') {
      const bytesDownloaded = Math.max(0, Number(u.bytesDownloaded) || 0);
      const totalBytes = Math.max(0, Number(u.totalBytes) || 0);
      const rawPercent = Number(u.percent);
      const pct = Number.isFinite(rawPercent)
        ? Math.max(0, Math.min(100, Math.round(rawPercent)))
        : totalBytes > 0
          ? Math.max(0, Math.min(100, Math.round((bytesDownloaded / totalBytes) * 100)))
          : 0;
      const speedBps = Math.max(0, Number(u.speedBps) || 0);
      const speedPart = speedBps > 0 ? ` · ${fmtBytes(speedBps)}/s` : '';
      const metaText =
        totalBytes > 0
          ? `${fmtBytes(bytesDownloaded)} / ${fmtBytes(totalBytes)} (${pct}%)${speedPart}`
          : `${fmtBytes(bytesDownloaded)}${speedPart}`;
      const verText = u.latestVersion ? `v${u.latestVersion}` : '新版本';
      const titleText = `正在下载新版本 ${verText}…`;

      const existingBar = el.dataset.updatePhase === 'downloading' ? el.querySelector('.update-progress-bar') : null;
      const existingFill = existingBar ? existingBar.querySelector('.update-progress-fill') : null;
      const existingMeta = el.dataset.updatePhase === 'downloading' ? el.querySelector('.update-progress-meta') : null;
      const existingTitle = el.dataset.updatePhase === 'downloading' ? el.querySelector('.update-notice-title strong') : null;
      const existingCancel = el.dataset.updatePhase === 'downloading' ? el.querySelector('[data-update-cancel]') : null;

      if (existingBar && existingFill && existingMeta && existingTitle && existingCancel) {
        if (el.className !== 'update-notice downloading') el.className = 'update-notice downloading';
        if (existingTitle.textContent !== titleText) existingTitle.textContent = titleText;
        existingBar.setAttribute('aria-valuenow', String(pct));
        existingFill.style.width = `${pct}%`;
        if (existingMeta.textContent !== metaText) existingMeta.textContent = metaText;
        existingCancel.disabled = updateCancelPending;
        el._lastHtml = '';
        return;
      }

      setNotice(
        'update-notice downloading',
        `<div class="update-notice-main">
          <div class="update-notice-title"><strong>${escapeHtml(titleText)}</strong></div>
          <div class="update-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">
            <div class="update-progress-fill" style="width:${pct}%"></div>
          </div>
          <div class="update-progress-meta">${escapeHtml(metaText)}</div>
        </div>
        <div class="update-actions">
          <button type="button" class="btn btn-danger btn-sm" data-update-cancel ${updateCancelPending ? 'disabled' : ''}>取消下载</button>
        </div>`,
        'downloading',
      );
      return;
    }

    if (phase === 'verifying') {
      const verText = u.latestVersion ? `v${escapeHtml(u.latestVersion)}` : '新版本';
      setNotice(
        'update-notice downloading',
        `<div class="update-notice-main">
          <div class="update-notice-title"><span class="update-spinner" aria-hidden="true"></span><strong>正在校验新版本 ${verText} 安装包完整性…</strong></div>
          <div class="update-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100">
            <div class="update-progress-fill" style="width:100%"></div>
          </div>
          <div class="update-progress-meta">正在校验文件头与 SHA-256…</div>
        </div>`,
        'verifying',
      );
      return;
    }

    if (phase === 'installing') {
      const verText = u.latestVersion ? `v${escapeHtml(u.latestVersion)}` : '新版本';
      setNotice(
        'update-notice downloading',
        `<div class="update-notice-main">
          <div class="update-notice-title"><span class="update-spinner" aria-hidden="true"></span><strong>下载校验完成，正在安装 ${verText} 并自动重启…</strong></div>
          <div class="update-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100">
            <div class="update-progress-fill" style="width:100%"></div>
          </div>
          <div class="update-progress-meta">窗口即将自动关闭并重新打开新版程序，请稍候…</div>
        </div>`,
        'installing',
      );
      return;
    }

    if (phase === 'error') {
      const errorText = u.error || u.message || '未知错误';
      const errorKey = `${u.latestVersion || ''}:${errorText}`;
      if (updateDismissedErrorKey && updateDismissedErrorKey === errorKey) {
        setNotice('update-notice hidden', '', 'hidden');
        return;
      }
      const manualUrl = u.downloadUrl || u.releaseUrl;
      const canRetry = Boolean(u.canSelfUpdate && u.hasUpdate);
      setNotice(
        'update-notice error',
        `<div class="update-notice-main">
          <div class="update-notice-title"><strong>更新安装失败</strong></div>
          <div class="update-notice-error-text">${escapeHtml(errorText)}</div>
        </div>
        <div class="update-actions">
          ${canRetry ? `<button type="button" class="btn btn-primary btn-sm" data-update-install ${busy || updateInstallPending ? 'disabled' : ''}>重试安装</button>` : ''}
          ${manualUrl ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(manualUrl)}" target="_blank" rel="noopener">手动下载</a>` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-update-dismiss>关闭提示</button>
        </div>`,
        'error',
      );
      return;
    }

    if (phase === 'idle' && u.hasUpdate && u.latestVersion && updateDismissedVersion !== u.latestVersion) {
      const curVer = data && data.version ? `（当前 v${escapeHtml(data.version)}）` : '';
      const selfHint = u.canSelfUpdate ? '<span class="update-notice-hint"> · 点击立即更新将自动下载、校验并重启程序</span>' : '';
      const manualUrl = u.downloadUrl || u.releaseUrl;
      const actionsHtml = u.canSelfUpdate
        ? `<button type="button" class="btn btn-primary btn-sm" data-update-install ${busy || updateInstallPending ? 'disabled' : ''}>立即下载并安装</button>
           ${u.releaseUrl ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(u.releaseUrl)}" target="_blank" rel="noopener">查看发布页</a>` : ''}`
        : `${manualUrl ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(manualUrl)}" target="_blank" rel="noopener">下载新版本</a>` : ''}
           ${u.releaseUrl ? `<a class="btn btn-secondary btn-sm" href="${escapeHtml(u.releaseUrl)}" target="_blank" rel="noopener">查看发布页</a>` : ''}`;
      setNotice(
        'update-notice',
        `<div class="update-notice-main">
          <div class="update-notice-title"><strong>发现新版本 v${escapeHtml(u.latestVersion)}</strong>${curVer}${selfHint}</div>
        </div>
        <div class="update-actions">
          ${actionsHtml}
          <button type="button" class="btn btn-ghost btn-sm" data-update-dismiss>知道了</button>
        </div>`,
        'idle',
      );
      return;
    }

    setNotice('update-notice hidden', '', 'hidden');
  }

  async function startUpdateInstall() {
    if (updateInstallPending) return;
    updateInstallPending = true;
    updateDismissedVersion = '';
    updateDismissedErrorKey = '';
    render();
    try {
      const res = await api('/api/update/install', 'POST', {});
      if (res.state) {
        stateEpoch += 1;
        data = res.state;
      }
      render();
      setTimeout(pollOnce, 200);
      toast('开始下载新版本…', 'ok');
    } catch (e) {
      toast(e.message || '启动更新失败', 'bad', 7000);
      setTimeout(pollOnce, 200);
    } finally {
      updateInstallPending = false;
      render();
    }
  }

  async function cancelUpdateDownload() {
    if (updateCancelPending) return;
    updateCancelPending = true;
    render();
    try {
      const res = await api('/api/update/cancel', 'POST', {});
      if (res.state) {
        stateEpoch += 1;
        data = res.state;
      }
      render();
      toast('已取消下载更新');
    } catch (e) {
      toast(e.message || '取消下载失败', 'bad', 6000);
    } finally {
      updateCancelPending = false;
      render();
    }
  }

  async function checkUpdate() {
    const btn = $('btnCheckUpdate');
    if (!btn || btn.disabled || updateCheckPending) return;
    updateDismissedVersion = '';
    updateDismissedErrorKey = '';
    updateCheckPending = true;
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '检查中…';
    try {
      const res = await api('/api/update/check', 'POST', {});
      if (res.state) {
        stateEpoch += 1;
        data = res.state;
      } else if (data && res.ok) {
        stateEpoch += 1;
        data.update = {
          ...(data.update || {}),
          canSelfUpdate: Boolean(res.canSelfUpdate),
          checking: false,
          phase: 'idle',
          latestVersion: res.latestVersion || '',
          releaseName: res.releaseName || '',
          releaseUrl: res.releaseUrl || '',
          downloadUrl: res.downloadUrl || '',
          sha256: res.sha256 || '',
          hasUpdate: Boolean(res.hasUpdate),
        };
      }
      render();
      if (!res.ok) throw new Error(res.error || '检查更新失败');
      if (res.hasUpdate) {
        toast(`发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}）`, 'ok', 6000);
      } else {
        toast(`当前已是最新版本 v${res.currentVersion}`, 'ok', 5000);
      }
    } catch (e) {
      toast(e.message || '检查更新失败', 'bad', 7000);
    } finally {
      updateCheckPending = false;
      btn.textContent = oldText;
      btn.disabled = isUpdateActive(data && data.update) || Boolean(data && data.update && data.update.checking);
    }
  }

  async function verifyLibraryMailbox(email) {
    if (mailboxChecks.has(email)) return;
    mailboxChecks.add(email);
    render();
    toast(`正在验证邮箱 ${email} 收信，请稍候…`, '', 6000);
    try {
      const res = await api('/api/mailboxes/verify', 'POST', { email });
      toast(res.message || (res.ok ? '邮箱可以正常收信' : '邮箱验证失败'), res.ok ? 'ok' : 'bad', 8000);
    } catch (e) {
      toast(e.message || '邮箱验证失败', 'bad', 8000);
    } finally {
      mailboxChecks.delete(email);
      render();
    }
  }

  async function deleteLibraryMailbox(email) {
    const res = await api('/api/mailboxes/delete', 'POST', { email });
    if (res.state) {
      data = res.state;
      render();
    }
    if (res.boundAccount) {
      toast(`已从邮箱库移除 ${email}（保留已使用记录 → ${res.boundAccount}，不能再次用于换绑）`, 'ok', 6500);
    } else {
      toast(`已从邮箱库移除 ${email}`, 'ok');
    }
    return res;
  }

  function applyMailboxesCollapsed() {
    const card = $('mailboxesCard');
    const btn = $('btnToggleMailboxes');
    const headToggle = $('mailboxesHeadToggle');
    if (card) card.classList.toggle('collapsed', mailboxesCollapsed);
    if (btn) {
      btn.textContent = mailboxesCollapsed ? '展开 ▾' : '收起 ▴';
      btn.setAttribute('aria-expanded', mailboxesCollapsed ? 'false' : 'true');
    }
    if (headToggle) {
      headToggle.setAttribute('aria-expanded', mailboxesCollapsed ? 'false' : 'true');
    }
  }

  function toggleMailboxesCollapsed() {
    mailboxesCollapsed = !mailboxesCollapsed;
    try {
      localStorage.setItem(MAILBOXES_COLLAPSED_KEY, mailboxesCollapsed ? '1' : '0');
    } catch {
      // ignore
    }
    applyMailboxesCollapsed();
  }

  async function copyCode(code) {
    const text = String(code || '').trim();
    if (!text) return;
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        // fallback below
      }
    }
    if (!copied) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      } finally {
        ta.remove();
      }
    }
    if (copied) {
      toast(`已复制验证码 ${text}`, 'ok');
    } else {
      toast('复制失败，请手动选中验证码复制', 'bad');
    }
  }

  function fmtMailTime(raw) {
    if (!raw) return '';
    return fmtReset(raw) || String(raw);
  }

  function openMailCodeModal(kind, email) {
    const normalizedKind = kind === 'account' ? 'account' : 'mailbox';
    const targetEmail = String(email || '').trim();
    if (!targetEmail) return;
    mailCodeContext = { kind: normalizedKind, email: targetEmail, loading: false };
    const sourceLabel = normalizedKind === 'account' ? '账号邮箱' : '邮箱库';
    $('mailCodeMeta').innerHTML = `${sourceLabel}：<strong>${escapeHtml(targetEmail)}</strong>`;
    $('mailCodeModal').classList.remove('hidden');
    fetchMailCode();
  }

  function closeMailCodeModal() {
    mailCodeRequestToken += 1;
    mailCodeContext.loading = false;
    $('mailCodeModal').classList.add('hidden');
    $('mailCodeRefresh').disabled = false;
    $('mailCodeBody').innerHTML = '';
  }

  async function fetchMailCode() {
    if (!mailCodeContext.email) return;
    const token = ++mailCodeRequestToken;
    mailCodeContext.loading = true;
    const refreshBtn = $('mailCodeRefresh');
    const bodyEl = $('mailCodeBody');
    refreshBtn.disabled = true;
    bodyEl.innerHTML =
      '<div class="mail-code-loading">' +
      '<span class="mail-code-spinner" aria-hidden="true"></span>' +
      '<span>正在读取最近邮件并识别验证码…</span>' +
      '</div>';

    const endpoint = mailCodeContext.kind === 'account' ? '/api/accounts/read-code' : '/api/mailboxes/read-code';
    try {
      const res = await api(endpoint, 'POST', { email: mailCodeContext.email });
      if (token !== mailCodeRequestToken) return;

      const sourceLabel = mailCodeContext.kind === 'account' ? '账号邮箱' : '邮箱库';
      const providerPart = res.provider ? ` · ${escapeHtml(res.provider)}` : '';
      $('mailCodeMeta').innerHTML = `${sourceLabel}：<strong>${escapeHtml(res.email || mailCodeContext.email)}</strong>${providerPart}`;

      let heroHtml = '';
      if (res.code) {
        const matched = res.matchedMessage || {};
        const matchedTime = fmtMailTime(matched.receivedAt);
        const metaParts = [
          matched.subject ? `主题：${escapeHtml(matched.subject)}` : '',
          matched.from ? `发件人：${escapeHtml(matched.from)}` : '',
          matchedTime ? `时间：${escapeHtml(matchedTime)}` : '',
        ].filter(Boolean);
        heroHtml = `
          <div class="mail-code-hero">
            <div class="mail-code-hero-top">
              <div class="mail-code-value">${escapeHtml(res.code)}</div>
              <button type="button" class="btn btn-primary btn-sm" data-copy-code="${escapeHtml(res.code)}">复制验证码</button>
            </div>
            ${metaParts.length ? `<div class="mail-code-hero-meta">${metaParts.join(' · ')}</div>` : ''}
            ${res.message ? `<div class="mail-code-hero-meta">${escapeHtml(res.message)}</div>` : ''}
          </div>`;
      } else {
        heroHtml = `
          <div class="mail-code-hero empty">
            <div class="mail-code-empty-title">暂未识别到 6 位验证码</div>
            ${res.message ? `<div class="mail-code-hero-meta">${escapeHtml(res.message)}</div>` : ''}
          </div>`;
      }

      let listHtml = '';
      if (Array.isArray(res.messages) && res.messages.length) {
        const itemsHtml = res.messages
          .map((m) => {
            const timeStr = fmtMailTime(m.receivedAt);
            const badges = [
              m.isOpenAI ? '<span class="badge badge-green">OpenAI</span>' : '',
              m.code
                ? `<button type="button" class="badge badge-blue badge-copy" data-copy-code="${escapeHtml(m.code)}" title="点击复制验证码 ${escapeHtml(m.code)}">验证码 ${escapeHtml(m.code)}</button>`
                : '',
            ]
              .filter(Boolean)
              .join('');
            return `
              <div class="mail-code-item">
                <div class="mail-code-item-head">
                  <div class="mail-code-item-subject">${escapeHtml(m.subject || '(无主题)')}</div>
                  ${badges ? `<div class="mail-code-item-badges">${badges}</div>` : ''}
                </div>
                <div class="mail-code-item-meta">
                  <span>${escapeHtml(m.from || '未知发件人')}</span>
                  ${timeStr ? `<span>${escapeHtml(timeStr)}</span>` : ''}
                </div>
                ${m.snippet ? `<div class="mail-code-snippet">${escapeHtml(m.snippet)}</div>` : ''}
              </div>`;
          })
          .join('');
        listHtml = `<div class="mail-code-list">${itemsHtml}</div>`;
      }

      bodyEl.innerHTML = heroHtml + listHtml;
    } catch (e) {
      if (token !== mailCodeRequestToken) return;
      bodyEl.innerHTML = `<div class="form-error">${escapeHtml((e && e.message) || '读取邮件验证码失败')}</div>`;
    } finally {
      if (token === mailCodeRequestToken) {
        mailCodeContext.loading = false;
        refreshBtn.disabled = false;
      }
    }
  }

  function openMailboxModal() {
    $('mailboxPaste').value = '';
    $('mailboxPasteError').classList.add('hidden');
    $('mailboxPasteError').textContent = '';
    $('mailboxPasteSubmit').disabled = false;
    $('mailboxPasteSubmit').textContent = '解析并添加';
    $('mailboxModal').classList.remove('hidden');
    setTimeout(() => $('mailboxPaste').focus(), 30);
  }

  function closeMailboxModal() {
    $('mailboxModal').classList.add('hidden');
  }

  async function submitMailboxPaste() {
    const content = $('mailboxPaste').value;
    const errEl = $('mailboxPasteError');
    errEl.classList.add('hidden');
    if (!content.trim()) {
      errEl.textContent = '请粘贴邮箱凭据';
      errEl.classList.remove('hidden');
      return;
    }
    const btn = $('mailboxPasteSubmit');
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '解析中…';
    try {
      const res = await api('/api/mailboxes/import', 'POST', { content });
      if (res.state) {
        data = res.state;
        render();
      }
      closeMailboxModal();
      const warn = res.errors && res.errors.length ? `，忽略 ${res.errors.length} 行（详见日志）` : '';
      toast(`邮箱库已更新：新增 ${res.added} 个，更新 ${res.updated} 个${warn}`, 'ok', 6000);
    } catch (e) {
      errEl.textContent = e.message || '导入邮箱库失败';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  function openAccountPasteModal() {
    $('accountPaste').value = '';
    $('accountPasteError').classList.add('hidden');
    $('accountPasteError').textContent = '';
    $('accountPasteSubmit').disabled = false;
    $('accountPasteSubmit').textContent = '解析并导入';
    $('accountPasteModal').classList.remove('hidden');
    setTimeout(() => $('accountPaste').focus(), 30);
  }

  function closeAccountPasteModal() {
    $('accountPasteModal').classList.add('hidden');
  }

  async function submitAccountPaste() {
    const content = $('accountPaste').value;
    const errEl = $('accountPasteError');
    errEl.classList.add('hidden');
    if (!content.trim()) {
      errEl.textContent = '请粘贴 GPT 账号凭据';
      errEl.classList.remove('hidden');
      return;
    }
    const btn = $('accountPasteSubmit');
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '解析中…';
    try {
      const res = await api('/api/accounts/import', 'POST', { content });
      if (res.state) {
        data = res.state;
        render();
      }
      closeAccountPasteModal();
      const warn = res.errors && res.errors.length ? `，忽略 ${res.errors.length} 条无效记录（详见日志）` : '';
      toast(`已导入账号：新增 ${res.added} 个，更新 ${res.updated} 个${warn}`, 'ok', 6000);
    } catch (e) {
      errEl.textContent = e.message || '导入账号失败';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  async function confirmRemove() {
    const { type, email } = confirmState;
    if (!type || !email) return;
    const btn = $('confirmOk');
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '移除中…';
    try {
      if (type === 'mailbox') {
        await deleteLibraryMailbox(email);
        closeConfirmModal();
      } else {
        const res = await api('/api/accounts/delete', 'POST', { email });
        if (res.state) {
          data = res.state;
          render();
        }
        closeConfirmModal();
        toast(`已移除账号 ${email}`, 'ok');
      }
    } catch (e) {
      closeConfirmModal();
      toast(e.message || '移除失败', 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  function bind() {
    $('btnRefresh').addEventListener('click', refreshStatus);
    $('btnLoginExpired').addEventListener('click', loginExpired);
    $('btnCheckUpdate').addEventListener('click', checkUpdate);
    $('updateNotice').addEventListener('click', (ev) => {
      const installBtn = ev.target.closest('[data-update-install]');
      if (installBtn) {
        if (!installBtn.disabled) startUpdateInstall();
        return;
      }
      const cancelBtn = ev.target.closest('[data-update-cancel]');
      if (cancelBtn) {
        if (!cancelBtn.disabled) cancelUpdateDownload();
        return;
      }
      const dismissBtn = ev.target.closest('[data-update-dismiss]');
      if (dismissBtn) {
        const u = (data && data.update) || {};
        if (u.phase === 'error') {
          updateDismissedErrorKey = `${u.latestVersion || ''}:${u.error || u.message || ''}`;
        } else if (u.latestVersion) {
          updateDismissedVersion = u.latestVersion;
        }
        render();
      }
    });
    $('btnSubmitEmailCode').addEventListener('click', submitEmailCode);
    $('emailCodeInput').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submitEmailCode();
      }
    });
    $('btnExportAccounts').addEventListener('click', exportAccounts);
    $('btnImportAccounts').addEventListener('click', () => {
      if (!$('btnImportAccounts').disabled) $('importFile').click();
    });
    $('importFile').addEventListener('change', handleImportFile);
    $('btnPasteAccounts').addEventListener('click', () => {
      if (!$('btnPasteAccounts').disabled) openAccountPasteModal();
    });
    $('btnToggleMailboxes').addEventListener('click', toggleMailboxesCollapsed);
    const mailboxesHeadToggle = $('mailboxesHeadToggle');
    if (mailboxesHeadToggle) {
      mailboxesHeadToggle.addEventListener('click', toggleMailboxesCollapsed);
      mailboxesHeadToggle.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          toggleMailboxesCollapsed();
        }
      });
    }
    applyMailboxesCollapsed();

    $('btnAddMailbox').addEventListener('click', () => {
      if (!$('btnAddMailbox').disabled) openMailboxModal();
    });
    $('mailboxes').addEventListener('click', (ev) => {
      const verifyBtn = ev.target.closest('[data-mailbox-verify]');
      if (verifyBtn) {
        if (verifyBtn.disabled) return;
        verifyLibraryMailbox(verifyBtn.getAttribute('data-mailbox-verify'));
        return;
      }
      const codeBtn = ev.target.closest('[data-mailbox-code]');
      if (codeBtn) {
        if (codeBtn.disabled) return;
        openMailCodeModal('mailbox', codeBtn.getAttribute('data-mailbox-code'));
        return;
      }
      const delBtn = ev.target.closest('[data-mailbox-delete]');
      if (delBtn) {
        if (delBtn.disabled) return;
        askDeleteMailbox(delBtn.getAttribute('data-mailbox-delete'));
      }
    });

    $('mailCodeClose').addEventListener('click', closeMailCodeModal);
    $('mailCodeDone').addEventListener('click', closeMailCodeModal);
    $('mailCodeRefresh').addEventListener('click', fetchMailCode);
    $('mailCodeModal').addEventListener('click', (ev) => {
      if (ev.target === $('mailCodeModal')) closeMailCodeModal();
    });
    $('mailCodeBody').addEventListener('click', (ev) => {
      const copyBtn = ev.target.closest('[data-copy-code]');
      if (!copyBtn) return;
      copyCode(copyBtn.getAttribute('data-copy-code'));
    });

    $('mailboxModalClose').addEventListener('click', closeMailboxModal);
    $('mailboxModalCancel').addEventListener('click', closeMailboxModal);
    $('mailboxModal').addEventListener('click', (ev) => {
      if (ev.target === $('mailboxModal')) closeMailboxModal();
    });
    $('mailboxPasteSubmit').addEventListener('click', submitMailboxPaste);

    $('accountPasteClose').addEventListener('click', closeAccountPasteModal);
    $('accountPasteCancel').addEventListener('click', closeAccountPasteModal);
    $('accountPasteModal').addEventListener('click', (ev) => {
      if (ev.target === $('accountPasteModal')) closeAccountPasteModal();
    });
    $('accountPasteSubmit').addEventListener('click', submitAccountPaste);
    $('accountPasteForm')?.addEventListener('submit', (ev) => ev.preventDefault());

    $('accounts').addEventListener('click', (ev) => {
      if (ev.target.closest('[data-login]')) {
        const target = ev.target.closest('[data-login]');
        if (!target.disabled) loginOne(target.getAttribute('data-login'));
        return;
      }
      if (ev.target.closest('[data-concurrency]')) {
        const target = ev.target.closest('[data-concurrency]');
        if (target.disabled) return;
        const email = target.getAttribute('data-concurrency');
        const acc = data && (data.accounts || []).find((a) => a.email.toLowerCase() === email.toLowerCase());
        if (acc) openConcurrencyModal('single', acc);
        return;
      }
      if (ev.target.closest('[data-edit]')) {
        const target = ev.target.closest('[data-edit]');
        if (target.disabled) return;
        const email = target.getAttribute('data-edit');
        const acc = data && (data.accounts || []).find((a) => a.email.toLowerCase() === email.toLowerCase());
        if (acc) openAccountModal('edit', acc);
        return;
      }
      if (ev.target.closest('[data-rebind]')) {
        const target = ev.target.closest('[data-rebind]');
        if (target.disabled) return;
        const email = target.getAttribute('data-rebind');
        const acc = data && (data.accounts || []).find((a) => a.email.toLowerCase() === email.toLowerCase());
        if (acc) openRebindModal(acc);
        return;
      }
      if (ev.target.closest('[data-mailcheck]')) {
        const target = ev.target.closest('[data-mailcheck]');
        if (target.disabled) return;
        verifyMailbox(target.getAttribute('data-mailcheck'), target);
        return;
      }
      if (ev.target.closest('[data-account-code]')) {
        const target = ev.target.closest('[data-account-code]');
        if (target.disabled) return;
        openMailCodeModal('account', target.getAttribute('data-account-code'));
        return;
      }
      if (ev.target.closest('[data-delete]')) {
        const target = ev.target.closest('[data-delete]');
        if (target.disabled) return;
        askDeleteAccount(target.getAttribute('data-delete'));
      }
    });

    $('btnSetConcurrency').addEventListener('click', () => {
      if (!$('btnSetConcurrency').disabled) openConcurrencyModal('all', null);
    });
    $('concurrencyModalClose').addEventListener('click', closeConcurrencyModal);
    $('concurrencyCancel').addEventListener('click', closeConcurrencyModal);
    $('concurrencySubmit').addEventListener('click', submitConcurrencyModal);
    $('concurrencyModal').addEventListener('click', (ev) => {
      if (ev.target === $('concurrencyModal')) {
        closeConcurrencyModal();
        return;
      }
      const presetBtn = ev.target.closest('[data-concurrency-preset]');
      if (!presetBtn) return;
      const preset = presetBtn.getAttribute('data-concurrency-preset');
      const val = preset === 'off' ? '' : preset;
      concurrencyContext.dirty = true;
      $('concurrencyInput').value = val;
      showConcurrencyError('');
      syncConcurrencyPresetButtons(val, true);
      $('concurrencyInput').focus();
    });
    $('concurrencyInput').addEventListener('input', (ev) => {
      concurrencyContext.dirty = true;
      showConcurrencyError('');
      syncConcurrencyPresetButtons(ev.target.value, true);
    });
    $('concurrencyInput').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submitConcurrencyModal();
      }
    });

    $('btnAddAccount').addEventListener('click', () => {
      if ($('btnAddAccount').disabled) return;
      openAccountModal('add', null);
    });
    $('accountForm').addEventListener('submit', submitAccountForm);
    $('accCancel').addEventListener('click', closeAccountModal);
    $('accountModalClose').addEventListener('click', closeAccountModal);
    $('accountModal').addEventListener('click', (ev) => {
      if (ev.target === $('accountModal')) closeAccountModal();
    });

    $('rebindSend').addEventListener('click', sendRebindCode);
    $('rebindMailboxSelect').addEventListener('change', fillRebindFromMailbox);
    $('rebindVerify').addEventListener('click', verifyRebind);
    $('rebindBack').addEventListener('click', () => {
      resetRebindProgressView();
      $('rebindStep2').classList.add('hidden');
      $('rebindStep1').classList.remove('hidden');
      $('rebindCode').value = '';
      showRebindError('');
      setTimeout(() => $('rebindNewEmail').focus(), 30);
    });
    $('rebindCancel').addEventListener('click', closeRebindModal);
    $('rebindClose').addEventListener('click', closeRebindModal);
    $('rebindModal').addEventListener('click', (ev) => {
      if (ev.target === $('rebindModal')) closeRebindModal();
    });
    $('rebindNewEmail').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        sendRebindCode();
      }
    });
    $('rebindCode').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        verifyRebind();
      }
    });

    $('confirmCancel').addEventListener('click', closeConfirmModal);
    $('confirmClose').addEventListener('click', closeConfirmModal);
    $('confirmModal').addEventListener('click', (ev) => {
      if (ev.target === $('confirmModal')) closeConfirmModal();
    });
    $('confirmOk').addEventListener('click', confirmRemove);

    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      if (!$('confirmModal').classList.contains('hidden')) closeConfirmModal();
      else if (!$('concurrencyModal').classList.contains('hidden')) closeConcurrencyModal();
      else if (!$('accountModal').classList.contains('hidden')) closeAccountModal();
      else if (!$('rebindModal').classList.contains('hidden')) closeRebindModal();
      else if (!$('mailboxModal').classList.contains('hidden')) closeMailboxModal();
      else if (!$('accountPasteModal').classList.contains('hidden')) closeAccountPasteModal();
      else if (!$('mailCodeModal').classList.contains('hidden')) closeMailCodeModal();
    });

    $('btnCancel').addEventListener('click', async () => {
      try {
        const res = await api('/api/cancel', 'POST', {});
        toast(res.ok ? '正在取消登录任务…' : res.message || '当前没有进行中的任务');
      } catch (e) {
        toast(e.message || '取消失败', 'bad');
      }
    });

    $('btnClearLogs').addEventListener('click', () => {
      logsHiddenBefore = Date.now() + 1;
      lastLogKey = '';
      renderLogs(data ? data.logs : []);
    });

    $('showBrowser').addEventListener('change', async (ev) => {
      const checked = ev.target.checked;
      try {
        const res = await api('/api/settings', 'POST', { showBrowser: checked });
        if (res.state) {
          stateEpoch += 1;
          data = res.state;
        }
        render();
        toast(checked ? '已开启：登录时显示浏览器窗口' : '已关闭：登录时无头运行，不显示窗口', 'ok');
      } catch (e) {
        ev.target.checked = !checked;
        toast(e.message || '保存设置失败', 'bad');
      }
    });

    $('autoCheckEnabled').addEventListener('change', async (ev) => {
      const checked = ev.target.checked;
      try {
        const res = await api('/api/settings', 'POST', { autoCheckEnabled: checked });
        if (res.state) {
          stateEpoch += 1;
          data = res.state;
        }
        render();
        toast(checked ? '已开启定时检测与自动重登' : '已关闭定时检测与自动重登', 'ok');
      } catch (e) {
        ev.target.checked = !checked;
        toast(e.message || '保存设置失败', 'bad');
      }
    });

    $('autoCheckInterval').addEventListener('change', async (ev) => {
      const val = Number(ev.target.value);
      const prevVal = String(
        (data && data.autoCheck && data.autoCheck.intervalMin) ||
          (data && data.settings && data.settings.autoCheckIntervalMin) ||
          30,
      );
      try {
        const res = await api('/api/settings', 'POST', { autoCheckIntervalMin: val });
        if (res.state) {
          stateEpoch += 1;
          data = res.state;
        }
        render();
        toast(`已将定时检测间隔设为每 ${val} 分钟`, 'ok');
      } catch (e) {
        ev.target.value = prevVal;
        toast(e.message || '保存检测间隔失败', 'bad');
      }
    });

    $('btnRunAutoCheck').addEventListener('click', async () => {
      const btn = $('btnRunAutoCheck');
      if (btn.disabled) return;
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '检测中…';
      try {
        const res = await api('/api/auto-check/run', 'POST', {});
        if (res.state) {
          stateEpoch += 1;
          data = res.state;
        }
        render();
        toast('已开始执行一次失效检测与自动重登', 'ok');
        setTimeout(pollOnce, 200);
      } catch (e) {
        toast(e.message || '启动定时检测失败', 'bad');
      } finally {
        btn.textContent = oldText;
        btn.disabled = Boolean(
          data && ((data.job && data.job.running) || (data.job && data.job.starting) || (data.autoCheck && data.autoCheck.running)),
        );
      }
    });
  }

  bind();
  poll();
})();
