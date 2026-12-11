/* Lyra · 本地优先的写作台 · v0.6
   写作区是一整篇连续文档（类 WPS / Word）：回车即新段，退格即并段。
   **粗体** / *斜体* / `代码` 在正文里边写边生效，但数据真源仍是带标记的 Markdown。
   左栏改为可收缩的一级分类栏（类 Ulysses）；右栏是 Word 式导航窗格。
   云端备份走 GitHub Git Data API，一次提交改完所有文件，冲突必先问人。 */

const DB_NAME = 'lyra';
const DB_VER = 2;
const UI_KEY = 'lyra/ui';
const TODAY_KEY = 'lyra/today';
const THEME_VER_KEY = 'lyra/theme-ver';
const FONT_VER_KEY = 'lyra/font-ver';
const THEME_LABEL = { sky: '夜空', paper: '纸白', night: '墨黑', sepia: '旧纸' };

const $ = (s, r = document) => r.querySelector(s);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const now = () => Date.now();

const state = {
  db: null,
  works: [],
  trash: [],
  groups: [],
  workId: null,
  blocks: [],
  dirty: new Set(),
  structDirty: false,
  saveTimer: null,
  view: 'edit',
  collapsed: new Set(),
  openGroups: new Set(),
  navQuery: '',
  pick: 'all',
  handleId: null,
  composing: false,
  activeId: null,
  syncBusy: false,
};

const FONT_STACKS = {
  yahei: '"MiSans VF", "MiSans", "Microsoft YaHei", "微软雅黑", sans-serif',
  song: '"Source Han Serif SC", "Noto Serif SC", "Songti SC", "STSong", SimSun, Georgia, serif',
  kai: '"Kaiti SC", "STKaiti", "KaiTi", "楷体", STKaiti, serif',
  hei: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif',
  fang: '"FangSong", "STFangsong", "仿宋", FangSong_GB2312, serif',
  system: 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
};

const FONT_NAMES = {
  yahei: 'MiSans', song: '宋体 · 衬线', kai: '楷体', hei: '黑体 · 无衬线', fang: '仿宋', system: '系统默认',
};

const TYPO_DEFAULT = {
  font: 'yahei', size: 20, lh: 1.95, ls: 0.015, indent: 2, gap: 0, width: 680, typewriter: true,
};

const ui = Object.assign(
  { theme: 'paper', goal: 800, shut: {}, syncOpen: false, hints: {}, typeOpen: true, shutProj: false, shutWork: false },
  TYPO_DEFAULT,
  JSON.parse(localStorage.getItem(UI_KEY) || '{}')
);
/* 主题默认「纸白」这一版：旧存档里被翻到夜空的一次性搬回浅色，
   之后用户自己点顶栏那颗按钮切到哪套就记哪套，不再被改。 */
if (localStorage.getItem(THEME_VER_KEY) !== '3') {
  ui.theme = 'paper';
  localStorage.setItem(THEME_VER_KEY, '3');
}
if (!ui.shut) ui.shut = {};
if (!ui.hints) ui.hints = {};
// 旧版只存过 serif / sans 两个值，迁移到字体族
if (ui.font === 'serif') ui.font = 'song';
if (ui.font === 'sans') ui.font = 'hei';
/* 默认字体换「雅黑」这一版：一次性把字号也提到 20，
   之后用户自己改了就记用户的，不再被动。 */
if (localStorage.getItem(FONT_VER_KEY) !== '1') {
  ui.font = 'yahei';
  ui.size = 20;
  localStorage.setItem(FONT_VER_KEY, '1');
}

/* ---------- 崩溃可见化 ---------- */

function showCrash(msg) {
  let el = document.querySelector('.crash');
  if (!el) {
    el = document.createElement('div');
    el.className = 'crash';
    document.body.appendChild(el);
  }
  el.textContent += msg + '\n';
}

