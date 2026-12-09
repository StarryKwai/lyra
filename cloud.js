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
    } catch (e) {
      console.warn('CloudBase 初始化失败:', e);
    }
  }

  /* ---- 登录 / 注册 / 登出（CloudBase 鉴权 v2 API） ---- */
  async function signIn(email, password) {
    const res = await auth.signInWithPassword({ email, password });
    if (res?.error) throw res.error;
    currentUser = res?.user || res?.data?.user || (await auth.getCurrentUser().catch(() => null)) || null;
    renderAuthUI();
    return currentUser;
  }

  async function signUp(email, password) {
    /* 新版 signUp：邮箱注册，返回 { data, error } */
    const res = await auth.signUp({ email, password });
    if (res?.error) throw res.error;
    return res;
  }

  async function signOut() {
    await auth.signOut().catch(() => {});
    currentUser = null;
    renderAuthUI();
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

      const coll = app.database().collection('lyra_backup');

      /* 用单条文档存整库快照，简单可靠 */
      const snapshot = {
        uid,
        groups: groups.map((g) => ({ id: g.id, name: g.name, order: g.order, createdAt: g.createdAt })),
        works: works.map((w) => ({ id: w.id, slug: w.slug, title: w.title, author: w.author, groupId: w.groupId, sample: w.sample, createdAt: w.createdAt, updatedAt: w.updatedAt })),
        blocks: blocks.map((b) => ({ id: b.id, workId: b.workId, type: b.type, md: b.md, order: b.order, tags: b.tags, status: b.status, createdAt: b.createdAt, updatedAt: b.updatedAt })),
        updatedAt: Date.now(),
      };

      await coll.where({ uid }).remove().catch(() => {});
      await coll.add(snapshot);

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
    const coll = app.database().collection('lyra_backup');
    const res = await coll.where({ uid }).get();
    const snapshot = res.data && res.data[0];
    if (!snapshot) throw new Error('云端没有备份数据');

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
      const email = currentUser.email || currentUser.name || '已登录';
      el.innerHTML = `
        <div class="cloud-user">
          <span class="cloud-avatar">✓</span>
          <span class="cloud-email">${email}</span>
        </div>
        <div class="cloud-btns">
          <button class="sbtn" data-action="backup">上云备份</button>
          <button class="sbtn" data-action="restore">从云端恢复</button>
          <button class="sbtn ghostly" data-action="signout">退出登录</button>
        </div>
        <div class="cloud-status"></div>`;
      el.querySelector('[data-action="backup"]').addEventListener('click', async () => {
        const s = el.querySelector('.cloud-status');
        s.textContent = '正在备份…';
        try {
          const r = await backupToCloud();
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
      el.querySelector('[data-action="signout"]').addEventListener('click', signOut);
    } else {
      el.innerHTML = `
        <div class="cloud-auth-form">
          <input type="email" placeholder="邮箱" spellcheck="false" class="cloud-email-input">
          <input type="password" placeholder="密码（至少 8 位，含字母和数字）" class="cloud-pass-input">
          <div class="cloud-btns">
            <button class="sbtn" data-action="signin">登录</button>
            <button class="sbtn ghostly" data-action="signup">注册</button>
          </div>
          <div class="cloud-code-row" hidden>
            <input type="text" placeholder="输入 6 位验证码" maxlength="6" class="cloud-code-input">
            <button class="sbtn" data-action="code-confirm">验证并登录</button>
          </div>
          <div class="cloud-btns">
            <button class="sbtn ghostly" data-action="send-code">邮箱验证码登录</button>
          </div>
          <div class="cloud-status"></div>
        </div>`;

      const status = () => el.querySelector('.cloud-status');

      el.querySelector('[data-action="signin"]').addEventListener('click', async () => {
        const s = status();
        const email = el.querySelector('.cloud-email-input').value.trim();
        const pw = el.querySelector('.cloud-pass-input').value;
        if (!email || !pw) { s.textContent = '❌ 请填写邮箱和密码'; return; }
        s.textContent = '登录中…';
        try {
          await signIn(email, pw);
          renderAuthUI();
        } catch (e) { s.textContent = '❌ ' + friendlyError(e); }
      });

      el.querySelector('[data-action="signup"]').addEventListener('click', async () => {
        const s = status();
        const email = el.querySelector('.cloud-email-input').value.trim();
        const pw = el.querySelector('.cloud-pass-input').value;
        if (!email) { s.textContent = '❌ 请填写邮箱'; return; }
        const pwErr = checkPassword(pw);
        if (pwErr) { s.textContent = '❌ ' + pwErr; return; }
        s.textContent = '注册中…';
        try {
          await signUp(email, pw);
          s.textContent = '✅ 注册成功！请查收验证邮件并点击激活链接后登录。';
        } catch (e) { s.textContent = '❌ ' + friendlyError(e); }
      });

      /* 邮箱验证码登录 */
      let verificationInfo = null;
      el.querySelector('[data-action="send-code"]').addEventListener('click', async () => {
        const s = status();
        const email = el.querySelector('.cloud-email-input').value.trim();
        if (!email) { s.textContent = '❌ 请先填写邮箱'; return; }
        s.textContent = '正在发送验证码…';
        try {
          verificationInfo = await sendEmailCode(email);
          s.textContent = '✅ 验证码已发送，请查收邮件。';
          el.querySelector('.cloud-code-row').hidden = false;
        } catch (e) { s.textContent = '❌ ' + friendlyError(e); }
      });

      el.querySelector('[data-action="code-confirm"]').addEventListener('click', async () => {
        const s = status();
        const email = el.querySelector('.cloud-email-input').value.trim();
        const code = el.querySelector('.cloud-code-input').value.trim();
        if (!verificationInfo) { s.textContent = '❌ 请先获取验证码'; return; }
        if (!code) { s.textContent = '❌ 请输入验证码'; return; }
        s.textContent = '验证中…';
        try {
          await signInWithEmailCode(email, verificationInfo, code);
          renderAuthUI();
        } catch (e) { s.textContent = '❌ ' + friendlyError(e); }
      });
    }
  }

  /* ---- 通用：关闭同步弹窗 ---- */
  function bindSyncClose() {
    const syncModal = $('#syncModal');
    document.querySelectorAll('[data-sync-close]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (syncModal) syncModal.hidden = true;
      });
    });
    if (syncModal) {
      syncModal.addEventListener('click', (e) => {
        if (e.target === syncModal) syncModal.hidden = true;
      });
    }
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
          if (syncModal) {
            syncModal.hidden = false;
            try {
              const cfg = JSON.parse(localStorage.getItem('lyra/github') || '{}');
              const unbind = $('#btnUnbind');
              if (unbind) unbind.hidden = !cfg.repo;
            } catch {}
          }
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
      initLoginModal();
      init().catch((e) => console.warn('CloudBase SDK 加载失败:', e));
    });
  } else {
    bindSyncClose();
    initLoginModal();
    init().catch((e) => console.warn('CloudBase SDK 加载失败:', e));
  }
})();
