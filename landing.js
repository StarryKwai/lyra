/* Lyra · 作品展览
   只做一件事：把同一 IndexedDB（origin 相同，所以和 write.html 共用一份数据）里的作品
   排成一面墙。电脑上点任意一张进写作台改那一篇，手机上点开是读那一篇。
   —— 封面图只作为封面，页面主体是作品。 */

const DB_NAME = 'lyra';
const DB_VER = 2;

const $ = (s, r = document) => r.querySelector(s);
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

const state = { works: [], groups: [], blocks: [], filter: 'all' };

/* 手机端以阅读为主：窄屏（≤900）点开一篇是读，宽屏点开才是改。
   两边指向同一份数据，只是先落在哪一页不同。 */
const readingFirst = () => window.matchMedia('(max-width: 900px)').matches;

function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('works')) d.createObjectStore('works', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('blocks')) {
        const s = d.createObjectStore('blocks', { keyPath: 'id' });
        s.createIndex('workId', 'workId');
      }
      if (!d.objectStoreNames.contains('snapshots')) {
        const s = d.createObjectStore('snapshots', { keyPath: 'id' });
        s.createIndex('workId', 'workId');
      }
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('groups')) d.createObjectStore('groups', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

function countWords(s) {
  if (!s) return 0;
  const cjk = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const latin = (s.match(/[A-Za-z0-9]+(?:['\u2019-][A-Za-z0-9]+)*/g) || []).length;
  return cjk + latin;
}

/* 去掉行内标记，留纯文字做摘句 */
function plain(md) {
  return String(md || '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/\*([^*]*)\*/g, '$1')
    .replace(/~~([^~]*)~~/g, '$1');
}

function excerpt(blocks) {
  const parts = [];
  for (const b of blocks) {
    if (b.type === 'hr' || b.type === 'h1' || b.type === 'h2' || b.type === 'h3') continue;
    const t = plain(b.md).replace(/\s+/g, ' ').trim();
    if (t) parts.push(t);
    if (parts.length >= 2) break;
  }
  const s = parts.join(' ');
  return s.length > 108 ? s.slice(0, 108) + '…' : s;
}

function groupName(w) {
  const g = state.groups.find((x) => x.id === w.groupId);
  return g ? g.name : '未分类';
}

function fmtDate(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}`;
}

function sortedBlocks(workId) {
  return state.blocks
    .filter((b) => b.workId === workId)
    .sort((a, b) => (a.order || 0) - (b.order || 0));
}

/* ---- 每个分类一个星座色，暗色下发光、浅色下淡染 ---- */
const CAT_COLORS = [
  '#7B8CFF', // 星蓝
  '#E8758A', // 梅红
  '#5BC5C5', // 湖青
  '#E5A84B', // 琥珀
  '#B07CE8', // 紫藤
  '#6DBF8B', // 竹绿
  '#E88B6A', // 落日
  '#8BA8D0', // 月白
  '#C07BC8', // 藤紫
  '#C9A84C', // 秋叶
];

function catColor(w) {
  if (!w.groupId) return '#5A6270'; // 未分类 → 石墨灰
  const i = state.groups.findIndex((g) => g.id === w.groupId);
  return CAT_COLORS[(i >= 0 ? i : 0) % CAT_COLORS.length];
}

function renderChips() {
  const nav = $('#worksFilter');
  if (!nav) return;
  nav.innerHTML = '';
  const groupsWithWorks = state.groups.filter((g) => state.works.some((w) => w.groupId === g.id));
  const loose = state.works.filter((w) => !state.groups.some((g) => g.id === w.groupId));
  if (!state.works.length) { nav.hidden = true; return; }
  nav.hidden = false;

  const chip = (label, key, n) => {
    const b = document.createElement('button');
    b.className = 'chip' + (state.filter === key ? ' on' : '');
    b.type = 'button';
    b.innerHTML = '<span class="chip-name"></span><span class="chip-count"></span>';
    b.querySelector('.chip-name').textContent = label;
    b.querySelector('.chip-count').textContent = n || '';
    if (key === 'all') {
      b.style.setProperty('--chip-color', '#7B8CFF');
    } else if (key === '__loose') {
      b.style.setProperty('--chip-color', '#5A6270');
    } else {
      const gi = state.groups.findIndex((g) => g.id === key);
      b.style.setProperty('--chip-color', CAT_COLORS[(gi >= 0 ? gi : 0) % CAT_COLORS.length]);
    }
    b.addEventListener('click', () => { state.filter = key; renderChips(); renderCards(); });
    nav.appendChild(b);
  };

  chip('全部', 'all', state.works.length);
  groupsWithWorks.forEach((g) => chip(g.name, g.id, state.works.filter((w) => w.groupId === g.id).length));
  if (loose.length) chip('未分类', '__loose', loose.length);

  initChipDrag();
}

/* ---- 长按 chip 横向拖拽调整分类顺序 ---- */
let _chipDragCleanup = null;
function initChipDrag() {
  const nav = $('#worksFilter');
  if (!nav) return;
  if (_chipDragCleanup) _chipDragCleanup();
  let dragEl = null, startX = 0, pressTimer = null, dragging = false, moveArmed = false;

  const getChips = () => [...nav.querySelectorAll('.chip')];

  function onStart(e, chip) {
    if (chip.dataset.key === 'all' || chip.dataset.key === '__loose') return;
    const x = e.touches ? e.touches[0].clientX : e.clientX;
    startX = x;
    moveArmed = false;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      dragging = true;
      dragEl = chip;
      chip.classList.add('dragging');
      if (navigator.vibrate) navigator.vibrate(30);
    }, 500);
  }

  function onMove(e) {
    const x = e.touches ? e.touches[0].clientX : e.clientX;
    const dx = Math.abs(x - startX);
    if (!dragging) {
      /* 滑动超过 10px → 是滚动手势，取消长按计时器 */
      if (dx > 10) clearTimeout(pressTimer);
      return;
    }
    e.preventDefault();
    const delta = x - startX;
    dragEl.style.transform = `translateX(${delta}px) scale(1.08)`;
    dragEl.style.zIndex = '10';

    const chips = getChips().filter((c) => c !== dragEl && c.dataset.key !== 'all' && c.dataset.key !== '__loose');
    for (const other of chips) {
      const rect = other.getBoundingClientRect();
      const mid = rect.left + rect.width / 2;
      if (delta > 0 && x > mid && dragEl.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) {
        other.parentNode.insertBefore(other, dragEl);
        startX = x;
        dragEl.style.transform = 'scale(1.08)';
        break;
      }
      if (delta < 0 && x < mid && dragEl.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_PRECEDING) {
        other.parentNode.insertBefore(dragEl, other);
        startX = x;
        dragEl.style.transform = 'scale(1.08)';
        break;
      }
    }
  }

  function onEnd() {
    clearTimeout(pressTimer);
    if (dragging && dragEl) {
      dragEl.classList.remove('dragging');
      dragEl.style.transform = '';
      dragEl.style.zIndex = '';
      /* 把新顺序写回 state.groups 并持久化 */
      const order = getChips()
        .filter((c) => c.dataset.key && c.dataset.key !== 'all' && c.dataset.key !== '__loose')
        .map((c) => c.dataset.key);
      state.groups.sort((a, b) => {
        const ia = order.indexOf(a.id), ib = order.indexOf(b.id);
        return (ia >= 0 ? ia : 999) - (ib >= 0 ? ib : 999);
      });
      /* 持久化到 IndexedDB */
      try {
        openDB().then((db) => {
          const tx = db.transaction('groups', 'readwrite');
          state.groups.forEach((g, i) => { g.order = i; tx.objectStore('groups').put(g); });
          tx.oncomplete = () => db.close();
        }).catch(() => {});
      } catch {}
    }
    dragging = false;
    dragEl = null;
  }

  /* 绑事件（鼠标+触摸） */
  getChips().forEach((chip) => {
    chip.dataset.key = chip.querySelector('.chip-name')?.textContent || '';
    /* 从 state.groups 反查 key */
    const all = state.groups.find((g) => g.name === chip.querySelector('.chip-name')?.textContent);
    if (all) chip.dataset.key = all.id;

    chip.addEventListener('mousedown', (e) => onStart(e, chip));
    chip.addEventListener('touchstart', (e) => onStart(e, chip), { passive: true });
  });
  document.addEventListener('mousemove', onMove);
  document.addEventListener('touchmove', onMove, { passive: false });
  document.addEventListener('mouseup', onEnd);
  document.addEventListener('touchend', onEnd);
  _chipDragCleanup = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('touchmove', onMove);
    document.removeEventListener('mouseup', onEnd);
    document.removeEventListener('touchend', onEnd);
  };
}

/* ---- 仓库内容自动拉取：远端独有的稿子进作品墙，标「仓库」角标 ---- */
async function fetchRemoteWorks() {
  /* 配置来源优先级：写作台同步设置 > 只读页保存的仓库 > URL 参数 */
  let cfg = {};
  try { cfg = JSON.parse(localStorage.getItem('lyra/github') || '{}'); } catch {}
  if (!cfg.repo) {
    try {
      const r = JSON.parse(localStorage.getItem('lyra/read') || '{}');
      if (r.repo) cfg = { repo: r.repo, branch: r.branch || 'main', path: r.path || 'lyra', token: r.token || '' };
    } catch {}
  }
  if (!cfg.repo) {
    const m = location.search.match(/repo=([^&]+)/);
    if (m) cfg = { repo: decodeURIComponent(m[1]), branch: 'main', path: 'lyra', token: '' };
  }
  if (!cfg.repo) return;

  const path = (cfg.path || 'lyra').replace(/^\/+|\/+$/g, '');
  const branch = cfg.branch || 'main';
  const RAW = 'https://raw.githubusercontent.com';
  const CDN = 'https://cdn.jsdelivr.net/gh';

  let payload = null;

  /* 私有仓库：raw / jsDelivr 都读不到，必须走 GitHub API 带令牌 */
  if (cfg.token) {
    try {
      const api = `https://api.github.com/repos/${cfg.repo}/contents/${path}/library.json?ref=${encodeURIComponent(branch)}`;
      const r = await fetch(api, {
        headers: { accept: 'application/vnd.github.raw+json', authorization: 'Bearer ' + cfg.token },
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        const p = JSON.parse(await r.text());
        if (p && Array.isArray(p.works)) payload = p;
      }
    } catch { /* 落到公开仓库路径 */ }
  }

  /* 公开仓库：raw → jsDelivr 兜底 */
  if (!payload) {
    const urls = [`${RAW}/${cfg.repo}/${branch}/${path}/library.json`];
    if (!cfg.token) urls.push(`${CDN}/${cfg.repo}@${branch}/${path}/library.json`);
    for (const url of urls) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
        if (!r.ok) continue;
        const p = await r.json();
        if (p && Array.isArray(p.works)) { payload = p; break; }
      } catch { /* try next */ }
    }
  }
  if (!payload) return;

  const localSlugs = new Set(state.works.map((w) => w.slug || w.id));
  let added = 0;
  for (const rw of payload.works) {
    const key = rw.slug || rw.id;
    if (localSlugs.has(key)) continue;
    const blocks = (payload.blocks || []).filter((b) => b.workId === rw.id);
    state.works.push({ ...rw, _remote: true, _blocks: blocks });
    blocks.forEach((b) => state.blocks.push({ ...b, _remote: true }));
    added++;
  }

  /* 远端的分组合并进来（重名的跳过） */
  const localGnames = new Set(state.groups.map((g) => g.name));
  for (const g of payload.groups || []) {
    if (!localGnames.has(g.name)) state.groups.push(g);
  }

  if (added > 0) {
    state.works.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    renderStat();
    renderChips();
    renderCards();
  }
}

/* 把远端一篇稿子导入本地 IndexedDB，然后打开写作台 */
async function importRemoteWork(w) {
  const blocks = w._blocks || state.blocks.filter((b) => b.workId === w.id);
  try {
    const db = await openDB();
    const tx = db.transaction(['works', 'blocks'], 'readwrite');
    const workCopy = { id: w.id, slug: w.slug, title: w.title, author: w.author || '', groupId: w.groupId || null, createdAt: w.createdAt || Date.now(), updatedAt: Date.now() };
    tx.objectStore('works').put(workCopy);
    blocks.forEach((b) => {
      tx.objectStore('blocks').put({ ...b, workId: w.id, updatedAt: Date.now() });
    });
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
    location.href = `write.html?id=${encodeURIComponent(w.id)}`;
  } catch (e) {
    alert('导入失败：' + (e.message || e));
  }
}

function renderCards() {
  const grid = $('#worksGrid');
  const empty = $('#worksEmpty');
  if (!grid) return;

  const list = state.works.filter((w) => {
    if (state.filter === 'all') return true;
    if (state.filter === '__loose') return !state.groups.some((g) => g.id === w.groupId);
    return w.groupId === state.filter;
  });

  grid.innerHTML = '';
  grid.classList.remove('on');

  if (!list.length) {
    empty.hidden = false;
    grid.hidden = true;
    return;
  }
  empty.hidden = true;
  grid.hidden = false;

  list.forEach((w, i) => {
    const blocks = sortedBlocks(w.id);
    const words = blocks.reduce((n, b) => n + countWords(b.md), 0);
    const paras = blocks.filter((b) => b.type !== 'hr').length;

    const a = document.createElement('a');
    a.className = 'wk' + (w._remote ? ' wk-remote' : '');
    /* 本机稿：手机上点开是「读」，电脑上点开才是「改」。
       仓库稿：点开先导入本机再进写作台。 */
    if (w._remote) {
      a.href = '#';
      a.addEventListener('click', (e) => { e.preventDefault(); importRemoteWork(w); });
    } else {
      a.href = readingFirst()
        ? `read.html?local=1&slug=${encodeURIComponent(w.slug || w.id)}`
        : `write.html?id=${encodeURIComponent(w.id)}`;
    }
    a.style.transitionDelay = Math.min(i * 45, 400) + 'ms';
    a.innerHTML = '<span class="wk-cat"></span><h3 class="wk-title"></h3>'
      + '<p class="wk-ex"></p><span class="wk-meta"></span><span class="wk-go">→</span>';
    a.style.setProperty('--cat-color', catColor(w));

    a.querySelector('.wk-cat').textContent = groupName(w);
    if (w._remote) {
      const badge = document.createElement('span');
      badge.className = 'wk-badge';
      badge.textContent = '仓库';
      a.querySelector('.wk-cat').appendChild(badge);
    }
    a.querySelector('.wk-title').textContent = w.title || '无题';
    a.querySelector('.wk-ex').textContent = excerpt(blocks) || '（还没有正文）';
    a.querySelector('.wk-meta').textContent =
      `${words.toLocaleString('zh-CN')} 字 · ${paras} 段 · ${fmtDate(w.updatedAt || w.createdAt)}`;
    if (readingFirst()) a.querySelector('.wk-go').textContent = '读';
    grid.appendChild(a);
  });

  requestAnimationFrame(() => grid.classList.add('on'));
}

function renderStat() {
  const el = $('#coverStat');
  const meta = $('#worksMeta');
  if (!state.works.length) {
    if (el) el.textContent = '';
    if (meta) meta.textContent = '';
    return;
  }
  const total = state.blocks.reduce((n, b) => n + countWords(b.md), 0);
  const latest = state.works.reduce((a, b) => Math.max(a, b.updatedAt || b.createdAt || 0), 0);
  const line = `已写 ${state.works.length} 篇 · 约 ${total.toLocaleString('zh-CN')} 字 · 最近 ${fmtDate(latest)}`;
  if (el) el.textContent = line;
  if (meta) meta.textContent = `${state.works.length} 篇 · 约 ${total.toLocaleString('zh-CN')} 字`;
}

/* 顶栏只在滑出封面之后才落细线、起雾。
   封面是整幅夜空，顶栏浮在深色上是浅字；一进作品区（纸白）就得换回白底深墨，
   所以判据不是滚了几个像素，而是封面底边是否已经到了顶栏跟前。 */
function watchScroll() {
  const nav = $('#sitenav');
  if (!nav) return;
  const cover = $('#cover');
  const works = $('#works');
  if (!cover || !works) return;

  /* 单向滚动：自然滑动，完全滑过封面后才锁定到作品区。
     锁状态用 html.scroll-locked 标记，navHash 里点品牌时清除。 */
  const on = () => {
    const bottom = cover.getBoundingClientRect().bottom;
    nav.classList.toggle('scrolled', bottom <= 58);
    document.documentElement.classList.toggle('moved', window.scrollY > 40);

    /* 封面完全滑出视口 → 锁定 */
    if (!document.documentElement.classList.contains('scroll-locked') && bottom <= 0) {
      document.documentElement.classList.add('scroll-locked');
    }
  };

  /* 锁定后拦截向上滚轮 */
  const blockUp = (e) => {
    if (!document.documentElement.classList.contains('scroll-locked')) return;
    if (e.deltaY < 0) { e.preventDefault(); e.stopPropagation(); }
  };

  /* 锁定后拦截触摸上滑 */
  const blockTouchUp = (e) => {
    if (!document.documentElement.classList.contains('scroll-locked') || !e.touches) return;
    const curY = e.touches[0].clientY;
    if (curY > blockTouchUp._lastY) e.preventDefault();
    blockTouchUp._lastY = curY;
  };

  on();
  window.addEventListener('scroll', on, { passive: true });
  window.addEventListener('resize', on);
  window.addEventListener('wheel', blockUp, { passive: false, capture: true });
  window.addEventListener('touchmove', blockTouchUp, { passive: false, capture: true });
  blockTouchUp._lastY = 0;
  window.addEventListener('touchstart', (e) => {
    if (e.touches) blockTouchUp._lastY = e.touches[0].clientY;
  }, { passive: true, capture: true });
}

/* 「Lyra」= 封面，「作品」= 作品区：两个入口各做一件事。
   同一页里再点一次不该没反应（地址没变，浏览器不会重跳），所以自己接管。 */
function navHash() {
  const goTo = (id, smooth) => {
    const el = document.getElementById(id);
    if (!el) return;
    /* 点品牌/封面 → 解除单向滚动锁 */
    if (id === 'cover') document.documentElement.classList.remove('scroll-locked');
    const top = id === 'cover' ? 0 : Math.max(0, el.getBoundingClientRect().top + window.scrollY);
    try { window.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' }); }
    catch { window.scrollTo(0, top); }
  };

  document.querySelectorAll('.sn-brand, .sn-link').forEach((a) => {
    const href = a.getAttribute('href') || '';
    const m = href.match(/^(?:index\.html)?#(.+)$/);
    if (!m) return;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const id = m[1];
      goTo(id, true);
      history.replaceState(null, '', '#' + id);
    });
  });

  /* 从别的页面点「作品」过来时，别让 smooth 从封面慢慢爬，直接落位 */
  const hash = (location.hash || '').replace('#', '');
  if (hash) requestAnimationFrame(() => goTo(hash, false));
}

/* ---- 主页新建项目 / 新建作品 ---- */

async function newProject() {
  showInputDialog('新建项目', '项目名称（如：诗、散文、随笔、纪念……）', (name) => {
    if (!name || !name.trim()) return;
    createProject(name.trim());
  });
}

/* 简洁输入弹窗（替代丑陋的 prompt） */
function showInputDialog(title, placeholder, onOk) {
  const old = $('#inputDialog');
  if (old) old.remove();
  const div = document.createElement('div');
  div.className = 'input-dialog';
  div.id = 'inputDialog';
  div.innerHTML = `
    <div class="input-box">
      <h4>${title}</h4>
      <input class="input-field" placeholder="${placeholder}" spellcheck="false">
      <div class="input-btns">
        <button class="input-cancel">取消</button>
        <button class="input-ok">确定</button>
      </div>
    </div>`;
  document.body.appendChild(div);
  const input = div.querySelector('.input-field');
  const close = () => div.remove();
  div.querySelector('.input-ok').addEventListener('click', () => { onOk(input.value); close(); });
  div.querySelector('.input-cancel').addEventListener('click', close);
  div.addEventListener('click', (e) => { if (e.target === div) close(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { onOk(input.value); close(); }
    if (e.key === 'Escape') close();
  });
  input.focus();
}

async function createProject(name) {
  try {
    const db = await openDB();
    const g = { id: 'g-' + Date.now().toString(36), name: name, order: state.groups.length, createdAt: Date.now() };
    await req(db.transaction('groups', 'readwrite').objectStore('groups').put(g));
    db.close();
    state.groups.push(g);
    renderChips();
    renderCards();
    renderStat();
  } catch (e) {
    alert('创建失败：' + (e.message || e));
  }
}

/* Markdown 模板——以旧作为例，分类=项目名，含 tags、示例、提示 */
function buildTemplateBlocks(workId) {
  const now = Date.now();
  const mk = (type, md, order) => ({
    id: 'b-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
    workId, type, md, order, tags: [], status: 'draft', createdAt: now, updatedAt: now,
  });
  return [
    mk('h1', '标题写在这里', 0),
    mk('note', '※ 提示：标题简洁有力，一到十二字最好。改完标题记得改正文内容。', 1),
    mk('p', '这里是正文开头。清早从镇上出发时，雾还没散——用这样的细节把读者带进你的文字里。', 2),
    mk('p', '继续写下去。每按一次回车就是新的一段，边写边自动保存。', 3),
    mk('quote', '也可以引用一段话——别人的文字、电影台词、或者自己以前写过的句子。', 4),
    mk('hr', '', 5),
    mk('h2', '新的一节', 6),
    mk('note', '※ 分隔线（---）把文章分成不同的场次。标题（## / ###）让结构清晰。', 7),
    mk('p', '在这一节里写下去。写完之后，右上角「导出」可以存为 Markdown 文件。', 8),
    mk('note', '※ 导出格式包含 front matter（标题/作者/日期/分类/标签），可直接导入 Hexo、Hugo 等博客系统。', 9),
    mk('p', '写作小技巧：\n**加粗** 强调重点。\n*斜体* 表示语气。\n`代码` 标记专有名词。', 10),
  ];
}

async function newWorkFromHome() {
  try {
    const db = await openDB();
    const w = {
      id: 'w-' + Date.now().toString(36),
      slug: 'new-' + Date.now().toString(36),
      title: '无题',
      author: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await req(db.transaction('works', 'readwrite').objectStore('works').put(w));
    const blocks = buildTemplateBlocks(w.id);
    const btx = db.transaction('blocks', 'readwrite');
    const bs = btx.objectStore('blocks');
    blocks.forEach((b) => bs.put(b));
    await new Promise((res, rej) => { btx.oncomplete = res; btx.onerror = () => rej(btx.error); });
    db.close();
    location.href = 'write.html?id=' + encodeURIComponent(w.id);
  } catch (e) {
    alert('创建失败：' + (e.message || e));
  }
}

(async function boot() {
  requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.add('ready')));

  try {
    const db = await openDB();
    const works = await req(db.transaction('works').objectStore('works').getAll());
    state.groups = await req(db.transaction('groups').objectStore('groups').getAll());
    state.blocks = await req(db.transaction('blocks').objectStore('blocks').getAll());
    state.works = works
      .filter((w) => !w.deletedAt)
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    db.close();
  } catch (e) {
    state.works = [];
  }

  renderStat();
  renderChips();
  renderCards();
  watchScroll();
  navHash();

  /* 自动拉取仓库里远端独有的稿子（不覆盖本地） */
  fetchRemoteWorks().catch(() => {});

  /* 主页新建按钮 */
  const btnProj = $('#btnNewProject');
  const btnWork = $('#btnNewWorkHome');
  if (btnProj) btnProj.addEventListener('click', newProject);
  if (btnWork) btnWork.addEventListener('click', newWorkFromHome);

  /* 横竖屏 / 窗口宽度变了，「点开是读还是改」跟着变，卡片链接要重算 */
  const mq = window.matchMedia('(max-width: 900px)');
  if (mq.addEventListener) mq.addEventListener('change', () => renderCards());
})();