window.addEventListener('error', (e) => showCrash('运行出错：' + (e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => showCrash('异步出错：' + (e.reason && e.reason.message ? e.reason.message : e.reason)));

/* ---------- IndexedDB ---------- */

function openDB() {
  return new Promise((res, rej) => {
    let settled = false;
    const finish = (fn, v) => { if (!settled) { settled = true; fn(v); } };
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
    r.onsuccess = () => finish(res, r.result);
    r.onerror = () => finish(rej, r.error);
    /* 被其他标签页占用时不能一直挂着，否则整个 boot 卡死、按钮全不响应 */
    r.onblocked = () => {
      console.warn('[Lyra] IndexedDB 被其他标签页占用，请关闭其他 Lyra 页面后刷新');
    };
    setTimeout(() => {
      if (!settled) finish(rej, new Error('数据库打开超时：请关闭其他 Lyra 标签页后刷新'));
    }, 8000);
  });
}

const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

const dbAll = (store) => req(state.db.transaction(store).objectStore(store).getAll());
const dbPut = (store, val) => req(state.db.transaction(store, 'readwrite').objectStore(store).put(val));
const dbDel = (store, key) => req(state.db.transaction(store, 'readwrite').objectStore(store).delete(key));
const dbGet = (store, key) => req(state.db.transaction(store).objectStore(store).get(key));

/* ---------- model ---------- */

const LEVEL = { h1: 1, h2: 2, h3: 3 };
const isHead = (t) => t === 'h1' || t === 'h2' || t === 'h3';
const TYPE_LABEL = { p: '正文', h1: '一级标题', h2: '二级标题', h3: '三级标题', quote: '引用', note: '注', hr: '分隔线' };

/* =========================================================
   行内标记：Markdown 是真源，DOM 只是渲染
   ---------------------------------------------------------
   为什么这样做：数据必须能原样导出成 md，所以段落里存的永远是 `**这样**`；
   但 DOM 里渲染成 <strong>，看得见粗细，看不见星号。
   光标不丢的做法：改动前后都用「可见字符偏移」定位——星号不计宽，所以偏移不变。
   ========================================================= */

const TAG_OF = { strong: 'strong', em: 'em', code: 'code', del: 'del' };
const WRAP_OF = { STRONG: '**', B: '**', EM: '*', I: '*', CODE: '`', DEL: '~~', S: '~~' };

/* 把 md 切成「文字 / 加粗 / 斜体 / 代码 / 删除线」的记号；未闭合的一律当普通文字 */
function tokenizeInline(src) {
  const s = String(src || '');
  const out = [];
  let buf = '';
  const flush = () => {
    if (buf) { out.push({ kind: 'text', raw: buf, inner: buf, open: 0 }); buf = ''; }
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
        const raw = s.slice(i, close + 7);
        out.push({ kind: 'color', color: m[1], raw, inner: s.slice(i + m[0].length, close), open: m[0].length });
        i = close + 7;
        continue;
      }
    }
    if (c === '`') {
      const j = hit(i + 1, '`');
      if (j > i + 1) { flush(); out.push({ kind: 'code', raw: s.slice(i, j + 1), inner: s.slice(i + 1, j), open: 1 }); i = j + 1; continue; }
    }
    if (c === '*' && s[i + 1] === '*') {
      const j = hit(i + 2, '**');
      if (j > i + 2) { flush(); out.push({ kind: 'strong', raw: s.slice(i, j + 2), inner: s.slice(i + 2, j), open: 2 }); i = j + 2; continue; }
    }
    if (c === '~' && s[i + 1] === '~') {
      const j = hit(i + 2, '~~');
      if (j > i + 2) { flush(); out.push({ kind: 'del', raw: s.slice(i, j + 2), inner: s.slice(i + 2, j), open: 2 }); i = j + 2; continue; }
    }
    if (c === '*' && s[i + 1] !== '*') {
      const j = hit(i + 1, '*');
      if (j > i + 1 && s[j + 1] !== '*') { flush(); out.push({ kind: 'em', raw: s.slice(i, j + 1), inner: s.slice(i + 1, j), open: 1 }); i = j + 1; continue; }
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

/* 颜色值归一成 #rrggbb（浏览器 style.color 常给 rgb(...)） */
function rgbToHex(v) {
  const s = String(v || '').trim();
  if (/^#[0-9A-Fa-f]{3,8}$/.test(s)) return s.toLowerCase();
  const m = s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return '';
  return '#' + [1, 2, 3].map((i) => Number(m[i]).toString(16).padStart(2, '0')).join('');
}

/* DOM → md；limit 为「可见字符偏移」时，顺带算出该位置的 md 偏移 */
function serializePara(el, limit) {
  let md = '';
  let count = 0;
  let at = null;
  (function walk(node) {
    const kids = node.childNodes;
    for (let i = 0; i < kids.length; i++) {
      if (limit != null && at === null && count >= limit) at = md.length;
      const c = kids[i];
      if (c.nodeType === 3) {
        const v = c.nodeValue || '';
        if (limit != null && at === null && count + v.length >= limit) {
          const k = limit - count;
          md += v.slice(0, k);
          at = md.length;
          md += v.slice(k);
          count += v.length;
          continue;
        }
        md += v;
        count += v.length;
      } else if (c.nodeName === 'BR') {
        md += '\n';
        count += 1;
        if (limit != null && at === null && count >= limit) at = md.length;
      } else if (c.nodeType === 1) {
        const col = (c.nodeName === 'SPAN' && c.style && c.style.color) ? rgbToHex(c.style.color) : '';
        if (col) {
          md += '<span style="color:' + col + '">';
          walk(c);
          md += '</span>';
        } else {
          const w = WRAP_OF[c.nodeName] || '';
          md += w;
          walk(c);
          md += w;
        }
      }
    }
  })(el);
  if (limit != null && at === null) at = md.length;
  return { md: md.replace(/\u00a0/g, ' ').replace(/\u200b/g, ''), at };
}

function nodeWidth(n) {
  if (!n) return 0;
  if (n.nodeType === 3) return (n.nodeValue || '').length;
  if (n.nodeName === 'BR') return 1;
  let w = 0;
  (function walk(x) {
    for (const c of x.childNodes) {
      if (c.nodeType === 3) w += (c.nodeValue || '').length;
      else if (c.nodeName === 'BR') w += 1;
      else if (c.nodeType === 1) walk(c);
    }
  })(n);
  return w;
}

/* 光标当前在段落里的「可见字符偏移」，与 serializePara 的口径一致 */
function textOffsetAt(el, range) {
  const sc = range.startContainer;
  const so = range.startOffset;
  let count = 0;
  let res = null;
  (function walk(node) {
    if (res !== null) return;
    if (node === sc) {
      if (node.nodeType === 3) { res = count + so; return; }
      const kids = node.childNodes;
      for (let i = 0; i < so && i < kids.length; i++) count += nodeWidth(kids[i]);
      res = count;
      return;
    }
    if (node.nodeType === 3) { count += (node.nodeValue || '').length; return; }
    if (node.nodeName === 'BR') { count += 1; return; }
    if (node.nodeType === 1) {
      for (const c of node.childNodes) { walk(c); if (res !== null) return; }
    }
  })(el);
  return res === null ? count : res;
}

/* md 偏移 → 可见字符偏移（星号、反引号不占宽） */
function mdToTextOffset(md, mdOff) {
  let mp = 0;
  let dp = 0;
  for (const t of tokenizeInline(md)) {
    if (mdOff <= mp + t.raw.length) {
      const inRaw = mdOff - mp;
      if (t.kind === 'text') return dp + inRaw;
      if (inRaw <= t.open) return dp;
      return dp + Math.min(t.inner.length, inRaw - t.open);
    }
    mp += t.raw.length;
    dp += t.inner.length;
  }
  return dp;
}

function setParaHtml(p, md) {
  p.innerHTML = inlineHtml(md);
}

/* 只对光标所在段做一次「重绘成粗体/斜体」，并且只在 HTML 真变了的时候动 DOM */
function decorate(p) {
  if (!p || state.composing || state.view !== 'edit') return;
  if (p.dataset.type === 'hr') return;
  const b = blockAt(p.dataset.id);
  if (!b) return;
  const html = inlineHtml(b.md);
  if (p.innerHTML === html) return;
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return;
  const r = sel.getRangeAt(0);
  if (!r.collapsed || !p.contains(r.startContainer)) return;
  const mdOff = serializePara(p, textOffsetAt(p, r)).at;
  p.innerHTML = html;
  placeCaret(p, mdToTextOffset(b.md, mdOff));
}

function decorateAll() {
  [...editorEl().children].forEach((el) => {
    if (!el.classList.contains('para') || el.dataset.type === 'hr') return;
    const b = blockAt(el.dataset.id);
    if (!b) return;
    const html = inlineHtml(b.md);
    if (el.innerHTML !== html) el.innerHTML = html;
  });
}

function mkBlock(md = '', type = 'p') {
  return { id: uid(), workId: state.workId, type, md, order: 0, tags: [], status: 'draft', createdAt: now(), updatedAt: now() };
}

function currentWork() {
  return state.works.find((w) => w.id === state.workId) || null;
}

function blockAt(id) {
  return state.blocks.find((b) => b.id === id) || null;
}

function countWords(s) {
  if (!s) return 0;
  if (/^!\[[^\]]*\]\([^)]+\)\s*$/.test(s.trim())) return 0;
  const cjk = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const latin = (s.match(/[A-Za-z0-9]+(?:['\u2019-][A-Za-z0-9]+)*/g) || []).length;
  return cjk + latin;
}

function totalWords() {
  return state.blocks.reduce((n, b) => (b.type === 'img' ? n : n + countWords(b.md)), 0);
}

/* ---------- seed ---------- */

/* 引导稿内容在 seedIfEmpty 里直接内联，不再用独立常量 */

async function seedIfEmpty() {
  const flag = await dbGet('meta', 'seeded');
  if (flag) return;
  await dbPut('meta', { key: 'seeded', at: now() });
  if (state.works.length) return;
  /* 引导稿：写作教程 + 功能说明，永远置顶 */
  const w = { id: uid(), slug: 'first-guide', title: '第一次写作前，可以看看这个。', author: '', createdAt: now(), updatedAt: now(), sample: true, pinned: true };
  const blocks = [
    { type: 'h1', md: '欢迎来到 Lyra' },
    { type: 'p', md: '这是一个安静的写作空间。没有广告，没有推荐，只有你和你的文字。' },
    { type: 'quote', md: '写作不是要写得好，而是要开始写。' },
    { type: 'h1', md: '怎么写一篇' },
    { type: 'h2', md: '标题写在这里' },
    { type: 'note', md: '※ 提示：标题简洁有力，一到十二字最好。改完标题记得改正文内容。' },
    { type: 'p', md: '这里是正文开头。清早从镇上出发时，雾还没散——用这样的细节把读者带进你的文字里。' },
    { type: 'p', md: '继续写下去。每按一次回车就是新的一段，边写边自动保存。' },
    { type: 'quote', md: '也可以引用一段话——别人的文字、电影台词、或者自己以前写过的句子。' },
    { type: 'hr', md: '' },
    { type: 'h2', md: '新的一节' },
    { type: 'note', md: '※ 分隔线（---）把文章分成不同的场次。标题（## / ###）让结构清晰。' },
    { type: 'p', md: '在这一节里写下去。写完之后，右上角「导出」可以存为 Markdown 文件。' },
    { type: 'h1', md: '写作小技巧' },
    { type: 'p', md: '**加粗** 强调重点。\n*斜体* 表示语气。\n`代码` 标记专有名词。' },
    { type: 'h1', md: '这些功能你可能用得到' },
    { type: 'p', md: '**排版**：右侧面板可以调字体、字号、行距、缩进——怎么舒服怎么来。' },
    { type: 'p', md: '**保存**：不用手动保存，停手半秒就自动存好了。关掉浏览器也不丢。' },
    { type: 'p', md: '**导出**：顶栏「导出」可以下载 Markdown 文件，或者整个文库的 ZIP 备份。导出格式包含 front matter（标题/作者/日期/分类/标签），可直接导入 Hexo、Hugo 等博客系统。' },
    { type: 'p', md: '**同步**：点右上角「同步」，可以绑定 GitHub 仓库或者登录云账号，换设备也能接着写。' },
    { type: 'hr', md: '' },
    { type: 'note', md: '※ 这篇是引导稿，读完可以删掉。删掉后不会再出现。新建的作品是空白的，直接开写。' },
  ].map((s) => ({ ...mkBlock(s.md, s.type), workId: w.id }));
  blocks.forEach((b, i) => (b.order = i));
  for (const b of blocks) await dbPut('blocks', b);
  await dbPut('works', w);
  state.works = [w];
}

/* 早期版本种下的那篇示例没有 sample 标记，按 slug 认一次补上。
   slug 只在建这篇时写过（改名不会变），补完就写 meta 标记，此后不再动它 ——
   用户把它改名当成自己的稿子，也不会被重新标成示例。 */
async function markSample() {
  if (await dbGet('meta', 'sampleTagged')) return;
  await dbPut('meta', { key: 'sampleTagged', at: now() });
  const w = state.works.find((x) => (x.slug === 'first-guide' || x.slug === 'shan-zhong-yi-ri') && !x.sample);
  if (!w) return;
  w.sample = true;
  w.pinned = true;
  await dbPut('works', w);
}

/* ---------- load ---------- */

async function loadWorks() {
  const all = await dbAll('works');
  state.works = all.filter((w) => !w.deletedAt).sort((a, b) => b.updatedAt - a.updatedAt);
  state.trash = all.filter((w) => w.deletedAt).sort((a, b) => b.deletedAt - a.deletedAt);
}

async function openWork(id) {
  await flush();
  state.workId = id;
  const all = await req(
    state.db.transaction('blocks').objectStore('blocks').index('workId').getAll(id)
  );
  state.blocks = all.sort((a, b) => (a.order || 0) - (b.order || 0));

  // v0.2 的单级标题统一迁移成一级标题
  let migrated = false;
  state.blocks.forEach((b) => { if (b.type === 'h') { b.type = 'h1'; migrated = true; } });
  if (!state.blocks.length) state.blocks = [mkBlock('', 'p')];
  state.blocks.forEach((b, i) => (b.order = i));

  state.dirty.clear();
  state.collapsed.clear();
  state.activeId = null;
  if (migrated) state.structDirty = true;

  const inPick = pickWorks(state.pick).some((x) => x.id === id);
  if (!inPick) state.pick = 'all';

  renderEditor();
  renderWorks();
  renderSnaps();
  renderOutline();
  renderStats();
  renderMeta();
  renderGoal();
  renderManuscript();
  histReset();
  setView('edit');
  $('.stage').scrollTop = 0;
  closeDrawers();      // 手机上选完一篇就把抽屉收回去，正文直接露出
}

/* ---------- persist ---------- */

function markStruct() {
  state.structDirty = true;
  scheduleSave();
}

function touch(b) {
  b.updatedAt = now();
  state.dirty.add(b.id);
  if (currentWork()) currentWork().updatedAt = now();
  scheduleSave();
}

function scheduleSave() {
  setSaveState('busy');
  scheduleHist();
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(flush, 320);
}

async function flush() {
  clearTimeout(state.saveTimer);
  if (!state.dirty.size && !state.structDirty) return;
  const w = currentWork();
  try {
    const tx = state.db.transaction(['blocks', 'works'], 'readwrite');
    const bs = tx.objectStore('blocks');
    if (state.structDirty) {
      state.blocks.forEach((b, i) => { b.order = i; bs.put(b); });
    } else {
      state.dirty.forEach((id) => { const b = blockAt(id); if (b) bs.put(b); });
    }
    if (w) tx.objectStore('works').put(w);
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    state.dirty.clear();
    state.structDirty = false;
    setSaveState('saved', new Date());
    renderStats();
    /* 通知云模块：本地已落盘，可触发自动云备份 */
    window.dispatchEvent(new CustomEvent('lyra:saved'));
    scheduleAutoPush();
  } catch (e) {
    setSaveState('fail');
    console.error(e);
  }
}

/* 自动 GitHub 推送：仅在「没登云账号、但绑了仓库」时启用（云账号优先） */
let autoPushTimer = null;
let autoPushBusy = false;

function scheduleAutoPush() {
  const cfg = syncCfg();
  if (!cfg.repo || !cfg.token) return;
  /* 登录云账号时，由 cloud.js 在云端备份成功后统一调度 GitHub 推送，
     这里不再重复排期，避免同一次改动推两次 */
  if (window.LyraCloud && window.LyraCloud.user) return;
  clearTimeout(autoPushTimer);
  autoPushTimer = setTimeout(async () => {
    if (autoPushBusy || state.syncBusy) return;
    autoPushBusy = true;
    try {
      await gitPush();
    } catch (e) {
      console.warn('自动推送失败:', e);
    } finally {
      autoPushBusy = false;
    }
  }, 30000); /* 停手 30 秒推一次，避免 commit 太密 */
}
/* 供 cloud.js 在云端备份成功后复用（双向同步） */
window.__lyraGitPush = gitPush;
/* 版本检测（ver-check.js）刷新前调这里安全落盘 */
window.__lyraFlush = flush;

function setSaveState(kind, t) {
  const el = $('#saveState');
  if (!el) return;
  /* 手机端顶栏不显示这一行，只在这两种情况下浮成一颗小药丸：
     失败必须让人看见（否则以为存上了），平时保持安静 */
  el.dataset.kind = kind;
  if (kind === 'busy') { el.textContent = '保存中…'; el.classList.add('busy'); return; }
  el.classList.remove('busy');
  if (kind === 'saved') el.textContent = '已保存 · ' + (t ? t.toTimeString().slice(0, 5) : '');
  if (kind === 'fail') el.textContent = '保存失败 · 再改一次会重试';
}

/* =========================================================
   写作区：一整篇连续文档
   ========================================================= */

const editorEl = () => $('#editor');

/* 段落的纯文本：<br> 记作换行，其余取文本 */
function paraText(el) {
  let out = '';
  (function walk(node) {
    for (let i = 0; i < node.childNodes.length; i++) {
      const c = node.childNodes[i];
      if (c.nodeType === 3) out += c.nodeValue;
      else if (c.nodeName === 'BR') out += '\n';
      else walk(c);
    }
  })(el);
  return out.replace(/\u00a0/g, ' ').replace(/\u200b/g, '');
}

function setParaText(p, text) {
  p.textContent = '';
  String(text || '').split('\n').forEach((line, i) => {
    if (i) p.appendChild(document.createElement('br'));
    if (line) p.appendChild(document.createTextNode(line));
  });
}

/* 光标所在的直接子元素（不要求已带 .para 类） */
function blockElOf(node) {
  const ed = editorEl();
  let n = node;
  while (n && n !== ed) {
    if (n.parentNode === ed) return n.nodeType === 1 ? n : null;
    n = n.parentNode;
  }
  return null;
}

function currentPara() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const el = blockElOf(sel.getRangeAt(0).startContainer);
  if (!el || !el.classList.contains('para') || el.dataset.type === 'hr') return null;
  return el;
}

function makePara(b) {
  if (b.type === 'hr') {
    const d = document.createElement('div');
    d.className = 'para sep';
    d.dataset.id = b.id;
    d.dataset.type = 'hr';
    d.contentEditable = 'false';
    const s = document.createElement('span');
    s.className = 'orn';
    s.textContent = '· · ·';
    d.appendChild(s);
    return d;
  }
  if (b.type === 'img') {
    const d = document.createElement('div');
    d.className = 'para img-block';
    d.dataset.id = b.id;
    d.dataset.type = 'img';
    d.contentEditable = 'false';
    const m = b.md.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
    const src = m ? m[2] : b.md.trim();
    const alt = m ? m[1] : '';
    const img = document.createElement('img');
    img.src = src;
    img.alt = alt;
    img.loading = 'lazy';
    d.appendChild(img);
    const cap = document.createElement('div');
    cap.className = 'img-cap';
    cap.textContent = alt;
    d.appendChild(cap);

    // 图片工具条：改名 / 上移 / 下移 / 删除
    const tools = document.createElement('div');
    tools.className = 'img-tools';
    tools.contentEditable = 'false';
    const btn = (act, label, tip, cls = '') => {
      const t = document.createElement('button');
      t.type = 'button';
      t.className = 'img-tb' + (cls ? ' ' + cls : '');
      t.dataset.act = act;
      t.title = tip;
      t.textContent = label;
      return t;
    };
    tools.appendChild(btn('rename', '✎', '改名 / 写图注'));
    tools.appendChild(btn('up', '↑', '上移'));
    tools.appendChild(btn('down', '↓', '下移'));
    tools.appendChild(btn('del', '✕', '删除图片', 'danger'));
    d.appendChild(tools);
    return d;
  }
  const p = document.createElement('p');
  p.className = 'para';
  p.dataset.id = b.id;
  p.dataset.type = b.type;
  setParaHtml(p, b.md);
  return p;
}

function renderEditor() {
  const ed = editorEl();
  if (!ed) return;
  ed.innerHTML = '';
  state.blocks.forEach((b) => ed.appendChild(makePara(b)));
  markLast();
}

function markLast() {
  const ed = editorEl();
  const kids = [...ed.children];
  kids.forEach((el, i) => el.classList.toggle('is-last', i === kids.length - 1));
}

function ensurePara() {
  const ed = editorEl();
  if (ed.children.length) return null;
  const b = mkBlock('', 'p');
  state.blocks.push(b);
  state.dirty.add(b.id);
  const p = makePara(b);
  ed.appendChild(p);
  markLast();
  return p;
}

/* ---------- 光标定位 ---------- */

function locate(el, offset) {
  let count = 0;
  let found = null;
  (function walk(node) {
    for (let i = 0; i < node.childNodes.length; i++) {
      const c = node.childNodes[i];
      if (c.nodeType === 3) {
        const len = c.nodeValue.length;
        if (offset <= count + len) { found = [c, offset - count]; return true; }
        count += len;
      } else if (c.nodeName === 'BR') {
        if (offset <= count) { found = [node, i]; return true; }
        count += 1;
      } else if (walk(c)) return true;
    }
    return false;
  })(el);
  return found || [el, el.childNodes.length];
}

function placeCaret(el, offset = 0) {
  const ed = editorEl();
  ed.focus({ preventScroll: true });
  const sel = window.getSelection();
  const range = document.createRange();
  const pt = locate(el, offset);
  range.setStart(pt[0], pt[1]);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  updateActive();
}

function offsetIn(p, range) {
  const r = document.createRange();
  r.selectNodeContents(p);
  try { r.setEnd(range.startContainer, range.startOffset); } catch { return 0; }
  return r.toString().length;
}

function isAtStart(p) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return false;
  const r = sel.getRangeAt(0);
  if (!r.collapsed) return false;
  return offsetIn(p, r) === 0;
}

function isAtEnd(p) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return false;
  const r = sel.getRangeAt(0);
  if (!r.collapsed) return false;
  return offsetIn(p, r) >= paraText(p).replace(/\n/g, '').length;
}

function updateActive() {
  const p = currentPara();
  document.querySelectorAll('#editor .para.on').forEach((n) => n.classList.remove('on'));
  state.activeId = p ? p.dataset.id : null;
  if (p) p.classList.add('on');
}

/* ---------- DOM → 模型 ---------- */

function syncFromDom() {
  const ed = editorEl();
  if (!ed || !state.workId) return;

  // 兜底：浏览器偶尔插进来的裸 div / br
  [...ed.childNodes].forEach((n) => {
    if (n.nodeType !== 1) { if (n.nodeType === 3 && n.nodeValue.trim()) return; n.remove(); return; }
    if (n.classList.contains('para')) return;
    if (n.nodeName === 'BR') { n.remove(); return; }
    n.classList.add('para');
    n.dataset.id = n.dataset.id || uid();
    n.dataset.type = n.dataset.type || 'p';
  });

  const kids = [...ed.children].filter((el) => el.classList.contains('para'));
  const next = [];
  let struct = false;
  let changed = false;

  // 浏览器拆段时会连 data-id 一起复制，这里强制去重，否则同段会在导航里出现多次
  const seen = new Set();
  kids.forEach((el) => {
    const id = el.dataset.id;
    if (!id || seen.has(id)) {
      el.dataset.id = uid();
      struct = true;
    }
    seen.add(el.dataset.id);
  });

  kids.forEach((el) => {
    const type = el.dataset.type || 'p';
    if (!el.dataset.id) el.dataset.id = uid();
    let b = blockAt(el.dataset.id);
    if (!b) {
      b = mkBlock('', type);
      b.id = el.dataset.id;
      struct = true;
    }
    // hr 和 img 保留原 md（DOM 只是渲染，不回读）
    const md = (type === 'hr') ? '' : (type === 'img' ? b.md : serializePara(el).md);
    if (b.md !== md) {
      const delta = countWords(md) - countWords(b.md);
      if (delta > 0) addToday(delta);
      b.md = md;
      b.updatedAt = now();
      state.dirty.add(b.id);
      changed = true;
    }
    if (b.type !== type) { b.type = type; struct = true; }
    next.push(b);
  });

  const ids = new Set(kids.map((el) => el.dataset.id));
  state.blocks.forEach((b) => {
    if (!ids.has(b.id)) {
      state.dirty.delete(b.id);
      dbDel('blocks', b.id).catch(() => {});
      struct = true;
    }
  });

  const orderChanged = next.length !== state.blocks.length || next.some((b, i) => b.id !== state.blocks[i].id);
  state.blocks = next;
  if (orderChanged) struct = true;
  if (struct) state.structDirty = true;

  const w = currentWork();
  if (changed || struct) {
    if (w) w.updatedAt = now();
    scheduleSave();
  }
  if (!state.blocks.length) ensurePara();
}

/* ---------- 输入 ---------- */

let uiTimer = null;
let uiAgain = false;

function scheduleUI() {
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    uiRefresh();
    if (uiAgain) { uiAgain = false; scheduleUI(); }
  }, 280);
}

function uiRefresh() {
  renderStats();
  renderMeta();
  renderOutline();
  updateWorkCount();
  if (state.view === 'book') renderManuscript();
}

function updateWorkCount() {
  const n = totalWords() || '';
  document.querySelectorAll('.work-item.on .w-count').forEach((el) => { el.textContent = n; });
}

let scrollTick = false;
function scheduleScroll() {
  if (scrollTick) return;
  scrollTick = true;
  requestAnimationFrame(() => {
    scrollTick = false;
    keepCaretVisible();
  });
}

function keepCaretVisible() {
  if (!ui.typewriter) return;
  if (document.activeElement !== editorEl()) return;
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return;
  const r = sel.getRangeAt(0).cloneRange();
  r.collapse(true);
  let rect = r.getBoundingClientRect();
  if (!rect || (!rect.top && !rect.height)) {
    const p = currentPara();
    if (p) rect = p.getBoundingClientRect();
  }
  if (!rect || !rect.top) return;
  const stage = $('.stage');
  const sr = stage.getBoundingClientRect();
  const top = sr.top + 90;
  const bottom = sr.bottom - 150;
  if (rect.bottom > bottom || rect.top < top) {
    stage.scrollTop += rect.top - (sr.top + sr.height * 0.36);
  }
}

function onInput(e) {
  syncFromDom();
  decorate(currentPara());
  scheduleUI();
  scheduleScroll();
  if (state.view === 'book') renderManuscript();
}

/* 把一个直接子元素规整成段落 */
function normalizePara(el, forceType) {
  if (!el) return null;
  if (el.nodeName !== 'P' && !el.classList.contains('sep')) {
    const p = document.createElement('p');
    while (el.firstChild) p.appendChild(el.firstChild);
    el.replaceWith(p);
    el = p;
  }
  el.classList.add('para');
  if (!el.dataset.id) el.dataset.id = uid();
  el.dataset.type = forceType || el.dataset.type || 'p';
  if (el.nodeName === 'P') el.removeAttribute('contenteditable');
  return el;
}

function onEditorKeyDown(e) {
  const mod = e.metaKey || e.ctrlKey;

  if (e.key === 'Enter' && !e.shiftKey && !mod && !e.altKey && !e.isComposing) {
    e.preventDefault();
    const prevP = currentPara();
    const prevType = prevP ? prevP.dataset.type : 'p';
    let ok = false;
    try { ok = document.execCommand('insertParagraph'); } catch { ok = false; }
    if (!ok) { splitPara(); return; }
    const sel = getSelection();
    const el = sel.rangeCount ? blockElOf(sel.getRangeAt(0).startContainer) : null;
    const p = normalizePara(el);
    if (p && p !== prevP) {
      // 回车后的新段：引用继续引用，其余（尤其标题与注）一律回落正文
      if (!(prevType === 'quote' && p.dataset.type === 'quote')) p.dataset.type = 'p';
      const dup = document.querySelectorAll(`#editor .para[data-id="${p.dataset.id}"]`).length > 1;
      if (dup) p.dataset.id = uid();
      markLast();
    }
    syncFromDom();
    uiRefresh();
    scheduleScroll();
    return;
  }

  if (e.key === 'Enter' && e.shiftKey && !mod) {
    e.preventDefault();
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const r = sel.getRangeAt(0);
    r.deleteContents();
    const br = document.createElement('br');
    r.insertNode(br);
    r.setStartAfter(br);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    syncFromDom();
    scheduleUI();
    scheduleScroll();
    return;
  }

  if (mod && e.altKey && /^[0-3]$/.test(e.key)) {
    e.preventDefault();
    const p = currentPara();
    if (p) setType(p.dataset.id, e.key === '0' ? 'p' : 'h' + e.key);
    return;
  }
}

/* 兜底拆段（execCommand 不可用时） */
function splitPara() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return;
  let range = sel.getRangeAt(0);
  if (!editorEl().contains(range.startContainer)) return;
  if (!range.collapsed) { document.execCommand('delete'); range = sel.getRangeAt(0); }
  const el = blockElOf(range.startContainer);
  if (!el) return;
  if (el.dataset.type === 'hr') { insertParaAfter(el); return; }

  const tail = document.createRange();
  tail.setStart(range.startContainer, range.startOffset);
  tail.setEnd(el, el.childNodes.length);
  const rest = tail.extractContents();

  const np = document.createElement('p');
  np.className = 'para';
  np.dataset.type = 'p';
  np.dataset.id = uid();
  np.appendChild(rest);
  while (np.firstChild && np.firstChild.nodeName === 'BR') np.removeChild(np.firstChild);
  el.after(np);
  if (isHead(el.dataset.type) && !paraText(el).trim()) el.dataset.type = 'p';
  placeCaret(np, 0);
  markLast();
  syncFromDom();
  uiRefresh();
}

function insertParaAfter(el) {
  const b = mkBlock('', 'p');
  const np = makePara(b);
  el.after(np);
  placeCaret(np, 0);
  markLast();
  syncFromDom();
  uiRefresh();
}

/* ---------- 粘贴：按行拆段，识别标题记号 ---------- */

