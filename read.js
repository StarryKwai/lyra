/* Lyra · 仓库页 / 阅读页
   ---------------------------------------------------------------
   两种来源，同一种读法：
   ① 本机：这台浏览器 IndexedDB 里的稿子（手机上「点开一篇 = 读」就是这个）
   ② 仓库：作者自己的 GitHub 仓库，站里没有数据库、没有后端
       1) raw.githubusercontent.com   （最新，最直白）
       2) GitHub Contents API         （私有仓库 / 令牌）
       3) cdn.jsdelivr.net            （CDN 缓存，往往更稳）
   全都读不到再退到 works/*.md 逐篇解析（library.json 没推上去时的兜底）。
   仓库公开 → 谁都能读，不需要令牌；仓库私有 → 只有拿着令牌的人能读。
   --------------------------------------------------------------- */

(function () {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const KEY = 'lyra/read';
  const API = 'https://api.github.com';
  const RAW = 'https://raw.githubusercontent.com';
  const CDN = 'https://cdn.jsdelivr.net/gh';

  /* ---- 本机库（与写作台同一个 origin，同一份 IndexedDB） ---- */
  const DB_NAME = 'lyra';
  const DB_VER = 2;
  const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  function openDB() {
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = () => { /* 写作台会建表；这里只读，不重复建 */ };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function readLocal() {
    const db = await openDB();
    try {
      if (!db.objectStoreNames.contains('works')) return { works: [], blocks: [], groups: [] };
      return {
        works: await req(db.transaction('works').objectStore('works').getAll()),
        blocks: await req(db.transaction('blocks').objectStore('blocks').getAll()),
        groups: db.objectStoreNames.contains('groups')
          ? await req(db.transaction('groups').objectStore('groups').getAll())
          : [],
      };
    } finally { db.close(); }
  }

  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* ---- 行内标记：和写作台同一套规则，未闭合的标记一律当字面文字 ---- */

  const TAG_OF = { strong: 'strong', em: 'em', code: 'code', del: 'del' };

  function tokenizeInline(src) {
    const s = String(src || '');
    const out = [];
    let buf = '';
    const flush = () => {
      if (buf) { out.push({ kind: 'text', inner: buf }); buf = ''; }
    };
    const hit = (from, ch) => {
      const j = s.indexOf(ch, from);
      if (j < 0) return -1;
      return s.slice(from, j).includes('\n') ? -1 : j;
    };
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      /* 文字颜色：<span style="color:#xxxxxx">…</span> */
      if (c === '<' && s.startsWith('<span style="color:', i)) {
        const m = s.slice(i).match(/^<span style="color:(#[0-9A-Fa-f]{3,8})">/);
        const close = m ? s.indexOf('</span>', i + m[0].length) : -1;
        if (m && close > i) {
          flush();
          out.push({ kind: 'color', color: m[1], inner: s.slice(i + m[0].length, close) });
          i = close + 7;
          continue;
        }
      }
      if (c === '`') {
        const j = hit(i + 1, '`');
        if (j > i + 1) { flush(); out.push({ kind: 'code', inner: s.slice(i + 1, j) }); i = j + 1; continue; }
      }
      if (c === '*' && s[i + 1] === '*') {
        const j = hit(i + 2, '**');
        if (j > i + 2) { flush(); out.push({ kind: 'strong', inner: s.slice(i + 2, j) }); i = j + 2; continue; }
      }
      if (c === '~' && s[i + 1] === '~') {
        const j = hit(i + 2, '~~');
        if (j > i + 2) { flush(); out.push({ kind: 'del', inner: s.slice(i + 2, j) }); i = j + 2; continue; }
      }
      if (c === '*' && s[i + 1] !== '*') {
        const j = hit(i + 1, '*');
        if (j > i + 1 && s[j + 1] !== '*') { flush(); out.push({ kind: 'em', inner: s.slice(i + 1, j) }); i = j + 1; continue; }
      }
      buf += c;
      i += 1;
    }
    flush();
    return out;
  }

  function inlineHtml(md) {
    return tokenizeInline(md)
      .map((t) => {
        if (t.kind === 'text') return esc(t.inner);
        if (t.kind === 'color') return `<span style="color:${t.color}">${inlineHtml(t.inner)}</span>`;
        return `<${TAG_OF[t.kind]}>${esc(t.inner)}</${TAG_OF[t.kind]}>`;
      })
      .join('');
  }

  const stripMd = (s) => String(s || '').replace(/\*\*|~~|`|\*/g, '').replace(/\s+/g, ' ').trim();

  /* ---- 状态 ---- */
  const st = {
    local: false, bind: false, edit: false, repo: '', branch: '', path: 'lyra', token: '',
    payload: null, source: '', sel: null, busy: false, groups: [],
  };

  function cfgLoad() {
    try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; }
  }
  function cfgSave() {
    try {
      localStorage.setItem(KEY, JSON.stringify({ repo: st.repo, branch: st.branch, path: st.path, token: st.token }));
    } catch { /* 隐身模式下写不进去，不影响读 */ }
  }

  /* ---- 网络 ---- */

  /* 每个请求都要有上限：某个源不通时不能把整页拖死在「正在读取…」 */
  async function grab(url, auth, ms = 8000) {
    const headers = {};
    if (auth && st.token) headers.authorization = 'Bearer ' + st.token;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      const res = await fetch(url, { headers, cache: 'no-store', signal: ctl.signal });
      if (!res.ok) {
        const e = new Error(res.status === 404 ? '404（找不到）' : res.status + ' ' + res.statusText);
        e.status = res.status;
        throw e;
      }
      return await res.text();
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('超时（' + Math.round(ms / 1000) + 's 无响应）');
      if (e.status) throw e;
      throw new Error('连不上（' + (e.message || '网络错误') + '）');
    } finally {
      clearTimeout(timer);
    }
  }

  function b64ToUtf8(b64) {
    const bin = atob(String(b64).replace(/\s/g, ''));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8').decode(bytes);
  }

  const encRef = (b) => (b ? String(b).split('/').map(encodeURIComponent).join('/') : 'HEAD');

  async function defaultBranch() {
    try {
      const d = JSON.parse(await grab(`${API}/repos/${st.repo}`, true));
      return d.default_branch || 'main';
    } catch {
      return 'main';
    }
  }

  async function loadLibrary() {
    const path = st.path || 'lyra';
    const refQ = st.branch ? '?ref=' + encodeURIComponent(st.branch) : '';

    /* 顺序有讲究：raw 最新 → Contents API 也最新且有 CORS → jsDelivr 最稳，
       但分支上的文件会被 CDN 缓存十几个小时，所以放在最后当兜底。 */
    const tries = [
      { src: 'raw', url: `${RAW}/${st.repo}/${encRef(st.branch)}/${path}/library.json`, auth: true, ms: 3000 },
      { src: 'api', url: `${API}/repos/${st.repo}/contents/${path}/library.json${refQ}`, api: true, auth: true, ms: 8000 },
    ];

    if (!st.token) {
      const refs = st.branch ? [st.branch] : ['main', 'master'];
      refs.forEach((r) => tries.push({ src: 'cdn', url: `${CDN}/${st.repo}@${encodeURIComponent(r)}/${path}/library.json`, ms: 7000 }));
    }

    const errs = [];
    for (const t of tries) {
      try {
        let text = await grab(t.url, t.auth, t.ms);
        if (t.api) text = b64ToUtf8(JSON.parse(text).content);
        const payload = JSON.parse(text);
        if (!payload || !Array.isArray(payload.works)) throw new Error('library.json 结构不认识');
        st.source = t.src;
        return payload;
      } catch (e) {
        errs.push(t.src + ' · ' + (e.message || e));
      }
    }
    throw new Error(errs.join('\n'));
  }

  function parseMdDoc(text) {
    const out = { title: '', slug: '', blocks: [] };
    let body = String(text || '').replace(/\r\n?/g, '\n');
    const m = body.match(/^---\n([\s\S]*?)\n---\n?/);
    if (m) {
      m[1].split('\n').forEach((line) => {
        const i = line.indexOf(':');
        if (i < 0) return;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim().replace(/^"|"$/g, '');
        if (k === 'title') out.title = v;
        if (k === 'slug') out.slug = v;
        if (k === 'words') out.words = Number(v) || 0;
        if (k === 'updated' || k === 'created') out[k] = v;
      });
      body = body.slice(m[0].length);
    }
    let buf = [];
    const flush = () => {
      const md = buf.join('\n').replace(/ {2}$/gm, '');
      if (md.trim()) out.blocks.push({ type: 'p', md });
      buf = [];
    };
    body.split('\n').forEach((line) => {
      if (!line.trim()) { flush(); return; }
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { flush(); out.blocks.push({ type: 'hr', md: '' }); return; }
      const h = line.match(/^\s{0,3}(#{1,4})\s+(.*)$/);
      if (h) {
        flush();
        out.blocks.push({ type: 'h' + Math.min(3, Math.max(1, h[1].length - 1)), md: h[2].trim() });
        return;
      }
      const q = line.match(/^\s*>\s?(.*)$/);
      if (q) { flush(); out.blocks.push({ type: 'quote', md: q[1] }); return; }
      const n = line.match(/^\s*※\s?(.*)$/);
      if (n) { flush(); out.blocks.push({ type: 'note', md: n[1] }); return; }
      const im = line.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
      if (im) { flush(); out.blocks.push({ type: 'img', md: line.trim() }); return; }
      buf.push(line);
    });
    flush();
    return out;
  }

  async function loadFromMds() {
    const path = st.path || 'lyra';
    const ref = st.branch || (await defaultBranch());
    const tree = JSON.parse(await grab(`${API}/repos/${st.repo}/git/trees/${encRef(ref)}?recursive=1`, true));
    const files = (tree.tree || []).filter(
      (t) => t.type === 'blob' && t.path.startsWith(path + '/works/') && t.path.endsWith('.md')
    );
    if (!files.length) throw new Error(`仓库的 ${path}/works/ 下没有 .md`);

    const works = [];
    const blocks = [];
    for (const f of files) {
      let txt = '';
      try { txt = await grab(`${RAW}/${st.repo}/${encRef(ref)}/${f.path}`, true); } catch { continue; }
      const doc = parseMdDoc(txt);
      const w = {
        id: f.path,
        slug: doc.slug || f.path.split('/').pop().replace(/\.md$/, ''),
        title: doc.title || '无题',
        updatedAt: doc.updated ? Date.parse(doc.updated) || 0 : 0,
      };
      works.push(w);
      doc.blocks.forEach((b, i) => blocks.push({ workId: w.id, order: i, type: b.type, md: b.md }));
    }
    st.source = 'mds';
    return { works, blocks };
  }

  /* ---- 数据视图 ---- */

  const liveWorks = () =>
    (st.payload.works || []).filter((w) => !w.deletedAt).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const blocksOf = (wid) =>
    (st.payload.blocks || []).filter((b) => b.workId === wid).sort((a, b) => (a.order || 0) - (b.order || 0));

  const wordsOf = (bs) => bs.reduce((n, b) => n + stripMd(b.md).replace(/\s/g, '').length, 0);

  const groupName = (w) => {
    const g = (st.groups || []).find((x) => x.id === w.groupId);
    return g ? g.name : '未分类';
  };

  /* 「换仓库 / 读仓库」这一对动作在列表头与正文顶上各有一处，统一控制 */
  const changeBtns = () => Array.from(document.querySelectorAll('[data-change]'));
  const setChange = (on) => {
    const label = st.local ? '读仓库' : '换仓库';
    changeBtns().forEach((b) => { b.hidden = !on; b.textContent = label; });
  };

  /* 顶栏那枚胶囊写什么；本机不写仓库 */
  const placeLabel = () =>
    st.local ? '本机 · 这台设备' : st.repo + (st.branch ? ' @ ' + st.branch : '') + ' / ' + (st.path || 'lyra');

  function dateOf(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}`;
  }

  function excerptOf(bs) {
    const p = bs.find((b) => b.type === 'p' && stripMd(b.md));
    return stripMd((p && p.md) || '').slice(0, 96);
  }

  /* ---- 渲染 ---- */

  function showIntake(on) {
    const box = $('#intake');
    if (!box) return;
    box.hidden = !on;
    if (!on) return;
    st.bind = true;
    st.edit = true;
    st.sel = null;
    history.replaceState(null, '', '?bind=1&edit=1');
    $('#state').hidden = true;
    $('#list').hidden = true;
    $('#read').hidden = true;
    $('#srcPill').hidden = true;
    setChange(false);
    $('#btnWrite').hidden = true;

    $('#fRepo').value = st.repo || '';
    $('#fBranch').value = st.branch || '';
    $('#fPath').value = st.path || 'lyra';

    /* 这台机器上已经记着仓库：把「已经绑了谁」摆出来，顺手给一条直接读的短路 */
    const ask = st.repo;
    $('#boundNote').hidden = !ask;
    if (ask) {
      const br = st.branch ? ' @ ' + st.branch : '';
      $('#boundRepo').textContent = st.repo + br + ' / ' + (st.path || 'lyra');
      $('#boundGo').href = 'read.html?repo=' + encodeURIComponent(st.repo)
        + (st.branch ? '&branch=' + encodeURIComponent(st.branch) : '')
        + '&path=' + encodeURIComponent(st.path || 'lyra');
    }
    /* 本机有稿才给这个入口 */
    localAvail().then((ok) => { $('#localEntry').hidden = !ok; });

    document.title = '绑定仓库 · Lyra';
    setTimeout(() => { if (!$('#fRepo').value) $('#fRepo').focus(); }, 60);
  }

  /* 本机有没有作品：绑定页要决定给不给「读这台设备上的作品」这个入口 */
  let localAvailP = null;
  function localAvail() {
    if (!localAvailP) {
      localAvailP = readLocal()
        .then((d) => d.works.some((w) => !w.deletedAt))
        .catch(() => false);
    }
    return localAvailP;
  }
  const refreshLocal = () => { localAvailP = null; return localAvail(); };
  function setState(html, dim) {
    const el = $('#state');
    $('#intake').hidden = true;
    el.innerHTML = `<p>${html}</p>` + (dim ? `<p class="dim">${dim}</p>` : '');
    el.hidden = false;
    $('#list').hidden = true;
    $('#read').hidden = true;
    setChange(true);
  }

  function renderList() {
    const works = liveWorks();
    $('#state').hidden = true;
    $('#read').hidden = true;
    $('#intake').hidden = true;
    $('#list').hidden = false;
    setChange(true);
    $('#btnWrite').hidden = st.local;          // 本机没有仓库可带过去
    $('#tokBtn').hidden = st.local;
    if (st.local) $('#tokRow').hidden = true;
    $('#srcPill').hidden = st.local;
    $('#srcPill').textContent = placeLabel();

    const totalWords = works.reduce((n, w) => n + wordsOf(blocksOf(w.id)), 0);
    $('#listTitle').textContent = st.local ? '本机作品' : st.repo;
    $('#listMeta').textContent = `${works.length} 篇 · 约 ${totalWords.toLocaleString('zh-CN')} 字`;
    $('#footSrc').textContent = st.local
      ? '来源：本机 IndexedDB'
      : (st.source === 'mds' ? '来源：works/*.md' : '来源：library.json');
    document.title = (st.local ? '本机作品' : st.repo) + ' · Lyra';

    const grid = $('#grid');
    grid.innerHTML = '';
    grid.classList.remove('on');

    if (!works.length) {
      setState(
        st.local ? '这台设备上还没有作品。' : '这个仓库里还没有作品。',
        st.local ? '去写作台写第一篇，或者读一个仓库。' : `${st.repo} · ${st.path}`
      );
      return;
    }

    works.forEach((w, i) => {
      const bs = blocksOf(w.id);
      const el = document.createElement('a');
      el.className = 'card';
      el.href = `?${params({ slug: w.slug || w.id })}`;
      el.innerHTML =
        `<div class="c-cat">${esc(st.local ? groupName(w) : (w.author || ''))}</div>` +
        `<h2 class="c-title">${esc(w.title || '无题')}</h2>` +
        `<p class="c-ex">${esc(excerptOf(bs))}</p>` +
        `<div class="c-meta">${wordsOf(bs)} 字 · ${bs.length} 段${w.updatedAt ? ' · ' + dateOf(w.updatedAt) : ''}</div>`;
      el.style.transitionDelay = i * 32 + 'ms';
      el.addEventListener('click', (e) => { e.preventDefault(); openWork(w.slug || w.id); });
      grid.appendChild(el);
    });
    requestAnimationFrame(() => grid.classList.add('on'));
  }

  function blockHtml(b) {
    const md = b.md || '';
    if (b.type === 'hr') return '<hr>';
    if (b.type === 'img') {
      const m = md.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
      const src = m ? m[2] : md.trim();
      const alt = m ? m[1] : '';
      return `<figure class="rd-img"><img src="${src}" alt="${alt.replace(/"/g, '&quot;')}" loading="lazy">` + (alt ? `<figcaption>${inlineHtml(alt)}</figcaption>` : '') + '</figure>';
    }
    if (b.type === 'h1') return `<h1>${inlineHtml(md)}</h1>`;
    if (b.type === 'h2') return `<h2>${inlineHtml(md)}</h2>`;
    if (b.type === 'h3') return `<h3>${inlineHtml(md)}</h3>`;
    if (b.type === 'quote') return `<blockquote><p>${inlineHtml(md).replace(/\n/g, '<br>')}</p></blockquote>`;
    if (b.type === 'note') return `<p class="note">${inlineHtml(md).replace(/\n/g, '<br>')}</p>`;
    return `<p>${inlineHtml(md)}</p>`;
  }

  function openWork(slug) {
    const w = liveWorks().find((x) => String(x.slug || x.id) === String(slug));
    if (!w) return renderList();
    const bs = blocksOf(w.id);
    st.sel = w.slug || w.id;

    $('#state').hidden = true;
    $('#list').hidden = true;
    $('#intake').hidden = true;
    $('#read').hidden = false;
    setChange(true);
    $('#btnWrite').hidden = st.local;
    $('#tokBtn').hidden = st.local;
    if (st.local) $('#tokRow').hidden = true;
    $('#srcPill').hidden = st.local;
    $('#srcPill').textContent = placeLabel();
    $('#readTitle').textContent = w.title || '无题';
    const bits = [`${wordsOf(bs)} 字`, `${bs.length} 段`];
    if (w.updatedAt) bits.push('更新 ' + dateOf(w.updatedAt));
    if (st.local) bits.push(groupName(w));
    else if (w.author) bits.push(w.author);
    $('#readMeta').textContent = bits.join(' · ');
    // 正文第一段若就是标题本身（有人习惯把标题也写成一级标题），别再重复一遍
    const first = bs[0];
    const sameAsTitle = first && /^h[123]$/.test(first.type) && stripMd(first.md) === stripMd(w.title || '');
    $('#readBody').innerHTML = (sameAsTitle ? bs.slice(1) : bs).map(blockHtml).join('');
    $('#readBody').scrollIntoView ? window.scrollTo({ top: 0 }) : window.scrollTo(0, 0);
    history.replaceState(null, '', '?' + params({ slug: w.slug || w.id }));
    document.title = `${w.title || '无题'} · ${st.local ? '本机' : st.repo}`;
  }

  function params(extra) {
    const q = new URLSearchParams();
    if (st.bind) {
      q.set('bind', '1');
      if (st.edit) q.set('edit', '1');
    } else if (st.local) {
      q.set('local', '1');
    } else {
      q.set('repo', st.repo);
      if (st.branch) q.set('branch', st.branch);
      q.set('path', st.path || 'lyra');
    }
    Object.keys(extra || {}).forEach((k) => q.set(k, extra[k]));
    return q.toString();
  }

  /* ---- 主流程 ---- */

  async function loadLocal() {
    st.bind = false;
    st.edit = false;
    setState('正在读这台设备上的作品 …');
    try {
      const d = await readLocal();
      st.groups = d.groups;
      st.payload = { works: d.works, blocks: d.blocks };
      st.source = 'local';
    } catch (e) {
      return setState('读不到这台设备上的作品。', String(e.message || e));
    }
    const want = new URLSearchParams(location.search).get('slug');
    if (want && liveWorks().some((w) => String(w.slug || w.id) === String(want))) openWork(want);
    else renderList();
  }

  async function load(keep) {
    if (st.busy) return;
    st.local = false;
    st.bind = false;
    st.edit = false;
    const repoEl = $('#fRepo');
    if (!st.repo || !/^[\w.-]+\/[\w.-]+$/.test(st.repo)) {
      showIntake(true);
      if (repoEl) {
        repoEl.classList.add('bad');
        repoEl.placeholder = '要写成 owner/repo';
        repoEl.focus();
      }
      return;
    }
    if (repoEl) repoEl.classList.remove('bad');
    st.busy = true;
    cfgSave();
    setState(`正在读取 <code>${esc(st.repo)}</code> …`);
    try {
      st.payload = await loadLibrary();
    } catch (e1) {
      try {
        st.payload = await loadFromMds();
      } catch (e2) {
        $('#footSrc').textContent = '';
        return setState(
          '读不到这个仓库里的 Lyra 备份。',
          [
            st.repo + ' · ' + st.path,
            st.token ? '已带令牌' : '未带令牌（私有仓库读不到）',
            '',
            String(e1.message || e1),
          ].join('\n')
        );
      }
    } finally {
      st.busy = false;
    }

    const want = new URLSearchParams(location.search).get('slug') || (keep && st.sel);
    if (want && liveWorks().some((w) => String(w.slug || w.id) === String(want))) openWork(want);
    else renderList();
  }

  /* ---- 绑定 ---- */

  function bind() {
    const saved = cfgLoad();
    const q = new URLSearchParams(location.search);

    st.local = q.get('local') === '1';
    st.bind = q.get('bind') === '1';
    st.edit = q.get('edit') === '1';        // 明确要改仓库时才摆卡片
    st.repo = q.get('repo') || saved.repo || '';
    st.branch = q.get('branch') || saved.branch || '';
    st.path = q.get('path') || saved.path || 'lyra';
    st.token = saved.token || '';

    $('#fRepo').value = st.repo;
    $('#fBranch').value = st.branch;
    $('#fPath').value = st.path;
    $('#fToken').value = st.token;

    /* 手机上默认把 GitHub 指南收起来：先把绑定这件事做完，想细看再展开 */
    const guide = $('#guide');
    if (guide && window.innerWidth <= 760) guide.removeAttribute('open');

    $('#srcForm').addEventListener('submit', (e) => {
      e.preventDefault();
      st.local = false;
      st.bind = false;
      st.edit = false;
      st.repo = $('#fRepo').value.trim();
      st.branch = $('#fBranch').value.trim();
      st.path = ($('#fPath').value.trim() || 'lyra').replace(/^\/+|\/+$/g, '');
      st.token = $('#fToken').value.trim();
      st.sel = null;
      st.payload = null;
      history.replaceState(null, '', '?' + params({}));
      load();
    });

    changeBtns().forEach((b) => b.addEventListener('click', () => { refreshLocal(); showIntake(true); }));

    /* 手机 / 平板换设备：把这份仓库记到这台机器上，带着它进写作台。
       令牌有意不搬——它属于设备，不属于稿子。 */
    $('#btnWrite').addEventListener('click', () => {
      if (st.local) return;              // 本机没有仓库可带
      try {
        localStorage.setItem('lyra/github', JSON.stringify({
          repo: st.repo, branch: st.branch, path: st.path || 'lyra',
          token: '', lastSha: '', lastAt: 0,
        }));
      } catch { /* 隐身模式写不进去，也不影响跳转 */ }
    });

    $('#fRepo').addEventListener('input', (e) => {
      e.target.classList.remove('bad');
      e.target.placeholder = 'owner/repo';
    });

    $('#tokBtn').addEventListener('click', () => {
      const row = $('#tokRow');
      row.hidden = !row.hidden;
      $('#tokBtn').classList.toggle('on', !row.hidden);
      if (!row.hidden) $('#fToken').focus();
    });

    $('#btnBack').addEventListener('click', () => {
      st.sel = null;
      history.replaceState(null, '', '?' + params({}));
      renderList();
      window.scrollTo({ top: 0 });
    });

    /* 没填过仓库、但这台设备自己有稿子：先给「本机」，别一上来就摆一张表单。
       手机上的「点开一篇 = 读」落到的就是这里。 */
    (async function start() {
      /* 地址里带了什么就做什么，绝不自作主张：
           ?bind=1   —— 绑仓库（顶栏「仓库」进来的就是这里）
           ?local=1  —— 读这台设备上的作品（手机点卡片走这条）
           ?repo=…   —— 读某个仓库
         都没有 → 就是绑定页。 */
      if (st.local) return loadLocal();
      /* 「仓库」= 仓库页：绑过就显示那个仓库的内容，没绑才摆绑定卡；
         要改仓库得走 ?bind=1&edit=1（列表头/正文上的「换仓库」）。 */
      if (st.bind && !st.edit && st.repo) return load();
      if (!st.bind && st.repo) return load();
      showIntake(true);
    })();
  }

  bind();
})();
