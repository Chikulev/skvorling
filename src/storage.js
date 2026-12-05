// Skvorling v3.3.0 Storage, Atomic Multi-Tab Merge, Adaptive Progress & SM-2 Spaced Repetition
(function (root) {
  'use strict';

  const STORAGE_KEY = 'skvorling_state_v2';
  const LEGACY_STORAGE_KEY = 'kontext_state_v1';
  const PASSIVE_MASTERY_THRESHOLD = 100;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const EXPOSURE_COOLDOWN_MS = 60 * 1000;

  const DEFAULT_SETTINGS = {
    enabled: true,
    autoProgression: true,
    manualMaxPerSentence: 2,
    manualMaxCefr: 'B1',
    minSentenceWords: 7,
    minWordGap: 2,
    useRandomizer: true,
    smartGrammar: true,
    autoMastery: false,
    hideMasteredWords: true,
    usePhrases: true,
    useSM2: true,              // v3.3.0: SM-2 spaced-repetition scheduling & NLP priority boost
    cloudSync: true,
    enabledPacks: [],
    uiTheme: 'colorful',
    visualStyle: 'underline',
    accent: 'en-US',
    autoSpeakOnHover: false,
    showIpa: true,
    showCueBadge: true,
    updateManifestUrl: '',
    excludedDomains: [
      'docs.google.com',
      'github.com',
      'localhost'
    ]
  };

  function safeLastError() {
    try {
      return (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError)
        ? chrome.runtime.lastError.message
        : null;
    } catch (_) {
      return null;
    }
  }

  function getTodayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function createDefaultState() {
    return {
      settings: { ...DEFAULT_SETTINGS },
      progress: {},
      customWords: [],
      stats: {
        totalSeen: 0,
        totalHovers: 0,
        streakDays: 0,
        lastActiveDate: '',
        daily: {}
      }
    };
  }

  function mergeWithDefaults(raw) {
    const def = createDefaultState();
    if (!raw || typeof raw !== 'object') return def;
    return {
      settings: { ...def.settings, ...(raw.settings || {}) },
      progress: raw.progress && typeof raw.progress === 'object' ? raw.progress : {},
      customWords: Array.isArray(raw.customWords) ? raw.customWords : [],
      stats: {
        ...def.stats,
        ...(raw.stats || {}),
        daily: (raw.stats && raw.stats.daily && typeof raw.stats.daily === 'object') ? raw.stats.daily : {}
      }
    };
  }

  // ==================== SM-2 SPACED REPETITION ENGINE (v3.3.0) ====================
  // quality: 1 = Again (forgot), 2 = Hard/Hover, 3 = Good (hard-ish), 4 = Good, 5 = Easy
  function computeSM2(prevSrs, quality, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const q = Math.max(0, Math.min(5, Number(quality) || 0));
    const prev = (prevSrs && typeof prevSrs === 'object') ? prevSrs : {};
    let ef = typeof prev.ef === 'number' && Number.isFinite(prev.ef) ? prev.ef : 2.5;
    let reps = typeof prev.reps === 'number' && prev.reps >= 0 ? prev.reps : 0;
    let intervalDays = typeof prev.intervalDays === 'number' && prev.intervalDays > 0 ? prev.intervalDays : 0;

    if (q < 3) {
      reps = 0;
      intervalDays = 1;
    } else {
      reps += 1;
      if (reps === 1) intervalDays = 1;
      else if (reps === 2) intervalDays = 3;
      else intervalDays = Math.max(intervalDays + 1, Math.round(intervalDays * ef));
      if (q === 5) {
        intervalDays = Math.max(intervalDays + 1, Math.round(intervalDays * 1.3));
      }
    }

    ef = Math.max(1.3, Number((ef + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02))).toFixed(2)));
    return {
      ef,
      reps,
      intervalDays,
      lastReviewAt: now,
      nextReviewAt: now + intervalDays * DAY_MS
    };
  }

  function previewSM2Intervals(prevSrs) {
    const now = Date.now();
    return {
      again: computeSM2(prevSrs, 1, now).intervalDays,
      hard: computeSM2(prevSrs, 3, now).intervalDays,
      good: computeSM2(prevSrs, 4, now).intervalDays,
      easy: computeSM2(prevSrs, 5, now).intervalDays
    };
  }

  function isDueForReview(prog, nowMs) {
    if (!prog || prog.status === 'hidden') return false;
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    if (prog.srs && typeof prog.srs.nextReviewAt === 'number') {
      return prog.srs.nextReviewAt <= now;
    }
    return prog.status === 'learning' && ((prog.hovers || 0) > 0 || !!prog.starred);
  }

  function countDueReviews(progress, nowMs) {
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    let count = 0;
    for (const k of Object.keys(progress || {})) {
      if (isDueForReview(progress[k], now)) count++;
    }
    return count;
  }

  // ==================== ATOMIC MULTI-TAB MERGE (v3.2.0) ====================
  function mergeStates(diskRaw, incomingRaw) {
    const disk = mergeWithDefaults(diskRaw);
    const inc = mergeWithDefaults(incomingRaw);

    const mergedProgress = { ...disk.progress };
    for (const id of Object.keys(inc.progress)) {
      const a = disk.progress[id];
      const b = inc.progress[id];
      if (!a) {
        mergedProgress[id] = b;
      } else if (!b) {
        mergedProgress[id] = a;
      } else {
        const bNewer = (b.lastSeen || 0) >= (a.lastSeen || 0);
        const primary = bNewer ? b : a;
        const secondary = bNewer ? a : b;
        mergedProgress[id] = {
          ...secondary,
          ...primary,
          seen: Math.max(a.seen || 0, b.seen || 0),
          hovers: Math.max(a.hovers || 0, b.hovers || 0),
          lastSeen: Math.max(a.lastSeen || 0, b.lastSeen || 0)
        };
      }
    }

    const mergedDaily = { ...disk.stats.daily };
    for (const dayKey of Object.keys(inc.stats.daily)) {
      const da = mergedDaily[dayKey];
      const db = inc.stats.daily[dayKey];
      if (!da) {
        mergedDaily[dayKey] = db;
      } else if (db) {
        mergedDaily[dayKey] = {
          seen: Math.max(da.seen || 0, db.seen || 0),
          mastered: Math.max(da.mastered || 0, db.mastered || 0),
          hovers: Math.max(da.hovers || 0, db.hovers || 0)
        };
      }
    }

    return {
      settings: inc.settings,
      progress: mergedProgress,
      customWords: inc.customWords,
      stats: {
        totalSeen: Math.max(disk.stats.totalSeen || 0, inc.stats.totalSeen || 0),
        totalHovers: Math.max(disk.stats.totalHovers || 0, inc.stats.totalHovers || 0),
        streakDays: Math.max(disk.stats.streakDays || 0, inc.stats.streakDays || 0),
        lastActiveDate: (inc.stats.lastActiveDate || '') >= (disk.stats.lastActiveDate || '')
          ? (inc.stats.lastActiveDate || '')
          : (disk.stats.lastActiveDate || ''),
        daily: mergedDaily
      }
    };
  }

  async function loadState() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      try {
        if (typeof localStorage !== 'undefined') {
          const raw = localStorage.getItem(STORAGE_KEY);
          if (raw) return mergeWithDefaults(JSON.parse(raw));
        }
      } catch (_) {}
      return createDefaultState();
    }
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([STORAGE_KEY, LEGACY_STORAGE_KEY], (res) => {
          if (safeLastError() || !res) return resolve(createDefaultState());
          if (res[STORAGE_KEY]) {
            pullCompactSync(mergeWithDefaults(res[STORAGE_KEY])).then(resolve);
          } else if (res[LEGACY_STORAGE_KEY]) {
            const migrated = mergeWithDefaults(res[LEGACY_STORAGE_KEY]);
            chrome.storage.local.set({ [STORAGE_KEY]: migrated }, () => {
              safeLastError();
              resolve(migrated);
            });
          } else {
            resolve(createDefaultState());
          }
        });
      } catch (_) {
        resolve(createDefaultState());
      }
    });
  }

  function pushCompactSync(state) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) return;
    if (!state.settings || state.settings.cloudSync === false) return;
    try {
      const mastered = Object.keys(state.progress || {}).filter((k) => state.progress[k] && state.progress[k].status === 'mastered').slice(0, 450);
      const hidden = Object.keys(state.progress || {}).filter((k) => state.progress[k] && state.progress[k].status === 'hidden').slice(0, 150);
      const starred = Object.keys(state.progress || {}).filter((k) => state.progress[k] && state.progress[k].starred).slice(0, 200);
      chrome.storage.sync.set({
        skvorling_sync_settings: state.settings,
        skvorling_sync_mastered: mastered,
        skvorling_sync_hidden: hidden,
        skvorling_sync_starred: starred,
        skvorling_sync_updated: Date.now()
      }, () => {
        safeLastError();
      });
    } catch (_) {}
  }

  async function pullCompactSync(localState) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) return localState;
    if (localState.settings && localState.settings.cloudSync === false) return localState;
    return new Promise((resolve) => {
      try {
        chrome.storage.sync.get(['skvorling_sync_mastered', 'skvorling_sync_hidden', 'skvorling_sync_starred'], (syncRes) => {
          if (safeLastError() || !syncRes) return resolve(localState);
          let changed = false;
          for (const id of (syncRes.skvorling_sync_mastered || [])) {
            if (!localState.progress[id]) {
              localState.progress[id] = { seen: 5, hovers: 0, cleanStreak: 5, status: 'mastered', lastSeen: Date.now() };
              changed = true;
            }
          }
          for (const id of (syncRes.skvorling_sync_hidden || [])) {
            if (!localState.progress[id]) {
              localState.progress[id] = { seen: 1, hovers: 0, cleanStreak: 0, status: 'hidden', lastSeen: Date.now() };
              changed = true;
            }
          }
          for (const id of (syncRes.skvorling_sync_starred || [])) {
            if (!localState.progress[id]) {
              localState.progress[id] = { seen: 1, hovers: 0, cleanStreak: 0, status: 'learning', starred: true, lastSeen: Date.now() };
              changed = true;
            } else if (!localState.progress[id].starred) {
              localState.progress[id].starred = true;
              changed = true;
            }
          }
          if (changed) {
            chrome.storage.local.set({ [STORAGE_KEY]: localState }, () => {
              safeLastError();
              resolve(localState);
            });
          } else {
            resolve(localState);
          }
        });
      } catch (_) {
        resolve(localState);
      }
    });
  }

  async function saveState(state, opts) {
    const replaceAll = !!(opts && opts.replaceAll);
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
      try {
        if (typeof localStorage !== 'undefined') {
          let toSave = state;
          if (!replaceAll) {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) toSave = mergeStates(JSON.parse(raw), state);
          }
          localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave));
        }
      } catch (_) {}
      return;
    }
    return new Promise((resolve) => {
      try {
        if (replaceAll) {
          chrome.storage.local.set({ [STORAGE_KEY]: state }, () => {
            safeLastError();
            pushCompactSync(state);
            resolve();
          });
          return;
        }
        chrome.storage.local.get([STORAGE_KEY], (res) => {
          const disk = (!safeLastError() && res && res[STORAGE_KEY]) ? res[STORAGE_KEY] : null;
          const merged = disk ? mergeStates(disk, state) : state;
          chrome.storage.local.set({ [STORAGE_KEY]: merged }, () => {
            safeLastError();
            pushCompactSync(merged);
            resolve();
          });
        });
      } catch (_) {
        resolve();
      }
    });
  }

  function countMastered(progress) {
    let count = 0;
    for (const key of Object.keys(progress || {})) {
      if (progress[key] && progress[key].status === 'mastered') count++;
    }
    return count;
  }

  function touchDaily(state) {
    const today = getTodayKey();
    if (!state.stats.daily[today]) {
      state.stats.daily[today] = { seen: 0, mastered: 0, hovers: 0 };
    }
    if (state.stats.lastActiveDate !== today) {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);
      const yKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
      if (state.stats.lastActiveDate === yKey) {
        state.stats.streakDays = (state.stats.streakDays || 0) + 1;
      } else {
        state.stats.streakDays = 1;
      }
      state.stats.lastActiveDate = today;
    }
    return state.stats.daily[today];
  }

  function recordExposure(state, wordId, force = false) {
    const day = touchDaily(state);
    const now = Date.now();
    if (!state.progress[wordId]) {
      state.progress[wordId] = { seen: 0, hovers: 0, cleanStreak: 0, status: 'learning', lastSeen: now };
    }
    const p = state.progress[wordId];
    if (!force && p.seen > 0 && p.lastSeen && (now - p.lastSeen) < EXPOSURE_COOLDOWN_MS) {
      return p;
    }
    p.seen += 1;
    p.cleanStreak = (p.cleanStreak || 0) + 1;
    p.lastSeen = now;

    // Gentle SM-2 advancement on clean passive exposure when review is due (or first exposure)
    if (!p.srs || p.srs.nextReviewAt <= now) {
      p.srs = computeSM2(p.srs, 4, now);
    }

    if (p.status === 'learning' && (force || (state.settings && state.settings.autoMastery)) && p.cleanStreak >= PASSIVE_MASTERY_THRESHOLD) {
      p.status = 'mastered';
      day.mastered += 1;
    }

    state.stats.totalSeen += 1;
    day.seen += 1;
    return p;
  }

  function recordHover(state, wordId) {
    const day = touchDaily(state);
    const now = Date.now();
    if (!state.progress[wordId]) {
      state.progress[wordId] = { seen: 1, hovers: 0, cleanStreak: 0, status: 'learning', lastSeen: now };
    }
    const p = state.progress[wordId];
    p.hovers = (p.hovers || 0) + 1;
    p.cleanStreak = 0;
    p.lastSeen = now;
    p.srs = computeSM2(p.srs, 2, now);
    if (p.status === 'mastered') {
      p.status = 'learning';
    }
    state.stats.totalHovers += 1;
    day.hovers += 1;
    return p;
  }

  function recordReview(state, wordId, quality) {
    const day = touchDaily(state);
    const now = Date.now();
    if (!state.progress[wordId]) {
      state.progress[wordId] = { seen: 1, hovers: 0, cleanStreak: 0, status: 'learning', lastSeen: now };
    }
    const p = state.progress[wordId];
    p.srs = computeSM2(p.srs, quality, now);
    p.lastSeen = now;
    if (quality >= 4 && p.srs.reps >= 4 && p.srs.intervalDays >= 14 && p.status !== 'mastered') {
      p.status = 'mastered';
      day.mastered += 1;
    } else if (quality < 3) {
      p.status = 'learning';
      p.cleanStreak = 0;
    }
    return p;
  }

  function setWordStatus(state, wordId, status) {
    const day = touchDaily(state);
    const now = Date.now();
    const prev = state.progress[wordId];
    if (!prev) {
      state.progress[wordId] = {
        seen: 1,
        hovers: 0,
        cleanStreak: status === 'mastered' ? PASSIVE_MASTERY_THRESHOLD : 0,
        status,
        lastSeen: now,
        srs: status === 'mastered' ? { ef: 2.5, reps: 5, intervalDays: 30, lastReviewAt: now, nextReviewAt: now + 30 * DAY_MS } : computeSM2(null, 2, now)
      };
    } else {
      if (status === 'mastered' && prev.status !== 'mastered') {
        day.mastered += 1;
        prev.cleanStreak = PASSIVE_MASTERY_THRESHOLD;
        prev.srs = {
          ef: (prev.srs && prev.srs.ef) || 2.5,
          reps: Math.max(5, (prev.srs && prev.srs.reps) || 0),
          intervalDays: Math.max(30, (prev.srs && prev.srs.intervalDays) || 30),
          lastReviewAt: now,
          nextReviewAt: now + Math.max(30, (prev.srs && prev.srs.intervalDays) || 30) * DAY_MS
        };
      }
      if (status === 'learning') {
        prev.cleanStreak = 0;
        prev.srs = computeSM2(prev.srs, 2, now);
      }
      prev.status = status;
      prev.lastSeen = now;
    }
    return state.progress[wordId];
  }

  function toggleStarred(state, wordId) {
    const now = Date.now();
    if (!state.progress[wordId]) {
      state.progress[wordId] = {
        seen: 1,
        hovers: 0,
        cleanStreak: 0,
        status: 'learning',
        starred: true,
        lastSeen: now,
        srs: computeSM2(null, 2, now)
      };
    } else {
      state.progress[wordId].starred = !state.progress[wordId].starred;
      if (state.progress[wordId].starred && state.progress[wordId].status === 'mastered') {
        state.progress[wordId].status = 'learning';
        state.progress[wordId].cleanStreak = 0;
        state.progress[wordId].srs = computeSM2(state.progress[wordId].srs, 2, now);
      }
      state.progress[wordId].lastSeen = now;
    }
    return !!state.progress[wordId].starred;
  }

  function countStarred(progress) {
    let c = 0;
    for (const k of Object.keys(progress || {})) {
      if (progress[k] && progress[k].starred) c++;
    }
    return c;
  }

  function getEffectiveConfig(state, nlp) {
    const masteredCount = countMastered(state.progress);
    const stageInfo = nlp.getStageForMastered(masteredCount);

    return {
      minSentenceWords: state.settings.minSentenceWords,
      minWordGap: state.settings.minWordGap,
      useRandomizer: state.settings.useRandomizer !== false,
      smartGrammar: state.settings.smartGrammar !== false,
      hideMasteredWords: state.settings.hideMasteredWords !== false,
      usePhrases: state.settings.usePhrases !== false,
      useSM2: state.settings.useSM2 !== false,
      enabledPacks: Array.isArray(state.settings.enabledPacks) ? state.settings.enabledPacks : [],
      maxPerSentence: state.settings.autoProgression
        ? stageInfo.maxPerSentence
        : state.settings.manualMaxPerSentence,
      maxCefr: state.settings.autoProgression
        ? stageInfo.maxCefr
        : state.settings.manualMaxCefr,
      stageInfo,
      masteredCount
    };
  }

  const api = {
    STORAGE_KEY,
    PASSIVE_MASTERY_THRESHOLD,
    DEFAULT_SETTINGS,
    getTodayKey,
    createDefaultState,
    mergeWithDefaults,
    mergeStates,
    computeSM2,
    previewSM2Intervals,
    isDueForReview,
    countDueReviews,
    loadState,
    saveState,
    countMastered,
    recordExposure,
    recordHover,
    recordReview,
    setWordStatus,
    toggleStarred,
    countStarred,
    getEffectiveConfig
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.KontextStorage = api;
    root.SkvorlingStorage = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