function parseLine(line) {
  const t = line.replace(/\s+$/, '');
  if (/^\s*([-*_])\1{2,}\s*$/.test(t)) return { type: 'hr', md: '' };
  const im = t.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
  if (im) return { type: 'img', md: t };
  const h = t.match(/^\s{0,3}(#{1,3})\s+(.*)$/);
  if (h) return { type: 'h' + h[1].length, md: h[2].trim() };
  const q = t.match(/^\s*>\s?(.*)$/);
  if (q) return { type: 'quote', md: q[1] };
  return { type: 'p', md: t };
}

function insertImageFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const src = reader.result;
    // 小图压缩：超过 1200px 缩到 1200px，JPEG 0.85
    const img = new Image();
    img.onload = () => {
      let url = src;
      const MAX = 1200;
      if (img.width > MAX || img.height > MAX) {
        const c = document.createElement('canvas');
        const ratio = Math.min(MAX / img.width, MAX / img.height);
        c.width = Math.round(img.width * ratio);
        c.height = Math.round(img.height * ratio);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        url = c.toDataURL('image/jpeg', 0.85);
      }
      const alt = file.name.replace(/\.[^.]+$/, '').slice(0, 40) || '图片';
      const b = mkBlock(`![${alt}](${url})`, 'img');
      state.blocks.push(b);
      state.dirty.add(b.id);
      // 插到当前段后面
      const cur = currentPara();
      const el = makePara(b);
      if (cur && cur.parentNode) cur.after(el);
      else { const ed = editorEl(); if (ed) ed.appendChild(el); }
      markLast();
      state.structDirty = true;
      scheduleSave();
      syncFromDom();
      uiRefresh();
      toast('已插入图片');
    };
    img.onerror = () => toast('图片读取失败');
    img.src = src;
  };
  reader.onerror = () => toast('文件读取失败');
  reader.readAsDataURL(file);
}

function onPaste(e) {
  const cd = e.clipboardData || window.clipboardData;
  if (!cd) return;
  // 图片粘贴优先
  const files = [...(cd.files || [])].filter((f) => f.type.startsWith('image/'));
  if (files.length) {
    e.preventDefault();
    files.forEach((f) => insertImageFile(f));
    return;
  }
  const text = cd.getData('text/plain');
  if (!text) return;
  e.preventDefault();

  const lines = text.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim());
  if (!lines.length) return;

  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  let range = sel.getRangeAt(0);
  if (!range.collapsed) range.deleteContents();

  let p = currentPara();
  if (!p) {
    const ed = editorEl();
    p = ed.lastElementChild && ed.lastElementChild.classList.contains('para') ? ed.lastElementChild : ensurePara();
    if (!p) return;
    placeCaret(p, paraText(p).length);
    range = getSelection().getRangeAt(0);
  }

  const tailRange = document.createRange();
  tailRange.setStart(range.startContainer, range.startOffset);
  tailRange.setEnd(p, p.childNodes.length);
  const tailFrag = tailRange.extractContents();

  let lastEl = p;
  lines.forEach((line, i) => {
    const meta = parseLine(line);
    let target;
    if (i === 0) {
      target = p;
      if (meta.type && meta.type !== 'p') target.dataset.type = meta.type;
      target.insertAdjacentHTML('beforeend', inlineHtml(meta.md));
    } else if (meta.type === 'hr') {
      target = makePara({ id: uid(), type: 'hr', md: '' });
      lastEl.after(target);
      return;
    } else {
      const b = { id: uid(), type: meta.type, md: meta.md };
      target = makePara(b);
      lastEl.after(target);
    }
    lastEl = target;
  });

  const caretAt = paraText(lastEl).length;
  if (tailFrag.childNodes.length) lastEl.appendChild(tailFrag);
  decorateAll();
  placeCaret(lastEl, Math.min(caretAt, paraText(lastEl).length));
  markLast();
  syncFromDom();
  uiRefresh();
  toast(`已粘贴 ${lines.length} 段`);
}

/* =========================================================
   段落操作（悬停把手 → 小菜单）
   ========================================================= */

const TYPES = ['p', 'h1', 'h2', 'h3', 'quote', 'note', 'hr', 'img'];
const TYPE_HINT = { p: 'Ctrl+Alt+0', h1: 'Ctrl+Alt+1', h2: 'Ctrl+Alt+2', h3: 'Ctrl+Alt+3', quote: '', note: '', hr: '' };

function setType(id, type) {
  syncFromDom();
  const b = blockAt(id);
  if (!b) return;
  if (!TYPES.includes(type)) return;
  if (b.type === type) { closeBlockMenu(); return; }

  const el = document.querySelector(`#editor .para[data-id="${id}"]`);
  const hadFocus = document.activeElement === editorEl();
  b.type = type;
  b.updatedAt = now();
  state.structDirty = true;
  scheduleSave();

  if (el) {
    const newEl = makePara(b);
    el.replaceWith(newEl);
    if (hadFocus && type !== 'hr') placeCaret(newEl, 0);
    else if (hadFocus) {
      const next = newEl.nextElementSibling;
      const prev = newEl.previousElementSibling;
      if (next && next.dataset.type !== 'hr') placeCaret(next, 0);
      else if (prev && prev.dataset.type !== 'hr') placeCaret(prev, paraText(prev).length);
    }
  }

  // 整篇只剩一条分隔线时，补一个空段，否则无处落笔
  if (![...editorEl().children].some((n) => n.dataset.type !== 'hr')) {
    const nb = mkBlock('', 'p');
    state.blocks.push(nb);
    state.dirty.add(nb.id);
    const np = makePara(nb);
    editorEl().appendChild(np);
    placeCaret(np, 0);
  }

  closeBlockMenu();
  markLast();
  renderOutline();
  renderStats();
  renderMeta();
  if (state.view === 'book') renderManuscript();
  toast('已设为' + TYPE_LABEL[type]);
}

function movePara(id, dir) {
  syncFromDom();
  const i = state.blocks.findIndex((b) => b.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= state.blocks.length) return;
  const [b] = state.blocks.splice(i, 1);
  state.blocks.splice(j, 0, b);

  const el = document.querySelector(`#editor .para[data-id="${id}"]`);
  if (el) {
    if (dir < 0) { const prev = el.previousElementSibling; if (prev) prev.before(el); }
    else { const next = el.nextElementSibling; if (next) next.after(el); }
  }
  state.structDirty = true;
  scheduleSave();
  markLast();
  renderOutline();
  renderStats();
}

function delPara(id) {
  syncFromDom();
  const b = blockAt(id);
  if (!b) return;
  const i = state.blocks.indexOf(b);
  const el = document.querySelector(`#editor .para[data-id="${id}"]`);
  state.blocks.splice(i, 1);
  state.dirty.delete(id);
  dbDel('blocks', id);
  if (el) el.remove();
  const fresh = ensurePara();
  state.structDirty = true;
  scheduleSave();
  markLast();
  if (fresh) placeCaret(fresh, 0);
  else {
    const kids = editorEl().children;
    const near = kids[Math.max(0, i - 1)];
    if (near && near.dataset.type !== 'hr') placeCaret(near, paraText(near).length);
  }
  uiRefresh();
  closeBlockMenu();
}

function menuBtn(label, hint, fn, cls) {
  const btn = document.createElement('button');
  if (cls) btn.className = cls;
  const s = document.createElement('span');
  s.textContent = label;
  const small = document.createElement('small');
  small.textContent = hint || '';
  btn.append(s, small);
  btn.addEventListener('click', (ev) => { ev.stopPropagation(); fn(); });
  return btn;
}

function openBlockMenu() {
  const id = state.handleId;
  const b = blockAt(id);
  if (!b) return;
  const menu = $('#blkMenu');
  const handle = $('#blkHandle');
  menu.innerHTML = '';

  TYPES.forEach((t) => {
    const btn = menuBtn(TYPE_LABEL[t], TYPE_HINT[t], () => setType(id, t));
    if (b.type === t) btn.classList.add('on');
    menu.appendChild(btn);
  });

  const line = document.createElement('div');
  line.className = 'sep-line';
  menu.appendChild(line);
  menu.appendChild(menuBtn('上移一段', '', () => movePara(id, -1)));
  menu.appendChild(menuBtn('下移一段', '', () => movePara(id, 1)));
  menu.appendChild(menuBtn('删除此段', '', () => delPara(id), 'danger'));

  menu.hidden = false;
  const hr = handle.getBoundingClientRect();
  menu.style.left = Math.round(Math.max(8, Math.min(hr.left, window.innerWidth - 200))) + 'px';
  menu.style.top = Math.round(Math.max(8, hr.bottom + 4)) + 'px';
  const mr = menu.getBoundingClientRect();
  if (mr.bottom > window.innerHeight - 10) {
    menu.style.top = Math.round(Math.max(8, hr.top - mr.height - 4)) + 'px';
  }
}

function closeBlockMenu() {
  const menu = $('#blkMenu');
  if (menu) menu.hidden = true;
}

function setupBlockTools() {
  const ed = editorEl();
  const handle = $('#blkHandle');
  const menu = $('#blkMenu');
  let hideTimer = null;

  const showHandle = (p) => {
    clearTimeout(hideTimer);
    const r = p.getBoundingClientRect();
    handle.hidden = false;
    handle.style.top = Math.round(r.top + 3) + 'px';
    handle.style.left = Math.round(r.left - 24) + 'px';
    state.handleId = p.dataset.id || null;
  };
  const hideHandle = () => {
    handle.hidden = true;
    if (menu.hidden) state.handleId = null;
  };

  ed.addEventListener('mousemove', (e) => {
    if (state.view !== 'edit') return;
    const el = blockElOf(e.target);
    if (el && el.classList.contains('para')) showHandle(el);
    else hideTimer = setTimeout(hideHandle, 200);
  });
  ed.addEventListener('mouseleave', () => { hideTimer = setTimeout(hideHandle, 500); });
  handle.addEventListener('mouseenter', () => clearTimeout(hideTimer));
  handle.addEventListener('mouseleave', () => { hideTimer = setTimeout(hideHandle, 500); });
  handle.addEventListener('click', (e) => {
    e.preventDefault();
    if (menu.hidden) openBlockMenu();
    else { menu.hidden = true; state.handleId = null; }
  });

  document.addEventListener('mousedown', (e) => {
    if (menu.hidden) return;
    if (menu.contains(e.target) || handle.contains(e.target)) return;
    menu.hidden = true;
  });
}

/* =========================================================
   导航窗格（多级标题、折叠、编号、搜索）
   ========================================================= */

const NUM_RE = /^\s*(?:[一二三四五六七八九十百千零〇]+\s*[、.．)）]|[0-9]{1,3}(?:\.[0-9]{1,3})*\s*[、.．)）]|第[一二三四五六七八九十百零〇0-9]+[章节部分])/;

