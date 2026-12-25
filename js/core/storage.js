/* ==========================================================================
   js/core/storage.js — 本地持久化（阅读排版偏好、断点续读/续听进度、书签收藏）
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const PREFS_KEY = 'abp_prefs_v1';
  const PROGRESS_PREFIX = 'abp_progress_v1:';
  const BOOKMARK_PREFIX = 'abp_bookmarks_v1:';

  const DEFAULT_PREFS = {
    theme: 'sepia',          // 'sepia' | 'light' | 'dark'
    fontFamily: 'serif',     // 'serif' | 'sans'
    fontSize: 19,            // px
    lineHeight: 1.95,
    maxWidth: 740,           // px: 620 | 740 | 900
    viewMode: 'paragraph',   // 'paragraph' | 'lines'
    showTimestamps: true,
    maskSubtext: false,
    playbackRate: 1.0,
  };

  function safeGet(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function safeSet(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (_) {
      // ignore quota errors
    }
  }

  function makeBookId(title, chapterCount) {
    const raw = `${title || 'untitled'}::${chapterCount || 0}`;
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      hash ^= raw.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return 'bk_' + (hash >>> 0).toString(16);
  }

  function loadPrefs() {
    return Object.assign({}, DEFAULT_PREFS, safeGet(PREFS_KEY, {}));
  }

  function savePrefs(partial) {
    const next = Object.assign(loadPrefs(), partial);
    safeSet(PREFS_KEY, next);
    return next;
  }

  function loadProgress(bookId) {
    if (!bookId) return null;
    return safeGet(PROGRESS_PREFIX + bookId, {
      chapterIndex: 0,
      audioTime: 0,
      scrollRatio: 0,
      completedChapters: [],
      trackBindings: {},
      subtitleOffsets: {},
    });
  }

  function saveProgress(bookId, patch) {
    if (!bookId) return;
    const prev = loadProgress(bookId) || {};
    const next = Object.assign(prev, patch);
    safeSet(PROGRESS_PREFIX + bookId, next);
    return next;
  }

  function loadBookmarks(bookId) {
    if (!bookId) return [];
    return safeGet(BOOKMARK_PREFIX + bookId, []);
  }

  function toggleBookmark(bookId, item) {
    if (!bookId) return { saved: false, list: [] };
    const list = loadBookmarks(bookId);
    const existIdx = list.findIndex(
      (b) => b.chapterIndex === item.chapterIndex && b.segIdx === item.segIdx
    );
    let saved = false;
    if (existIdx >= 0) {
      list.splice(existIdx, 1);
      saved = false;
    } else {
      list.unshift({
        id: 'bmk_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        chapterIndex: item.chapterIndex,
        chapterTitle: item.chapterTitle,
        segIdx: item.segIdx,
        time: item.time,
        text: item.text,
        createdAt: Date.now(),
      });
      saved = true;
    }
    safeSet(BOOKMARK_PREFIX + bookId, list);
    return { saved, list };
  }

  function removeBookmarkById(bookId, bmkId) {
    if (!bookId) return [];
    const list = loadBookmarks(bookId).filter((b) => b.id !== bmkId);
    safeSet(BOOKMARK_PREFIX + bookId, list);
    return list;
  }

  ns.Storage = {
    DEFAULT_PREFS,
    makeBookId,
    loadPrefs,
    savePrefs,
    loadProgress,
    saveProgress,
    loadBookmarks,
    toggleBookmark,
    removeBookmarkById,
  };
})(window.ABPlayer);
