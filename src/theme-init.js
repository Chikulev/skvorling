// Synchronous pre-paint theme initializer — prevents any white/light flash on reload
(function () {
  'use strict';
  try {
    var t = localStorage.getItem('skvorling_lp_theme');
    if (!t) {
      var raw = localStorage.getItem('skvorling_v2_state');
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.settings && parsed.settings.uiTheme) {
          t = parsed.settings.uiTheme;
        }
      }
    }
    if (t !== 'light' && t !== 'colorful' && t !== 'dark') t = 'colorful';
    document.documentElement.dataset.theme = t;
    document.documentElement.classList.add('skv-preload');
    document.addEventListener('DOMContentLoaded', function () {
      if (document.body) document.body.dataset.theme = t;
      requestAnimationFrame(function () {
        document.documentElement.classList.remove('skv-preload');
      });
    });
  } catch (_) {}
})();