function cleanInline(s) {
  return String(s || '').replace(/[*`>#]/g, '').replace(/\s+/g, ' ').trim();
}

function outlineHeads() {
  return state.blocks.filter((b) => isHead(b.type) && b.md.trim());
}

function headTree() {
  const heads = outlineHeads();
  const nums = [0, 0, 0];
  const numOf = new Map();
  heads.forEach((b) => {
    const lv = LEVEL[b.type];
    nums[lv - 1] += 1;
    for (let k = lv; k < 3; k++) nums[k] = 0;
    numOf.set(b.id, nums.slice(0, lv).join('.'));
  });
  // 作者若自己在标题里写了编号（一、/ 1.1 / 第一章），就不再叠一层自动编号
  const manual = heads.some((b) => NUM_RE.test(cleanInline(b.md)));
  const root = { lv: 0, children: [] };
  const stack = [root];
  heads.forEach((b) => {
    const node = { lv: LEVEL[b.type], b, children: [] };
    while (stack.length > 1 && stack[stack.length - 1].lv >= node.lv) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  });
  return { tree: root.children, numOf, count: heads.length, manual };
}

function navRow(node, numOf) {
  const b = node.b;
  const text = cleanInline(b.md);
  const li = document.createElement('li');
  li.className = 'nav-row lv' + node.lv;
  li.dataset.id = b.id;
  li.style.paddingLeft = 4 + (node.lv - 1) * 13 + 'px';

  const tw = document.createElement(node.children.length ? 'button' : 'span');
  tw.className = 'tw' + (node.children.length ? '' : ' empty');
  if (node.children.length) {
    tw.textContent = state.collapsed.has(b.id) ? '▸' : '▾';
    tw.title = '折叠 / 展开';
    tw.addEventListener('click', (ev) => { ev.stopPropagation(); toggleCollapse(b.id); });
  }
  li.appendChild(tw);

  if (numOf) {
    const num = document.createElement('span');
    num.className = 'num';
    num.textContent = numOf.get(b.id);
    li.appendChild(num);
  }
  const t = document.createElement('span');
  t.className = 'txt';
  t.textContent = text;
  li.appendChild(t);
  li.title = text + '（点击跳转）';
  li.addEventListener('click', () => jumpTo(b.id));
  return li;
}

function navGroup(label) {
  const li = document.createElement('li');
  li.className = 'nav-group';
  li.textContent = label;
  return li;
}

function navEmpty(text) {
  const li = document.createElement('li');
  li.className = 'nav-empty';
  li.textContent = text;
  return li;
}

function snippet(md, q) {
  const text = cleanInline(md);
  const i = text.toLowerCase().indexOf(q);
  if (i < 0) return text.slice(0, 40);
  const a = Math.max(0, i - 12);
  const b = Math.min(text.length, i + q.length + 26);
  return (a > 0 ? '…' : '') + text.slice(a, b) + (b < text.length ? '…' : '');
}

function renderOutline() {
  const ul = $('#outline');
  if (!ul) return;
  const keep = ul.scrollTop;
  ul.innerHTML = '';

  const { tree, numOf, count, manual } = headTree();
  const badge = $('#navCount');
  if (badge) badge.textContent = count ? count + ' 节' : '';
  const numbering = manual ? null : numOf;

  const q = state.navQuery.trim().toLowerCase();
  if (q) {
    const heads = outlineHeads().filter((b) => cleanInline(b.md).toLowerCase().includes(q));
    if (heads.length) {
      ul.appendChild(navGroup('标题'));
      heads.forEach((b) => {
        ul.appendChild(navRow({ lv: LEVEL[b.type], b, children: [] }, numbering));
      });
    }
    const hits = state.blocks
      .filter((b) => b.type !== 'hr' && !isHead(b.type) && b.md.toLowerCase().includes(q))
      .slice(0, 24);
    if (hits.length) {
      ul.appendChild(navGroup('正文'));
      hits.forEach((b) => {
        const li = document.createElement('li');
        li.className = 'nav-row hit';
        const tag = document.createElement('span');
        tag.className = 'badge';
        tag.textContent = TYPE_LABEL[b.type] || '正文';
        const t = document.createElement('span');
        t.className = 'txt';
        t.textContent = snippet(b.md, q);
        li.append(tag, t);
        li.addEventListener('click', () => jumpTo(b.id));
        ul.appendChild(li);
      });
    }
    if (!heads.length && !hits.length) ul.appendChild(navEmpty('没有找到「' + state.navQuery.trim() + '」'));
  } else if (!count) {
    ul.appendChild(navEmpty('还没有小节。把光标放进一段，按 Ctrl+Alt+1 / 2 / 3 设为标题，这里就会自动长出目录。'));
  } else {
    appendTree(ul, tree, numbering);
  }
  ul.scrollTop = keep;
}

function appendTree(ul, nodes, numOf) {
  nodes.forEach((n) => {
    ul.appendChild(navRow(n, numOf));
    if (n.children.length && !state.collapsed.has(n.b.id)) appendTree(ul, n.children, numOf);
  });
}

function toggleCollapse(id) {
  if (state.collapsed.has(id)) state.collapsed.delete(id);
  else state.collapsed.add(id);
  renderOutline();
}

function jumpTo(id) {
  if (state.view !== 'edit') setView('edit');
  const el = document.querySelector(`#editor .para[data-id="${id}"]`);
  if (!el) return;
  const stage = $('.stage');
  const r = el.getBoundingClientRect();
  const sr = stage.getBoundingClientRect();
  stage.scrollTop += r.top - sr.top - 90;
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1200);
  if (el.dataset.type === 'hr') return;
  placeCaret(el, 0);
}

/* =========================================================
   面板
   ========================================================= */

function renderStats() {
  const n = totalWords();
  const t = Math.max(1, Math.round(n / 400));
  const paras = state.blocks.filter((b) => b.type !== 'hr').length;
  const heads = outlineHeads().length;
  $('#stats').innerHTML = `
    <div class="stat"><b>${n}</b><span>字数</span></div>
    <div class="stat"><b>${paras}</b><span>段落</span></div>
    <div class="stat"><b>${t}</b><span>分钟阅读</span></div>
    <div class="stat"><b>${heads}</b><span>小节</span></div>`;
}

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function readToday() {
  try {
    const o = JSON.parse(localStorage.getItem(TODAY_KEY) || '{}');
    return o.date === todayKey() ? o.added || 0 : 0;
  } catch { return 0; }
}

function addToday(delta) {
  localStorage.setItem(TODAY_KEY, JSON.stringify({ date: todayKey(), added: readToday() + delta }));
  renderGoal();
}

function renderGoal() {
  const added = readToday();
  const pct = Math.min(100, (added / ui.goal) * 100);
  $('#goalFill').style.width = pct + '%';
  $('#goalText').textContent = `${added} / ${ui.goal} 字 · ${pct >= 100 ? '已达成' : '还差 ' + (ui.goal - added) + ' 字'}`;
}

function renderMeta() {
  const w = currentWork();
  const n = totalWords();
  const min = Math.max(1, Math.round(n / 400));
  const paras = state.blocks.filter((b) => b.type !== 'hr').length;
  const d = new Date(w ? w.updatedAt : now());
  $('#docTitle').value = w ? w.title : '';
  const fontLabel = FONT_NAMES[ui.font] || ui.font;
  $('#docMeta').textContent = `${fontLabel} · ${ui.size}px · ${n} 字 · 约 ${min} 分钟 · ${paras} 段 · 最后修改 ${d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
  /* 示例文章：在标题下面明说一句，别让人以为这是自己写的、也不要因为「已经有稿子了」而不敢新建 */
  const sm = $('#docSample');
  if (sm) sm.hidden = !(w && w.sample);
}

/* ---------- 作品列表 ---------- */

function render() {
  renderEditor();
  renderOutline();
  renderStats();
  renderMeta();
  renderGoal();
  renderManuscript();
}


/* ---------- 左栏两级：项目栏 + 作品栏（类 Ulysses） ---------- */

async function loadGroups() {
  try {
    state.groups = (await dbAll('groups')).sort((a, b) => (a.order || 0) - (b.order || 0));
  } catch { state.groups = []; }
}

/* 某个"项目"下有哪些作品：all / 分组 id / __loose / trash */
function pickWorks(pid) {
  if (pid === 'trash') return state.trash;
  if (pid === 'all') return state.works;
  if (pid === '__loose') {
    return state.works.filter((w) => !w.groupId || !state.groups.some((g) => g.id === w.groupId));
  }
  if (state.groups.some((g) => g.id === pid)) return state.works.filter((w) => w.groupId === pid);
  return state.works;
}

function projName() {
  if (state.pick === 'trash') return '回收站';
  if (state.pick === '__loose') return '未分类';
  const g = state.groups.find((x) => x.id === state.pick);
  return g ? g.name : '作品';
}

function renderProjects() {
  const ul = $('#projList');
  if (!ul) return;
  const ok = state.pick === 'all' || state.pick === 'trash' || state.pick === '__loose'
    || state.groups.some((g) => g.id === state.pick);
  if (!ok) state.pick = 'all';
  ul.innerHTML = '';

  const row = (label, pick, n, opts = {}) => {
    const li = document.createElement('li');
    li.className = 'proj-item' + (state.pick === pick ? ' on' : '') + (opts.cls ? ' ' + opts.cls : '');
    li.dataset.pick = pick;
    li.title = label;
    li.innerHTML = '<span class="p-ico"></span><span class="p-name"></span><span class="p-n"></span>'
      + (opts.group ? '<span class="p-add" title="在这个项目新建">＋</span><span class="p-del" title="删除项目">✕</span>' : '');
    li.querySelector('.p-ico').textContent = opts.ico || '·';
    li.querySelector('.p-name').textContent = label;
    li.querySelector('.p-n').textContent = n || '';
    li.addEventListener('click', (e) => {
      if (e.target.classList.contains('p-add') || e.target.classList.contains('p-del')) return;
      state.pick = pick;
      renderWorks();
      // 手机上：选完项目顺势翻到作品那一层，少按一次
      if (narrowMQ.matches) setDrawer('work');
    });
    if (opts.group) {
      li.querySelector('.p-add').addEventListener('click', (e) => { e.stopPropagation(); newWork(pick); });
      li.querySelector('.p-del').addEventListener('click', (e) => { e.stopPropagation(); deleteGroup(pick); });
      li.querySelector('.p-name').addEventListener('dblclick', (e) => { e.stopPropagation(); renameGroup(pick, e.currentTarget); });
    }
    ul.appendChild(li);
  };

  row('全部', 'all', state.works.length, { ico: '▤' });
  state.groups.forEach((g) => {
    row(g.name, g.id, state.works.filter((w) => w.groupId === g.id).length, { group: true, ico: '◇' });
  });
  const looseN = pickWorks('__loose').length;
  if (state.groups.length && looseN) row('未分类', '__loose', looseN, { ico: '·' });
  if (state.trash.length) row('回收站', 'trash', state.trash.length, { ico: '⌫', cls: 'trash' });
}

function emptyLi(text) {
  const li = document.createElement('li');
  li.className = 'work-empty';
  li.textContent = text;
  return li;
}

function renderWorkList() {
  const ul = $('#workList');
  if (!ul) return;
  const trash = state.pick === 'trash';
  if ($('#currProj')) $('#currProj').textContent = projName();
  if ($('#btnNewWork')) $('#btnNewWork').hidden = trash;
  ul.classList.toggle('trash', trash);
  ul.innerHTML = '';

  if (trash) {
    if ($('#currCount')) $('#currCount').textContent = state.trash.length || '';
    state.trash.forEach((w) => ul.appendChild(trashItem(w)));
    if (!state.trash.length) ul.appendChild(emptyLi('回收站是空的'));
    return;
  }

  const list = pickWorks(state.pick).sort((a, b) => {
    /* 置顶稿永远排最前 */
    if (a.pinned && !b.pinned) return -1;
    if (!a.pinned && b.pinned) return 1;
    return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
  });
  if ($('#currCount')) $('#currCount').textContent = list.length || '';
  list.forEach((w) => ul.appendChild(workItem(w)));
  if (!list.length) {
    ul.appendChild(emptyLi(state.pick === 'all' ? '还没有作品，点上方 ＋ 开始写' : '这个项目还没有作品'));
  }
}

function trashItem(w) {
  const li = document.createElement('li');
  li.className = 'work-item dim';
  li.innerHTML = '<span class="w-title"></span><button class="w-act">还原</button><button class="w-act danger">删</button>';
  li.querySelector('.w-title').textContent = w.title || '无题';
  const btns = li.querySelectorAll('.w-act');
  btns[0].addEventListener('click', (e) => { e.stopPropagation(); restoreWork(w.id); });
  btns[1].addEventListener('click', (e) => { e.stopPropagation(); purgeWork(w.id); });
  return li;
}

function renderWorks() {
  renderProjects();
  renderWorkList();
  renderEmpty();
}

function workItem(w) {
  const li = document.createElement('li');
  const isRemote = w._remote || w.fromRepo;
  li.className = 'work-item' + (w.id === state.workId ? ' on' : '') + (isRemote ? ' w-remote' : '');
  li.innerHTML = '<span class="w-title"></span><span class="w-count"></span>'
    + '<span class="w-move" title="移到别的项目">⇄</span><span class="w-del" title="移入回收站">✕</span>';
  li.querySelector('.w-title').textContent = w.title || '无题';
  li.querySelector('.w-count').textContent = w.id === state.workId ? totalWords() : '';
  if (w.sample) {
    const tag = document.createElement('span');
    tag.className = 'w-tag';
    tag.textContent = w.pinned ? '引导' : '示例';
    li.insertBefore(tag, li.querySelector('.w-count'));
  }
  if (isRemote) {
    const badge = document.createElement('span');
    badge.className = 'w-tag w-tag-remote';
    badge.textContent = '仓库';
    li.insertBefore(badge, li.querySelector('.w-count'));
  }
  li.title = (w.title || '无题') + (isRemote ? ' · 仓库稿' : '') + (w.sample ? ' · 示例文章' : '') + (w.groupId ? '' : ' · 未分类');

  li.addEventListener('click', () => {
    if (w._remote) { importRemoteWorkToDesk(w); return; }
    if (w.id !== state.workId) openWork(w.id);
    else closeDrawers();
  });
  li.addEventListener('dblclick', () => {
    editInPlace(li.querySelector('.w-title'), w.title || '无题', '标题', async (t) => {
      w.title = t || '无题';
      w.updatedAt = now();
      await dbPut('works', w);
      if (w.id === state.workId) $('#docTitle').value = w.title;
      renderWorks();
      renderMeta();
    });
  });
  li.querySelector('.w-move').addEventListener('click', (e) => {
    e.stopPropagation();
    openMoveMenu(w, e.currentTarget);
  });
  li.querySelector('.w-del').addEventListener('click', (e) => {
    e.stopPropagation();
    softDeleteWork(w.id);
  });
  return li;
}

/* 就地编辑：把 host 的内容换成一个输入框，回车提交、Esc 取消、失焦取消 */
function editInPlace(host, value, placeholder, onCommit) {
  if (!host || host.querySelector('input')) return;
  const prev = host.textContent;
  host.textContent = '';
  const inp = document.createElement('input');
  inp.className = 'p-input';
  inp.value = value || '';
  inp.placeholder = placeholder || '';
  host.appendChild(inp);
  inp.focus();
  if (value) inp.select();

  let closed = false;
  const done = (ok) => {
    if (closed) return;
    closed = true;
    const v = inp.value.trim();
    if (ok) onCommit(v);
    else host.textContent = prev;
  };
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); done(true); }
    if (e.key === 'Escape') { e.preventDefault(); done(false); }
  });
  inp.addEventListener('click', (e) => e.stopPropagation());
  inp.addEventListener('dblclick', (e) => e.stopPropagation());
  inp.addEventListener('blur', () => { setTimeout(() => done(false), 100); });
}

async function addGroup() {
  const ul = $('#projList');
  if (!ul) return;
  // 已经有一行在编辑，就把焦点给它，别叠第二行
  if (ul.querySelector('.p-new')) {
    const old = ul.querySelector('.p-new .p-input');
    if (old) old.focus();
    return;
  }
  const li = document.createElement('li');
  li.className = 'proj-item p-new';
  li.innerHTML = '<span class="p-ico">◇</span><input class="p-input" placeholder="项目名 · 回车确认，Esc 取消">';
  ul.prepend(li);
  const inp = li.querySelector('.p-input');
  inp.focus();

  let closed = false;
  const done = async (ok) => {
    if (closed) return;
    closed = true;
    const name = inp.value.trim();
    li.remove();
    if (!ok || !name) return;
    const g = { id: uid(), name, order: state.groups.length, createdAt: now() };
    await dbPut('groups', g);
    await loadGroups();
    state.pick = g.id;
    renderWorks();
    toast('已建项目「' + g.name + '」');
  };
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();            // 别把输入喂给全局快捷键
    if (e.key === 'Enter') { e.preventDefault(); done(true); }
    if (e.key === 'Escape') { e.preventDefault(); done(false); }
  });
  inp.addEventListener('click', (e) => e.stopPropagation());
  inp.addEventListener('blur', () => { setTimeout(() => done(false), 100); });
}

async function renameGroup(id, nameEl) {
  const g = state.groups.find((x) => x.id === id);
  if (!g) return;
  const host = nameEl || $('.proj-item.on .p-name');
  if (!host) return;
  editInPlace(host, g.name, '项目名', async (name) => {
    if (!name || name === g.name) return;
    g.name = name;
    await dbPut('groups', g);
    await loadGroups();
    renderWorks();
  });
}

async function deleteGroup(id) {
  const g = state.groups.find((x) => x.id === id);
  if (!g) return;
  const inside = state.works.filter((w) => w.groupId === id);
  const yes = await askConfirm({
    title: '删除项目「' + g.name + '」',
    text: `里面的 ${inside.length} 篇作品不会删，只会回到「未分类」。`,
    ok: '删除项目',
    danger: true,
  });
  if (!yes) return;
  for (const w of inside) { delete w.groupId; await dbPut('works', w); }
  await dbDel('groups', id);
  if (state.pick === id) state.pick = 'all';
  await loadGroups();
  await loadWorks();
  renderWorks();
  toast('已删除项目');
}

async function moveWorkToGroup(w, groupId) {
  if (groupId) w.groupId = groupId;
  else delete w.groupId;
  w.updatedAt = now();
  await dbPut('works', w);
  await loadWorks();
  renderWorks();
}

function openMoveMenu(w, anchor) {
  const menu = $('#grpMenu');
  if (!menu) return;
  menu.innerHTML = '';
  const add = (label, gid, on) => {
    const btn = menuBtn(label, on ? '·' : '', async () => {
      menu.hidden = true;
      await moveWorkToGroup(w, gid);
    });
    menu.appendChild(btn);
  };
  add('未分类', '', !w.groupId);
  state.groups.forEach((g) => add(g.name, g.id, w.groupId === g.id));
  if (!state.groups.length) {
    const tip = document.createElement('div');
    tip.className = 'menu-tip';
    tip.textContent = '还没有项目，先点第一栏「项目」旁的 ＋';
    menu.appendChild(tip);
  }
  menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.round(Math.max(8, Math.min(r.left, window.innerWidth - 200))) + 'px';
  menu.style.top = Math.round(Math.min(r.bottom + 4, window.innerHeight - 40 - menu.offsetHeight)) + 'px';
}

function renderEmpty() {
  const empty = !state.works.length;
  $('#emptyState').hidden = !empty;
  $('#docHead').hidden = empty || state.view === 'book';
  $('#editor').hidden = empty || state.view === 'book';
  $('#manuscript').hidden = empty || state.view !== 'book';
  if (empty) {
    $('#editor').hidden = true;
    $('#manuscript').hidden = true;
  }
}

async function softDeleteWork(id) {
  const w = state.works.find((x) => x.id === id);
  if (!w) return;
  const yes = await askConfirm({
    title: '移入回收站',
    text: `《${w.title || '无题'}》会从列表里消失，正文仍留在本机，可随时还原。`,
    ok: '移入回收站',
  });
  if (!yes) return;
  w.deletedAt = now();
  w.updatedAt = now();
  await dbPut('works', w);
  await loadWorks();
  if (state.workId === id) {
    state.workId = null;
    state.blocks = [];
    const next = state.works[0];
    if (next) { await openWork(next.id); return; }
    renderEditor();
    render();
  }
  renderWorks();
  toast('已移入回收站');
}

async function restoreWork(id) {
  const w = state.trash.find((x) => x.id === id);
  if (!w) return;
  delete w.deletedAt;
  w.updatedAt = now();
  await dbPut('works', w);
  await loadWorks();
  await openWork(id);
  toast('已还原');
}

async function purgeWork(id) {
  const yes = await askConfirm({
    title: '彻底删除这一篇',
    text: '正文与它的全部快照都会消失，不能恢复。',
    ok: '彻底删除',
    danger: true,
  });
  if (!yes) return;
  const bks = await req(state.db.transaction('blocks').objectStore('blocks').index('workId').getAllKeys(id));
  for (const k of bks) await dbDel('blocks', k);
  const sks = await req(state.db.transaction('snapshots').objectStore('snapshots').index('workId').getAllKeys(id));
  for (const k of sks) await dbDel('snapshots', k);
  await dbDel('works', id);
  await loadWorks();
  renderWorks();
  toast('已彻底删除');
}

/* ---------- markdown / 成品 ---------- */

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inline(s) {
  let t = esc(s);
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return t.replace(/\n/g, '<br>');
}

function renderManuscript() {
  const w = currentWork();
  const parts = [];
  parts.push(`<h1>${esc(w ? w.title : '无题')}</h1>`);
  state.blocks.forEach((b) => {
    if (b.type === 'hr') { parts.push('<hr>'); return; }
    if (!b.md.trim()) return;
    const body = inline(b.md);
    if (b.type === 'h1' || b.type === 'h') parts.push(`<h2>${body}</h2>`);
    else if (b.type === 'h2') parts.push(`<h3>${body}</h3>`);
    else if (b.type === 'h3') parts.push(`<h4>${body}</h4>`);
    else if (b.type === 'quote') parts.push(`<blockquote><p>${body}</p></blockquote>`);
    else if (b.type === 'note') parts.push(`<p class="note">${body}</p>`);
    else parts.push(`<p>${body}</p>`);
  });
  $('#manuscript').innerHTML = parts.join('\n');
}

const HEAD_MD = { h: '## ', h1: '## ', h2: '### ', h3: '#### ' };

function blocksToMd(blocks) {
  return blocks
    .map((b) => {
      if (b.type === 'hr') return '---';
      if (b.type === 'img') return b.md.trim();
      if (!b.md.trim()) return '';
      if (HEAD_MD[b.type]) return HEAD_MD[b.type] + b.md;
      if (b.type === 'quote') return b.md.split('\n').map((l) => '> ' + l).join('\n');
      if (b.type === 'note') return '※ ' + b.md;
      return b.md.replace(/\n/g, '  \n');
    })
    .filter(Boolean)
    .join('\n\n');
}

/* ---------- export / import ---------- */

function downloadBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast('已导出 ' + name);
}

function download(name, text, mime = 'text/plain;charset=utf-8') {
  downloadBlob(name, new Blob([text], { type: mime }));
}

function yamlStr(s) {
  return '"' + String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function frontMatter(w, bs) {
  const d = new Date(w.createdAt);
  const pad = (n) => String(n).padStart(2, '0');
  const words = bs ? bs.reduce((n, b) => n + countWords(b.md), 0) : totalWords();
  const cat = w.groupId ? (state.groups.find((g) => g.id === w.groupId) || {}).name || '' : '';
  return [
    '---',
    `title: ${yamlStr(w.title || '无题')}`,
    `author: ${yamlStr(w.author || '')}`,
    `created: ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    `updated: ${new Date(w.updatedAt).toISOString().slice(0, 10)}`,
    `words: ${words}`,
    `slug: ${w.slug || ''}`,
    `categories: ${cat ? '[' + yamlStr(cat) + ']' : '[]'}`,
    `tags: []`,
    '---',
    '',
  ].join('\n');
}

async function exportOne() {
  await flush();
  const w = currentWork();
  if (!w) return toast('还没有作品');
  download(`${w.slug || 'work'}.md`, frontMatter(w, state.blocks) + blocksToMd(state.blocks));
}

async function exportAll() {
  await flush();
  const works = await dbAll('works');
  const blocks = await dbAll('blocks');
  const snaps = await dbAll('snapshots');
  download(
    `lyra-backup-${new Date().toISOString().slice(0, 10)}.json`,
    JSON.stringify({ app: 'lyra', version: 1, exportedAt: new Date().toISOString(), works, blocks, snapshots: snaps }, null, 2),
    'application/json'
  );
}

