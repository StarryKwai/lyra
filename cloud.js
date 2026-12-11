/* Lyra × 腾讯云 CloudBase 云端模块
   账号登录 + 云端备份/恢复 + 数据同步
   独立模块，不影响本地优先的核心逻辑 */
(function () {
  'use strict';

  /* ===== CloudBase 环境配置 ===== */
  const TCB_ENV = 'lyra-d8g53tczu7c1b20d1';
  const TCB_REGION = 'ap-guangzhou';

  const $ = (s) => document.querySelector(s);

  function friendlyError(e) {
    /* CloudBase 新版错误是 { data, error } 或 { message, code } 结构，递归提取 */
    let msg = '';
    if (e && typeof e === 'object') {
      msg = e.error?.message || e.error?.msg || e.message || e.msg || e.code || JSON.stringify(e);
    } else {
      msg = String(e);
    }
    if (msg === '[object Object]') msg = JSON.stringify(e);
    if (!msg || msg === '{}') msg = '未知错误';
    if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('fetch') || msg.includes('timeout'))
      return '网络连接失败，请检查网络后重试。';
    if (msg.includes('邮箱登录') || msg.includes('EMAIL_LOGIN') || msg.includes('not enabled') || msg.includes('未开通') || msg.includes('未开启'))
      return '邮箱登录方式未开启，请在控制台开启「邮箱登录」。';
    if (msg.includes('INVALID_CREDENTIALS') || msg.includes('密码') || msg.includes('password') || msg.includes('invalid'))
      return '邮箱或密码错误';
    if (msg.includes('邮箱') && msg.includes('未')) return '邮箱未验证，请查收邮件';
    if (msg.includes('已存在') || msg.includes('EXISTS') || msg.includes('registered')) return '该邮箱已注册，请直接登录';
    if (msg.includes('验证码') || msg.includes('code') || msg.includes('CODE')) return '验证码错误或已过期';
    if (msg.includes('域名') || msg.includes('domain') || msg.includes('白名单') || msg.includes('origin')) return '当前域名未加入安全域名白名单';
    if (msg.includes('access') || msg.includes('key') || msg.includes('密钥')) return '缺少 accessKey（Publishable Key）';
    return msg;
  }

  /* 密码强度：至少 8 位 + 字母和数字（CloudBase 要求） */
  function checkPassword(pw) {
    if (pw.length < 8) return '密码至少 8 位';
    if (pw.length > 32) return '密码最多 32 位';
    if (!/[a-zA-Z]/.test(pw)) return '密码需包含字母';
    if (!/[0-9]/.test(pw)) return '密码需包含数字';
    return null;
  }

  let app = null;
  let auth = null;
  let currentUser = null;

  /* ---- 初始化 CloudBase SDK（官方 CDN） ---- */
  function loadSDK() {
    return new Promise((resolve, reject) => {
      if (window.cloudbase) return resolve(window.cloudbase);
      const srcs = [
        'https://static.cloudbase.net/cloudbase-js-sdk/latest/cloudbase.full.js',
        'https://static.cloudbase.net/cloudbase-js-sdk/2.32.0/cloudbase.full.js',
      ];
      let i = 0;
      function tryLoad() {
        if (i >= srcs.length) return reject(new Error('SDK 加载失败，请检查网络'));
        const s = document.createElement('script');
        s.src = srcs[i++];
        s.onload = () => window.cloudbase ? resolve(window.cloudbase) : tryLoad();
        s.onerror = tryLoad;
        document.head.appendChild(s);
      }
      tryLoad();
    });
  }

  async function init() {
    try {
      const cloudbase = await loadSDK();
      app = cloudbase.init({
        env: TCB_ENV,
        region: TCB_REGION,
      });
      auth = app.auth();
      /* 恢复已有会话 */
      const loginState = await auth.getLoginState().catch(() => null);
      currentUser = loginState?.user || null;
      renderAuthUI();
      initAutoBackup();
    } catch (e) {
      console.warn('CloudBase 初始化失败:', e);
    }
  }

  /* ---- 自动云备份：类 Word 365 静默自动保存 ---- */
  let autoBackupTimer = null;
  let autoBackupRunning = false;
  let lastSyncAt = 0;

  function initAutoBackup() {
    /* 页面加载时恢复上次同步时间 */
    const saved = Number(localStorage.getItem('lyra/last-sync') || 0);
    if (saved) lastSyncAt = saved;

    window.addEventListener('lyra:saved', () => {
      /* 未登录不备份 */
      if (!currentUser) return;
      /* 用户在设置里关掉了自动备份就不做 */
      if (localStorage.getItem('lyra/auto-backup') === 'off') return;
      clearTimeout(autoBackupTimer);
      /* 停手 1.5 秒后自动备份（像 Word 那样几乎无感） */
      autoBackupTimer = setTimeout(runAutoBackup, 1500);
    });

    /* 网络恢复时补一次同步 */
    window.addEventListener('online', () => {
      if (currentUser && localStorage.getItem('lyra/auto-backup') !== 'off') {
        clearTimeout(autoBackupTimer);
        autoBackupTimer = setTimeout(runAutoBackup, 800);
      }
    });
  }

  async function runAutoBackup() {
    if (autoBackupRunning || !currentUser) return;
    autoBackupRunning = true;
    setSyncState('syncing');
    try {
      await backupToCloud();
      lastSyncAt = Date.now();
      localStorage.setItem('lyra/last-sync', String(lastSyncAt));
      setSyncState('synced');
      /* 双向保持一致：云端备份成功后，顺带排一次 GitHub 推送 */
      scheduleGithubPush();
    } catch (e) {
      console.warn('自动云备份失败:', e);
      setSyncState('error', e);
    } finally {
      autoBackupRunning = false;
    }
  }

  /* ---- 云端与 GitHub 双向保持一致 ----
     云端备份快（1.5 秒），GitHub 慢（4 次 API），所以两者分开防抖：
     GitHub 侧等 30 秒，避免每敲几个字就产生一个 commit。
     任一方失败都不影响另一方。 */
  let githubPushTimer = null;
  let githubPushRunning = false;

  function scheduleGithubPush() {
    if (localStorage.getItem('lyra/auto-push-github') === 'off') return;
    let cfg = {};
    try { cfg = JSON.parse(localStorage.getItem('lyra/github') || '{}'); } catch (e) { cfg = {}; }
    if (!cfg.repo || !cfg.token) return;   /* 没绑仓库或没令牌，跳过 */
    clearTimeout(githubPushTimer);
    githubPushTimer = setTimeout(runGithubPush, 30000);
  }

  async function runGithubPush() {
    if (githubPushRunning) return;
    githubPushRunning = true;
    /* 自动推送遇到冲突时静默跳过，不弹框打扰 */
    window.__lyraAutoPush = true;
    try {
      /* 写作台有 app.js 的 gitPush：直接复用它（含冲突检测、推送前快照）
         注意：gitPush(parentSha) 第一个参数是父提交 SHA，这里不传 */
      if (typeof window.__lyraGitPush === 'function') {
        await window.__lyraGitPush();
        console.log('[Lyra] GitHub 自动推送完成');
      } else if (window.LyraGitSync && typeof window.LyraGitSync.push === 'function') {
        /* 非写作台页面用 git-sync 的轻量实现 */
        await window.LyraGitSync.push();
        console.log('[Lyra] GitHub 自动推送完成（轻量）');
      }
    } catch (e) {
      console.warn('[Lyra] GitHub 自动推送失败（不影响云端备份）:', e && e.message);
    } finally {
      githubPushRunning = false;
      window.__lyraAutoPush = false;
    }
  }

  /* 同步状态展示：复用顶栏保存状态药丸 */
  function setSyncState(kind, err) {
    const el = $('#saveState');
    if (!el) return;
    if (kind === 'syncing') {
      el.textContent = '正在同步…';
      el.classList.add('busy');
      el.dataset.kind = 'busy';
      return;
    }
    el.classList.remove('busy');
    if (kind === 'synced') {
      el.dataset.kind = 'saved';
      el.textContent = '已同步 · ' + new Date(lastSyncAt).toTimeString().slice(0, 5);
    }
    if (kind === 'error') {
      el.dataset.kind = 'fail';
      el.textContent = '未同步 · 网络恢复后重试';
      el.title = friendlyError(err);
    }
  }

  /* ---- 验证码发送频率限制（防脚本刷邮件、保护 SMTP 配额） ---- */
  const RATE = {
    COOLDOWN: 60 * 1000,        // 同一邮箱 60 秒内只能发一次
    DAILY_MAX: 10,              // 同一邮箱 24 小时内最多 10 次
    GLOBAL_DAILY: 30,           // 本设备 24 小时内总共最多 30 次
  };

  function readSendLog() {
    try {
      const raw = JSON.parse(localStorage.getItem('lyra/code-send') || '[]');
      /* 只保留 24 小时内的记录 */
      const since = Date.now() - 24 * 3600 * 1000;
      return Array.isArray(raw) ? raw.filter((r) => r.t > since) : [];
    } catch (e) { return []; }
  }

  function saveSendLog(log) {
    try { localStorage.setItem('lyra/code-send', JSON.stringify(log)); } catch (e) {}
  }

  /* 返回 null 表示可以发；否则返回拒绝原因 */
  function checkSendRate(email) {
    const log = readSendLog();
    const key = String(email || '').toLowerCase();
    const mine = log.filter((r) => r.e === key);
    const last = mine.length ? Math.max(...mine.map((r) => r.t)) : 0;
    const wait = last + RATE.COOLDOWN - Date.now();
    if (wait > 0) {
      return `请等 ${Math.ceil(wait / 1000)} 秒后再获取验证码`;
    }
    if (mine.length >= RATE.DAILY_MAX) {
      return '这个邮箱今天获取验证码的次数已达上限，请明天再试';
    }
    if (log.length >= RATE.GLOBAL_DAILY) {
      return '本设备今天获取验证码的次数已达上限，请明天再试';
    }
    return null;
  }

  function recordSend(email) {
    const log = readSendLog();
    log.push({ e: String(email || '').toLowerCase(), t: Date.now() });
    saveSendLog(log);
  }


  async function signIn(email, password) {
    const res = await auth.signInWithPassword({ email, password });
    if (res?.error) throw res.error;
    currentUser = res?.user || res?.data?.user || (await auth.getCurrentUser().catch(() => null)) || null;
    renderAuthUI();
    return currentUser;
  }

  /* 注册第一步：发验证码，返回 { data: { verifyOtp } } */
  async function signUp(email, password) {
    const res = await auth.signUp({ email, password });
    if (res?.error) throw res.error;
    /* 保存 verifyOtp 供后续验证 */
    return res;
  }

  /* 注册第二步：用验证码完成注册并自动登录 */
  async function signUpConfirm(signUpRes, code) {
    const verifyOtp = signUpRes?.data?.verifyOtp;
    if (!verifyOtp) throw new Error('注册流程异常，请重新注册');
    const res = await verifyOtp({ token: code });
    if (res?.error) throw res.error;
    currentUser = res?.user || res?.data?.user || (await auth.getCurrentUser().catch(() => null)) || null;
    renderAuthUI();
    return currentUser;
  }

  async function signOut() {
    await auth.signOut().catch(() => {});
    currentUser = null;
    renderAuthUI();
  }

  /* 设置昵称 */
  async function updateNickname(nickname) {
    const res = await auth.updateUser({ nickname });
    if (res?.error) throw res.error;
    /* 刷新用户信息 */
    currentUser = (await auth.getCurrentUser().catch(() => null)) || currentUser;
    renderAuthUI();
    return currentUser;
  }

  /* ---- 邮箱验证码登录（免密） ---- */
  async function sendEmailCode(email) {
    const verification = await auth.getVerification({ email });
    return verification;
  }

  async function signInWithEmailCode(email, verification, code) {
    const res = await auth.signInWithEmail({
      verificationInfo: verification,
      verificationCode: code,
      email,
    });
    if (res?.error) throw res.error;
    currentUser = res?.user || res?.data?.user || null;
    renderAuthUI();
    return currentUser;
  }

  /* ---- 云端备份：本机 IndexedDB → CloudBase 文档数据库 ---- */
  function readLocalDB() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open('lyra', 2);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }

  async function getAll(db, store) {
    return new Promise((res, rej) => {
      if (!db.objectStoreNames.contains(store)) return res([]);
      const tx = db.transaction(store);
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => res(req.result || []);
      req.onerror = () => rej(req.error);
    });
  }

  async function backupToCloud() {
    if (!currentUser) throw new Error('请先登录');
    const db = await readLocalDB();
    const uid = currentUser.uid || currentUser.id;
    try {
      const works = (await getAll(db, 'works')).filter((w) => !w.deletedAt);
      const blocks = await getAll(db, 'blocks');
      const groups = await getAll(db, 'groups');
      db.close();

      const rdb = app.rdb();
      const table = 'lyra_backup';

      /* 整库快照 */
      const snapshot = {
        groups: groups.map((g) => ({ id: g.id, name: g.name, order: g.order, createdAt: g.createdAt })),
        works: works.map((w) => ({ id: w.id, slug: w.slug, title: w.title, author: w.author, groupId: w.groupId, sample: w.sample, createdAt: w.createdAt, updatedAt: w.updatedAt })),
        blocks: blocks.map((b) => ({ id: b.id, workId: b.workId, type: b.type, md: b.md, order: b.order, tags: b.tags, status: b.status, createdAt: b.createdAt, updatedAt: b.updatedAt })),
      };

      /* upsert：uid 由数据库从 JWT 自动填充，冲突时更新 */
      const { error } = await rdb
        .from(table)
        .upsert({ uid, data: snapshot, updated_at: new Date().toISOString() }, { onConflict: 'uid' });
      if (error) throw new Error(error.message || '备份写入失败');

      return { works: works.length, blocks: blocks.length, groups: groups.length };
    } catch (e) {
      db.close();
      throw e;
    }
  }

  /* ---- 云端恢复：CloudBase → 本机 IndexedDB ---- */
  async function restoreFromCloud() {
    if (!currentUser) throw new Error('请先登录');
    const uid = currentUser.uid || currentUser.id;
    const rdb = app.rdb();
    const { data, error } = await rdb.from('lyra_backup').select('data,updated_at').eq('uid', uid).limit(1);
    if (error) throw new Error(error.message || '恢复读取失败');
    const row = data && data[0];
    if (!row || !row.data) throw new Error('云端没有备份数据');
    const snapshot = row.data;

    const db = await readLocalDB();
    try {
      /* 写入 groups */
      if (db.objectStoreNames.contains('groups')) {
        const gtx = db.transaction('groups', 'readwrite');
        const gs = gtx.objectStore('groups');
        (snapshot.groups || []).forEach((g) => gs.put({ id: g.id, name: g.name, order: g.order, createdAt: g.createdAt }));
        await new Promise((res, rej) => { gtx.oncomplete = res; gtx.onerror = () => rej(gtx.error); });
      }

      /* 写入 works */
      const wtx = db.transaction('works', 'readwrite');
      const ws = wtx.objectStore('works');
      (snapshot.works || []).forEach((w) => ws.put({ id: w.id, slug: w.slug, title: w.title, author: w.author, groupId: w.groupId, sample: w.sample, createdAt: w.createdAt, updatedAt: w.updatedAt }));
      await new Promise((res, rej) => { wtx.oncomplete = res; wtx.onerror = () => rej(wtx.error); });

      /* 写入 blocks */
      const btx = db.transaction('blocks', 'readwrite');
      const bs = btx.objectStore('blocks');
      (snapshot.blocks || []).forEach((b) => bs.put({ id: b.id, workId: b.workId, type: b.type, md: b.md, order: b.order, tags: b.tags, status: b.status, createdAt: b.createdAt, updatedAt: b.updatedAt }));
      await new Promise((res, rej) => { btx.oncomplete = res; btx.onerror = () => rej(btx.error); });

      db.close();
      return { works: (snapshot.works || []).length, blocks: (snapshot.blocks || []).length, groups: (snapshot.groups || []).length };
    } catch (e) {
      db.close();
      throw e;
    }
  }

  /* ---- UI 渲染 ---- */
  function renderAuthUI() {
    const el = $('#cloudAuth');
    if (!el) return;
    if (currentUser) {
      const email = currentUser.email || '已登录';
      const nickname = currentUser.nickname || currentUser.name || '';
      const autoOn = localStorage.getItem('lyra/auto-backup') !== 'off';
      const autoPushOn = localStorage.getItem('lyra/auto-push-github') !== 'off';
      el.innerHTML = `
        <div class="cloud-user">
          <span class="cloud-avatar">${(nickname || email || '✓').charAt(0).toUpperCase()}</span>
          <div class="cloud-user-info">
            <span class="cloud-nickname">${nickname || '未设置昵称'}</span>
            <span class="cloud-email">${email}</span>
          </div>
        </div>
        <label class="cloud-auto">
          <input type="checkbox" class="cloud-auto-check" ${autoOn ? 'checked' : ''}>
          <span>自动云备份（写完自动同步）</span>
        </label>
        <label class="cloud-auto">
          <input type="checkbox" class="cloud-auto-push" ${autoPushOn ? 'checked' : ''}>
          <span>同步时也推送 GitHub（两边保持一致）</span>
        </label>
        <div class="cloud-sync-info">${lastSyncAt ? '上次同步：' + new Date(lastSyncAt).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}) : '尚未同步过'}</div>
        <div class="cloud-btns cloud-actions">
          <button class="sbtn" data-action="backup">立即备份</button>
          <button class="sbtn" data-action="restore">从云端恢复</button>
          <button class="sbtn ghostly" data-action="nickname">设置昵称</button>
          <button class="sbtn ghostly" data-action="signout">退出登录</button>
        </div>
        <div class="cloud-status"></div>`;
      /* 自动备份开关 */
      el.querySelector('.cloud-auto-check').addEventListener('change', (e) => {
        if (e.target.checked) {
          localStorage.removeItem('lyra/auto-backup');
        } else {
          localStorage.setItem('lyra/auto-backup', 'off');
        }
      });
      /* GitHub 同步开关 */
      const pushChk = el.querySelector('.cloud-auto-push');
      if (pushChk) {
        /* 没绑仓库时禁用并说明 */
        let ghCfg = {};
        try { ghCfg = JSON.parse(localStorage.getItem('lyra/github') || '{}'); } catch (err) {}
        if (!ghCfg.repo) {
          pushChk.disabled = true;
          pushChk.checked = false;
          const lbl = pushChk.parentElement.querySelector('span');
          if (lbl) lbl.textContent = '推送 GitHub（先在左边绑定仓库）';
        }
        pushChk.addEventListener('change', (e) => {
          if (e.target.checked) localStorage.removeItem('lyra/auto-push-github');
          else localStorage.setItem('lyra/auto-push-github', 'off');
        });
      }
      el.querySelector('[data-action="backup"]').addEventListener('click', async () => {
        const s = el.querySelector('.cloud-status');
        s.textContent = '正在备份…';
        try {
          const r = await backupToCloud();
          lastSyncAt = Date.now();
          localStorage.setItem('lyra/last-sync', String(lastSyncAt));
          s.textContent = `✅ 备份完成：${r.works} 篇 / ${r.blocks} 块 / ${r.groups} 项目`;
        } catch (e) { s.textContent = '❌ 备份失败：' + friendlyError(e); }
      });
      el.querySelector('[data-action="restore"]').addEventListener('click', async () => {
        const s = el.querySelector('.cloud-status');
        s.textContent = '正在恢复…';
        try {
          const r = await restoreFromCloud();
          s.textContent = `✅ 恢复完成：${r.works} 篇 / ${r.blocks} 块。刷新页面查看。`;
        } catch (e) { s.textContent = '❌ 恢复失败：' + friendlyError(e); }
      });
      el.querySelector('[data-action="nickname"]').addEventListener('click', () => {
        showNicknameEditor(el);
      });
      el.querySelector('[data-action="signout"]').addEventListener('click', signOut);

      /* 首次登录且未设置昵称 → 自动弹设置 */
      if (!nickname && !localStorage.getItem('lyra/nick-skipped')) {
        setTimeout(() => showNicknameEditor(el), 300);
      }
    } else {
      el.innerHTML = `
        <div class="cloud-auth-form">
          <div class="cloud-tabs">
            <button class="cloud-tab active" data-tab="password">密码登录</button>
            <button class="cloud-tab" data-tab="code">验证码登录</button>
          </div>

          <input type="email" placeholder="邮箱" spellcheck="false" autocomplete="email" class="cloud-email-input">

          <!-- 密码登录区 -->
          <div class="cloud-panel" data-panel="password">
            <input type="password" placeholder="密码（至少 8 位，含字母和数字）" autocomplete="current-password" class="cloud-pass-input">
            <div class="cloud-btns">
              <button class="sbtn primary" data-action="signin">登录</button>
              <button class="sbtn ghostly" data-action="signup">注册</button>
            </div>
          </div>

          <!-- 验证码登录区 -->
          <div class="cloud-panel" data-panel="code" hidden>
            <div class="cloud-code-row">
              <input type="text" placeholder="6 位验证码" maxlength="6" inputmode="numeric" class="cloud-code-input">
              <button class="sbtn" data-action="send-code">获取验证码</button>
            </div>
            <button class="sbtn primary" data-action="code-confirm" hidden>登录</button>
          </div>

          <div class="cloud-status"></div>
        </div>`;

      const status = () => el.querySelector('.cloud-status');
      let verificationInfo = null;
      let signUpRes = null;

      /* ---- 验证码按钮倒计时（注册与验证码登录共用） ---- */
      const sendBtn = el.querySelector('[data-action="send-code"]');
      let countdownTimer = null;

      function startCountdown(seconds) {
        clearInterval(countdownTimer);
        let left = seconds;
        sendBtn.disabled = true;
        sendBtn.textContent = `${left}s 后可重发`;
        countdownTimer = setInterval(() => {
          left -= 1;
          if (left <= 0) {
            clearInterval(countdownTimer);
            sendBtn.disabled = false;
            sendBtn.textContent = '获取验证码';
          } else {
            sendBtn.textContent = `${left}s 后可重发`;
          }
        }, 1000);
      }

      /* 标签切换 */
      el.querySelectorAll('.cloud-tab').forEach((tab) => {
        tab.addEventListener('click', () => {
          el.querySelectorAll('.cloud-tab').forEach((t) => t.classList.remove('active'));
          tab.classList.add('active');
          const mode = tab.dataset.tab;
          el.querySelector('[data-panel="password"]').hidden = mode !== 'password';
          el.querySelector('[data-panel="code"]').hidden = mode !== 'code';
          status().textContent = '';
        });
      });

      el.querySelector('[data-action="signin"]').addEventListener('click', async () => {
        const s = status();
        const email = el.querySelector('.cloud-email-input').value.trim();
        const pw = el.querySelector('.cloud-pass-input').value;
        if (!email || !pw) { s.textContent = '请填写邮箱和密码'; return; }
        s.textContent = '登录中…';
        try {
          await signIn(email, pw);
          renderAuthUI();
        } catch (e) { s.textContent = friendlyError(e); }
      });

      el.querySelector('[data-action="signup"]').addEventListener('click', async () => {
        const s = status();
        const email = el.querySelector('.cloud-email-input').value.trim();
        const pw = el.querySelector('.cloud-pass-input').value;
        if (!email) { s.textContent = '请填写邮箱'; return; }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { s.textContent = '邮箱格式不对，请检查'; return; }
        const pwErr = checkPassword(pw);
        if (pwErr) { s.textContent = pwErr; return; }
        /* 同样受频率限制 */
        const denied = checkSendRate(email);
        if (denied) { s.textContent = denied; return; }
        s.textContent = '正在发送验证码…';
        try {
          signUpRes = await signUp(email, pw);
          recordSend(email);
          s.textContent = '验证码已发送到邮箱，请查收后输入。';
          /* 切到验证码面板 */
          el.querySelector('[data-panel="code"]').hidden = false;
          el.querySelector('.cloud-tab[data-tab="code"]').classList.add('active');
          el.querySelector('.cloud-tab[data-tab="password"]').classList.remove('active');
          el.querySelector('[data-panel="password"]').hidden = true;
          /* 显示登录按钮，切换为注册模式 */
          el.querySelector('[data-action="code-confirm"]').hidden = false;
          el.querySelector('[data-action="code-confirm"]').dataset.mode = 'signup';
          const codeInput = el.querySelector('.cloud-code-input');
          if (codeInput) codeInput.focus();
          startCountdown(60);
        } catch (e) { s.textContent = friendlyError(e); }
      });

      /* 邮箱验证码登录：发验证码（带限流 + 60 秒倒计时） */
      sendBtn.addEventListener('click', async () => {
        const s = status();
        const email = el.querySelector('.cloud-email-input').value.trim();
        if (!email) { s.textContent = '请先填写邮箱'; return; }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { s.textContent = '邮箱格式不对，请检查'; return; }

        /* 本地限流：同邮箱 60 秒冷却、每日上限 */
        const denied = checkSendRate(email);
        if (denied) { s.textContent = denied; return; }

        s.textContent = '正在发送验证码…';
        sendBtn.disabled = true;
        try {
          verificationInfo = await sendEmailCode(email);
          signUpRes = null;
          recordSend(email);
          s.textContent = '验证码已发送，请查收邮件（含垃圾箱）。';
          el.querySelector('[data-action="code-confirm"]').hidden = false;
          el.querySelector('[data-action="code-confirm"]').dataset.mode = 'signin';
          /* 自动聚焦到验证码输入框 */
          const codeInput = el.querySelector('.cloud-code-input');
          if (codeInput) codeInput.focus();
          startCountdown(60);
        } catch (e) {
          sendBtn.disabled = false;
          s.textContent = friendlyError(e);
        }
      });

      /* 验证码输入框：只收数字 + 粘贴自动提取 + 满 6 位自动提交 */
      const codeInputEl = el.querySelector('.cloud-code-input');
      if (codeInputEl) {
        codeInputEl.addEventListener('input', () => {
          codeInputEl.value = codeInputEl.value.replace(/\D/g, '').slice(0, 6);
        });
        codeInputEl.addEventListener('paste', (e) => {
          const text = (e.clipboardData || window.clipboardData).getData('text') || '';
          const digits = text.replace(/\D/g, '').slice(0, 6);
          if (digits) {
            e.preventDefault();
            codeInputEl.value = digits;
          }
        });
        codeInputEl.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            el.querySelector('[data-action="code-confirm"]').click();
          }
        });
      }

      /* 验证码确认：根据 mode 走注册或登录 */
      el.querySelector('[data-action="code-confirm"]').addEventListener('click', async () => {
        const s = status();
        const email = el.querySelector('.cloud-email-input').value.trim();
        const code = el.querySelector('.cloud-code-input').value.trim();
        if (!code || code.length !== 6) { s.textContent = '请输入 6 位验证码'; return; }
        const mode = el.querySelector('[data-action="code-confirm"]').dataset.mode;
        s.textContent = '验证中…';
        try {
          if (mode === 'signup' && signUpRes) {
            await signUpConfirm(signUpRes, code);
          } else if (verificationInfo) {
            await signInWithEmailCode(email, verificationInfo, code);
          } else {
            s.textContent = '请先获取验证码';
            return;
          }
          renderAuthUI();
        } catch (e) {
          s.textContent = friendlyError(e);
          /* 验证码错误时清空输入框，方便重输 */
          const ci = el.querySelector('.cloud-code-input');
          if (ci) { ci.value = ''; ci.focus(); }
        }
      });
    }
  }

  /* ---- 昵称编辑弹层 ---- */
  function showNicknameEditor(el) {
    const nickname = currentUser.nickname || currentUser.name || '';
    const email = currentUser.email || '';
    /* 覆盖显示一个临时编辑器 */
    const origHTML = el.innerHTML;
    el.innerHTML = `
      <div class="cloud-user">
        <span class="cloud-avatar">${(nickname || email || '✓').charAt(0).toUpperCase()}</span>
        <span class="cloud-email">${email}</span>
      </div>
      <div class="cloud-auth-form">
        <input type="text" placeholder="输入昵称（如：季星笺）" maxlength="24" class="cloud-nick-input" value="${nickname}">
        <div class="cloud-btns">
          <button class="sbtn primary" data-action="nick-save">保存</button>
          <button class="sbtn ghostly" data-action="nick-cancel">取消</button>
        </div>
        <div class="cloud-status"></div>
      </div>`;
    el.querySelector('.cloud-nick-input').focus();
    el.querySelector('[data-action="nick-save"]').addEventListener('click', async () => {
      const s = el.querySelector('.cloud-status');
      const val = el.querySelector('.cloud-nick-input').value.trim();
      if (!val) { s.textContent = '昵称不能为空'; return; }
      s.textContent = '保存中…';
      try {
        await updateNickname(val);
      } catch (e) { s.textContent = friendlyError(e); }
    });
    el.querySelector('[data-action="nick-cancel"]').addEventListener('click', () => {
      localStorage.setItem('lyra/nick-skipped', '1');
      renderAuthUI();
    });
  }

  /* ---- 通用：关闭同步弹窗（事件委托，确保任何情况下都能关） ---- */
  function bindSyncClose() {
    document.addEventListener('click', (e) => {
      const syncModal = $('#syncModal');
      if (!syncModal || syncModal.hidden) return;
      /* 只有点 × 才关闭；点遮罩空白处不关 */
      const closeBtn = e.target.closest('[data-sync-close]');
      if (closeBtn) {
        e.preventDefault();
        syncModal.hidden = true;
      }
    });
    /* 阻止弹窗容器的点击冒泡到遮罩（避免误触） */
  }

  /* ---- 标签页切换 + 仓库信息回显 ---- */
  function initSyncTabs() {
    document.querySelectorAll('[data-sync-tab]').forEach((tab) => {
      tab.addEventListener('click', () => {
        const target = tab.dataset.syncTab;
        document.querySelectorAll('[data-sync-tab]').forEach((t) => t.classList.toggle('active', t === tab));
        document.querySelectorAll('[data-sync-panel]').forEach((p) => {
          p.hidden = p.dataset.syncPanel !== target;
        });
      });
    });
  }

  function refreshGithubBound() {
    const bound = $('#githubBound');
    if (!bound) return;
    try {
      const cfg = JSON.parse(localStorage.getItem('lyra/github') || '{}');
      if (cfg.repo) {
        bound.hidden = false;
        const name = $('#githubRepoName');
        const path = $('#githubRepoPath');
        if (name) name.textContent = cfg.repo;
        if (path) path.textContent = (cfg.branch || '默认分支') + (cfg.path ? ' / ' + cfg.path : '');
        const unbind = $('#btnUnbind');
        if (unbind) unbind.hidden = false;
      } else {
        bound.hidden = true;
        const unbind = $('#btnUnbind');
        if (unbind) unbind.hidden = true;
      }
    } catch (e) {}
  }

  /* ---- 顶栏「同步」按钮 → 打开同步弹窗 ---- */
  function initLoginModal() {
    try {
      const btnOpen = $('#btnOpenLogin');
      const syncModal = $('#syncModal');
      if (btnOpen) {
        btnOpen.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          /* 写作台有 app.js 的 openSync：直接复用，保证表单回填、解绑按钮显隐正确 */
          if (typeof window.__lyraOpenSync === 'function') {
            window.__lyraOpenSync();
          } else if (syncModal) {
            syncModal.hidden = false;
            /* 其他页面用 git-sync.js 的回填 */
            if (typeof window.__lyraFillGithubForm === 'function') window.__lyraFillGithubForm();
          }
          refreshGithubBound();
          renderAuthUI();
        });
      }
    } catch (e) {
      console.warn('initLoginModal 失败:', e);
    }
  }

  /* ---- 导出 ---- */
  window.LyraCloud = {
    init, signIn, signUp, signOut, backupToCloud, restoreFromCloud,
    get user() { return currentUser; },
  };

  /* 自动初始化 */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bindSyncClose();
      initSyncTabs();
      initLoginModal();
      init().catch((e) => console.warn('CloudBase SDK 加载失败:', e));
    });
  } else {
    bindSyncClose();
    initSyncTabs();
    initLoginModal();
    init().catch((e) => console.warn('CloudBase SDK 加载失败:', e));
  }
})();
