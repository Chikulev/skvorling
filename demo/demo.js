'use strict';

(async function initDemoControls() {
  const Storage = window.KontextStorage;
  let state = await Storage.loadState();

  const buttons = document.querySelectorAll('.pill-btn[data-density]');
  const btnAuto = document.getElementById('btnDemoAuto');
  const btnNav = document.getElementById('btnDemoNav');
  const sbOpenNav = document.getElementById('sbOpenNav');
  const themeGroup = document.getElementById('demoThemeGroup');
  const inlineStyleGroup = document.getElementById('inlineStyleGroup');
  const articleEl = document.getElementById('demoArticle');
  const telWordCount = document.getElementById('telWordCount');
  const telDensityMode = document.getElementById('telDensityMode');
  const sbWordCount = document.getElementById('sbWordCount');
  const sbStyleLabel = document.getElementById('sbStyleLabel');

  const STYLE_NAMES = {
    underline: 'ПУНКТИР',
    pill: 'ЗАЛИВКА',
    minimal: 'БЕЗ ВЫДЕЛЕНИЯ'
  };

  function countLiveHighlightedWords() {
    if (typeof CSS !== 'undefined' && CSS.highlights) {
      let total = 0;
      for (const name of ['skvorling-word-underline', 'skvorling-word-pill', 'skvorling-word-minimal', 'skvorling-mastered', 'skvorling-starred']) {
        const h = CSS.highlights.get(name);
        if (h && typeof h.size === 'number') total += h.size;
      }
      if (total > 0) return total;
    }
    return document.querySelectorAll('.kontext-word').length;
  }

  function updateTelemetry() {
    const count = countLiveHighlightedWords();
    if (telWordCount) telWordCount.textContent = count > 0 ? String(count) : '—';
    if (sbWordCount) sbWordCount.textContent = String(count);
    if (telDensityMode) {
      telDensityMode.textContent = state.settings.autoProgression
        ? 'АВТО'
        : `${state.settings.manualMaxPerSentence || 1} СЛ.`;
    }
    if (sbStyleLabel) {
      const st = (state.settings && state.settings.visualStyle) || 'underline';
      sbStyleLabel.textContent = STYLE_NAMES[st] || 'ПУНКТИР';
    }
  }

  async function triggerReshuffleWithFeedback() {
    if (articleEl) articleEl.classList.add('is-updating');
    if (window.KontextPageAPI) await window.KontextPageAPI.reshuffle();
    setTimeout(() => {
      if (articleEl) articleEl.classList.remove('is-updating');
      updateTelemetry();
    }, 120);
  }

  function applyDemoTheme(t) {
    const valid = ['light', 'colorful', 'dark'].includes(t) ? t : 'colorful';
    document.documentElement.dataset.theme = valid;
    document.body.dataset.theme = valid;
    try { localStorage.setItem('skvorling_lp_theme', valid); } catch (_) {}
    const sbHover = document.getElementById('sbHover');
  document.addEventListener('skvorling:hover', (e) => {
    if (!sbHover) return;
    const d = e.detail;
    if (!d) { sbHover.textContent = '—'; return; }
    sbHover.textContent = `${d.surface} · ${d.level}${d.ipa ? ' · ' + d.ipa : ''}`;
  });

  if (themeGroup) {
      themeGroup.querySelectorAll('button[data-theme]').forEach((b) => {
        b.classList.toggle('active', b.dataset.theme === valid);
      });
    }
  }

  function syncActive() {
    applyDemoTheme((state.settings && state.settings.uiTheme) || 'colorful');
    buttons.forEach((b) => {
      const match = !state.settings.autoProgression &&
        Number(b.dataset.density) === Number(state.settings.manualMaxPerSentence);
      b.classList.toggle('active', match);
    });
    if (btnAuto) {
      btnAuto.classList.toggle('active', !!state.settings.autoProgression);
    }
    if (inlineStyleGroup) {
      const curStyle = (state.settings && state.settings.visualStyle) || 'underline';
      inlineStyleGroup.querySelectorAll('.style-pick').forEach((b) => {
        b.classList.toggle('active', b.dataset.style === curStyle);
      });
    }
    updateTelemetry();
  }

  syncActive();
  // Catch initial async content.js pass
  setTimeout(updateTelemetry, 180);
  setTimeout(updateTelemetry, 600);

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[Storage.STORAGE_KEY] && changes[Storage.STORAGE_KEY].newValue) {
        state = Storage.mergeWithDefaults(changes[Storage.STORAGE_KEY].newValue);
        syncActive();
      }
    });
  }

  if (themeGroup) {
    themeGroup.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-theme]');
      if (!btn) return;
      state = await Storage.loadState();
      state.settings.uiTheme = btn.dataset.theme;
      await Storage.saveState(state);
      applyDemoTheme(btn.dataset.theme);
    });
  }

  if (inlineStyleGroup) {
    inlineStyleGroup.addEventListener('click', async (e) => {
      const btn = e.target.closest('.style-pick[data-style]');
      if (!btn) return;
      const chosen = btn.dataset.style;
      inlineStyleGroup.querySelectorAll('.style-pick').forEach((b) => {
        b.classList.toggle('active', b.dataset.style === chosen);
      });
      if (window.KontextPageAPI && window.KontextPageAPI.setVisualStyle) {
        await window.KontextPageAPI.setVisualStyle(chosen);
      }
      state = await Storage.loadState();
      state.settings.visualStyle = chosen;
      syncActive();
    });
  }

  const openNavHandler = () => {
    if (window.KontextPageAPI) window.KontextPageAPI.openNavigator();
  };
  if (btnNav) btnNav.addEventListener('click', openNavHandler);
  if (sbOpenNav) sbOpenNav.addEventListener('click', openNavHandler);

  buttons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const st = await Storage.loadState();
      st.settings.enabled = true;
      st.settings.autoProgression = false;
      st.settings.manualMaxPerSentence = Number(btn.dataset.density);
      st.settings.manualMaxCefr = btn.dataset.cefr;
      await Storage.saveState(st);
      state = st;
      syncActive();
      await triggerReshuffleWithFeedback();
    });
  });

  if (btnAuto) {
    btnAuto.addEventListener('click', async () => {
      const st = await Storage.loadState();
      st.settings.enabled = true;
      st.settings.autoProgression = true;
      await Storage.saveState(st);
      state = st;
      syncActive();
      await triggerReshuffleWithFeedback();
    });
  }
})();