async function exportBook() {
  await flush();
  const works = state.works.slice().sort((a, b) => a.createdAt - b.createdAt);
  const out = ['# 散文集', ''];
  for (const w of works) {
    const bs = (await req(state.db.transaction('blocks').objectStore('blocks').index('workId').getAll(w.id)))
      .sort((a, b) => a.order - b.order);
    out.push(`# ${w.title || '无题'}`, '', blocksToMd(bs), '', '---', '');
  }
  download('lyra-collection.md', out.join('\n'));
}

async function exportZip() {
  if (!window.LyraZip) return toast('打包器未加载，请刷新页面');
  await flush();
  const works = await dbAll('works');
  const blocks = await dbAll('blocks');
  const snaps = await dbAll('snapshots');
  const byWork = {};
  blocks.forEach((b) => { (byWork[b.workId] = byWork[b.workId] || []).push(b); });

  const files = [];
  works.forEach((w) => {
    const bs = (byWork[w.id] || []).sort((a, b) => (a.order || 0) - (b.order || 0));
    files.push({ name: `works/${w.slug || w.id}.md`, data: frontMatter(w, bs) + blocksToMd(bs) });
  });
  files.push({
    name: 'library.json',
    data: JSON.stringify(
      { app: 'lyra', version: 1, exportedAt: new Date().toISOString(), works, blocks, snapshots: snaps },
      null,
      2
    ),
  });
  files.push({
    name: 'manifest.json',
    data: JSON.stringify(
      {
        app: 'lyra',
        schema: 1,
        exportedAt: new Date().toISOString(),
        works: works.length,
        blocks: blocks.length,
        files: files.length + 1,
      },
      null,
      2
    ),
  });

  const bytes = window.LyraZip.buildZip(files);
  downloadBlob(
    `lyra-backup-${new Date().toISOString().slice(0, 10)}.zip`,
    new Blob([bytes], { type: 'application/zip' })
  );
}

function importJSON(file) {
  const fr = new FileReader();
  fr.onload = async () => {
    try {
      const d = JSON.parse(fr.result);
      if (!d.works || !d.blocks) throw new Error('格式不符');
      const yes = await askConfirm({
        title: '导入备份',
        text: `将导入 ${d.works.length} 篇作品、${d.blocks.length} 个段落，并覆盖当前全部数据。`,
        ok: '导入并覆盖',
        danger: true,
      });
      if (!yes) return;
      for (const s of ['works', 'blocks', 'snapshots']) {
        await req(state.db.transaction(s, 'readwrite').objectStore(s).clear());
      }
      for (const w of d.works) await dbPut('works', w);
      for (const b of d.blocks) await dbPut('blocks', b);
      for (const s of d.snapshots || []) await dbPut('snapshots', s);
      await loadWorks();
      await openWork(state.works[0].id);
      toast('导入完成');
    } catch (e) {
      alert('导入失败：' + e.message);
    }
  };
  fr.readAsText(file);
}

/* ---------- snapshots ---------- */

async function makeSnapshot(kind = 'manual') {
  await flush();
  const w = currentWork();
  if (!w) return;
  const snap = {
    id: uid(),
    workId: w.id,
    kind,
    createdAt: now(),
    payload: {
      title: w.title,
      blocks: state.blocks.map((b) => ({ type: b.type, md: b.md })),
    },
  };
  await dbPut('snapshots', snap);
  const all = (await req(state.db.transaction('snapshots').objectStore('snapshots').index('workId').getAll(w.id)))
    .sort((a, b) => b.createdAt - a.createdAt);
  for (const old of all.slice(20)) await dbDel('snapshots', old.id);
  renderSnaps();
  if (kind === 'manual') toast('已保存快照');
}

async function renderSnaps() {
  const ul = $('#snapList');
  if (!state.workId) return;
  const all = (await req(state.db.transaction('snapshots').objectStore('snapshots').index('workId').getAll(state.workId)))
    .sort((a, b) => b.createdAt - a.createdAt);
  ul.innerHTML = '';
  all.slice(0, 6).forEach((s) => {
    const li = document.createElement('li');
    const t = new Date(s.createdAt);
    li.innerHTML = `<span>${t.toTimeString().slice(0, 5)} ${s.kind === 'auto' ? '自动' : '手动'} · ${s.payload.blocks.length} 段</span>`;
    const btn = document.createElement('button');
    btn.textContent = '恢复';
    btn.addEventListener('click', () => restoreSnap(s));
    li.appendChild(btn);
    ul.appendChild(li);
  });
  if (!all.length) ul.innerHTML = '<li><span>暂无备份</span></li>';
}

async function restoreSnap(s) {
  const yes = await askConfirm({
    title: '回到这份快照',
    text: '当前正文会先被存成一份快照，再换成这份的内容。',
    ok: '恢复',
  });
  if (!yes) return;
  await makeSnapshot('auto');
  state.blocks = s.payload.blocks.map((b, i) => {
    const nb = mkBlock(b.md, b.type === 'h' ? 'h1' : b.type);
    nb.order = i;
    return nb;
  });
  if (!state.blocks.length) state.blocks = [mkBlock('', 'p')];
  const w = currentWork();
  w.title = s.payload.title || w.title;
  w.updatedAt = now();
  state.structDirty = true;
  await req(state.db.transaction('blocks', 'readwrite').objectStore('blocks').index('workId').getAllKeys(state.workId))
    .then(async (keys) => { for (const k of keys) await dbDel('blocks', k); });
  await flush();
  renderEditor();
  render();
  renderWorks();
  toast('已恢复快照');
}

/* =========================================================
   云端备份：GitHub
   ========================================================= */

function syncCfg() {
  return window.LyraGitHub ? window.LyraGitHub.cfgGet() : { repo: '', branch: 'main', path: 'lyra', token: '', lastSha: '' };
}

function openSync() {
  fillSyncForm();
  const cfg = syncCfg();
  /* 已绑仓库才显示「解绑」 */
  const unbind = $('#btnUnbind');
  if (unbind) unbind.hidden = !cfg.repo;
  /* 已绑定 → 收起表单，只显示信息卡片 */
  const form = $('#githubForm');
  const editBtn = document.querySelector('[data-edit-github]');
  const statusEl = $('#syncModalStatus');
  if (form) form.hidden = !!cfg.repo;
  if (editBtn) editBtn.hidden = !cfg.repo;
  if (statusEl && cfg.repo) {
    statusEl.hidden = false;
    statusEl.dataset.kind = 'ok';
    statusEl.textContent = '配置已保存';
  }
  /* 仓库栏底部提示：与云账号的优先级关系 */
  const modeNote = $('#syncModeNote');
  if (modeNote) {
    if (cfg.repo) {
      const logged = !!(window.LyraCloud && window.LyraCloud.user);
      modeNote.hidden = false;
      modeNote.dataset.kind = logged ? 'info' : 'ok';
      modeNote.textContent = logged
        ? '已登录云账号：写完 1.5 秒上云，30 秒后同步到这个仓库（可在右侧关掉 GitHub 推送）。'
        : '未登录云账号：写完 30 秒后会自动推送到这个仓库。';
    } else {
      modeNote.hidden = true;
      modeNote.textContent = '';
    }
  }
  $('#syncModal').hidden = false;
  /* 未绑定才自动聚焦仓库输入框 */
  if (!cfg.repo && $('#ghRepo')) $('#ghRepo').focus();
}
/* 供 cloud.js（顶栏「同步」按钮）复用：保证从任何入口打开都回填表单 */
window.__lyraOpenSync = openSync;

/* 只读页：把当前仓库拼成一串可分享的链接。
   仓库公开时，任何人都能打开——不需要令牌、不经过我们这边。
   原理见 read.html：先直连 raw.githubusercontent.com，再退到 jsDelivr CDN。 */
function readUrl() {
  const c = syncCfg();
  const q = new URLSearchParams();
  if (c.repo) q.set('repo', c.repo);
  if (c.branch) q.set('branch', c.branch);
  q.set('path', c.path || 'lyra');
  return 'read.html?' + q.toString();
}

function openRead() {
  saveSyncCfg(true);
  const c = syncCfg();
  if (!c.repo) return toast('先填仓库 owner/repo');
  window.open(readUrl(), '_blank', 'noopener');
}

function closeSync() {
  $('#syncModal').hidden = true;
}

function syncStatus(text, hint) {
  const s = $('#syncState');
  if (s) s.textContent = text;
  if (hint !== undefined) {
    const h = $('#syncHint');
    if (h) h.textContent = hint;
  }
  /* 弹窗内的状态提示（用户能看到的地方） */
  const ms = $('#syncModalStatus');
  if (ms) {
    const full = hint !== undefined && hint ? text + ' · ' + hint : text;
    ms.textContent = full;
    ms.hidden = !full;
    const ok = /正常|已推送|已拉取|成功|正常/.test(text);
    const bad = /失败|连不上|错误|取消/.test(text);
    ms.dataset.kind = bad ? 'fail' : (ok ? 'ok' : 'info');
  }
}

function timeLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fillSyncForm() {
  const c = syncCfg();
  if ($('#ghRepo')) $('#ghRepo').value = c.repo || '';
  if ($('#ghBranch')) $('#ghBranch').value = c.branch || '';   // 留空 = 用仓库默认分支，别把 main 硬写进配置
  if ($('#ghPath')) $('#ghPath').value = c.path || 'lyra';
  if ($('#ghToken')) $('#ghToken').value = c.token || '';
  if (typeof window.__lyraRenderToken === 'function') window.__lyraRenderToken();
  const short = c.lastAt ? new Date(c.lastAt).toTimeString().slice(0, 5) : '';
  if (c.lastSha) syncStatus('已同步 ' + short);
  else if (c.repo) syncStatus('待推送');
  else syncStatus('未配置');
  const link = $('#linkRead');
  if (link) {
    link.hidden = !c.repo;
    if (c.repo) link.href = readUrl();
  }
}

function saveSyncCfg(quiet) {
  const repo = $('#ghRepo') ? $('#ghRepo').value.trim() : '';
  const branch = ($('#ghBranch') ? $('#ghBranch').value.trim() : '') || 'main';
  const path = (($('#ghPath') ? $('#ghPath').value.trim() : '') || 'lyra').replace(/^\/+|\/+$/g, '');
  const token = $('#ghToken') ? $('#ghToken').value.trim() : '';
  window.LyraGitHub.cfgSet({ repo, branch, path, token });
  const link = $('#linkRead');
  if (link) {
    link.hidden = !repo;
    if (repo) link.href = readUrl();
  }
  if (!quiet) {
    syncStatus(token ? '已配置' : '未配置');
    toast('同步配置已存在本机');
  }
  return window.LyraGitHub.cfgGet();
}

function unbindRepo() {
  const c = syncCfg();
  console.log('[Lyra] 解绑仓库，当前 repo =', c.repo);
  if (!c.repo) return toast('还没有绑定仓库');
  askConfirm({
    title: '解绑仓库',
    text: `将清除本机的同步配置（${c.repo || '未配置'}）。本机作品不会丢失，只是断开与 GitHub 的连接。`,
    ok: '解绑',
    danger: true,
  }).then((ok) => {
    if (!ok) return;
    window.LyraGitHub.cfgSet({ repo: '', branch: '', path: 'lyra', token: '', lastSha: '' });
    fillSyncForm();
    syncStatus('未配置');
    toast('已解绑仓库');
  });
}

function clearLocalCache() {
  console.log('[Lyra] 清除本地缓存被点击');
  askConfirm({
    title: '清除本地缓存',
    text: '将清空本机浏览器里的全部稿件、快照和设置，无法恢复。如果绑定了仓库，清空后可以「拉取」找回远端的稿子。',
    ok: '清空',
    danger: true,
  }).then((ok) => {
    if (!ok) return;
    const del = indexedDB.deleteDatabase('lyra');
    del.onsuccess = () => {
      localStorage.removeItem('lyra/ui');
      localStorage.removeItem('lyra/today');
      localStorage.removeItem('lyra/theme-ver');
      localStorage.removeItem('lyra/font-ver');
      toast('本地缓存已清空，正在刷新…');
      setTimeout(() => location.reload(), 600);
    };
    del.onerror = () => toast('清除失败，请刷新后重试');
    del.onblocked = () => toast('请关闭其他 Lyra 标签页后重试');
  });
}

function askConflict(title, text) {
  return new Promise((res) => {
    const box = $('#conflict');
    $('#cfTitle').textContent = title;
    $('#cfText').textContent = text;
    box.hidden = false;
    const done = (v) => {
      box.hidden = true;
      box.querySelectorAll('[data-cf]').forEach((b) => (b.onclick = null));
      res(v);
    };
    box.querySelectorAll('[data-cf]').forEach((b) => { b.onclick = () => done(b.dataset.cf); });
    box.onclick = (e) => { if (e.target === box) done('cancel'); };
  });
}

/* 合并两份分类列表：按名字去重，本地优先 */
function mergeGroups(localGroups, remoteGroups) {
  const out = [...localGroups];
  const names = new Set(localGroups.map((g) => g.name));
  (remoteGroups || []).forEach((g) => {
    if (!names.has(g.name)) { out.push(g); names.add(g.name); }
  });
  return out;
}

async function collectSyncFiles() {
  await flush();
  const cfg = syncCfg();
  const prefix = cfg.path || 'lyra';
  const works = await dbAll('works');
  const blocks = await dbAll('blocks');
  const snaps = await dbAll('snapshots');
  const byWork = {};
  blocks.forEach((b) => { (byWork[b.workId] = byWork[b.workId] || []).push(b); });

  const files = works.map((w) => {
    const bs = (byWork[w.id] || []).sort((a, b) => (a.order || 0) - (b.order || 0));
    return { path: `${prefix}/works/${w.slug || w.id}.md`, content: frontMatter(w, bs) + blocksToMd(bs) };
  });

  files.push({
    path: `${prefix}/library.json`,
    content: JSON.stringify(
      { app: 'lyra', version: 1, exportedAt: new Date().toISOString(), works, blocks, snapshots: snaps, groups: state.groups },
      null,
      2
    ),
  });  return { files, prefix };
}

async function gitTest() {
  const btn = $('#btnSyncTest');
  const preset = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '测试中…'; }
  const ms = $('#syncModalStatus');
  /* 立即给出可见反馈，避免「点了没反应」 */
  if (ms) { ms.hidden = false; ms.dataset.kind = 'info'; ms.textContent = '正在连接 GitHub…'; }
  try {
    /* 直接从表单读，不依赖中间状态 */
    const repoInput = $('#ghRepo');
    const tokenInput = $('#ghToken');
    const repoVal = repoInput ? repoInput.value.trim() : '';
    console.log('[Lyra] 表单值 repo="' + repoVal + '" token长度=' + (tokenInput ? tokenInput.value.trim().length : 0));
    if (!repoVal) throw new Error('请先在「仓库」里填 用户名/仓库名，例如 zhangsan/my-notes');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repoVal)) throw new Error('仓库格式不对，要写成 用户名/仓库名，中间只有一个斜杠');
    saveSyncCfg(true);
    syncStatus('测试中…');
    console.log('[Lyra] 保存后 cfg.repo=', syncCfg().repo);
    const r = await Promise.race([
      window.LyraGitHub.test(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('请求超时（15 秒）。GitHub 可能被网络限制，请稍后重试。')), 15000)),
    ]);
    if (r.branch && r.branch !== syncCfg().branch) {
      window.LyraGitHub.cfgSet({ branch: r.branch });
      fillSyncForm();
    }
    syncStatus('连接正常', `仓库 ${r.repo}${r.private ? '（私有）' : ''} · 分支 ${r.branch} · 远端 ${r.sha.slice(0, 7)}`);
    if (ms) { ms.hidden = false; ms.dataset.kind = 'ok'; ms.textContent = `✅ 连接正常 · ${r.repo}${r.private ? '（私有）' : ''} · 分支 ${r.branch} · 远端 ${r.sha.slice(0, 7)}`; }
    toast('连接正常：' + r.repo);
  } catch (e) {
    const msg = String(e.message || e);
    console.error('[Lyra] 测试连接失败:', e);
    let friendly = msg;
    if (/404|Not Found/.test(msg)) {
      const c = syncCfg();
      friendly = `找不到仓库「${c.repo}」或令牌无权访问。请检查：① 仓库名是否精确为 owner/repo（区分大小写）；② 令牌的 Repository access 是否勾了该仓库；③ Contents 权限是否 Read and write。`;
    } else if (/401|Bad credentials/.test(msg)) {
      friendly = '令牌无效或已过期，请重新生成 GitHub token。';
    } else if (/403/.test(msg)) {
      friendly = '权限不足：令牌需要 Contents → Read and write 权限。';
    } else if (/Failed to fetch|NetworkError/.test(msg)) {
      friendly = '网络连接失败，无法访问 GitHub。请检查网络或稍后重试。';
    }
    syncStatus('连接失败', friendly);
    if (ms) { ms.hidden = false; ms.dataset.kind = 'fail'; ms.textContent = '❌ ' + friendly; }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = preset; }
  }
}

