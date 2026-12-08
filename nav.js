/* 顶栏那颗「深浅切换」：三页共用。
   切的是 <html data-theme> —— sky（深色）/ paper（浅色），
   封面、作品区、阅读页、写作台都跟着同一套变量走。
   写作台里 app.js 自己管 ui.theme，所以这里优先把选择权交给它。 */

(function () {
  var KEY = 'lyra/ui';
  var DARK = { sky: 1, night: 1 };
  var btn = document.querySelector('.sn-theme');
  if (!btn) return;

  var now = function () { return document.documentElement.dataset.theme || 'paper'; };

  function sync() {
    var dark = !!DARK[now()];
    btn.title = dark ? '浅色模式' : '深色模式';
    btn.setAttribute('aria-label', dark ? '切换到浅色模式' : '切换到深色模式');
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
    // 手机地址栏的底色也跟着走
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#000000' : '#FBF9F4');
  }

  btn.addEventListener('click', function () {
    var next = DARK[now()] ? 'paper' : 'sky';
    document.documentElement.dataset.theme = next;
    try {
      var ui = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
      ui.theme = next;
      localStorage.setItem(KEY, JSON.stringify(ui));
    } catch (e) { /* 存不了也不影响这一屏 */ }
    if (typeof window.__lyraSetTheme === 'function') {
      try { window.__lyraSetTheme(next); } catch (e) {}
    }
    sync();
  });

  // 同页里别处改了主题（写作台的命令面板）也要跟上
  new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  sync();
})();
