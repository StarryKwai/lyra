/* Lyra × Supabase 云端模块
   账号登录 + 云端备份/恢复 + 数据同步
   独立模块，不影响本地优先的核心逻辑 */
(function () {
  'use strict';

  const SUPA_URL = 'https://zpscoocjlevmzjpmhgs.supabase.co';
  const SUPA_KEY = 'sb_publishable_AIdMI8RkjntZ-JODpFve6w_7tQyK-ms';
  const $ = (s) => document.querySelector(s);

  function friendlyError(e) {
    const msg = e?.message || String(e);
    if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('fetch'))
      return '网络无法连接 Supabase 服务器。请检查网络，或尝试使用 VPN/代理。';
    if (msg.includes('Invalid login credentials')) return '邮箱或密码错误';
    if (msg.includes('Email not confirmed')) return '邮箱未验证，请查收验证邮件';
    if (msg.includes('already registered')) return '该邮箱已注册，请直接登录';
    if (msg.includes('Password should be')) return '密码不符合要求';
    return msg;
  }

  /* 密码强度：至少 6 位 + 至少 3 种字符（小写/大写/数字/符号） */
  function checkPassword(pw) {
    if (pw.length < 6) return '密码至少 6 位';
    let types = 0;
    if (/[a-z]/.test(pw)) types++;
    if (/[A-Z]/.test(pw)) types++;
    if (/[0-9]/.test(pw)) types++;
    if (/[^a-zA-Z0-9]/.test(pw)) types++;
    if (types < 3) return '密码需包含至少 3 种字符（小写字母 / 大写字母 / 数字 / 符号）';
    return null;
  }

  let supa = null;
  let currentUser = null;

  /* ---- 初始化 Supabase SDK（多源 CDN fallback） ---- */
  function loadSDK() {
    return new Promise((resolve, reject) => {
      if (window.supabase) return resolve(window.supabase);
      const srcs = [
        'https://cdn.staticfile.org/supabase-js/2.49.0/dist/umd/supabase.min.js',
        'https://unpkg.com/@supabase/supabase-js@2/dist/umd/supabase.min.js',
        'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js',
      ];
      let i = 0;
      function tryLoad() {
        if (i >= srcs.length) return reject(new Error('SDK 加载失败，请检查网络'));
        const s = document.createElement('script');
        s.src = srcs[i++];
        s.onload = () => window.supabase ? resolve(window.supabase) : tryLoad();
        s.onerror = tryLoad;
        document.head.appendChild(s);
      }
      tryLoad();
    });
  }

  async function init() {
    try {
      const sb = await loadSDK();
      supa = sb.createClient(SUPA_URL, SUPA_KEY);
      /* 恢复已有会话 */
      const { data: { session } } = await supa.auth.getSession();
      currentUser = session?.user || null;
      supa.auth.onAuthStateChange((_event, session) => {
        currentUser = session?.user || null;
        renderAuthUI();
      });
      renderAuthUI();
    } catch (e) {
      console.warn('Supabase 初始化失败:', e);
    }
  }

  /* ---- 登录 / 注册 / 登出 ---- */
  async function signIn(email, password) {
    const { data, error } = await supa.auth.signInWithPassword({ email, password });
    if (error) throw error;
    currentUser = data.user;
    renderAuthUI();
    return data.user;
  }

  async function signUp(email, password) {
    const { data, error } = await supa.auth.signUp({ email, password });
    if (error) throw error;
    return data;
  }

  async function signOut() {
    await supa.auth.signOut();
    currentUser = null;
    renderAuthUI();
  }

  /* ---- 云端备份：本机 IndexedDB → Supabase ---- */
  async function backupToCloud() {
    if (!currentUser) throw new Error('请先登录');
    const db = await new Promise((res) => {
      const r = indexedDB.open('lyra', 2);
      r.onsuccess = () => res(r.result);
    });
    try {
      const works = await new Promise((res) => {
        const r = db.transaction('works').objectStore('works').getAll();
        r.onsuccess = () => res(r.result.filter((w) => !w.deletedAt));
      });
      const blocks = await new Promise((res) => {
        const r = db.transaction('blocks').objectStore('blocks').getAll();
        r.onsuccess = () => res(r.result);
      });
      const groups = db.objectStoreNames.contains('groups')
        ? await new Promise((res) => {
            const r = db.transaction('groups').objectStore('groups').getAll();
            r.onsuccess = () => res(r.result);
          })
        : [];
      db.close();

      /* 分批 upsert，避免单次请求过大 */
      const uid = currentUser.id;

      for (const g of groups) {
        await supa.from('groups').upsert({
          id: g.id, user_id: uid, name: g.name || '未命名',
          ord: g.order || 0, created_at: new Date(g.createdAt || Date.now()).toISOString(),
        });
      }

      for (const w of works) {
        await supa.from('works').upsert({
          id: w.id, user_id: uid,
          title: w.title || '无题', author: w.author || '', slug: w.slug || '',
          group_id: w.groupId || null, sample: !!w.sample,
          created_at: new Date(w.createdAt || Date.now()).toISOString(),
          updated_at: new Date(w.updatedAt || Date.now()).toISOString(),
        });
      }

      /* 块批量写入（每批 50 条） */
      for (let i = 0; i < blocks.length; i += 50) {
        const batch = blocks.slice(i, i + 50).map((b) => ({
          id: b.id, user_id: uid, work_id: b.workId,
          type: b.type || 'p', md: b.md || '', ord: b.order || 0,
          tags: b.tags || [], status: b.status || 'draft',
          created_at: new Date(b.createdAt || Date.now()).toISOString(),
          updated_at: new Date(b.updatedAt || Date.now()).toISOString(),
        }));
        await supa.from('blocks').upsert(batch);
      }

      return { works: works.length, blocks: blocks.length, groups: groups.length };
    } catch (e) {
      db.close();
      throw e;
    }
  }

  /* ---- 云端恢复：Supabase → 本机 IndexedDB ---- */
  async function restoreFromCloud() {
    if (!currentUser) throw new Error('请先登录');
    const uid = currentUser.id;

    const [{ data: groups }, { data: works }, { data: blocks }] = await Promise.all([
      supa.from('groups').select('*').eq('user_id', uid),
      supa.from('works').select('*').eq('user_id', uid).is('deleted_at', null),
      supa.from('blocks').select('*').eq('user_id', uid),
    ]);

    const db = await new Promise((res) => {
      const r = indexedDB.open('lyra', 2);
      r.onsuccess = () => res(r.result);
    });

    try {
      /* 写入 groups */
      if (db.objectStoreNames.contains('groups')) {
        const gtx = db.transaction('groups', 'readwrite');
        const gs = gtx.objectStore('groups');
        (groups || []).forEach((g) => gs.put({
          id: g.id, name: g.name, order: g.ord, createdAt: new Date(g.created_at).getTime(),
        }));
        await new Promise((res, rej) => { gtx.oncomplete = res; gtx.onerror = () => rej(gtx.error); });
      }

      /* 写入 works */
      const wtx = db.transaction('works', 'readwrite');
      const ws = wtx.objectStore('works');
      (works || []).forEach((w) => ws.put({
        id: w.id, slug: w.slug, title: w.title, author: w.author,
        groupId: w.group_id, sample: w.sample,
        createdAt: new Date(w.created_at).getTime(),
        updatedAt: new Date(w.updated_at).getTime(),
      }));
      await new Promise((res, rej) => { wtx.oncomplete = res; wtx.onerror = () => rej(wtx.error); });

      /* 写入 blocks */
      for (let i = 0; i < (blocks || []).length; i += 100) {
        const btx = db.transaction('blocks', 'readwrite');
        const bs = btx.objectStore('blocks');
        blocks.slice(i, i + 100).forEach((b) => bs.put({
          id: b.id, workId: b.work_id, type: b.type, md: b.md, order: b.ord,
          tags: b.tags, status: b.status,
          createdAt: new Date(b.created_at).getTime(),
          updatedAt: new Date(b.updated_at).getTime(),
        }));
        await new Promise((res, rej) => { btx.oncomplete = res; btx.onerror = () => rej(btx.error); });
      }

      db.close();
      return { works: (works || []).length, blocks: (blocks || []).length, groups: (groups || []).length };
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
      el.innerHTML = `
        <div class="cloud-user">
          <span class="cloud-avatar">✓</span>
          <span class="cloud-email">${currentUser.email || '已登录'}</span>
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
          <input type="password" placeholder="密码（至少 6 位，含 3 种字符）" class="cloud-pass-input">
          <div class="cloud-btns">
            <button class="sbtn" data-action="signin">登录</button>
            <button class="sbtn ghostly" data-action="signup">注册</button>
          </div>
          <div class="cloud-status"></div>
        </div>`;
      el.querySelector('[data-action="signin"]').addEventListener('click', async () => {
        const s = el.querySelector('.cloud-status');
        try {
          await signIn(el.querySelector('.cloud-email-input').value.trim(), el.querySelector('.cloud-pass-input').value);
          renderAuthUI();
        } catch (e) { s.textContent = '❌ ' + friendlyError(e); }
      });
      el.querySelector('[data-action="signup"]').addEventListener('click', async () => {
        const s = el.querySelector('.cloud-status');
        const pw = el.querySelector('.cloud-pass-input').value;
        const pwErr = checkPassword(pw);
        if (pwErr) { s.textContent = '❌ ' + pwErr; return; }
        try {
          const r = await signUp(el.querySelector('.cloud-email-input').value.trim(), pw);
          s.textContent = (r.user && !r.session) ? '✅ 注册成功！请查收验证邮件后登录。' : '✅ 注册成功！';
        } catch (e) { s.textContent = '❌ ' + friendlyError(e); }
      });
    }
  }

  /* ---- 通用：关闭同步弹窗（独立绑定，不依赖 btnOpenLogin） ---- */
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

  /* 自动初始化：登录弹窗独立于 SDK 初始化，SDK 失败也能弹窗 */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bindSyncClose();
      initLoginModal();
      init().catch((e) => console.warn('Supabase SDK 加载失败:', e));
    });
  } else {
    bindSyncClose();
    initLoginModal();
    init().catch((e) => console.warn('Supabase SDK 加载失败:', e));
  }
})();