async function gitPush(parentSha) {
  if (state.syncBusy) return;
  saveSyncCfg(true);
  const cfg = syncCfg();
  if (!cfg.repo) { openSync(); return toast('先填仓库 owner/repo'); }
  if (!cfg.token) { openSync(); return toast('推送需要 GitHub 令牌'); }

  state.syncBusy = true;
  syncStatus('连接中…');
  try {
    const head = parentSha ? { sha: parentSha } : await window.LyraGitHub.headSha();
    /* 本地记录的 baseSha 与云端 HEAD 不一致 = 云端有新提交。
       正确做法是「基于云端最新提交做增量合并」，而不是报错或覆盖。 */
    let rebase = false;
    if (!parentSha && cfg.lastSha && cfg.lastSha !== head.sha) {
      if (window.__lyraAutoPush) {
        /* 自动推送：直接基于最新 HEAD 合并，不打扰 */
        rebase = true;
        console.log('[Lyra] 自动推送：云端有新提交，改为基于最新 HEAD 合并');
      } else {
        const pick = await askConflict(
          '云端在你上次同步之后又有了新提交',
          `本机记录：${cfg.lastSha.slice(0, 7)}　云端当前：${head.sha.slice(0, 7)}。\n\n`
          + '· 「以本地覆盖远端」= 基于云端最新提交，把本地改动合并上去（推荐，不会丢云端内容）\n'
          + '· 「用远端覆盖本地」= 把云端内容拉到本地，覆盖本地（本地未推送的改动会丢）\n'
        );
        if (pick === 'cancel') { syncStatus('已取消'); return; }
        if (pick === 'remote') { state.syncBusy = false; await gitPull({ head: head.sha }); return; }
        /* pick === 'local'：不再拒绝，改为基于最新 HEAD 合并 */
        rebase = true;
      }
    }

    /* 关键修复：把 head 更新为云端最新的，避免 "Update is not a fast forward" */
    if (rebase) {
      head.sha = (await window.LyraGitHub.headSha()).sha;
      syncStatus('基于最新提交合并…', `基于云端最新 ${head.sha.slice(0, 7)} 合并本地改动`);
    }

    const { files, prefix } = await collectSyncFiles();
    const tree = await window.LyraGitHub.treeOf(head.sha);
    const mine = new Set(files.map((f) => f.path));

    /* 云端有、本地没有的文稿 */
    const onlyRemote = tree
      .filter((t) => t.type === 'blob' && t.path.startsWith(prefix + '/works/') && t.path.endsWith('.md') && !mine.has(t.path))
      .map((t) => t.path);

    /* 默认「只增不删」：备份工具不该因为本地少了几篇就把云端清空。
       真要删，由用户明确点头才做。 */
    let deletes = [];

    if (onlyRemote.length) {
      const localCount = files.filter((f) => f.path.startsWith(prefix + '/works/') && f.path.endsWith('.md')).length;
      const names = onlyRemote.map((p) => p.replace(prefix + '/works/', '')).slice(0, 5).join('、');
      const more = onlyRemote.length > 5 ? ` 等 ${onlyRemote.length} 篇` : '';
      /* 只有本地一篇都没有时，才可能是「想清空」，仍然要问 */
      const want = await askConfirm({
        title: '云端有本地没有的文稿',
        text: `本地 ${localCount} 篇，云端多出 ${onlyRemote.length} 篇：${names}${more}。\n\n`
          + '点「仅上传」= 只把本地改动推上去，云端多出的稿件原样保留。\n'
          + '点「取消」= 什么都不做。\n\n'
          + '（如确实想删云端的稿，请去 GitHub 网页操作，或先「拉取」到本地再整库覆盖。）',
        ok: '仅上传，保留云端',
        danger: false,
      });
      if (!want) { syncStatus('已取消推送'); return; }
      /* deletes 保持为空：绝不自动删除远端文件 */
    }

    /* library.json 也要合并：云端独有的作品不能被本地索引覆盖掉 */
    if (onlyRemote.length) {
      try {
        const libEntry = tree.find((t) => t.type === 'blob' && t.path === `${prefix}/library.json`);
        if (libEntry) {
          const remoteLib = JSON.parse(await window.LyraGitHub.readBlob(libEntry.sha));
          const localLibEntry = files.find((f) => f.path === `${prefix}/library.json`);
          if (localLibEntry && Array.isArray(remoteLib.works)) {
            const localLib = JSON.parse(localLibEntry.content);
            const localIds = new Set((localLib.works || []).map((w) => w.id));
            const localSlugs = new Set((localLib.works || []).map((w) => w.slug));
            const keepWorks = (remoteLib.works || []).filter((w) => !localIds.has(w.id) && !localSlugs.has(w.slug));
            if (keepWorks.length) {
              const keepIds = new Set(keepWorks.map((w) => w.id));
              const keepBlocks = (remoteLib.blocks || []).filter((b) => keepIds.has(b.workId));
              const merged = {
                ...localLib,
                works: [...(localLib.works || []), ...keepWorks],
                blocks: [...(localLib.blocks || []), ...keepBlocks],
                groups: mergeGroups(localLib.groups || [], remoteLib.groups || []),
                exportedAt: new Date().toISOString(),
                mergedFromRemote: keepWorks.length,
              };
              localLibEntry.content = JSON.stringify(merged, null, 2);
              syncStatus('合并云端索引…', `索引合并：本地 ${localLib.works.length} 篇 + 云端独有 ${keepWorks.length} 篇`);
            }
          }
        }
      } catch (e) {
        console.warn('[Lyra] library.json 合并失败，改为覆盖:', e && e.message);
      }
    }

    syncStatus('上传中…');
    const res = await window.LyraGitHub.commit(
      files,
      deletes,
      `Lyra 备份 ${new Date().toLocaleString('zh-CN')} · ${files.length} 个文件`,
      { parentSha: head.sha }
    );
    window.LyraGitHub.cfgSet({ lastSha: res.sha, lastAt: Date.now() });
    syncStatus('已推送 ' + timeLabel(Date.now()), `已推送 ${res.files} 个文件${res.deletes ? '，删掉 ' + res.deletes + ' 个远端多余文件' : '，云端多出的稿件已保留'}。提交 ${res.sha.slice(0, 7)}。`);
    toast('已推送到 GitHub');
  } catch (e) {
    syncStatus('推送失败');
    await askConflict('推送失败', String(e.message || e));
  } finally {
    state.syncBusy = false;
  }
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

async function gitPull(opts = {}) {
  if (state.syncBusy) return;
  saveSyncCfg(true);
  const cfg = syncCfg();
  if (!cfg.repo) { openSync(); return toast('先填仓库 owner/repo'); }

  state.syncBusy = true;
  syncStatus('读取远端…');
  try {
    const head = opts.head ? { sha: opts.head } : await window.LyraGitHub.headSha();
    const tree = await window.LyraGitHub.treeOf(head.sha);
    const prefix = cfg.path || 'lyra';
    const lib = tree.find((t) => t.type === 'blob' && t.path === `${prefix}/library.json`);
    let payload = null;

    if (lib) {
      payload = JSON.parse(await window.LyraGitHub.readBlob(lib.sha));
    } else {
      const mds = tree.filter((t) => t.type === 'blob' && t.path.startsWith(prefix + '/works/') && t.path.endsWith('.md'));
      if (!mds.length) throw new Error(`远端 ${prefix}/ 下没有找到 Lyra 备份`);
      payload = { works: [], blocks: [] };
      for (const f of mds) {
        const doc = parseMdDoc(await window.LyraGitHub.readBlob(f.sha));
        const w = {
          id: uid(),
          slug: doc.slug || f.path.split('/').pop().replace(/\.md$/, ''),
          title: doc.title || '无题',
          author: '',
          createdAt: now(),
          updatedAt: now(),
        };
        payload.works.push(w);
        doc.blocks.forEach((b, i) => payload.blocks.push({ ...mkBlock(b.md, b.type), workId: w.id, order: i }));
      }
    }

    const nWorks = (payload.works || []).filter((w) => !w.deletedAt).length;
    const ok = await askConfirm({
      title: '用远端覆盖本机',
      text: `远端有 ${nWorks} 篇作品，提交 ${head.sha.slice(0, 7)}。本机现有的作品、分类与快照都会被替换（覆盖前建议先导出一份全量 ZIP）。`,
      ok: '覆盖本机',
      danger: true,
    });
    if (!ok) { syncStatus('已取消'); return; }

    for (const s of ['works', 'blocks', 'snapshots', 'groups']) {
      await req(state.db.transaction(s, 'readwrite').objectStore(s).clear());
    }
    for (const w of payload.works || []) await dbPut('works', w);
    for (const b of payload.blocks || []) await dbPut('blocks', b);
    for (const s of payload.snapshots || []) await dbPut('snapshots', s);
    for (const g of payload.groups || []) await dbPut('groups', g);

    window.LyraGitHub.cfgSet({ lastSha: head.sha, lastAt: Date.now() });
    await loadWorks();
    await loadGroups();
    if (state.works[0]) await openWork(state.works[0].id);
    else { state.workId = null; state.blocks = []; render(); renderWorks(); }
    syncStatus('已拉取 ' + timeLabel(Date.now()), `已用远端覆盖本机：${nWorks} 篇作品。`);
    toast('已从 GitHub 拉取');
  } catch (e) {
    syncStatus('拉取失败');
    await askConflict('拉取失败', String(e.message || e));
  } finally {
    state.syncBusy = false;
  }
}

/* ---------- view / theme ---------- */

function setView(v) {
  state.view = v;
  const book = v === 'book';
  const ed = $('#editor');
  if (ed) ed.hidden = book;
  const ms = $('#manuscript');
  if (ms) ms.hidden = !book;
  const head = $('#docHead');
  if (head) head.hidden = book || !state.works.length;
  const handle = $('#blkHandle');
  if (handle) handle.hidden = true;
  closeBlockMenu();
  document.querySelectorAll('.seg').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  if (!state.works.length) { if (ed) ed.hidden = true; if (ms) ms.hidden = true; if (head) head.hidden = true; }
  if (book) renderManuscript();
}

function updateFontInfo() {
  const nameEl = $('#fontName');
  const prevEl = $('#fontPreview');
  const fontLabel = FONT_NAMES[ui.font] || ui.font;
  if (nameEl) nameEl.textContent = `${fontLabel} · ${ui.size}px`;
  if (prevEl) {
    prevEl.style.fontFamily = FONT_STACKS[ui.font] || FONT_STACKS.yahei;
    prevEl.style.fontSize = Math.min(ui.size + 2, 28) + 'px';
  }
}

function syncTypeUI() {
  const set = (id, v) => { const el = $('#' + id); if (el) el.value = v; };
  set('optFont', ui.font);
  if ($('#optTypewriter')) $('#optTypewriter').checked = !!ui.typewriter;
  updateFontInfo();

  // 数值框可输入：没在编辑时才回写，免得打字被冲掉
  const FMT = {
    size: (v) => String(v),
    lh: (v) => Number(v).toFixed(2),
    ls: (v) => Number(v).toFixed(3),
    indent: (v) => String(v),
    gap: (v) => String(v),
    width: (v) => String(v),
  };
  const num = (id, v) => {
    const el = $('#' + id);
    if (!el) return;
    if (el.tagName === 'INPUT') { if (document.activeElement !== el) el.value = v; }
    else el.textContent = v;
  };
  num('valSize', FMT.size(ui.size));
  num('valLh', FMT.lh(ui.lh));
  num('valLs', FMT.ls(ui.ls));
  num('valIndent', FMT.indent(ui.indent));
  num('valGap', FMT.gap(ui.gap));
  num('valWidth', FMT.width(ui.width));
}

function applyUI() {
  const root = document.documentElement;
  if (!FONT_STACKS[ui.font]) ui.font = 'yahei';
  root.dataset.theme = ui.theme;
  root.style.setProperty('--font-body', FONT_STACKS[ui.font]);
  root.style.setProperty('--size', ui.size + 'px');
  root.style.setProperty('--lh', String(ui.lh));
  root.style.setProperty('--ls', ui.ls + 'em');
  root.style.setProperty('--indent', ui.indent + 'em');
  root.style.setProperty('--gap', ui.gap + 'em');
  root.style.setProperty('--measure', ui.width + 'px');
  syncTypeUI();
  renderMeta();
  localStorage.setItem(UI_KEY, JSON.stringify(ui));
}

const THEMES = ['sky', 'paper', 'night', 'sepia'];
/* 顶栏的深浅按钮（nav.js）从这里改主题，好让 ui 与 dataset 不分岔 */
window.__lyraSetTheme = (t) => { if (THEMES.indexOf(t) > -1) { ui.theme = t; applyUI(); } };

function toggleFocus() {
  const on = !document.body.classList.contains('focus');
  document.body.classList.toggle('focus', on);
  document.body.classList.toggle('focusmode', on);
  $('#btnFocus').classList.toggle('on', on);
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._tm);
  t._tm = setTimeout(() => (t.hidden = true), 1800);
}

/* ---------- palette ---------- */

function typeActive(t) {
  const p = currentPara();
  if (p) return setType(p.dataset.id, t);
  if (state.activeId) return setType(state.activeId, t);
  toast('先把光标放进正文');
}

const COMMANDS = [
  { name: '新建作品', hint: 'Ctrl+N', run: newWork },
  { name: '新建项目', run: addGroup },
  { name: 'GitHub 推送备份', run: () => gitPush() },
  { name: 'GitHub 拉取备份', run: () => gitPull() },
  { name: '在只读页打开仓库', hint: 'read.html', run: openRead },
  { name: '设为一级标题', hint: 'Ctrl+Alt+1', run: () => typeActive('h1') },
  { name: '设为二级标题', hint: 'Ctrl+Alt+2', run: () => typeActive('h2') },
  { name: '设为三级标题', hint: 'Ctrl+Alt+3', run: () => typeActive('h3') },
  { name: '段落设为正文', hint: 'Ctrl+Alt+0', run: () => typeActive('p') },
  { name: '设为引用', run: () => typeActive('quote') },
  { name: '设为注', run: () => typeActive('note') },
  { name: '插入分隔线', run: () => typeActive('hr') },
  { name: '导出本篇 Markdown', hint: '.md', run: exportOne },
  { name: '导出整部散文集', run: exportBook },
  { name: '导出全量 ZIP（md + json）', hint: '.zip', run: exportZip },
  { name: '导出全量 JSON 备份', run: exportAll },
  { name: '打印 / 存为 PDF', hint: 'Ctrl+P', run: () => { setView('book'); setTimeout(() => window.print(), 120); } },
  { name: '存一版', run: () => makeSnapshot('manual') },
  { name: '专注模式', hint: 'Ctrl+.', run: toggleFocus },
  { name: '全屏模式', hint: 'F11', run: toggleFull },
  { name: '加粗', hint: 'Ctrl+B', run: () => applyInline('bold') },
  { name: '斜体', hint: 'Ctrl+I', run: () => applyInline('italic') },
  { name: '撤销', hint: 'Ctrl+Z', run: doUndo },
  { name: '重做', hint: 'Ctrl+Y', run: doRedo },
  { name: '插入图片', hint: '', run: pickImage },
  { name: '切换深浅', run: () => { ui.theme = (ui.theme === 'sky' || ui.theme === 'night') ? 'paper' : 'sky'; applyUI(); } },
  { name: '写作视图 / 成品视图', run: () => setView(state.view === 'edit' ? 'book' : 'edit') },
  { name: '重命名当前作品', run: () => $('#docTitle').focus() },
  { name: '搜索标题 / 正文', hint: '/', run: () => $('#navSearch').focus() },
];

let paletteIndex = 0;

function openPalette() {
  $('#palette').hidden = false;
  const inp = $('#paletteInput');
  inp.value = '';
  paletteIndex = 0;
  renderPalette('');
  inp.focus();
}

function paletteHits(q) {
  return COMMANDS.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()));
}

function renderPalette(q) {
  const list = $('#paletteList');
  const hits = paletteHits(q);
  list.innerHTML = '';
  hits.forEach((c, i) => {
    const li = document.createElement('li');
    if (i === paletteIndex) li.className = 'on';
    li.innerHTML = `<span></span><small></small>`;
    li.querySelector('span').textContent = c.name;
    li.querySelector('small').textContent = c.hint || '';
    li.addEventListener('click', () => { closePalette(); c.run(); });
    list.appendChild(li);
  });
}

function closePalette() { $('#palette').hidden = true; }

function runPalette() {
  const q = $('#paletteInput').value;
  const hits = paletteHits(q);
  const c = hits[paletteIndex];
  if (c) { closePalette(); c.run(); }
}

/* ---------- 面板：排版折叠 + 说明文字折叠 ----------
   面板里的解释性小字占的都是正文的地盘，默认收起来，想看的人点「i」。 */

function setTypeOpen(on) {
  ui.typeOpen = !!on;
  const p = $('#typePanel');
  if (p) p.classList.toggle('shut', !on);
  const b = $('#typeToggle');
  if (b) b.setAttribute('aria-expanded', on ? 'true' : 'false');
  localStorage.setItem(UI_KEY, JSON.stringify(ui));
}

function initTypePanel() {
  if (!$('#typeToggle')) return;
  $('#typeToggle').addEventListener('click', () => setTypeOpen(!ui.typeOpen));
  setTypeOpen(ui.typeOpen !== false);
}

function applyHint(key, on) {
  ui.hints[key] = !!on;
  document.querySelectorAll(`.hint-btn[data-hint="${key}"]`).forEach((b) => {
    b.setAttribute('aria-expanded', on ? 'true' : 'false');
    b.title = on ? '收起说明' : '说明（点击展开）';
    const panel = b.closest('.panel');
    if (panel) panel.classList.toggle('show-hint', !!on);
  });
  localStorage.setItem(UI_KEY, JSON.stringify(ui));
}

function initHints() {
  document.querySelectorAll('.hint-btn[data-hint]').forEach((b) => {
    const key = b.dataset.hint;
    b.addEventListener('click', (e) => {
      e.stopPropagation();   // 云端备份那一行整行可点，别顺手把弹窗打开
      applyHint(key, !(ui.hints[key]));
    });
    applyHint(key, ui.hints[key]);
  });
}

/* ---------- 左栏收纳 + 确认框 ---------- */

function applyRailShut() {
  document.body.classList.toggle('shut-proj', !!ui.shutProj);
  document.body.classList.toggle('shut-work', !!ui.shutWork);
  const p = $('#btnOpenProj');
  const w = $('#btnOpenWork');
  const box = $('#railOpen');
  if (p) p.hidden = !ui.shutProj;
  if (w) w.hidden = !ui.shutWork;
  if (box) box.hidden = !(ui.shutProj || ui.shutWork);
  localStorage.setItem(UI_KEY, JSON.stringify(ui));
}

