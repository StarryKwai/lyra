/* Lyra · 版本检测：发现新版自动保存并提示刷新 */
(function () {
  'use strict';

  function safeSave() {
    try { if (typeof flush === 'function') flush(); } catch (e) {}
    try { if (window.__lyraFlush) window.__lyraFlush(); } catch (e) {}
  }

  function showBanner(newVer) {
    if (document.getElementById('verBanner')) return;
    var b = document.createElement('div');
    b.id = 'verBanner';
    b.innerHTML =
      '<span class="vb-text">新版本已就绪</span>' +
      '<button class="vb-btn" id="vbNow">刷新体验</button>' +
      '<button class="vb-skip" id="vbLater">稍后</button>';
    document.body.appendChild(b);
    requestAnimationFrame(function () { b.classList.add('vb-show'); });

    document.getElementById('vbNow').onclick = function () {
      safeSave();
      setTimeout(function () {
        location.href = location.pathname + '?_v=' + encodeURIComponent(newVer);
      }, 150);
    };
    document.getElementById('vbLater').onclick = function () {
      b.classList.remove('vb-show');
      setTimeout(function () { b.remove(); }, 300);
    };
  }

  function check() {
    fetch('version.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.v) return;
        var saved = localStorage.getItem('lyra/ver');
        if (saved && saved !== d.v) {
          safeSave();
          showBanner(d.v);
        }
        localStorage.setItem('lyra/ver', d.v);
      })
      .catch(function () {});
  }

  if (document.readyState === 'complete') check();
  else window.addEventListener('load', check);
})();
