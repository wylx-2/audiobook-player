/* ==========================================================================
   js/core/storage.js — 本地持久化（阅读排版偏好、断点续读/续听进度、书签收藏）
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const PREFS_KEY = 'abp_prefs_v1';
  const PROGRESS_PREFIX = 'abp_progress_v1:';
  const BOOKMARK_PREFIX = 'abp_bookmarks_v1:';
  const REVISIONS_PREFIX = 'abp_revisions_v1:';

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
    progressScope: 'chapter', // 'chapter' | 'full'
    showRemainingTime: false,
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
      return true;
    } catch (_) {
      return false;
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

  /**
   * 读取/保存每本书的章节修订补丁（包含：修订后的书页 HTML/句段拆分结构、修改后的高亮句文本、以及人工锁定的时间对齐）
   * 结构：{ chapters: { [chapterIndex]: { html, segments: [{ idx, id, text, start, end, manualLock, manualSkip, pinnedCueIdx }] } } }
   */
  function loadBookRevisions(bookId) {
    if (!bookId) return { chapters: {} };
    return safeGet(REVISIONS_PREFIX + bookId, { chapters: {} });
  }

  function saveChapterRevision(bookId, chapter) {
    if (!bookId || !chapter) return;
    const all = loadBookRevisions(bookId);
    all.chapters = all.chapters || {};

    const hasAnyRevision =
      Boolean(chapter._structureRevised) ||
      (chapter.segments || []).some(
        (s) => s._textRevised || s.manualLock || s.manualSkip
      );

    if (!hasAnyRevision) {
      delete all.chapters[chapter.index];
    } else {
      all.chapters[chapter.index] = {
        structureRevised: Boolean(chapter._structureRevised),
        html: chapter._structureRevised ? chapter.html : null,
        segments: (chapter.segments || []).map((s) => ({
          idx: s.idx,
          id: s.id,
          blockIdx: s.blockIdx,
          reading: s._textRevised ? undefined : s.reading,
          text: s.text,
          subText: s.subText || '',
          textRevised: Boolean(s._textRevised),
          manualLock: Boolean(s.manualLock),
          manualJoin: Boolean(s.manualJoin),
          pinTrackKey: s.pinTrackKey || null,
          smilAudioPath: s.smilAudioPath || null,
          manualSkip: Boolean(s.manualSkip),
          pinnedCueIdx: Number.isInteger(s.pinnedCueIdx) ? s.pinnedCueIdx : null,
          start: s.manualLock || s.smilAudioPath ? s.start : null,
          end: s.manualLock || s.smilAudioPath ? s.end : null,
        })),
      };
    }

    return safeSet(REVISIONS_PREFIX + bookId, all) ? all : null;
  }

  function clearChapterRevision(bookId, chapterIndex) {
    if (!bookId) return;
    const all = loadBookRevisions(bookId);
    if (all.chapters && all.chapters[chapterIndex]) {
      delete all.chapters[chapterIndex];
      safeSet(REVISIONS_PREFIX + bookId, all);
    }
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
    loadBookRevisions,
    saveChapterRevision,
    clearChapterRevision,
  };
})(window.ABPlayer);