function setRailShut(which, on) {
  ui[which] = !!on;
  applyRailShut();
}

/* ---------- 窄屏抽屉 ----------
   900 以下左两栏不能并排站，改成一个抽屉两级走：先项目，选完自动翻到作品；
   1180 以下右栏放不下，改成右边拉出来的面板。遮罩一点就收。 */
const narrowMQ = window.matchMedia('(max-width: 900px)');
const tabletMQ = window.matchMedia('(max-width: 1180px)');

function drawerOn() {
  const b = document.body.classList;
  return b.contains('drawer-proj') || b.contains('drawer-work') || b.contains('drawer-rail');
}

function setDrawer(which) {
  const b = document.body.classList;
  b.toggle('drawer-proj', which === 'proj');
  b.toggle('drawer-work', which === 'work');
  b.toggle('drawer-rail', which === 'rail');
  const on = !!which;
  if ($('#scrim')) $('#scrim').hidden = !on;
  const d = $('#btnDrawer');
  const p = $('#btnPanels');
  if (d) d.classList.toggle('on', which === 'proj' || which === 'work');
  if (p) p.classList.toggle('on', which === 'rail');
}

function closeDrawers() {
  if (drawerOn()) setDrawer('');
}

function initDrawers() {
  const onDrawer = () => document.body.classList.contains('drawer-proj')
    || document.body.classList.contains('drawer-work');
  if ($('#btnDrawer')) {
    $('#btnDrawer').addEventListener('click', () => {
      setDrawer(onDrawer() ? '' : 'proj');
      if (!onDrawer()) $('#projList') && $('#projList').scrollIntoView({ block: 'nearest' });
    });
  }
  if ($('#btnPanels')) {
    $('#btnPanels').addEventListener('click', () => {
      /* 桌面：切换右栏显隐（shut-rail）；窄屏：抽屉模式 */
      if (window.innerWidth > 1024) {
        document.body.classList.toggle('shut-rail');
        $('#btnPanels').classList.toggle('on', !document.body.classList.contains('shut-rail'));
      } else {
        setDrawer(document.body.classList.contains('drawer-rail') ? '' : 'rail');
      }
    });
  }
  if ($('#btnCloseRail')) $('#btnCloseRail').addEventListener('click', closeDrawers);
  if ($('#btnBackProj')) $('#btnBackProj').addEventListener('click', () => setDrawer('proj'));
  if ($('#scrim')) $('#scrim').addEventListener('click', closeDrawers);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawerOn()) closeDrawers(); });
  const reset = () => closeDrawers();
  [narrowMQ, tabletMQ].forEach((m) => (m.addEventListener ? m.addEventListener('change', reset) : m.addListener(reset)));
}

/* 系统 confirm 长得太丑，也不方便把后果写清楚；统一换成站内的一个框 */
function askConfirm(opts) {
  const o = typeof opts === 'string' ? { title: opts } : opts || {};
  return new Promise((res) => {
    const box = $('#askModal');
    $('#askTitle').textContent = o.title || '确认';
    $('#askText').textContent = o.text || '';
    $('#askText').hidden = !o.text;
    $('#askYes').textContent = o.ok || '确定';
    $('#askYes').classList.toggle('danger', !!o.danger);
    box.hidden = false;

    const done = (v) => {
      box.hidden = true;
      $('#askYes').onclick = null;
      $('#askNo').onclick = null;
      box.onclick = null;
      document.removeEventListener('keydown', onKey);
      res(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
    };
    $('#askYes').onclick = () => done(true);
    $('#askNo').onclick = () => done(false);
    box.onclick = (e) => { if (e.target === box) done(false); };
    document.addEventListener('keydown', onKey);
  });
}

/* ---------- works ---------- */

async function newWork(groupId) {
  if (typeof groupId !== 'string') groupId = null;
  await flush();
  const w = { id: uid(), slug: 'work-' + uid().slice(-4), title: '无题', author: '', createdAt: now(), updatedAt: now() };
  if (groupId) w.groupId = groupId;
  await dbPut('works', w);
  /* 空白白板：不带任何模板，直接开写 */
  await loadWorks();
  state.pick = groupId || 'all';
  await openWork(w.id);
  $('#docTitle').select();
}

/* ---------- 浮动格式工具条（选中文字即排版） ---------- */

function updateFmtBar() {
  const bar = $('#fmtBar');
  if (!bar) return;
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) { bar.hidden = true; return; }
  const ed = editorEl();
  if (!ed || !ed.contains(sel.anchorNode)) { bar.hidden = true; return; }
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  if (!rect.width && !rect.height) { bar.hidden = true; return; }
  bar.hidden = false;
  const bw = bar.offsetWidth, bh = bar.offsetHeight;
  let top = rect.top - bh - 8;
  if (top < 52) top = rect.bottom + 8;
  let left = rect.left + rect.width / 2;
  left = Math.max(bw / 2 + 8, Math.min(innerWidth - bw / 2 - 8, left));
  bar.style.top = top + 'px';
  bar.style.left = left + 'px';
}

function applyInline(cmd) {
  if (cmd === 'code') {
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return;
    const text = sel.toString();
    if (!text) return;
    document.execCommand('insertHTML', false, '<code>' + esc(text) + '</code>');
  } else {
    document.execCommand(cmd);
  }
  syncFromDom();
  scheduleSave();
}

function pickImage() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'image/*';
  inp.onchange = () => { if (inp.files[0]) insertImageFile(inp.files[0]); };
  inp.click();
}

/* ---------- 图片工具：改名 / 上移 / 下移 / 删除 ---------- */

function imgTool(act, id) {
  if (act === 'up') { movePara(id, -1); return; }
  if (act === 'down') { movePara(id, 1); return; }
  if (act === 'del') {
    (async () => {
      const yes = await askConfirm({ title: '删除这张图片？', text: '删掉后可以用 Ctrl+Z 撤回。', ok: '删除', danger: true });
      if (!yes) return;
      syncFromDom();
      const b = blockAt(id);
      if (!b) return;
      const i = state.blocks.indexOf(b);
      state.blocks.splice(i, 1);
      state.dirty.delete(id);
      dbDel('blocks', id);
      const el = document.querySelector(`#editor .para[data-id="${id}"]`);
      if (el) el.remove();
      ensurePara();
      state.structDirty = true;
      scheduleSave();
      markLast();
      uiRefresh();
      histCommit();
      toast('图片已删除');
    })();
    return;
  }
  if (act === 'rename') renameImg(id);
}

function renameImg(id) {
  const b = blockAt(id);
  const el = document.querySelector(`#editor .para[data-id="${id}"]`);
  if (!b || !el) return;
  const cap = el.querySelector('.img-cap');
  if (!cap) return;
  if (el.querySelector('input.img-rename')) return;
  const m = b.md.match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
  const src = m ? m[2] : b.md.trim();

  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'img-rename';
  inp.value = m ? m[1] : '';
  inp.placeholder = '图注';
  inp.style.cssText = 'margin-top:6px;width:min(320px,80%);text-align:center;font-size:12.5px;'
    + 'border:1px solid var(--accent);border-radius:6px;padding:3px 8px;'
    + 'background:var(--paper);color:var(--ink);outline:none;';
  cap.replaceWith(inp);
  inp.focus();
  inp.select();
  const commit = () => {
    const alt = inp.value.trim();
    b.md = `![${alt}](${src})`;
    b.updatedAt = now();
    state.dirty.add(b.id);
    scheduleSave();
    const el2 = document.querySelector(`#editor .para[data-id="${id}"]`);
    if (el2) el2.replaceWith(makePara(b));
    histCommit();
  };
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') {
      e.preventDefault();
      const el2 = document.querySelector(`#editor .para[data-id="${id}"]`);
      if (el2) el2.replaceWith(makePara(b));
    }
  });
  inp.addEventListener('blur', commit, { once: true });
}

/* ---------- 文字颜色：色板 + 着色 ---------- */

const TEXT_COLORS = [
  { name: '默认', hex: '' },
  { name: '砖红', hex: '#B03A2E' },
  { name: '赭石', hex: '#A64B2A' },
  { name: '秋黄', hex: '#B8860B' },
  { name: '青竹', hex: '#2F7A5E' },
  { name: '靛蓝', hex: '#2C6FBB' },
  { name: '紫棠', hex: '#7B4B9E' },
  { name: '墨灰', hex: '#6B6B6B' },
];

function applyColor(hex) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) { toast('先选中要着色的文字'); return; }
  if (!hex) {
    // 默认色：去掉选区内的颜色 span
    const r = sel.getRangeAt(0);
    const root = r.commonAncestorContainer;
    const spans = [...editorEl().querySelectorAll('span[style*="color"]')].filter(
      (s) => s.contains(root) || root.contains(s) || s === root
    );
    spans.forEach((s) => {
      const parent = s.parentNode;
      while (s.firstChild) parent.insertBefore(s.firstChild, s);
      parent.removeChild(s);
    });
    syncFromDom();
    scheduleSave();
    return;
  }
  document.execCommand('styleWithCSS', false, true);
  document.execCommand('foreColor', false, hex);
  syncFromDom();
  scheduleSave();
}

function openColorPop(anchor) {
  const pop = $('#colorPop');
  if (!pop) return;
  pop.innerHTML = '';
  TEXT_COLORS.forEach((c) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw';
    b.title = c.name;
    if (c.hex) {
      b.style.setProperty('--sw', c.hex);
      b.style.background = c.hex;
    } else {
      b.textContent = 'A';
    }
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      applyColor(c.hex);
      pop.hidden = true;
    });
    pop.appendChild(b);
  });
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth;
  pop.style.top = (r.bottom + 8) + 'px';
  pop.style.left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.left + r.width / 2 - pw / 2)) + 'px';
}

function closeColorPop() {
  const pop = $('#colorPop');
  if (pop) pop.hidden = true;
}

function setupFmtBar() {
  const bar = $('#fmtBar');
  if (!bar) return;
  bar.addEventListener('mousedown', (e) => e.preventDefault());
  bar.addEventListener('click', (e) => {
    const btn = e.target.closest('.fmt-btn');
    if (!btn) return;
    if (btn.dataset.cmd) { applyInline(btn.dataset.cmd); updateFmtBar(); }
    else if (btn.dataset.block) {
      const p = currentPara();
      if (p) setType(p.dataset.id, btn.dataset.block);
    }
    else if (btn.dataset.action === 'image') { pickImage(); }
    else if (btn.dataset.action === 'color') { openColorPop(btn); }
  });
}

/* ---------- 撤销 / 重做（Word 习惯：Ctrl+Z 撤销、Ctrl+Y 重做） ----------
   编辑器是自绘的块模型，浏览器原生撤销栈在换段、改块类型之后会错乱，
   所以自己养一摞快照：每停手片刻落一格，撤销就回到上一格。 */
const hist = { undo: [], redo: [], snap: null, timer: null };

function snapNow() {
  const w = currentWork();
  return JSON.stringify({
    title: (w && w.title) || '',
    blocks: state.blocks.map((b) => ({ id: b.id, type: b.type, md: b.md })),
  });
}

function histReset() {
  clearTimeout(hist.timer);
  hist.timer = null;
  hist.undo.length = 0;
  hist.redo.length = 0;
  hist.snap = snapNow();
  histBtns();
}

function histCommit() {
  clearTimeout(hist.timer);
  hist.timer = null;
  if (hist.snap === null) { hist.snap = snapNow(); return; }
  const cur = snapNow();
  if (cur === hist.snap) return;
  hist.undo.push(hist.snap);
  if (hist.undo.length > 60) hist.undo.shift();
  hist.redo.length = 0;
  hist.snap = cur;
  histBtns();
}

function scheduleHist() {
  clearTimeout(hist.timer);
  hist.timer = setTimeout(histCommit, 600);
}

function histBtns() {
  const u = $('#btnUndo'); if (u) u.disabled = !hist.undo.length;
  const r = $('#btnRedo'); if (r) r.disabled = !hist.redo.length;
}

function histApply(json) {
  const d = JSON.parse(json);
  const w = currentWork();
  // 恢复快照：多出来的块要从库里删掉，免得下次打开又冒出来
  const keep = new Set(d.blocks.map((x) => x.id));
  state.blocks.forEach((b) => { if (!keep.has(b.id)) dbDel('blocks', b.id); });
  const byId = new Map(state.blocks.map((b) => [b.id, b]));
  state.blocks = d.blocks.map((x, i) => {
    const b = byId.get(x.id) || mkBlock(x.md, x.type);
    b.type = x.type;
    b.md = x.md;
    b.order = i;
    return b;
  });
  if (w && typeof d.title === 'string' && w.title !== d.title) {
    w.title = d.title;
    const t = $('#docTitle'); if (t) t.value = d.title;
    renderWorks();
    markSample();
  }
  renderEditor();
  state.blocks.forEach((b) => state.dirty.add(b.id));
  state.structDirty = true;
  scheduleSave();
  uiRefresh();
  const act = state.activeId && document.querySelector(`#editor .para[data-id="${state.activeId}"]`);
  if (act) placeCaret(act, 0);
}

function doUndo() {
  if (state.composing) return;
  histCommit();
  if (!hist.undo.length) { toast('已经到最早的一步了'); return; }
  hist.redo.push(hist.snap);
  hist.snap = hist.undo.pop();
  histApply(hist.snap);
  histBtns();
  toast('已撤销');
}

function doRedo() {
  if (state.composing) return;
  histCommit();
  if (!hist.redo.length) { toast('没有可重做的了'); return; }
  hist.undo.push(hist.snap);
  hist.snap = hist.redo.pop();
  histApply(hist.snap);
  histBtns();
  toast('已重做');
}

/* ---------- 全屏模式 ---------- */

function toggleFull() {
  if (!document.documentElement.requestFullscreen) { toggleFocus(); return; }
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}

function onFullScreenChange() {
  // 全屏只是把浏览器栏让开，不再顺手替用户开专注模式
  document.body.classList.toggle('fullscreen', !!document.fullscreenElement);
}

/* ---------- bind ---------- */

