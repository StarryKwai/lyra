/* Lyra · 仓库同步（全页面通用）
   首页 / 作品页 / 说明页没有 app.js，所以这里自带一套轻量实现：
   直接从 IndexedDB 读数据 → 转 markdown → 推 GitHub，不依赖写作台的 state。
   写作台仍走 app.js 的完整流程（有冲突询问、快照等）。
   这个模块只负责：测试连接、推送、拉取、解绑、清除本地缓存。 */

(function () {
  'use strict';

  const HEAD_MD = { h: '## ', h1: '## ', h2: '### ', h3: '#### ' };
  const DB_NAME = 'lyra';
  const DB_VER = 2;

  /* ---------- 小工具 ---------- */
  const $ = (s) => document.querySelector(s);
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const now = () => Date.now();

  function countWords(s) {
    if (!s) return 0;
    if (/^!\[[^\]]*\]\([^)]+\)\s*$/.test(s.trim())) return 0;
    const cjk = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
    const latin = (s.replace(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9]+/g) || []).length;
    return cjk + latin;
  }

  const yamlStr = (s) => '"' + String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

  function blocksToMd(blocks) {
    return blocks
      .map((b) => {
        if (b.type === 'hr') return '---';
        if (b.type === 'img') return (b.md || '').trim();
        if (!(b.md || '').trim()) return '';
        if (HEAD_MD[b.type]) return HEAD_MD[b.type] + b.md;
        if (b.type === 'quote') return b.md.split('\n').map((l) => '> ' + l).join('\n');
        if (b.type === 'note') return '※ ' + b.md;
        return b.md.replace(/\n/g, '  \n');
      })
      .filter(Boolean)
      .join('\n\n');
  }

  function frontMatter(w, bs, groups) {
    const d = new Date(w.createdAt || now());
    const pad = (n) => String(n).padStart(2, '0');
    const words = bs ? bs.reduce((n, b) => n + countWords(b.md), 0) : 0;
    const cat = w.groupId ? ((groups || []).find((g) => g.id === w.groupId) || {}).name || '' : '';
    return [
      '---',
      `title: ${yamlStr(w.title || '无题')}`,
      `author: ${yamlStr(w.author || '')}`,
      `created: ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      `updated: ${new Date(w.updatedAt || now()).toISOString().slice(0, 10)}`,
      `words: ${words}`,
      `slug: ${w.slug || ''}`,
      `categories: ${cat ? '[' + yamlStr(cat) + ']' : '[]'}`,
      `tags: []`,
      '---',
      '',
    ].join('\n');
  }

  function parseFrontMatter(text) {
    const out = { meta: {}, body: text };
    const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!m) return out;
    m[1].split(/\r?\n/).forEach((line) => {
      const i = line.indexOf(':');
      if (i < 0) return;
      const k = line.slice(0, i).trim();
      let v = line.slice(i + 1).trim();
      if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      out.meta[k] = v;
    });
    out.body = text.slice(m[0].length);
    return out;
  }

  function parseMdDoc(text) {
    const { meta, body } = parseFrontMatter(text);
    const blocks = [];
    const lines = body.replace(/\r\n?/g, '\n').split('\n');
    let buf = [];
    const flush = () => {
      if (!buf.length) return;
      const md = buf.join('\n').replace(/\s+$/, '');
      if (md.trim()) blocks.push({ type: 'p', md: md.replace(/ {2}\n/g, '\n') });
      buf = [];
    };
    lines.forEach((line) => {
      if (!line.trim()) { flush(); return; }
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { flush(); blocks.push({ type: 'hr', md: '' }); return; }
      const h = line.match(/^\s{0,3}(#{1,4})\s+(.*)$/);
      if (h) {
        flush();
        const lv = Math.min(3, Math.max(1, h[1].length - 1));
        blocks.push({ type: 'h' + (lv || 1), md: h[2].trim() });
        return;
      }
      const q = line.match(/^\s*>\s?(.*)$/);
      if (q) { flush(); blocks.push({ type: 'quote', md: q[1] }); return; }
      const n = line.match(/^※\s?(.*)$/);
      if (n) { flush(); blocks.push({ type: 'note', md: n[1] }); return; }
      const im = line.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
      if (im) { flush(); blocks.push({ type: 'img', md: line.trim() }); return; }
      buf.push(line);
    });
    flush();
    return { title: meta.title || '', slug: meta.slug || '', blocks };
  }

  /* ---------- IndexedDB ---------- */
  function openDB() {
    return new Promise((res, rej) => {
      let settled = false;
      const finish = (fn, v) => { if (!settled) { settled = true; fn(v); } };
      const r = indexedDB.open(DB_NAME, DB_VER);
      r.onsuccess = () => finish(res, r.result);
      r.onerror = () => finish(rej, r.error);
      r.onblocked = () => console.warn('[Lyra] IndexedDB 被其他标签页占用');
      setTimeout(() => finish(rej, new Error('数据库打开超时')), 8000);
    });
  }

  const getAll = (db, store) =>
    new Promise((res, rej) => {
      if (!db.objectStoreNames.contains(store)) return res([]);
      const tx = db.transaction(store);
      const q = tx.objectStore(store).getAll();
      q.onsuccess = () => res(q.result || []);
      q.onerror = () => rej(q.error);
    });

  const putAll = (db, store, rows) =>
    new Promise((res, rej) => {
      if (!db.objectStoreNames.contains(store) || !rows.length) return res();
      const tx = db.transaction(store, 'readwrite');
      const s = tx.objectStore(store);
      rows.forEach((r) => s.put(r));
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });

  /* ---------- 状态提示 ---------- */
  function setStatus(text, kind, hint) {
    const el = $('#syncModalStatus');
    if (el) {
      el.hidden = false;
      el.dataset.kind = kind || 'info';
      el.textContent = text + (hint ? ' · ' + hint : '');
    }
    const s = $('#syncState');
    if (s) s.textContent = text;
  }

  /* ---------- 通用确认框：自建，保证所有页面同一套样式 ---------- */
  function ask(title, text, okText, danger) {
    /* 页面自带 askModal（写作台）就直接用 */
    const box = $('#askModal');
    if (box && $('#askYes') && $('#askTitle')) {
      return new Promise((res) => {
        $('#askTitle').textContent = title || '确认';
        if ($('#askText')) { $('#askText').textContent = text || ''; $('#askText').hidden = !text; }
        $('#askYes').textContent = okText || '确定';
        $('#askYes').classList.toggle('danger', !!danger);
        box.hidden = false;
        const done = (v) => {
          box.hidden = true;
          $('#askYes').onclick = null;
          if ($('#askNo')) $('#askNo').onclick = null;
          box.onclick = null;
          res(v);
        };
        $('#askYes').onclick = () => done(true);
        if ($('#askNo')) $('#askNo').onclick = () => done(false);
        box.onclick = (e) => { if (e.target === box) done(false); };
      });
    }
    /* 其他页面：动态创建一个同样式的确认框 */
    return new Promise((res) => {
      const old = document.getElementById('lyraAskModal');
      if (old) old.remove();
      const wrap = document.createElement('div');
      wrap.id = 'lyraAskModal';
      wrap.className = 'lyra-ask';
      wrap.innerHTML = `
        <div class="lyra-ask-box">
          <h3></h3>
          <p></p>
          <div class="lyra-ask-acts">
            <button type="button" class="lyra-ask-no">取消</button>
            <button type="button" class="lyra-ask-yes${danger ? ' danger' : ''}"></button>
          </div>
        </div>`;
      wrap.querySelector('h3').textContent = title || '确认';
      const p = wrap.querySelector('p');
      p.textContent = text || '';
      p.hidden = !text;
      wrap.querySelector('.lyra-ask-yes').textContent = okText || '确定';
      document.body.appendChild(wrap);
      const done = (v) => { wrap.remove(); res(v); };
      wrap.querySelector('.lyra-ask-yes').onclick = () => done(true);
      wrap.querySelector('.lyra-ask-no').onclick = () => done(false);
      wrap.onclick = (e) => { if (e.target === wrap) done(false); };
      const onKey = (e) => {
        if (e.key === 'Escape') { document.removeEventListener('keydown', onKey); done(false); }
        if (e.key === 'Enter') { document.removeEventListener('keydown', onKey); done(true); }
      };
      document.addEventListener('keydown', onKey);
    });
  }

  /* ---------- 业务 ---------- */
  const GH = () => window.LyraGitHub;

  async function collectFiles() {
    const db = await openDB();
    try {
      const works = (await getAll(db, 'works')).filter((w) => !w.deletedAt);
      const blocks = await getAll(db, 'blocks');
      const groups = await getAll(db, 'groups');
      const snaps = await getAll(db, 'snapshots');
      const byWork = {};
      blocks.forEach((b) => { (byWork[b.workId] = byWork[b.workId] || []).push(b); });
      const cfg = GH().cfgGet();
      const prefix = cfg.path || 'lyra';
      const files = works.map((w) => {
        const bs = (byWork[w.id] || []).sort((a, b) => (a.order || 0) - (b.order || 0));
        return { path: `${prefix}/works/${w.slug || w.id}.md`, content: frontMatter(w, bs, groups) + blocksToMd(bs) };
      });
      files.push({
        path: `${prefix}/library.json`,
        content: JSON.stringify({ app: 'lyra', version: 1, exportedAt: new Date().toISOString(), works, blocks, snapshots: snaps, groups }, null, 2),
      });
      return { files, prefix };
    } finally {
      db.close();
    }
  }

  /* 把当前表单写回 localStorage（推送/拉取/测试前必须先做这一步） */
  function saveForm() {
    if (!GH()) return;
    const val = (sel) => { const el = $(sel); return el ? el.value.trim() : ''; };
    const repo = val('#ghRepo');
    const branch = val('#ghBranch');
    const path = val('#ghPath');
    const token = val('#ghToken');
    GH().cfgSet({
      repo,
      branch: branch || 'main',
      path: (path || 'lyra').replace(/^\/+|\/+$/g, ''),
      token,
    });
    return GH().cfgGet();
  }

  async function test() {
    saveForm();
    const cfg = GH().cfgGet();
    if (!cfg.repo) throw new Error('请先填仓库，格式如 用户名/仓库名');
    const r = await GH().test();
    setStatus(`✅ 连接正常 · ${r.repo}${r.private ? '（私有）' : ''} · 分支 ${r.branch} · 远端 ${r.sha.slice(0, 7)}`, 'ok');
    return r;
  }

  async function push() {
    saveForm();
    const cfg = GH().cfgGet();
    if (!cfg.repo) throw new Error('请先填仓库，格式如 用户名/仓库名');
    if (!cfg.token) throw new Error('推送需要 GitHub 令牌，请先填入');
    setStatus('读取本地…');
    const { files, prefix } = await collectFiles();
    const head = await GH().headSha();
    const tree = await GH().treeOf(head.sha);
    const mine = new Set(files.map((f) => f.path));

    /* 云端有、本地没有的文稿 */
    const onlyRemote = tree
      .filter((t) => t.type === 'blob' && t.path.startsWith(prefix + '/works/') && t.path.endsWith('.md') && !mine.has(t.path))
      .map((t) => t.path);

    /* 只增不删：绝不因为本地少了几篇就把云端清空 */
    if (onlyRemote.length) {
      const localCount = files.filter((f) => f.path.startsWith(prefix + '/works/') && f.path.endsWith('.md')).length;
      const names = onlyRemote.map((p) => p.replace(prefix + '/works/', '')).slice(0, 4).join('、');
      const more = onlyRemote.length > 4 ? ` 等 ${onlyRemote.length} 篇` : '';
      const ok = await ask(
        '云端有本地没有的文稿',
        `本地 ${localCount} 篇，云端多出 ${onlyRemote.length} 篇：${names}${more}。\n\n继续只会把本地改动推上去，云端多出的稿件原样保留。`,
        '仅上传，保留云端',
        false
      );
      if (!ok) { setStatus('已取消推送'); return null; }
    }

    /* library.json 合并：云端独有作品不能被本地索引覆盖 */
    if (onlyRemote.length) {
      try {
        const libEntry = tree.find(t => t.type === 'blob' && t.path === `${prefix}/library.json`);
        const localLibEntry = files.find(f => f.path === `${prefix}/library.json`);
        if (libEntry && localLibEntry) {
          const remoteLib = JSON.parse(await GH().readBlob(libEntry.sha));
          const localLib = JSON.parse(localLibEntry.content);
          if (Array.isArray(remoteLib.works)) {
            const localIds = new Set((localLib.works || []).map(w => w.id));
            const localSlugs = new Set((localLib.works || []).map(w => w.slug));
            const keepWorks = (remoteLib.works || []).filter(w => !localIds.has(w.id) && !localSlugs.has(w.slug));
            if (keepWorks.length) {
              const keepIds = new Set(keepWorks.map(w => w.id));
              const keepBlocks = (remoteLib.blocks || []).filter(b => keepIds.has(b.workId));
              localLibEntry.content = JSON.stringify({
                ...localLib,
                works: [...(localLib.works || []), ...keepWorks],
                blocks: [...(localLib.blocks || []), ...keepBlocks],
                exportedAt: new Date().toISOString(),
                mergedFromRemote: keepWorks.length,
              }, null, 2);
              setStatus('合并云端索引…');
            }
          }
        }
      } catch (e) {
        console.warn('[Lyra] library.json 合并失败:', e && e.message);
      }
    }

    setStatus('上传中…');
    /* deletes 恒为空：不自动删除任何远端文件 */
    const res = await GH().commit(files, [], `Lyra 备份 ${new Date().toLocaleString('zh-CN')} · ${files.length} 个文件`, { parentSha: head.sha });
    GH().cfgSet({ lastSha: res.sha, lastAt: Date.now() });
    setStatus(`✅ 已推送 ${res.files} 个文件${onlyRemote.length ? '，云端多出的 ' + onlyRemote.length + ' 篇已保留' : ''} · 提交 ${res.sha.slice(0, 7)}`, 'ok');
    return res;
  }

  async function pull() {
    saveForm();
    const cfg = GH().cfgGet();
    if (!cfg.repo) throw new Error('请先填仓库，格式如 用户名/仓库名');
    setStatus('读取远端…');
    const head = await GH().headSha();
    const tree = await GH().treeOf(head.sha);
    const prefix = cfg.path || 'lyra';
    const lib = tree.find((t) => t.type === 'blob' && t.path === `${prefix}/library.json`);
    let payload = null;

    if (lib) {
      payload = JSON.parse(await GH().readBlob(lib.sha));
    } else {
      const mds = tree.filter((t) => t.type === 'blob' && t.path.startsWith(prefix + '/works/') && t.path.endsWith('.md'));
      if (!mds.length) throw new Error(`远端 ${prefix}/ 下没有找到 Lyra 备份`);
      payload = { works: [], blocks: [], groups: [] };
      for (const f of mds) {
        const doc = parseMdDoc(await GH().readBlob(f.sha));
        const w = { id: uid(), slug: doc.slug || f.path.split('/').pop().replace(/\.md$/, ''), title: doc.title || '无题', author: '', createdAt: now(), updatedAt: now() };
        payload.works.push(w);
        doc.blocks.forEach((b, i) => payload.blocks.push({ id: uid(), workId: w.id, type: b.type, md: b.md, order: i, tags: [], status: 'draft', createdAt: now(), updatedAt: now() }));
      }
    }

    const n = (payload.works || []).filter((w) => !w.deletedAt).length;
    const ok = await ask('用远端覆盖本机', `远端有 ${n} 篇作品，提交 ${head.sha.slice(0, 7)}。本机现有的作品、分类与快照都会被替换。建议先导出一份备份。`, '覆盖本机', true);
    if (!ok) { setStatus('已取消'); return; }

    const db = await openDB();
    try {
      await putAll(db, 'groups', payload.groups || []);
      await putAll(db, 'works', payload.works || []);
      await putAll(db, 'blocks', payload.blocks || []);
      await putAll(db, 'snapshots', payload.snapshots || []);
    } finally {
      db.close();
    }
    setStatus(`✅ 已从远端拉取 ${n} 篇作品，正在刷新…`, 'ok');
    setTimeout(() => location.reload(), 800);
  }

  async function unbind() {
    const cfg = GH().cfgGet();
    if (!cfg.repo) { setStatus('还没有绑定仓库', 'fail'); return; }
    const ok = await ask('解绑仓库', `将清除本机的同步配置（${cfg.repo}）。本机作品不会丢失，只是断开与 GitHub 的连接。`, '解绑', true);
    if (!ok) return;
    GH().cfgSet({ repo: '', branch: '', path: 'lyra', token: '', lastSha: '' });
    const ghRepo = $('#ghRepo'); if (ghRepo) ghRepo.value = '';
    const ghBranch = $('#ghBranch'); if (ghBranch) ghBranch.value = '';
    const ghToken = $('#ghToken'); if (ghToken) ghToken.value = '';
    const bound = $('#githubBound'); if (bound) bound.hidden = true;
    const ub = $('#btnUnbind'); if (ub) ub.hidden = true;
    setStatus('已解绑仓库', 'ok');
  }

  async function clearCache() {
    const ok = await ask('清除本地缓存', '将清空本机浏览器里的全部稿件、快照和设置，无法恢复。如果绑定了仓库，清空后可以「拉取」找回远端的稿子。', '清空', true);
    if (!ok) return;
    const del = indexedDB.deleteDatabase(DB_NAME);
    del.onsuccess = () => {
      localStorage.removeItem('lyra/ui');
      localStorage.removeItem('lyra/today');
      setStatus('已清空，正在刷新…', 'ok');
      setTimeout(() => location.reload(), 600);
    };
    del.onerror = () => setStatus('清除失败，请刷新后重试', 'fail');
  }

  /* ---------- 回填表单 + 显示已绑信息 ---------- */
  function fillForm() {
    if (!GH()) return;
    const c = GH().cfgGet();
    if ($('#ghRepo')) $('#ghRepo').value = c.repo || '';
    if ($('#ghBranch')) $('#ghBranch').value = c.branch || '';
    if ($('#ghPath')) $('#ghPath').value = c.path || 'lyra';
    if ($('#ghToken')) $('#ghToken').value = c.token || '';
    if (typeof window.__lyraRenderToken === 'function') window.__lyraRenderToken();
    const bound = $('#githubBound');
    if (bound) {
      bound.hidden = !c.repo;
      const n = $('#githubRepoName'); if (n) n.textContent = c.repo || '';
      const p = $('#githubRepoPath'); if (p) p.textContent = (c.branch || 'main') + (c.path ? ' / ' + c.path : '');
    }
    const ub = $('#btnUnbind'); if (ub) ub.hidden = !c.repo;
    /* 提示：若同时登录了云账号，说明备份优先级 */
    updateModeNote(!!c.repo);
    /* 已绑定 → 收起表单，只显示信息卡片；点「修改配置」再展开 */
    setGithubFormCollapsed(!!c.repo);
  }

  /* 仓库栏底部提示：说明与云账号同时使用时的优先级 */
  function updateModeNote(bound) {
    const el = $('#syncModeNote');
    if (!el) return;
    if (!bound) { el.hidden = true; el.textContent = ''; return; }
    const logged = !!(window.LyraCloud && window.LyraCloud.user);
    el.hidden = false;
    if (logged) {
      el.dataset.kind = 'info';
      el.textContent = '已登录云账号：写完 1.5 秒上云，30 秒后同步到这个仓库（可在右侧关掉 GitHub 推送）。';
    } else {
      el.dataset.kind = 'ok';
      el.textContent = '未登录云账号：写完 30 秒后会自动推送到这个仓库。';
    }
  }

  /* 折叠/展开仓库配置表单 */
  function setGithubFormCollapsed(collapsed) {
    const form = $('#githubForm');
    const editBtn = $('[data-edit-github]');
    const statusEl = $('#syncModalStatus');
    if (form) form.hidden = collapsed;
    if (editBtn) editBtn.hidden = !collapsed;
    /* 折叠时状态条显示「配置已保存」，与红色修改按钮并排 */
    if (statusEl) {
      if (collapsed) {
        statusEl.hidden = false;
        statusEl.dataset.kind = 'ok';
        statusEl.textContent = '配置已保存';
      } else if (statusEl.dataset.auto === '1') {
        statusEl.hidden = true;
      }
    }
  }

  /* ---------- 令牌输入可视化：显示/隐藏 + 实时格式校验 ---------- */
  function initTokenWidget() {
    const input = $('#ghToken');
    const hint = $('[data-token-hint]');
    const eye = $('[data-token-eye]');
    console.log('[Lyra] 令牌组件：input=' + !!input + ' eye=' + !!eye + ' hint=' + !!hint);
    if (!input) return;

    /* 判断令牌类型与格式 */
    function classify(v) {
      const t = String(v || '').trim();
      if (!t) return { kind: 'empty', text: '', ok: null };
      if (/^github_pat_[A-Za-z0-9_]{20,}$/.test(t)) {
        return { kind: 'fine', text: 'Fine-grained 令牌 · 格式正确', ok: true };
      }
      if (/^ghp_[A-Za-z0-9]{20,}$/.test(t)) {
        return { kind: 'classic', text: 'Classic 令牌 · 格式正确（需勾选 repo 权限）', ok: true };
      }
      if (/^(gho_|ghu_|ghs_|ghr_)/.test(t)) {
        return { kind: 'wrong', text: '这是 OAuth/其他类型令牌，不能用于仓库同步', ok: false };
      }
      if (t.length < 20) {
        return { kind: 'short', text: '令牌太短，可能没复制完整', ok: false };
      }
      return { kind: 'unknown', text: '无法识别的格式，确认是从 GitHub 复制的令牌', ok: false };
    }

    function render() {
      const r = classify(input.value);
      if (!hint) return;
      if (r.kind === 'empty') { hint.hidden = true; hint.textContent = ''; hint.dataset.kind = ''; return; }
      hint.hidden = false;
      hint.textContent = (r.ok ? '✓ ' : '⚠ ') + r.text;
      hint.dataset.kind = r.ok ? 'ok' : 'warn';
    }

    /* 粘贴时清理空格和换行（复制令牌常带进来） */
    input.addEventListener('paste', (e) => {
      const text = (e.clipboardData || window.clipboardData).getData('text') || '';
      if (text) {
        e.preventDefault();
        input.value = text.replace(/\s+/g, '').trim();
        render();
      }
    });
    input.addEventListener('input', render);

    /* 眼睛：切换明文（事件委托到 document，避免被 label/父级拦截） */
    if (eye) {
      document.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-token-eye]');
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const inp = $('#ghToken');
        if (!inp) return;
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        btn.dataset.on = show ? '1' : '';
        btn.setAttribute('aria-label', show ? '隐藏令牌' : '显示令牌');
      });
    }

    render();
    window.__lyraRenderToken = render;
  }

  /* ---------- 绑定按钮（仅当写作台没有绑定时接管） ---------- */
  function bindButtons() {
    /* 写作台（write.html）由 app.js 绑定全部同步按钮，这里不重复绑。
       用「页面是否存在 app.js 专属元素」判断，避免受脚本加载顺序影响 */
    if (document.getElementById('btnSnap') || window.__lyraOpenSync) {
      console.log('[Lyra] 检测到 app.js，git-sync 不接管同步按钮');
      return;
    }

    const on = (sel, fn) => {
      const el = $(sel);
      if (!el) return;
      el.addEventListener('click', async (e) => {
        e.preventDefault();
        const btn = e.currentTarget;
        const preset = btn.textContent;
        try {
          if (btn.id !== 'btnPush' && btn.id !== 'btnPull') { btn.disabled = true; btn.textContent = '…'; }
          await fn();
        } catch (err) {
          const msg = String(err && err.message || err);
          let friendly = msg;
          if (/404|Not Found/.test(msg)) friendly = '找不到仓库或令牌无权访问：检查仓库名大小写、令牌是否勾选该仓库、Contents 是否 Read and write。';
          else if (/401/.test(msg)) friendly = '令牌无效或已过期，请重新生成。';
          else if (/403/.test(msg)) friendly = '权限不足：令牌需要 Contents → Read and write。';
          else if (/Failed to fetch/.test(msg)) friendly = '网络连接失败，无法访问 GitHub。';
          setStatus('❌ ' + friendly, 'fail');
        } finally {
          btn.disabled = false;
          btn.textContent = preset;
        }
      });
    };

    on('#btnSyncTest', test);
    on('#btnPush', push);
    on('#btnPull', pull);
    on('#btnUnbind', unbind);
    on('#btnClearCache', clearCache);
    /* 已绑定时点「修改配置」：展开表单 */
    const editBtn = $('[data-edit-github]');
    if (editBtn) {
      editBtn.addEventListener('click', (e) => {
        e.preventDefault();
        setGithubFormCollapsed(false);
        const st = $('#syncModalStatus');
        if (st) st.hidden = true;
        const inp = $('#ghRepo');
        if (inp) inp.focus();
      });
    }
    on('#btnSyncCfg', async () => {
      const repo = ($('#ghRepo') || {}).value || '';
      const branch = ($('#ghBranch') || {}).value || '';
      const path = ($('#ghPath') || {}).value || 'lyra';
      const token = ($('#ghToken') || {}).value || '';
      GH().cfgSet({ repo: repo.trim(), branch: branch.trim() || 'main', path: path.trim().replace(/^\/+|\/+$/g, '') || 'lyra', token: token.trim() });
      fillForm();
      setStatus('配置已保存', 'ok');
    });
    on('#btnRead', async () => {
      const c = GH().cfgGet();
      if (!c.repo) throw new Error('先填仓库 owner/repo');
      const q = new URLSearchParams({ repo: c.repo, branch: c.branch || 'main', path: c.path || 'lyra' });
      window.open('read.html?' + q.toString(), '_blank', 'noopener');
    });
  }

  /* 确认框样式：只在需要时注入一次 */
  function injectAskStyle() {
    if (document.getElementById('lyra-ask-style')) return;
    const st = document.createElement('style');
    st.id = 'lyra-ask-style';
    st.textContent = `
.lyra-ask{position:fixed;inset:0;z-index:9999;background:rgba(20,18,16,.28);display:grid;place-items:center;padding:20px;}
.lyra-ask-box{width:380px;max-width:100%;background:var(--paper,#FBF9F4);border:1px solid var(--line,rgba(38,34,30,.14));border-radius:12px;padding:18px 20px 16px;box-shadow:0 24px 60px rgba(0,0,0,.2);box-sizing:border-box;}
.lyra-ask-box h3{margin:0 0 8px;font-size:13.5px;font-weight:500;letter-spacing:.04em;color:var(--ink,#2b2723);}
.lyra-ask-box p{margin:0 0 16px;font-size:12px;line-height:1.9;color:var(--muted,#7d7770);white-space:pre-wrap;}
.lyra-ask-acts{display:flex;justify-content:flex-end;gap:8px;}
.lyra-ask-acts button{min-width:76px;padding:7px 14px;border:1px solid var(--line,rgba(38,34,30,.16));border-radius:6px;background:var(--paper,#FBF9F4);color:var(--ink,#2b2723);font-size:12px;cursor:pointer;font-family:inherit;transition:all .15s;}
.lyra-ask-acts button:hover{border-color:var(--accent,#7B8CFF);color:var(--accent,#7B8CFF);}
.lyra-ask-acts .lyra-ask-yes{background:var(--ink,#2b2723);color:var(--paper,#FBF9F4);border-color:var(--ink,#2b2723);}
.lyra-ask-acts .lyra-ask-yes:hover{opacity:.88;color:var(--paper,#FBF9F4);}
.lyra-ask-acts .lyra-ask-yes.danger{background:#a63a24;border-color:#a63a24;}
.lyra-ask-acts .lyra-ask-yes.danger:hover{opacity:.9;color:#fff;}`;
    document.head.appendChild(st);
  }

  function init() {
    /* 令牌可视化只依赖 DOM，不依赖 LyraGitHub —— 先跑，保证总能生效 */
    try { injectAskStyle(); } catch (e) {}
    try { initTokenWidget(); } catch (e) { console.warn('[Lyra] 令牌组件初始化失败', e); }
    if (!GH()) { console.warn('[Lyra] LyraGitHub 未加载，仓库同步按钮不接管'); return; }
    try { bindButtons(); } catch (e) { console.warn('[Lyra] 同步按钮绑定失败', e); }
    window.__lyraFillGithubForm = fillForm;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.LyraGitSync = { fillForm, test, push, pull, unbind, clearCache };
})();
