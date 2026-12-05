// Skvorling v3.0 Content Script — Zero-DOM-Mutation React-Safe Engine (CSS Custom Highlight API + Span Fallback)
(function () {
  'use strict';

  const NLP = window.KontextNLP;
  const Storage = window.KontextStorage;
  const DICT = window.KONTEXT_DICTIONARY || [];
  const getActivePackEntries = window.getActivePackEntries || (() => []);

  if (!NLP || !Storage || DICT.length === 0) return;

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR', 'SVG', 'MATH', 'CANVAS', 'IFRAME',
    'BUTTON', 'LABEL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TITLE'
  ]);

  const IS_DEMO_PAGE = /\/demo\/demo\.html$/i.test(window.location.pathname || '') || (document.body && document.body.dataset.skvorlingDemo === '1');
  // When user has the extension installed AND opens https://skvorling.ru/demo/demo.html,
  // skip the injected extension content script so the page's built-in interactive demo engine owns the DOM cleanly.
  if (IS_DEMO_PAGE && window.location.protocol !== 'chrome-extension:' && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) {
    return;
  }

  // Zero-DOM-Mutation engine: uses CSS Custom Highlight API (Chrome 105+, Yandex, Edge, Brave, Arc)
  // Mutates textNode.nodeValue in place without replacing TextNodes -> 100% immune to React/VK removeChild crashes!
  const USE_HIGHLIGHT_API = (
    typeof CSS !== 'undefined' &&
    !!CSS.highlights &&
    typeof Highlight === 'function' &&
    typeof Range === 'function'
  );

  let state = null;
  let index = null;
  let effective = null;
  let observer = null;
  let intersectionObserver = null;
  let mutationTimer = null;
  let saveDebounceTimer = null;
  let replacedCount = 0;
  let pageUsedIds = new Set();
  let pendingExposureSaves = new Set();
  let pendingExposureTimers = [];
  let isInternalMutation = false;

  // Registry for Zero-DOM-Mutation mode:
  // Map<Text, { originalText: string, expectedText: string, items: Array<WordItem> }>
  const modifiedNodes = new Map();
  // Map<Element, Set<Text>> for viewport exposure tracking
  const observedParents = new WeakMap();

  // Floating Tooltip state
  let tooltipEl = null;
  let activeTarget = null; // WordItem (Highlight mode) or HTMLElement span (fallback mode)
  let hoverOpenTimer = null;
  let hoverCloseTimer = null;
  let hoveredWordItem = null;
  let mouseMoveRaf = 0;
  let lastMouseEvent = null;

  // Word Navigator (Ctrl+F style) state
  let navEl = null;
  let navOpen = false;
  let navFilter = 'all'; // 'all' | 'learning'
  let navIndex = -1;
  let navActiveTarget = null;

  function isDomainExcluded(hostname, excludedList) {
    if (!hostname || !Array.isArray(excludedList)) return false;
    const h = hostname.toLowerCase();
    return excludedList.some((d) => {
      const dom = String(d || '').trim().toLowerCase();
      return dom && (h === dom || h.endsWith('.' + dom));
    });
  }

  function isNodeEditableOrSkipped(node) {
    let el = node.parentElement;
    while (el) {
      if (SKIP_TAGS.has(el.tagName)) return true;
      if (el.isContentEditable) return true;
      if (el.getAttribute) {
        const ce = el.getAttribute('contenteditable');
        if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
        const role = el.getAttribute('role');
        if (role === 'textbox' || role === 'combobox' || role === 'searchbox') return true;
        if (el.getAttribute('translate') === 'no') return true;
      }
      if (el.classList && (
        el.classList.contains('kontext-word') ||
        el.id === 'kontext-tooltip-root' ||
        el.id === 'kontext-navigator-root'
      )) {
        return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  // ==================== CSS Custom Highlight Helpers ====================
  function isHighlightItemValid(item) {
    if (!item || !item.textNode || !item.textNode.isConnected) return false;
    const rec = modifiedNodes.get(item.textNode);
    if (!rec || item.textNode.nodeValue !== rec.expectedText) return false;
    const len = item.textNode.nodeValue.length;
    return item.start >= 0 && item.end <= len && item.start < item.end;
  }

  function buildRangeForItem(item) {
    try {
      const r = document.createRange();
      r.setStart(item.textNode, item.start);
      r.setEnd(item.textNode, item.end);
      item.range = r;
      return r;
    } catch (_) {
      item.range = null;
      return null;
    }
  }

  function pruneAndCountHighlights() {
    let liveCount = 0;
    for (const [textNode, rec] of modifiedNodes.entries()) {
      if (!textNode.isConnected || textNode.nodeValue !== rec.expectedText || rec.items.length === 0) {
        modifiedNodes.delete(textNode);
        continue;
      }
      liveCount += rec.items.length;
    }
    replacedCount = liveCount;
  }

  function refreshHighlights() {
    if (!USE_HIGHLIGHT_API) return;
    pruneAndCountHighlights();

    const style = (state && state.settings && state.settings.visualStyle) || 'underline';
    const wordRanges = [];
    const masteredRanges = [];
    const starredRanges = [];

    for (const rec of modifiedNodes.values()) {
      for (const item of rec.items) {
        if (item.showingOrig) continue;
        const r = buildRangeForItem(item);
        if (!r) continue;
        const prog = state && state.progress && state.progress[item.wordId];
        if (prog && prog.starred) {
          starredRanges.push(r);
        } else if (prog && prog.status === 'mastered') {
          masteredRanges.push(r);
        } else {
          wordRanges.push(r);
        }
      }
    }

    // Clear all base style buckets first
    CSS.highlights.delete('skvorling-word-underline');
    CSS.highlights.delete('skvorling-word-pill');
    CSS.highlights.delete('skvorling-word-minimal');
    CSS.highlights.delete('skvorling-mastered');
    CSS.highlights.delete('skvorling-starred');

    if (wordRanges.length > 0) {
      const h = new Highlight(...wordRanges);
      h.priority = 0;
      CSS.highlights.set('skvorling-word-' + style, h);
    }
    if (masteredRanges.length > 0) {
      const hm = new Highlight(...masteredRanges);
      hm.priority = 1;
      CSS.highlights.set('skvorling-mastered', hm);
    }
    if (starredRanges.length > 0) {
      const hs = new Highlight(...starredRanges);
      hs.priority = 2;
      CSS.highlights.set('skvorling-starred', hs);
    }

    updateHoverHighlight();
    updateNavHighlight();
  }

  function updateHoverHighlight() {
    if (!USE_HIGHLIGHT_API) return;
    CSS.highlights.delete('skvorling-hover');
    const isHovering = !!(hoveredWordItem && isHighlightItemValid(hoveredWordItem));
    document.documentElement.classList.toggle('kontext-word-hover', isHovering);
    if (isHovering) {
      const r = buildRangeForItem(hoveredWordItem);
      if (r) {
        const hh = new Highlight(r);
        hh.priority = 3;
        CSS.highlights.set('skvorling-hover', hh);
      }
    }
  }

  function updateNavHighlight() {
    if (!USE_HIGHLIGHT_API) return;
    CSS.highlights.delete('skvorling-nav-active');
    if (navActiveTarget && navActiveTarget.isWordItem && isHighlightItemValid(navActiveTarget)) {
      const r = buildRangeForItem(navActiveTarget);
      if (r) {
        const hn = new Highlight(r);
        hn.priority = 4;
        CSS.highlights.set('skvorling-nav-active', hn);
      }
    }
  }

  function setNodeValueSilently(textNode, val) {
    isInternalMutation = true;
    try {
      textNode.nodeValue = val;
      if (observer && typeof observer.takeRecords === 'function') {
        observer.takeRecords();
      }
    } finally {
      isInternalMutation = false;
    }
  }

  function spliceHighlightItem(item, newFragment, removeItem) {
    const textNode = item.textNode;
    const rec = modifiedNodes.get(textNode);
    if (!rec || !textNode.isConnected || textNode.nodeValue !== rec.expectedText) return false;

    const oldStart = item.start;
    const oldEnd = item.end;
    const cur = textNode.nodeValue;
    const nextVal = cur.slice(0, oldStart) + newFragment + cur.slice(oldEnd);
    const delta = newFragment.length - (oldEnd - oldStart);

    setNodeValueSilently(textNode, nextVal);
    rec.expectedText = nextVal;

    if (removeItem) {
      rec.items = rec.items.filter((x) => x !== item);
    } else {
      item.end = oldStart + newFragment.length;
    }

    for (const other of rec.items) {
      if (other !== item && other.start >= oldEnd) {
        other.start += delta;
        other.end += delta;
      }
    }

    if (rec.items.length === 0) {
      modifiedNodes.delete(textNode);
    }
    return true;
  }

  function restoreWordIdEverywhere(wordId) {
    if (USE_HIGHLIGHT_API) {
      for (const rec of Array.from(modifiedNodes.values())) {
        // Restore from right to left inside each TextNode so indices stay clean
        const matching = rec.items
          .filter((it) => it.wordId === wordId)
          .sort((a, b) => b.start - a.start);
        for (const it of matching) {
          spliceHighlightItem(it, it.original, true);
        }
      }
      if (hoveredWordItem && hoveredWordItem.wordId === wordId) hoveredWordItem = null;
      if (navActiveTarget && navActiveTarget.isWordItem && navActiveTarget.wordId === wordId) navActiveTarget = null;
      refreshHighlights();
      updateBadge();
    } else {
      document.querySelectorAll(`.kontext-word[data-kontext-id="${CSS.escape(wordId)}"]`).forEach((node) => {
        node.replaceWith(document.createTextNode(node.dataset.kontextOriginal || ''));
        replacedCount = Math.max(0, replacedCount - 1);
      });
      updateBadge();
    }
  }

  function getWordItemAtPoint(clientX, clientY) {
    if (!USE_HIGHLIGHT_API || modifiedNodes.size === 0) return null;

    let textNode = null;
    if (typeof document.caretPositionFromPoint === 'function') {
      const pos = document.caretPositionFromPoint(clientX, clientY);
      if (pos && pos.offsetNode && pos.offsetNode.nodeType === Node.TEXT_NODE) {
        textNode = pos.offsetNode;
      }
    } else if (typeof document.caretRangeFromPoint === 'function') {
      const r = document.caretRangeFromPoint(clientX, clientY);
      if (r && r.startContainer && r.startContainer.nodeType === Node.TEXT_NODE) {
        textNode = r.startContainer;
      }
    }

    if (!textNode) return null;
    const rec = modifiedNodes.get(textNode);
    if (!rec || !textNode.isConnected || textNode.nodeValue !== rec.expectedText) return null;

    const tol = 2;
    for (const item of rec.items) {
      const r = item.range || buildRangeForItem(item);
      if (!r) continue;
      const rects = r.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const rc = rects[i];
        if (
          clientX >= rc.left - tol &&
          clientX <= rc.right + tol &&
          clientY >= rc.top - tol &&
          clientY <= rc.bottom + tol
        ) {
          return item;
        }
      }
    }
    return null;
  }

  // ==================== Target Accessor Abstraction (Highlight Item vs Legacy Span) ====================
  function getTargetData(target) {
    if (target && target.isWordItem) {
      return {
        wordId: target.wordId,
        en: target.en,
        surface: target.surface,
        ru: target.ru,
        orig: target.original,
        ipa: target.ipa,
        level: target.level,
        cueMatched: target.cueMatched,
        grammar: target.grammar,
        utility: target.utility
      };
    }
    return {
      wordId: target.dataset.kontextId,
      en: target.dataset.kontextEn,
      surface: target.dataset.kontextSurface || target.dataset.kontextEn,
      ru: target.dataset.kontextRu,
      orig: target.dataset.kontextOriginal,
      ipa: target.dataset.kontextIpa,
      level: target.dataset.kontextLevel,
      cueMatched: target.dataset.kontextCue === '1',
      grammar: target.dataset.kontextGrammar || '',
      utility: Number(target.dataset.kontextUtility) || 3
    };
  }

  function getTargetRect(target) {
    if (target && target.isWordItem) {
      const r = buildRangeForItem(target);
      if (r) {
        const rects = r.getClientRects();
        if (rects.length > 0) return rects[0];
        return r.getBoundingClientRect();
      }
      return target.textNode && target.textNode.parentElement
        ? target.textNode.parentElement.getBoundingClientRect()
        : { top: 0, bottom: 0, left: 0, width: 0 };
    }
    return target.getBoundingClientRect();
  }

  function applyVisualStyleClass() {
    const rootEl = document.documentElement;
    rootEl.classList.remove('kontext-style-underline', 'kontext-style-pill', 'kontext-style-minimal');
    const style = (state && state.settings && state.settings.visualStyle) || 'underline';
    rootEl.classList.add('kontext-style-' + style);
    if (USE_HIGHLIGHT_API) refreshHighlights();
  }

  function speakWord(text) {
    if (!('speechSynthesis' in window) || !text) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = (state && state.settings && state.settings.accent) || 'en-US';
      utter.rate = 0.92;
      window.speechSynthesis.speak(utter);
    } catch (_) {}
  }

  function scheduleStateSave() {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(() => {
      if (state) Storage.saveState(state);
    }, 600);
  }

  function updateBadge() {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage({ type: 'KONTEXT_BADGE', count: replacedCount });
      } catch (_) {}
    }
    if (navOpen) updateNavigatorCounter();
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ==================== Shadow DOM UI Isolation (v3.2.0) ====================
  const SHADOW_UI_CSS = `:host([data-skvorling-theme="dark"]) .kontext-tooltip, :host([data-skvorling-theme="dark"]) .kontext-nav { background: #18181b; color: #f4f4f5; border-color: #27272a; }
:host { all: initial; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif; }
.kontext-word.kontext-nav-active {
  background-color: rgba(200, 255, 61, 0.65) !important;
  color: #090a0d !important;
  padding: 0 3px;
}
#kontext-tooltip-root.kontext-tooltip {
  all: initial;
  position: fixed;
  z-index: 2147483647;
  width: 296px;
  box-sizing: border-box;
  font-family: "Golos Text", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  font-size: 13px;
  line-height: 1.45;
  color: #f5f4f0;
  background: rgba(9, 10, 13, 0.96);
  backdrop-filter: blur(20px) saturate(160%);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 18px;
  padding: 15px 17px 14px;
  box-shadow: 0 24px 56px rgba(0, 0, 0, 0.58), inset 0 1px 0 rgba(255, 255, 255, 0.08);
  animation: skvCouturePop 170ms cubic-bezier(0.16, 1, 0.3, 1);
}
#kontext-tooltip-root .kt-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  margin-bottom: 9px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.09);
}
#kontext-tooltip-root .kt-word-group { display: flex; align-items: baseline; gap: 7px; flex-wrap: wrap; }
#kontext-tooltip-root .kt-en {
  font-family: "Cormorant Garamond", Georgia, "Times New Roman", serif;
  font-style: italic;
  font-size: 24px;
  font-weight: 700;
  line-height: 1;
  color: #ffffff;
  letter-spacing: -0.01em;
}
#kontext-tooltip-root .kt-ipa {
  font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: #a1a4b0;
}
#kontext-tooltip-root .kt-badges { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
#kontext-tooltip-root .kt-badge {
  font-family: "JetBrains Mono", ui-monospace, monospace;
  font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 999px; letter-spacing: 0.03em;
}
#kontext-tooltip-root .kt-core { background: rgba(200, 255, 61, 0.16); color: #c8ff3d; }
#kontext-tooltip-root .kt-level-A1 { background: #c8ff3d; color: #090a0d; }
#kontext-tooltip-root .kt-level-A2 { background: rgba(0, 229, 153, 0.2); color: #00e599; }
#kontext-tooltip-root .kt-level-B1 { background: rgba(255, 255, 255, 0.12); color: #f5f4f0; }
#kontext-tooltip-root .kt-level-B2 { background: rgba(251, 191, 36, 0.2); color: #fbbf24; }
#kontext-tooltip-root .kt-level-C1 { background: rgba(244, 63, 94, 0.22); color: #fda4af; }

#kontext-tooltip-root .kt-translation { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
#kontext-tooltip-root .kt-ru { font-size: 15px; font-weight: 600; color: #f5f4f0; }
#kontext-tooltip-root .kt-lemma { font-size: 12px; font-weight: 400; color: #a1a4b0; }
#kontext-tooltip-root .kt-grammar {
  font-family: "JetBrains Mono", ui-monospace, monospace;
  font-size: 11px; color: #00e599;
}
#kontext-tooltip-root .kt-cue {
  font-size: 11px; color: #c8ff3d; background: rgba(200, 255, 61, 0.10);
  border: 1px solid rgba(200, 255, 61, 0.22); border-radius: 9px; padding: 5px 9px; margin-bottom: 10px;
}
#kontext-tooltip-root .kt-progress-row { display: flex; align-items: center; gap: 9px; margin-bottom: 12px; }
#kontext-tooltip-root .kt-bar { flex: 1; height: 4px; background: rgba(255, 255, 255, 0.12); border-radius: 999px; overflow: hidden; }
#kontext-tooltip-root .kt-bar-fill { height: 100%; background: linear-gradient(90deg, #00e599, #c8ff3d); border-radius: 999px; transition: width 220ms ease; }
#kontext-tooltip-root .kt-status { font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 10.5px; color: #a1a4b0; white-space: nowrap; }

#kontext-tooltip-root .kt-actions { display: flex; gap: 6px; }
#kontext-tooltip-root .kt-btn {
  flex: 1; border: 1px solid rgba(255, 255, 255, 0.12); background: rgba(255, 255, 255, 0.06);
  color: #f5f4f0; font-family: inherit; font-size: 11.5px; font-weight: 600;
  padding: 6px 8px; border-radius: 999px; cursor: pointer; white-space: nowrap; text-align: center;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease, transform 120ms ease;
}
#kontext-tooltip-root .kt-btn:hover { background: #ffffff; color: #090a0d; border-color: #ffffff; }
#kontext-tooltip-root .kt-btn:active { transform: scale(0.96); }
#kontext-tooltip-root .kt-btn-speak, #kontext-tooltip-root .kt-btn-hide { flex: 0 0 36px; }
#kontext-tooltip-root .kt-btn-star { flex: 0 0 38px; font-size: 13px; }
#kontext-tooltip-root .kt-btn-star.is-starred { background: rgba(251, 191, 36, 0.22); border-color: rgba(251, 191, 36, 0.55); color: #fde047; }
#kontext-tooltip-root .kt-btn-know:hover { background: #c8ff3d; border-color: #c8ff3d; color: #090a0d; }
#kontext-tooltip-root .kt-btn-hide:hover { background: #f43f5e; border-color: #f43f5e; color: #ffffff; }

/* ==================== Floating Bilingual Couture Navigator Capsule ==================== */
#kontext-navigator-root.kontext-nav {
  all: initial;
  position: fixed;
  top: 18px;
  right: 22px;
  z-index: 2147483647;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 11px;
  border-radius: 999px;
  background: rgba(9, 10, 13, 0.94);
  backdrop-filter: blur(18px) saturate(160%);
  border: 1px solid rgba(255, 255, 255, 0.15);
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.08);
  font-family: "Golos Text", -apple-system, BlinkMacSystemFont, sans-serif;
  color: #f5f4f0;
  font-size: 12.5px;
  user-select: none;
  animation: skvCouturePop 170ms cubic-bezier(0.16, 1, 0.3, 1);
}
#kontext-navigator-root .kn-brand {
  width: 24px; height: 24px; border-radius: 999px;
  background: #c8ff3d; color: #090a0d;
  display: inline-flex; align-items: center; justify-content: center; font-weight: 800; font-size: 12px;
}
#kontext-navigator-root .kn-counter {
  font-family: "JetBrains Mono", ui-monospace, monospace;
  font-weight: 700; font-variant-numeric: tabular-nums; min-width: 48px; text-align: center; color: #f5f4f0;
}
#kontext-navigator-root .kn-filter {
  background: rgba(200, 255, 61, 0.14); border: 1px solid rgba(200, 255, 61, 0.35);
  color: #c8ff3d; font-family: inherit; font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: 999px; cursor: pointer;
}
#kontext-navigator-root .kn-divider { width: 1px; height: 18px; background: rgba(255, 255, 255, 0.14); margin: 0 2px; }
#kontext-navigator-root .kn-btn {
  background: rgba(255, 255, 255, 0.07); border: 1px solid rgba(255, 255, 255, 0.1); color: #f5f4f0;
  font-family: inherit; font-size: 12.5px; font-weight: 700; width: 28px; height: 28px; border-radius: 999px;
  cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
  transition: background 140ms ease, color 140ms ease, transform 120ms ease;
}
#kontext-navigator-root .kn-btn:hover { background: #c8ff3d; color: #090a0d; border-color: #c8ff3d; }
#kontext-navigator-root .kn-btn:active { transform: scale(0.94); }
#kontext-navigator-root .kn-close:hover { background: #f43f5e; color: #ffffff; border-color: #f43f5e; }`;
  let tooltipHost = null;
  let navHost = null;

  function syncShadowTheme(hostEl) {
    if (!hostEl) return;
    const th = (state && state.settings && state.settings.uiTheme) || document.documentElement.getAttribute('data-skvorling-theme') || 'colorful';
    hostEl.setAttribute('data-skvorling-theme', th);
    if (hostEl.shadowRoot) {
      const wrap = hostEl.shadowRoot.firstElementChild;
      if (wrap && wrap.nextElementSibling) wrap.nextElementSibling.setAttribute('data-skvorling-theme', th);
    }
  }

  function isEventInsideOwnUI(ev) {
    if (!ev) return false;
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [ev.target];
    return path.some((n) => n === tooltipHost || n === tooltipEl || n === navHost || n === navEl);
  }

  // ==================== Tooltip UI ====================
  function ensureTooltip() {
    if (tooltipEl) {
      syncShadowTheme(tooltipHost);
      return tooltipEl;
    }
    const host = document.createElement('div');
    host.id = 'skvorling-tooltip-host';
    host.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647;pointer-events:none;';
    let mountTarget = document.documentElement;
    if (typeof host.attachShadow === 'function') {
      const shadow = host.attachShadow({ mode: 'open' });
      const st = document.createElement('style');
      st.textContent = SHADOW_UI_CSS;
      shadow.appendChild(st);
      mountTarget = shadow;
      document.documentElement.appendChild(host);
      tooltipHost = host;
    }
    const el = document.createElement('div');
    el.id = 'kontext-tooltip-root';
    el.className = 'kontext-tooltip';
    el.setAttribute('role', 'tooltip');
    el.style.display = 'none';
    el.style.pointerEvents = 'auto';

    el.addEventListener('mouseenter', () => clearTimeout(hoverCloseTimer));
    el.addEventListener('mouseleave', () => scheduleHideTooltip());

    mountTarget.appendChild(el);
    tooltipEl = el;
    syncShadowTheme(tooltipHost);
    return el;
  }

  function renderTooltipContent(target) {
    const tip = ensureTooltip();
    const { wordId, en, surface, ru, orig, ipa, level, cueMatched, grammar, utility } = getTargetData(target);

    const prog = (state && state.progress && state.progress[wordId]) || {
      seen: 1,
      hovers: 0,
      cleanStreak: 0,
      status: 'learning'
    };

    const threshold = Storage.PASSIVE_MASTERY_THRESHOLD;
    const autoM = !!(state && state.settings && state.settings.autoMastery);
    const pct = prog.status === 'mastered'
      ? 100
      : (autoM ? Math.min(100, Math.round(((prog.cleanStreak || 0) / threshold) * 100)) : Math.min(100, (prog.seen || 1) * 10));

    const statusLabel = prog.status === 'mastered'
      ? '✓ Освоено'
      : (autoM ? `Прогресс: ${prog.cleanStreak || 0}/${threshold}` : `Встречено: ${prog.seen || 1} раз`);

    const baseDiffers = surface.toLowerCase() !== en.toLowerCase();

    tip.innerHTML = `
      <div class="kt-header">
        <div class="kt-word-group">
          <span class="kt-en">${escapeHtml(surface)}</span>
          ${state.settings.showIpa && ipa ? `<span class="kt-ipa">${escapeHtml(ipa)}</span>` : ''}
        </div>
        <div class="kt-badges">
          ${utility >= 5 ? `<span class="kt-badge kt-core" title="Базовое слово высокой полезности">★ База</span>` : ''}
          <span class="kt-badge kt-level-${escapeHtml(level)}">${escapeHtml(level)}</span>
        </div>
      </div>
      <div class="kt-translation">
        <span class="kt-ru">${escapeHtml(orig)}${orig.toLowerCase() !== ru.toLowerCase() ? ` <small class="kt-lemma">(${escapeHtml(ru)})</small>` : ''}</span>
        ${grammar ? `<span class="kt-grammar">Форма: ${escapeHtml(grammar)}${baseDiffers ? ` · база: ${escapeHtml(en)}` : ''}</span>` : ''}
      </div>
      ${state.settings.showCueBadge && cueMatched ? `<div class="kt-cue">💡 Понятно из контекста предложения</div>` : ''}
      <div class="kt-progress-row">
        <div class="kt-bar"><div class="kt-bar-fill" style="width:${pct}%"></div></div>
        <span class="kt-status">${statusLabel}</span>
      </div>
      <div class="kt-actions">
        <button type="button" class="kt-btn kt-btn-speak" data-action="speak" title="Озвучить">🔊</button>
        <button type="button" class="kt-btn kt-btn-star ${prog.starred ? 'is-starred' : ''}" data-action="star" title="${prog.starred ? 'Убрать из избранного' : 'В избранное (активное изучение)'}">${prog.starred ? '⭐' : '☆'}</button>
        <button type="button" class="kt-btn kt-btn-know" data-action="know" title="Отметить как изученное">✓ Знаю</button>
        <button type="button" class="kt-btn kt-btn-hide" data-action="hide" title="Больше не переводить">✕</button>
      </div>
    `;

    tip.querySelector('[data-action="speak"]').addEventListener('click', (e) => {
      e.stopPropagation();
      speakWord(surface);
    });

    tip.querySelector('[data-action="star"]').addEventListener('click', (e) => {
      e.stopPropagation();
      const nowStarred = Storage.toggleStarred(state, wordId);
      scheduleStateSave();
      if (USE_HIGHLIGHT_API) {
        refreshHighlights();
      } else {
        target.classList.toggle('kontext-starred', nowStarred);
      }
      renderTooltipContent(target);
    });

    tip.querySelector('[data-action="know"]').addEventListener('click', (e) => {
      e.stopPropagation();
      Storage.setWordStatus(state, wordId, 'mastered');
      scheduleStateSave();
      if (state.settings.hideMasteredWords !== false) {
        hideTooltipNow();
        restoreWordIdEverywhere(wordId);
      } else {
        if (USE_HIGHLIGHT_API) {
          refreshHighlights();
        } else {
          target.classList.add('kontext-mastered');
        }
        renderTooltipContent(target);
        if (navOpen) updateNavigatorCounter();
      }
    });

    tip.querySelector('[data-action="hide"]').addEventListener('click', (e) => {
      e.stopPropagation();
      Storage.setWordStatus(state, wordId, 'hidden');
      scheduleStateSave();
      hideTooltipNow();
      restoreWordIdEverywhere(wordId);
    });
  }

  function positionTooltip(target) {
    const tip = ensureTooltip();
    tip.style.display = 'block';
    tip.style.visibility = 'hidden';

    const rect = getTargetRect(target);
    const tipRect = tip.getBoundingClientRect();
    const pad = 10;

    let top = rect.top - tipRect.height - 10;
    if (top < pad) top = rect.bottom + 10;

    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    const maxLeft = window.innerWidth - tipRect.width - pad;
    left = Math.max(pad, Math.min(left, maxLeft));

    tip.style.top = `${Math.round(top)}px`;
    tip.style.left = `${Math.round(left)}px`;
    tip.style.visibility = 'visible';
  }

  function showTooltipFor(target, countAsHover = true) {
    activeTarget = target;
    const { wordId, surface, en } = getTargetData(target);

    if (countAsHover) {
      const alreadyHovered = target.isWordItem ? target.hovered : target.dataset.kontextHovered === '1';
      if (!alreadyHovered) {
        if (target.isWordItem) target.hovered = true;
        else target.dataset.kontextHovered = '1';
        Storage.recordHover(state, wordId);
        scheduleStateSave();
      }
    }

    renderTooltipContent(target);
    positionTooltip(target);

    if (countAsHover && state.settings.autoSpeakOnHover) {
      speakWord(surface || en);
    }
  }

  function scheduleHideTooltip() {
    clearTimeout(hoverOpenTimer);
    clearTimeout(hoverCloseTimer);
    hoverCloseTimer = setTimeout(() => hideTooltipNow(), 220);
  }

  function hideTooltipNow() {
    clearTimeout(hoverOpenTimer);
    clearTimeout(hoverCloseTimer);
    if (tooltipEl) tooltipEl.style.display = 'none';
    activeTarget = null;
    document.dispatchEvent(new CustomEvent('skvorling:hover', { detail: null }));
  }

  // ==================== Word Navigator (Ctrl+F style) ====================
  function getNavigableTargets() {
    if (USE_HIGHLIGHT_API) {
      pruneAndCountHighlights();
      const all = [];
      for (const rec of modifiedNodes.values()) {
        for (const item of rec.items) {
          const el = item.textNode && item.textNode.parentElement;
          if (!el || el.offsetParent === null) continue;
          if (navFilter === 'learning') {
            const p = state && state.progress && state.progress[item.wordId];
            if (p && p.status === 'mastered') continue;
          }
          all.push(item);
        }
      }
      return all;
    }

    const all = Array.from(document.querySelectorAll('.kontext-word')).filter(
      (el) => el.offsetParent !== null
    );
    if (navFilter === 'learning') {
      return all.filter((el) => !el.classList.contains('kontext-mastered'));
    }
    return all;
  }

  function ensureNavigator() {
    if (navEl) return navEl;
    const el = document.createElement('div');
    el.id = 'kontext-navigator-root';
    el.className = 'kontext-nav';
    el.style.display = 'none';
    el.innerHTML = `
      <span class="kn-brand" title="Skvorling">🐦</span>
      <span class="kn-counter" id="knCounter">0 / 0</span>
      <button type="button" class="kn-filter" id="knFilter" title="Переключить фильтр: все или только изучаемые">Все</button>
      <div class="kn-divider"></div>
      <button type="button" class="kn-btn" id="knPrev" title="Предыдущее слово (Shift+Enter / ↑)">↑</button>
      <button type="button" class="kn-btn" id="knNext" title="Следующее слово (Enter / ↓)">↓</button>
      <button type="button" class="kn-btn" id="knSpeak" title="Озвучить текущее слово">🔊</button>
      <button type="button" class="kn-btn" id="knShuffle" title="Перетасовать слова на странице (рандомайзер)">🎲</button>
      <button type="button" class="kn-btn kn-close" id="knClose" title="Закрыть (Esc)">✕</button>
    `;

    const host = document.createElement('div');
    host.id = 'skvorling-nav-host';
    host.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483646;pointer-events:none;';
    el.style.pointerEvents = 'auto';
    if (typeof host.attachShadow === 'function') {
      const shadow = host.attachShadow({ mode: 'open' });
      const st = document.createElement('style');
      st.textContent = SHADOW_UI_CSS;
      shadow.appendChild(st);
      shadow.appendChild(el);
      document.documentElement.appendChild(host);
      navHost = host;
      syncShadowTheme(navHost);
    } else {
      document.documentElement.appendChild(el);
    }
    navEl = el;

    el.querySelector('#knPrev').addEventListener('click', () => jumpNavigator(-1));
    el.querySelector('#knNext').addEventListener('click', () => jumpNavigator(1));
    el.querySelector('#knSpeak').addEventListener('click', () => {
      if (navActiveTarget) {
        const d = getTargetData(navActiveTarget);
        speakWord(d.surface || d.en);
      }
    });
    el.querySelector('#knFilter').addEventListener('click', () => {
      navFilter = navFilter === 'all' ? 'learning' : 'all';
      el.querySelector('#knFilter').textContent = navFilter === 'all' ? 'Все' : 'Новые';
      navIndex = -1;
      jumpNavigator(1);
    });
    el.querySelector('#knShuffle').addEventListener('click', async () => {
      restoreAll();
      await run();
      navIndex = -1;
      jumpNavigator(1);
    });
    el.querySelector('#knClose').addEventListener('click', () => closeNavigator());

    return el;
  }

  function updateNavigatorCounter() {
    if (!navEl) return;
    const list = getNavigableTargets();
    const counter = navEl.querySelector('#knCounter');
    if (list.length === 0) {
      counter.textContent = '0 / 0';
    } else {
      const displayIdx = navIndex >= 0 && navIndex < list.length ? navIndex + 1 : 0;
      counter.textContent = `${displayIdx} / ${list.length}`;
    }
  }

  function jumpNavigator(delta) {
    const list = getNavigableTargets();
    if (navActiveTarget) {
      if (!navActiveTarget.isWordItem) navActiveTarget.classList.remove('kontext-nav-active');
      navActiveTarget = null;
      if (USE_HIGHLIGHT_API) updateNavHighlight();
    }
    if (list.length === 0) {
      navIndex = -1;
      updateNavigatorCounter();
      return;
    }

    if (navIndex < 0) {
      navIndex = delta >= 0 ? 0 : list.length - 1;
    } else {
      navIndex = (navIndex + delta + list.length) % list.length;
    }

    const target = list[navIndex];
    navActiveTarget = target;
    if (target.isWordItem) {
      updateNavHighlight();
      const parentEl = target.textNode && target.textNode.parentElement;
      if (parentEl && typeof parentEl.scrollIntoView === 'function') {
        parentEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    } else {
      target.classList.add('kontext-nav-active');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    updateNavigatorCounter();

    setTimeout(() => {
      const stillAlive = target.isWordItem
        ? isHighlightItemValid(target)
        : document.body.contains(target);
      if (navOpen && navActiveTarget === target && stillAlive) {
        showTooltipFor(target, false);
      }
    }, 280);
  }

  function openNavigator() {
    const el = ensureNavigator();
    navOpen = true;
    el.style.display = 'flex';
    navIndex = -1;
    jumpNavigator(1);
  }

  function closeNavigator() {
    navOpen = false;
    if (navEl) navEl.style.display = 'none';
    if (navActiveTarget) {
      if (!navActiveTarget.isWordItem) navActiveTarget.classList.remove('kontext-nav-active');
      navActiveTarget = null;
      if (USE_HIGHLIGHT_API) updateNavHighlight();
    }
    hideTooltipNow();
  }

  let globalListenersAttached = false;

  function onDocKeydown(e) {
    if (!navOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeNavigator();
    } else if (e.key === 'Enter' || e.key === 'ArrowDown') {
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) return;
      e.preventDefault();
      jumpNavigator(e.shiftKey ? -1 : 1);
    } else if (e.key === 'ArrowUp') {
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable)) return;
      e.preventDefault();
      jumpNavigator(-1);
    }
  }

  function onDocMouseMove(e) {
    if (modifiedNodes.size === 0) return;
    lastMouseEvent = e;
    if (mouseMoveRaf) return;
    mouseMoveRaf = requestAnimationFrame(() => {
      mouseMoveRaf = 0;
      const ev = lastMouseEvent;
      if (!ev) return;

      if (isEventInsideOwnUI(ev)) return;

      const hit = getWordItemAtPoint(ev.clientX, ev.clientY);
      if (hit !== hoveredWordItem) {
        hoveredWordItem = hit;
        document.dispatchEvent(new CustomEvent('skvorling:hover', {
          detail: hit ? { en: hit.en, ipa: hit.ipa, level: hit.level, surface: hit.surface } : null
        }));
        updateHoverHighlight();
        clearTimeout(hoverOpenTimer);
        if (hit) {
          clearTimeout(hoverCloseTimer);
          hoverOpenTimer = setTimeout(() => {
            if (hoveredWordItem === hit && isHighlightItemValid(hit)) {
              showTooltipFor(hit, true);
            }
          }, 180);
        } else {
          scheduleHideTooltip();
        }
      }
    });
  }

  function onDocClick(e) {
    if (modifiedNodes.size === 0) return;
    if (isEventInsideOwnUI(e)) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && !sel.isCollapsed) return;

    const hit = getWordItemAtPoint(e.clientX, e.clientY);
    if (!hit) return;

    if (e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      const nextText = hit.showingOrig ? hit.surface : hit.original;
      hit.showingOrig = !hit.showingOrig;
      spliceHighlightItem(hit, nextText, false);
      refreshHighlights();
      return;
    }

    speakWord(hit.surface || hit.en);
  }

  function onWinScroll() {
    if (!navOpen && tooltipEl && tooltipEl.style.display !== 'none') {
      hideTooltipNow();
    }
  }

  function attachGlobalListeners() {
    if (globalListenersAttached) return;
    globalListenersAttached = true;
    document.addEventListener('keydown', onDocKeydown);
    window.addEventListener('scroll', onWinScroll, { passive: true });
    if (USE_HIGHLIGHT_API) {
      document.addEventListener('mousemove', onDocMouseMove, { passive: true });
      document.addEventListener('click', onDocClick);
    }
  }

  function detachGlobalListeners() {
    if (!globalListenersAttached) return;
    globalListenersAttached = false;
    document.removeEventListener('keydown', onDocKeydown);
    window.removeEventListener('scroll', onWinScroll);
    if (USE_HIGHLIGHT_API) {
      document.removeEventListener('mousemove', onDocMouseMove);
      document.removeEventListener('click', onDocClick);
    }
  }

  // ==================== Viewport Exposure Observer ====================
  function setupIntersectionObserver() {
    if (intersectionObserver) intersectionObserver.disconnect();
    if (IS_DEMO_PAGE || typeof IntersectionObserver === 'undefined') return;

    intersectionObserver = new IntersectionObserver((entries) => {
      for (const ioEntry of entries) {
        if (!ioEntry.isIntersecting) continue;
        const el = ioEntry.target;
        intersectionObserver.unobserve(el);

        if (USE_HIGHLIGHT_API) {
          const textSet = observedParents.get(el);
          if (!textSet) continue;
          const snapshotNodes = Array.from(textSet);
          const tid = setTimeout(() => {
            if (!document.body.contains(el)) return;
            for (const tn of snapshotNodes) {
              const rec = modifiedNodes.get(tn);
              if (!rec || !tn.isConnected || tn.nodeValue !== rec.expectedText) continue;
              for (const item of rec.items) {
                if (item.hovered || pendingExposureSaves.has(item.wordId)) continue;
                pendingExposureSaves.add(item.wordId);
                Storage.recordExposure(state, item.wordId);
                scheduleStateSave();
              }
            }
          }, 1500);
          pendingExposureTimers.push(tid);
        } else {
          const span = el;
          const tid = setTimeout(() => {
            if (!document.body.contains(span)) return;
            if (span.dataset.kontextHovered === '1') return;
            const wordId = span.dataset.kontextId;
            if (!wordId || pendingExposureSaves.has(wordId)) return;
            pendingExposureSaves.add(wordId);
            Storage.recordExposure(state, wordId);
            scheduleStateSave();
          }, 1500);
          pendingExposureTimers.push(tid);
        }
      }
    }, { threshold: 0.6 });
  }

  // ==================== DOM Processing ====================
  function processTextNodeHighlightMode(textNode, text, replacements) {
    let out = '';
    let cursor = 0;
    const items = [];

    for (const rep of replacements) {
      if (rep.start > cursor) {
        out += text.slice(cursor, rep.start);
      }
      const newStart = out.length;
      out += rep.replacement;
      const newEnd = out.length;

      items.push({
        isWordItem: true,
        textNode,
        start: newStart,
        end: newEnd,
        range: null,
        wordId: rep.entry.id,
        en: rep.entry.en,
        surface: rep.replacement,
        ru: rep.entry.ru,
        original: rep.original,
        ipa: rep.entry.ipa || '',
        level: rep.entry.level || 'A1',
        cueMatched: !!rep.cueMatched,
        grammar: rep.grammarLabel || '',
        utility: Number(rep.utility) || 3,
        hovered: false,
        showingOrig: false
      });
      cursor = rep.end;
    }

    if (cursor < text.length) {
      out += text.slice(cursor);
    }

    setNodeValueSilently(textNode, out);

    modifiedNodes.set(textNode, {
      originalText: text,
      expectedText: out,
      items
    });

    if (intersectionObserver && textNode.parentElement) {
      let set = observedParents.get(textNode.parentElement);
      if (!set) {
        set = new Set();
        observedParents.set(textNode.parentElement, set);
        intersectionObserver.observe(textNode.parentElement);
      }
      set.add(textNode);
    }
  }

  function processTextNodeSpanMode(textNode, text, replacements) {
    const frag = document.createDocumentFragment();
    let cursor = 0;

    for (const rep of replacements) {
      if (rep.start > cursor) {
        frag.appendChild(document.createTextNode(text.slice(cursor, rep.start)));
      }

      const span = document.createElement('span');
      span.className = 'kontext-word';
      const prog = state.progress[rep.entry.id];
      if (prog && prog.status === 'mastered') {
        span.classList.add('kontext-mastered');
      }
      if (prog && prog.starred) {
        span.classList.add('kontext-starred');
      }
      span.textContent = rep.replacement;
      span.dataset.kontextId = rep.entry.id;
      span.dataset.kontextEn = rep.entry.en;
      span.dataset.kontextSurface = rep.replacement;
      span.dataset.kontextRu = rep.entry.ru;
      span.dataset.kontextOriginal = rep.original;
      span.dataset.kontextIpa = rep.entry.ipa || '';
      span.dataset.kontextLevel = rep.entry.level || 'A1';
      span.dataset.kontextCue = rep.cueMatched ? '1' : '0';
      span.dataset.kontextGrammar = rep.grammarLabel || '';
      span.dataset.kontextUtility = String(rep.utility || 3);

      span.addEventListener('mouseenter', () => {
        clearTimeout(hoverCloseTimer);
        clearTimeout(hoverOpenTimer);
        hoverOpenTimer = setTimeout(() => showTooltipFor(span, true), 180);
      });

      span.addEventListener('mouseleave', () => scheduleHideTooltip());

      span.addEventListener('click', (e) => {
        if (e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          const showingOrig = span.dataset.kontextShowingOrig === '1';
          span.textContent = showingOrig ? rep.replacement : rep.original;
          span.dataset.kontextShowingOrig = showingOrig ? '0' : '1';
          return;
        }
        speakWord(rep.replacement);
      });

      frag.appendChild(span);
      if (intersectionObserver) intersectionObserver.observe(span);
      replacedCount++;
      cursor = rep.end;
    }

    if (cursor < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursor)));
    }

    if (textNode.parentNode) {
      textNode.parentNode.replaceChild(frag, textNode);
    }
  }

  function processTextNode(textNode) {
    if (!textNode || !textNode.nodeValue || textNode.nodeValue.length < 25) return;
    if (isNodeEditableOrSkipped(textNode)) return;

    // Skip already-processed TextNodes whose content has not been overwritten by the host app
    if (USE_HIGHLIGHT_API) {
      const existing = modifiedNodes.get(textNode);
      if (existing && textNode.nodeValue === existing.expectedText) return;
      if (existing) modifiedNodes.delete(textNode);
    }

    const text = textNode.nodeValue;
    const replacements = NLP.analyzeText(text, index, {
      minSentenceWords: effective.minSentenceWords,
      maxPerSentence: effective.maxPerSentence,
      minWordGap: effective.minWordGap,
      maxCefr: effective.maxCefr,
      useRandomizer: effective.useRandomizer,
      smartGrammar: effective.smartGrammar,
      hideMasteredWords: IS_DEMO_PAGE ? false : effective.hideMasteredWords,
      usePhrases: effective.usePhrases,
      progressMap: IS_DEMO_PAGE ? {} : state.progress,
      pageUsedIds
    });

    if (replacements.length === 0) return;

    if (USE_HIGHLIGHT_API) {
      processTextNodeHighlightMode(textNode, text, replacements);
    } else {
      processTextNodeSpanMode(textNode, text, replacements);
    }
  }

  function processSubtree(rootNode) {
    if (!rootNode) return;
    if (rootNode.nodeType === Node.TEXT_NODE) {
      if (rootNode.nodeValue && rootNode.nodeValue.length >= 25 && /[А-Яа-яЁё]{3,}/.test(rootNode.nodeValue)) {
        processTextNode(rootNode);
        if (USE_HIGHLIGHT_API) refreshHighlights();
        updateBadge();
      }
      return;
    }

    const walker = document.createTreeWalker(
      rootNode,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (!node.nodeValue || node.nodeValue.length < 25) return NodeFilter.FILTER_REJECT;
          if (!/[А-Яа-яЁё]{3,}/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
          if (isNodeEditableOrSkipped(node)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        }
      }
    );

    const nodes = [];
    let current;
    while ((current = walker.nextNode())) {
      nodes.push(current);
    }

    for (const n of nodes) {
      processTextNode(n);
    }
    if (USE_HIGHLIGHT_API) refreshHighlights();
    updateBadge();
  }

  function restoreAll() {
    detachGlobalListeners();
    hideTooltipNow();
    if (navActiveTarget) {
      if (!navActiveTarget.isWordItem) navActiveTarget.classList.remove('kontext-nav-active');
      navActiveTarget = null;
    }
    hoveredWordItem = null;
    document.documentElement.classList.remove('kontext-word-hover');
    if (observer) observer.disconnect();
    if (intersectionObserver) intersectionObserver.disconnect();

    pendingExposureTimers.forEach((tid) => clearTimeout(tid));
    pendingExposureTimers = [];

    // Restore Zero-DOM-Mutation TextNodes cleanly in-place
    if (modifiedNodes.size > 0) {
      isInternalMutation = true;
      try {
        for (const [textNode, rec] of modifiedNodes.entries()) {
          if (textNode.isConnected && textNode.nodeValue === rec.expectedText) {
            textNode.nodeValue = rec.originalText;
          }
        }
      } finally {
        isInternalMutation = false;
      }
      modifiedNodes.clear();
    }

    if (USE_HIGHLIGHT_API) {
      for (const key of [
        'skvorling-word-underline',
        'skvorling-word-pill',
        'skvorling-word-minimal',
        'skvorling-mastered',
        'skvorling-starred',
        'skvorling-hover',
        'skvorling-nav-active'
      ]) {
        CSS.highlights.delete(key);
      }
    }

    // Legacy span cleanup (fallback mode)
    const affectedParents = new Set();
    document.querySelectorAll('.kontext-word').forEach((span) => {
      const parent = span.parentNode;
      if (parent) affectedParents.add(parent);
      const orig = span.dataset.kontextOriginal || span.textContent;
      span.replaceWith(document.createTextNode(orig));
    });

    // CRITICAL: Re-merge adjacent TextNodes so subsequent reshuffles see full unbroken sentences!
    affectedParents.forEach((p) => {
      if (p && typeof p.normalize === 'function') p.normalize();
    });

    replacedCount = 0;
    pageUsedIds.clear();
    pendingExposureSaves.clear();
    updateBadge();
  }

  function setupMutationObserver() {
    if (observer) observer.disconnect();
    if (!document.body) return;

    const pendingNodes = new Set();
    observer = new MutationObserver((mutations) => {
      if (isInternalMutation) return;
      let structureRemoved = false;

      for (const mut of mutations) {
        if (mut.type === 'characterData') {
          const tn = mut.target;
          if (tn && tn.nodeType === Node.TEXT_NODE) {
            const rec = modifiedNodes.get(tn);
            if (!rec || tn.nodeValue !== rec.expectedText) {
              if (rec) modifiedNodes.delete(tn);
              pendingNodes.add(tn);
            }
          }
          continue;
        }

        if (mut.removedNodes && mut.removedNodes.length > 0) {
          structureRemoved = true;
        }
        for (const node of mut.addedNodes) {
          if (node.nodeType === Node.TEXT_NODE) {
            pendingNodes.add(node);
          } else if (
            node.nodeType === Node.ELEMENT_NODE &&
            node.id !== 'kontext-tooltip-root' &&
            node.id !== 'kontext-navigator-root' &&
            !node.classList.contains('kontext-word')
          ) {
            pendingNodes.add(node);
          }
        }
      }

      if (pendingNodes.size === 0 && !structureRemoved) return;
      clearTimeout(mutationTimer);
      mutationTimer = setTimeout(() => {
        const batch = Array.from(pendingNodes);
        pendingNodes.clear();
        for (const n of batch) {
          if (n.isConnected && document.body.contains(n)) {
            processSubtree(n);
          }
        }
        if (USE_HIGHLIGHT_API) {
          refreshHighlights();
          updateBadge();
        }
      }, 350);
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: USE_HIGHLIGHT_API
    });
  }

  async function run() {
    state = await Storage.loadState();
    applyVisualStyleClass();

    const hostname = window.location.hostname;
    if (!state.settings.enabled || isDomainExcluded(hostname, state.settings.excludedDomains)) {
      restoreAll();
      return;
    }

    const packEntries = getActivePackEntries(state.settings.enabledPacks);
    index = NLP.buildIndex(DICT, state.customWords, packEntries);
    effective = Storage.getEffectiveConfig(state, NLP);

    setupIntersectionObserver();
    processSubtree(document.body);
    attachGlobalListeners();
    setupMutationObserver();
  }

  // Expose helper for built-in demo page & diagnostics
  window.KontextPageAPI = {
    engine: USE_HIGHLIGHT_API ? 'css-highlights' : 'span-fallback',
    setVisualStyle: async (styleName) => {
      const st = await Storage.loadState();
      st.settings.visualStyle = styleName;
      await Storage.saveState(st);
      state = st;
      applyVisualStyleClass();
    },
    openNavigator,
    closeNavigator,
    reshuffle: async () => {
      restoreAll();
      await run();
    }
  };

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg) return;
      if (msg.type === 'KONTEXT_RELOAD') {
        restoreAll();
        run().then(() => sendResponse({ ok: true, count: replacedCount }));
        return true;
      }
      if (msg.type === 'KONTEXT_TOGGLE') {
        Storage.loadState().then(async (st) => {
          st.settings.enabled = !st.settings.enabled;
          await Storage.saveState(st);
          restoreAll();
          if (st.settings.enabled) await run();
          sendResponse({ enabled: st.settings.enabled, count: replacedCount });
        });
        return true;
      }
      if (msg.type === 'KONTEXT_OPEN_NAVIGATOR') {
        if (navOpen) closeNavigator();
        else openNavigator();
        sendResponse({ ok: true, open: navOpen, count: replacedCount });
        return false;
      }
      if (msg.type === 'KONTEXT_GET_PAGE_STATS') {
        if (USE_HIGHLIGHT_API) pruneAndCountHighlights();
        sendResponse({ count: replacedCount, hostname: window.location.hostname });
        return false;
      }
    });
  }



  run();
})();