function bind() {
  const ed = editorEl();

  /* 点顶栏 = 保存。顶栏是离开这一页的唯一出口，手上那口气不能留在内存里。
     · 任何一次点击先落盘（没改动时 flush 是空操作，不会白写 IndexedDB）
     · 「作品 / 仓库」是站内跳转：先存完再走，防止最后一句丢在取消导航的路上 */
  const bar = document.querySelector('.topbar');
  if (bar) {
    bar.addEventListener('mousedown', (e) => {
      if (e.target.closest('input, select, textarea')) return;
      const a = document.activeElement;
      if (a && a !== document.body && typeof a.blur === 'function') a.blur();  // 字数、段落归属先落定
    });

    bar.addEventListener('click', (e) => {
      const link = e.target.closest('a[href]');
      if (!link) { flush(); return; }
      const href = link.getAttribute('href');
      if (!href || link.target === '_blank' || e.metaKey || e.ctrlKey || e.shiftKey) { flush(); return; }

      const url = new URL(href, location.href);
      // 点的是当前这一页（写作台自己）：存一次就够，别让整页重载
      if (url.pathname === location.pathname && !url.search) { e.preventDefault(); flush(); return; }

      e.preventDefault();
      flush().finally(() => { location.href = href; });
    });
  }

  $('#docTitle').addEventListener('input', async (e) => {
    const w = currentWork();
    if (!w) return;
    w.title = e.target.value;
    w.updatedAt = now();
    /* 给它起了自己的名字，它就不是「示例」了。只在这第一次清标记，
       并且直接收掉那条提示（不调 renderMeta，免得把光标顶到行尾）。 */
    if (w.sample) {
      w.sample = false;
      dbPut('works', w);
      const sm = $('#docSample');
      if (sm) sm.hidden = true;
    }
    scheduleSave();
    renderManuscript();
    renderWorks();
  });

  $('#docTitle').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = ed.firstElementChild;
      if (first && first.dataset.type !== 'hr') placeCaret(first, 0);
      else ed.focus();
    }
  });

  document.querySelectorAll('.seg').forEach((b) =>
    b.addEventListener('click', () => setView(b.dataset.view))
  );

  ed.addEventListener('input', onInput);
  ed.addEventListener('keydown', onEditorKeyDown);
  /* 图片工具条（块是 contenteditable=false，点击照常进来） */
  ed.addEventListener('click', (e) => {
    const tb = e.target.closest('.img-tb');
    if (!tb) return;
    e.preventDefault();
    const host = tb.closest('.img-block');
    imgTool(tb.dataset.act, host && host.dataset.id);
  });
  /* 点别处收起色板 */
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#colorPop') && !e.target.closest('[data-action="color"]')) closeColorPop();
  });
  ed.addEventListener('paste', onPaste);
  ed.addEventListener('dragover', (e) => { e.preventDefault(); });
  ed.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    files.forEach((f) => insertImageFile(f));
  });
  ed.addEventListener('focus', updateActive);
  ed.addEventListener('compositionstart', () => { state.composing = true; });
  ed.addEventListener('compositionend', () => {
    state.composing = false;
    syncFromDom();
    decorate(currentPara());
    scheduleUI();
  });

  let fmtRaf = 0;
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const c = sel.getRangeAt(0).startContainer;
    if (c === ed || ed.contains(c)) updateActive();
    cancelAnimationFrame(fmtRaf);
    fmtRaf = requestAnimationFrame(updateFmtBar);
  });

  // 点空白处，把光标送到最后一段（像 Word）
  $('#sheet').addEventListener('mousedown', (e) => {
    if (state.view !== 'edit') return;
    if (e.target.closest('.para') || e.target.closest('button, input, article, .empty-state')) return;
    const last = ed.lastElementChild;
    if (!last) return;
    if (last.dataset.type === 'hr') return;
    e.preventDefault();
    placeCaret(last, paraText(last).length);
  });

  setupBlockTools();
  initTypePanel();
  initHints();

  $('#navSearch').addEventListener('input', (e) => {
    state.navQuery = e.target.value;
    renderOutline();
  });
  $('#navSearch').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.target.value = ''; state.navQuery = ''; renderOutline(); e.target.blur(); }
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = $('#outline .nav-row');
      if (first) first.click();
    }
  });

  $('#btnNewWork').addEventListener('click', () => {
    newWork(state.pick === 'all' || state.pick === 'trash' ? null : state.pick);
  });

  // 左右两栏的收起与唤回
  if ($('#btnShutProj')) $('#btnShutProj').addEventListener('click', () => setRailShut('shutProj', true));
  if ($('#btnShutWork')) $('#btnShutWork').addEventListener('click', () => setRailShut('shutWork', true));
  if ($('#btnOpenProj')) $('#btnOpenProj').addEventListener('click', () => { setRailShut('shutProj', false); setDrawer(''); });
  if ($('#btnOpenWork')) $('#btnOpenWork').addEventListener('click', () => { setRailShut('shutWork', false); setDrawer(''); });
  applyRailShut();

  initDrawers();

  const newGroupBtn = $('#btnNewGroup');
  if (newGroupBtn) newGroupBtn.addEventListener('click', (e) => { e.stopPropagation(); addGroup(); });

  const syncToggle = $('#syncToggle');
  if (syncToggle) syncToggle.addEventListener('click', openSync);
  /* 只有点 × 才关闭；点遮罩空白处不关（用户要求） */
  document.querySelectorAll('[data-sync-close]').forEach((b) => b.addEventListener('click', closeSync));
  fillSyncForm();
  if ($('#btnSyncCfg')) $('#btnSyncCfg').addEventListener('click', () => saveSyncCfg());
  /* 「修改配置」：已绑定时展开表单 */
  const editGh = document.querySelector('[data-edit-github]');
  if (editGh) {
    editGh.addEventListener('click', (e) => {
      e.preventDefault();
      const form = $('#githubForm');
      if (form) form.hidden = false;
      editGh.hidden = true;
      const st = $('#syncModalStatus');
      if (st) st.hidden = true;
      if ($('#ghRepo')) $('#ghRepo').focus();
    });
  }
  if ($('#btnSyncTest')) $('#btnSyncTest').addEventListener('click', gitTest);
  if ($('#btnPush')) $('#btnPush').addEventListener('click', () => gitPush());
  if ($('#btnPull')) $('#btnPull').addEventListener('click', () => gitPull());
  if ($('#btnUnbind')) $('#btnUnbind').addEventListener('click', unbindRepo);
  if ($('#btnClearCache')) $('#btnClearCache').addEventListener('click', clearLocalCache);
  if ($('#btnRead')) $('#btnRead').addEventListener('click', () => { closeSync(); openRead(); });
  $('#btnFocus').addEventListener('click', toggleFocus);
  $('#btnFull').addEventListener('click', toggleFull);
  document.addEventListener('fullscreenchange', onFullScreenChange);
  setupFmtBar();
  $('#btnPalette').addEventListener('click', openPalette);
  $('#btnSnap').addEventListener('click', () => makeSnapshot('manual'));

  $('#btnExport').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#menu').hidden = !$('#menu').hidden;
  });
  $('#menu').addEventListener('click', (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    $('#menu').hidden = true;
    if (act === 'md') exportOne();
    if (act === 'book') exportBook();
    if (act === 'zip') exportZip();
    if (act === 'json') exportAll();
    if (act === 'print') { setView('book'); setTimeout(() => window.print(), 120); }
  });
  document.addEventListener('mousedown', (e) => {
    if (!$('#grpMenu').hidden && !$('#grpMenu').contains(e.target) && !e.target.classList.contains('w-move')) {
      $('#grpMenu').hidden = true;
    }
  });

  document.addEventListener('click', () => { $('#menu').hidden = true; });

  $('#btnImport').addEventListener('click', () => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.json';
    inp.onchange = () => inp.files[0] && importJSON(inp.files[0]);
    inp.click();
  });

  $('#btnAbout').addEventListener('click', () => {
    alert(
      [
        'Lyra · 写作台 v0.6（本地雏形）',
        '',
        '数据只存在这台电脑的浏览器里（IndexedDB），不上传任何地方，',
        '除非你自己在右栏「云端备份」里配了 GitHub 仓库并点推送。',
        '换电脑、换域名之前，务必先「导出 → 全量 ZIP」。',
        '',
        '写作',
        '  Enter          新起一段（与 WPS / Word 一致）',
        '  Shift+Enter    段内换行',
        '  Backspace      段首退格 → 并入上一段',
        '  Del            段尾向后并段',
        '  **文字**       边写边变成粗体（*斜体*、`代码` 同理）',
        '  选中文字       弹出格式工具条（加粗 / 斜体 / 标题 / 引用）',
        '  Ctrl+B / I     加粗 / 斜体',
        '  Ctrl+Z         撤销（Ctrl+Y / Ctrl+Shift+Z 重做，Alt+Z 同撤销）',
        '  功能区         正文上方那排按钮：撤销 / 重做 / 插图 / 加粗 / 标题…',
        '  悬停段首 ⠿      改类型 / 上移 / 下移 / 删除',
        '  Ctrl+Alt+0~3   正文 / 一 / 二 / 三级标题',
        '',
        '左栏（两栏）',
        '  第一栏 项目      全部 / 各项目 / 回收站',
        '  第二栏 作品      当前项目下的作品',
        '  项目行 ＋ / ✕    在该项目新建 / 删除项目',
        '  双击项目名       重命名',
        '  作品行 ⇄        移到别的项目',
        '',
        '右栏（从上往下）',
        '  排版            字体 / 字号 / 行距…，点标题可收起',
        '  导航            点标题跳段、▾ 折叠、搜索框找正文',
        '  说明那个 i      面板里的小字默认收起，点 i 才展开',
        '',
        '窄屏（手机 / 平板）',
        '  ☰              项目 → 选完自动翻到作品 → 点一篇就收回',
        '  面板按钮        排版 / 导航 / 统计，从右边拉出来，点遮罩收回',
        '  栏标题 ‹        桌面上收掉左两栏，顶栏会留下「项目 › 作品 ›」',
        '',
        '只读页',
        '  read.html?repo=owner/repo',
        '  仓库公开时谁都能打开，不需要令牌；私有仓库要一份只读令牌。',
        '  写作台「云端备份 → 只读页」会直接生成这串链接。',
        '',
        '其他',
        '  Ctrl+S         立刻保存到本地',
        '  Ctrl+K         命令面板',
        '  Ctrl+. / Esc   专注模式',
        '  F11            全屏模式（隐藏浏览器栏；不再自动开专注）',
        '  Ctrl+Shift+S   存一版',
        '  Ctrl+N         新建作品',
        '  Ctrl+P         打印 / 存为 PDF',
      ].join('\n')
    );
  });

  /* 功能区：撤销 / 重做 / 插图 / 格式与段落按钮 */
  const ribbon = $('#ribbon');
  if (ribbon) {
    ribbon.addEventListener('mousedown', (e) => {
      if (e.target.closest('.rib-btn')) e.preventDefault(); // 别抢正文选区
    });
    ribbon.addEventListener('click', (e) => {
      const btn = e.target.closest('.rib-btn');
      if (!btn) return;
      if (btn.id === 'btnUndo') { doUndo(); return; }
      if (btn.id === 'btnRedo') { doRedo(); return; }
      if (btn.id === 'btnImage') { pickImage(); return; }
      if (btn.dataset.action === 'color') { openColorPop(btn); return; }
      if (btn.dataset.cmd) { applyInline(btn.dataset.cmd); return; }
      if (btn.dataset.block) {
        const p = currentPara();
        if (p) setType(p.dataset.id, btn.dataset.block);
      }
    });
  }

  /* 排版步进器：点一下走一格，按住连发；到头就停 */
  document.querySelectorAll('#typeBody .stepper').forEach((sp) => {
    const key = sp.dataset.key;
    const min = Number(sp.dataset.min);
    const max = Number(sp.dataset.max);
    const step = Number(sp.dataset.step);
    const dec = (String(step).split('.')[1] || '').length;
    const bump = (dir) => {
      const cur = Number(ui[key]);
      const next = Math.min(max, Math.max(min, Number((cur + dir * step).toFixed(dec))));
      if (next === cur) return;
      ui[key] = next;
      applyUI();
    };
    sp.querySelectorAll('.step-btn').forEach((btn) => {
      const dir = Number(btn.dataset.dir);
      let hold = null;
      let repeat = null;
      const stop = () => { clearTimeout(hold); clearInterval(repeat); hold = repeat = null; };
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        bump(dir);
        hold = setTimeout(() => { repeat = setInterval(() => bump(dir), 70); }, 450);
      });
      btn.addEventListener('pointerup', stop);
      btn.addEventListener('pointerleave', stop);
      btn.addEventListener('pointercancel', stop);
      // 键盘可达：回车/空格触发的 click（detail 为 0）
      btn.addEventListener('click', (e) => { if (e.detail === 0) bump(dir); });
    });

    // 数值框直接输入：回车/失焦生效，越界自动收拢
    const inp = sp.querySelector('input.val');
    if (inp) {
      const commit = () => {
        const v = parseFloat(inp.value);
        if (Number.isNaN(v)) { inp.value = ui[key]; return; }
        const next = Math.min(max, Math.max(min, Number(v.toFixed(dec))));
        if (next !== ui[key]) { ui[key] = next; applyUI(); }
        // 立刻把规范值写回（含越界收拢），不等失焦
        inp.value = next;
      };
      inp.addEventListener('change', commit);
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); inp.blur(); }
        if (e.key === 'Escape') { inp.value = ui[key]; inp.blur(); }
      });
    }
  });

  if ($('#optFont')) $('#optFont').addEventListener('change', (e) => { ui.font = e.target.value; applyUI(); });
  if ($('#optTypewriter')) {
    $('#optTypewriter').addEventListener('change', (e) => { ui.typewriter = e.target.checked; applyUI(); });
  }
  if ($('#optReset')) {
    $('#optReset').addEventListener('click', () => {
      Object.assign(ui, TYPO_DEFAULT);
      applyUI();
      toast('排版已恢复默认');
    });
  }

  $('#palette').addEventListener('click', (e) => { if (e.target.id === 'palette') closePalette(); });
  $('#paletteInput').addEventListener('input', (e) => { paletteIndex = 0; renderPalette(e.target.value); });
  $('#paletteInput').addEventListener('keydown', (e) => {
    const q = e.target.value;
    const hits = paletteHits(q);
    if (e.key === 'Escape') closePalette();
    if (e.key === 'ArrowDown') { e.preventDefault(); paletteIndex = Math.min(hits.length - 1, paletteIndex + 1); renderPalette(q); }
    if (e.key === 'ArrowUp') { e.preventDefault(); paletteIndex = Math.max(0, paletteIndex - 1); renderPalette(q); }
    if (e.key === 'Enter') { e.preventDefault(); runPalette(); }
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); $('#palette').hidden ? openPalette() : closePalette(); }
    /* Word 习惯：Ctrl+Z 撤销、Ctrl+Y / Ctrl+Shift+Z 重做；Alt+Z 也算撤销 */
    const inEditor = ed.contains(document.activeElement) || document.activeElement === ed;
    if (inEditor && mod && !e.shiftKey && e.altKey && e.key.toLowerCase() === 'z') { e.preventDefault(); doUndo(); }
    else if (inEditor && mod && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); doUndo(); }
    else if (inEditor && mod && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) { e.preventDefault(); doRedo(); }
    else if (e.altKey && !mod && e.key.toLowerCase() === 'z') { e.preventDefault(); doUndo(); }
    if (mod && e.key.toLowerCase() === 's' && e.shiftKey) { e.preventDefault(); makeSnapshot('manual'); }
    if (mod && e.key.toLowerCase() === 's' && !e.shiftKey) { e.preventDefault(); flush().then(() => toast('已保存到本地')); }
    if (mod && e.key.toLowerCase() === 'n' && !e.shiftKey) { e.preventDefault(); newWork(); }
    if (e.altKey && !mod && (e.key === '1' || e.key === '2')) {
      e.preventDefault();
      const k = e.key === '1' ? 'shutProj' : 'shutWork';
      setRailShut(k, !ui[k]);
    }
    if (mod && e.key === '.') { e.preventDefault(); toggleFocus(); }
    if (!mod && e.key === '/' && document.activeElement !== $('#navSearch')) {
      e.preventDefault();
      $('#navSearch').focus();
    }
    if (e.key === 'Escape') {
      closePalette();
      closeBlockMenu();
      closeSync();
      $('#menu').hidden = true;
      if (document.body.classList.contains('focus')) toggleFocus();
    }
  });

  window.addEventListener('beforeunload', () => { flush(); });

  /* 手机端「使用说明 / 仓库」不在顶栏里（收进了 ☰ 抽屉），顶栏那段「先存再走」管不到，
     这里补一份同样的：点抽屉里的站内入口，也等写库落地再跳。 */
  document.querySelectorAll('.rail-nav a[href]').forEach((a) => {
    a.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      flush().finally(() => { location.href = a.getAttribute('href'); });
    });
  });

  setInterval(() => {
    if (state.workId && (state.dirty.size || state.structDirty)) makeSnapshot('auto');
  }, 5 * 60 * 1000);
}

/* ---------- boot ---------- */

/* ---- 仓库稿自动进写作台作品栏 ---- */
async function fetchRemoteWorksForDesk() {
  let cfg = {};
  try { cfg = JSON.parse(localStorage.getItem('lyra/github') || '{}'); } catch {}
  if (!cfg.repo) {
    try {
      const r = JSON.parse(localStorage.getItem('lyra/read') || '{}');
      if (r.repo) cfg = { repo: r.repo, branch: r.branch || 'main', path: r.path || 'lyra', token: r.token || '' };
    } catch {}
  }
  if (!cfg.repo) return;

  const path = (cfg.path || 'lyra').replace(/^\/+|\/+$/g, '');
  const branch = cfg.branch || 'main';

  let payload = null;

  /* 私有仓库要带令牌走 GitHub API，raw / jsDelivr 读不到 */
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

  if (!payload) {
    const urls = [`https://raw.githubusercontent.com/${cfg.repo}/${branch}/${path}/library.json`];
    if (!cfg.token) urls.push(`https://cdn.jsdelivr.net/gh/${cfg.repo}@${branch}/${path}/library.json`);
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
  for (const rw of payload.works) {
    const key = rw.slug || rw.id;
    if (localSlugs.has(key)) continue;
    const blocks = (payload.blocks || []).filter((b) => b.workId === rw.id);
    state.works.push({ ...rw, _remote: true, _blocks: blocks });
    blocks.forEach((b) => state.blocks.push({ ...b, _remote: true }));
  }
  /* 远端分组合并（重名跳过） */
  const gnames = new Set(state.groups.map((g) => g.name));
  for (const g of payload.groups || []) {
    if (!gnames.has(g.name)) state.groups.push(g);
  }
  state.works.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  renderWorks();
}

async function importRemoteWorkToDesk(w) {
  const blocks = w._blocks || [];
  try {
    const tx = state.db.transaction(['works', 'blocks'], 'readwrite');
    tx.objectStore('works').put({
      id: w.id, slug: w.slug, title: w.title, author: w.author || '',
      groupId: w.groupId || null, createdAt: w.createdAt || now(), updatedAt: now(),
      fromRepo: true,
    });
    blocks.forEach((b) => {
      tx.objectStore('blocks').put({ ...b, workId: w.id, updatedAt: now() });
    });
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    /* 导入后重载列表并打开，然后重新拉远端合并 */
    await loadWorks();
    await loadGroups();
    await openWork(w.id);
    fetchRemoteWorksForDesk().catch(() => {});
    toast('已从仓库导入：' + (w.title || '无题'));
  } catch (e) {
    toast('导入失败');
  }
}

(async function boot() {
  /* 先绑事件：即使数据库打不开，按钮也要能响应并给出提示 */
  applyUI();
  bind();
  try {
    state.db = await openDB();
  } catch (e) {
    console.error('[Lyra] 数据库打开失败:', e);
    toast('本地数据库打开失败：请关闭其他 Lyra 标签页后刷新');
    return;
  }
  await loadWorks();
  await loadGroups();
  await seedIfEmpty();
  await loadWorks();
  await loadGroups();
  await markSample();
  /* 仓库稿自动进作品栏（异步，不阻塞编辑器） */
  fetchRemoteWorksForDesk().catch(() => {});
  const wantId = new URLSearchParams(location.search).get('id');
  const target = (wantId && state.works.find((w) => w.id === wantId)) || state.works[0];
  if (target) {
    await openWork(target.id);
  } else {
    state.workId = null;
    state.blocks = [];
    render();
    renderWorks();
  }
  setView('edit');
  renderGoal();
  if (location.search.includes('diag')) {
    const el = document.createElement('div');
    el.className = 'crash';
    el.textContent = `diag works=${state.works.length} blocks=${state.blocks.length} paras=${document.querySelectorAll('#editor .para').length} nav=${document.querySelectorAll('#outline .nav-row').length}`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }
})().catch((e) => showCrash('启动失败：' + (e && e.message) + '\n' + (e && e.stack)));
