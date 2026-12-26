/* ==========================================================================
   js/app.js — 应用总控（文件/目录导入、EPUB+音频联动、进度记忆与全局快捷键）
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'm4a', 'm4b', 'ogg', 'opus', 'aac']);
  const SUB_EXTS = new Set(['srt', 'vtt', 'lrc', 'txt']);
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  function getExt(name) {
    const idx = name.lastIndexOf('.');
    return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
  }

  function getStem(name) {
    const idx = name.lastIndexOf('.');
    return idx >= 0 ? name.slice(0, idx) : name;
  }

  function getRelPath(file) {
    return (file._relPath || file.webkitRelativePath || file.name || '').replace(/\\/g, '/');
  }

  /**
   * 递归读取 FileSystemDirectoryHandle，在返回的每个 File 上附加 _fileHandle 与 _parentDirHandle
   * 以便编辑字幕后无需下载即可直接原地覆写磁盘上的 .srt / .lrc 文件！
   */
  async function collectFilesFromDirHandle(dirHandle, prefix = '') {
    const out = [];
    for await (const [name, entry] of dirHandle.entries()) {
      if (name.startsWith('.')) continue;
      if (entry.kind === 'file') {
        const file = await entry.getFile();
        file._relPath = prefix ? `${prefix}/${name}` : name;
        file._fileHandle = entry;
        file._parentDirHandle = dirHandle;
        out.push(file);
      } else if (entry.kind === 'directory') {
        if (name.toLowerCase() === 'transcripts' || name.toLowerCase() === '__pycache__') {
          // 仍允许读取 transcripts 以便作为无 srt/lrc 时的兜底文本
        }
        const subPrefix = prefix ? `${prefix}/${name}` : name;
        const subFiles = await collectFilesFromDirHandle(entry, subPrefix);
        out.push(...subFiles);
      }
    }
    return out;
  }

  /**
   * 递归读取拖拽进来的文件夹或文件列表（优先通过 getAsFileSystemHandle 获取可读写句柄）
   */
  async function extractFilesFromDataTransfer(dataTransfer) {
    const items = Array.from(dataTransfer.items || []);

    // 1. 优先尝试现代 File System Access API 句柄（支持原地直写保存）
    if (items.length && typeof items[0].getAsFileSystemHandle === 'function') {
      try {
        const handlePromises = items.map((it) => it.getAsFileSystemHandle());
        const handles = (await Promise.all(handlePromises)).filter(Boolean);
        if (handles.length) {
          const out = [];
          for (const h of handles) {
            if (h.kind === 'file') {
              const f = await h.getFile();
              f._relPath = f.name;
              f._fileHandle = h;
              out.push(f);
            } else if (h.kind === 'directory') {
              const sub = await collectFilesFromDirHandle(h, h.name);
              out.push(...sub);
            }
          }
          if (out.length) return out;
        }
      } catch (_) {
        // 若当前协议（如部分浏览器的 file://）不支持 getAsFileSystemHandle，平滑回退至 webkitGetAsEntry
      }
    }

    // 2. 回退至经典 webkitGetAsEntry
    const entries = items
      .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
      .filter(Boolean);

    if (!entries.length) {
      return Array.from(dataTransfer.files || []);
    }

    const out = [];
    async function walkEntry(entry, prefix) {
      if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        file._relPath = prefix ? `${prefix}/${file.name}` : file.name;
        out.push(file);
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const children = [];
        while (true) {
          const batch = await new Promise((resolve, reject) =>
            reader.readEntries(resolve, reject)
          );
          if (!batch.length) break;
          children.push(...batch);
        }
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        for (const ch of children) {
          await walkEntry(ch, nextPrefix);
        }
      }
    }

    for (const entry of entries) {
      await walkEntry(entry, '');
    }
    return out;
  }

  /**
   * 从文件集合中解析所有音轨及其配套字幕 (.srt / .vtt / .lrc / .txt)
   */
  async function buildAudioTracksFromFiles(files) {
    const audioFiles = [];
    const subByRelDirAndStem = new Map();
    const subByStemFallback = new Map();

    for (const f of files) {
      const ext = getExt(f.name);
      const rel = getRelPath(f);
      if (f.name.startsWith('.')) continue;

      if (AUDIO_EXTS.has(ext)) {
        audioFiles.push(f);
      } else if (SUB_EXTS.has(ext)) {
        if (/_原文合集\.txt$/i.test(f.name) || /^all_transcripts/i.test(f.name)) {
          continue;
        }
        const parts = rel.split('/');
        parts.pop();
        const dirKey = parts.join('/').toLowerCase();
        const stemKey = getStem(f.name).toLowerCase();
        const mapKey = `${dirKey}::${stemKey}`;

        if (!subByRelDirAndStem.has(mapKey)) subByRelDirAndStem.set(mapKey, {});
        subByRelDirAndStem.get(mapKey)[ext] = f;

        if (!subByStemFallback.has(stemKey)) subByStemFallback.set(stemKey, {});
        if (!subByStemFallback.get(stemKey)[ext]) {
          subByStemFallback.get(stemKey)[ext] = f;
        }
      }
    }

    audioFiles.sort((a, b) => collator.compare(getRelPath(a), getRelPath(b)));

    const tracks = [];
    for (let i = 0; i < audioFiles.length; i++) {
      const af = audioFiles[i];
      const rel = getRelPath(af);
      const parts = rel.split('/');
      parts.pop();
      const dirKey = parts.join('/').toLowerCase();
      const stem = getStem(af.name);
      const stemKey = stem.toLowerCase();

      const sameDirSubs = subByRelDirAndStem.get(`${dirKey}::${stemKey}`) || {};
      const fallbackSubs = subByStemFallback.get(stemKey) || {};
      const subFile =
        sameDirSubs.srt ||
        sameDirSubs.vtt ||
        sameDirSubs.lrc ||
        fallbackSubs.srt ||
        fallbackSubs.vtt ||
        fallbackSubs.lrc ||
        sameDirSubs.txt ||
        fallbackSubs.txt ||
        null;

      let cues = [];
      let txtSegments = null;
      let subFormat = 'srt';

      if (subFile) {
        const subExt = getExt(subFile.name);
        if (subExt === 'lrc') subFormat = 'lrc';
        const rawText = await subFile.text();
        if (subExt === 'srt' || subExt === 'vtt') {
          cues = ns.SubtitleParser.parseSrt(rawText);
        } else if (subExt === 'lrc') {
          cues = ns.SubtitleParser.parseLrc(rawText);
        } else if (subExt === 'txt') {
          txtSegments = ns.SubtitleParser.parseTxtToSegments(rawText);
          const timedFromTxt = txtSegments.filter((s) => s.start !== null);
          if (timedFromTxt.length > 0) {
            cues = timedFromTxt;
          }
        }
      }

      const dirHandle = af._parentDirHandle || (subFile && subFile._parentDirHandle) || null;
      const subHandles = {
        srt: (sameDirSubs.srt && sameDirSubs.srt._fileHandle) || (fallbackSubs.srt && fallbackSubs.srt._fileHandle) || null,
        lrc: (sameDirSubs.lrc && sameDirSubs.lrc._fileHandle) || (fallbackSubs.lrc && fallbackSubs.lrc._fileHandle) || null,
      };

      // 提取子目录分组名（去掉最顶层根目录名）
      const relSegs = rel.split('/');
      let group = '';
      if (relSegs.length >= 3) {
        group = relSegs.slice(1, -1).join(' / ');
      } else if (relSegs.length === 2) {
        group = relSegs[0];
      }

      const ext = getExt(af.name);
      let m4bMeta = null;
      if ((ext === 'm4b' || ext === 'm4a') && ns.M4bParser) {
        m4bMeta = await ns.M4bParser.parseM4bFile(af);
      }

      // 若单个 .m4b 内嵌了多个章节标记，自动拆分为多个共享同一音频源的章节音轨
      if (m4bMeta && m4bMeta.chapters && m4bMeta.chapters.length >= 2) {
        const sharedMedia = {
          objectUrl: null,
          tracks: [],
          dirHandle,
          subHandles,
        };
        for (let cIdx = 0; cIdx < m4bMeta.chapters.length; cIdx++) {
          const chInfo = m4bMeta.chapters[cIdx];
          const slicedCues = cues.filter(
            (c) => c.start >= chInfo.start - 0.25 && c.start < chInfo.end
          );
          const sliceTrack = {
            id: `track-${tracks.length}`,
            title: chInfo.title || `${stem} - 第 ${cIdx + 1} 章`,
            fileStem: stem,
            subFormat,
            dirHandle,
            subHandles,
            group: group || (audioFiles.length > 1 ? stem : ''),
            relPath: rel,
            file: af,
            objectUrl: null,
            sharedMedia,
            clipStart: chInfo.start,
            clipEnd: chInfo.end,
            cues: slicedCues,
            txtSegments: cIdx === 0 && !cues.length ? txtSegments : null,
            m4bMeta: cIdx === 0 ? m4bMeta : null,
          };
          sharedMedia.tracks.push(sliceTrack);
          tracks.push(sliceTrack);
        }
      } else {
        tracks.push({
          id: `track-${tracks.length}`,
          title: (m4bMeta && m4bMeta.title && audioFiles.length === 1) ? m4bMeta.title : stem,
          fileStem: stem,
          subFormat,
          dirHandle,
          subHandles,
          group,
          relPath: rel,
          file: af,
          objectUrl: null,
          cues,
          txtSegments,
          m4bMeta,
        });
      }
    }

    return tracks;
  }

  class AudiobookApp {
    constructor() {
      this.book = null;
      this.currentChapterIndex = 0;
      this._saveTimer = null;
      this._isDraggingSlider = false;

      this.elMainStage = document.getElementById('mainStage');
      this.elTopTitle = document.getElementById('topbarChapterTitle');
      this.elTrackBindSelect = document.getElementById('trackBindSelect');
      this.elBtnAttachAudioFiles = document.getElementById('btnAttachAudioFiles');
      this.elBtnAttachAudio = document.getElementById('btnAttachAudio');

      this.elSlider = document.getElementById('sliderProgress');
      this.elTimeCur = document.getElementById('lblTimeCurrent');
      this.elTimeTot = document.getElementById('lblTimeTotal');
      this.elNowPlaying = document.getElementById('lblNowPlaying');
      this.elBtnPlay = document.getElementById('btnPlayToggle');
      this.elBtnLoop = document.getElementById('btnLoopSentence');
      this.elSelRate = document.getElementById('selPlaybackRate');
      this.elLblOffset = document.getElementById('lblOffsetVal');

      this.settingsUI = new ns.SettingsPanelUI({
        onViewModeChange: (mode) => this.readerUI.setViewMode(mode),
      });

      this.sidebarUI = new ns.SidebarUI({
        onSelectChapter: (idx) => this.openChapter(idx, { autoPlay: false }),
        onJumpToSegment: (chIdx, segIdx, time) => this.jumpToLocation(chIdx, segIdx, time),
        onDeleteBookmark: (bmkId) => this._deleteBookmark(bmkId),
      });

      this.readerUI = new ns.ReaderViewUI({
        onRequestOpenEpub: () => this._openFileDialogWithHandles('inputEpub'),
        onRequestOpenFolder: () => this._openDirectoryDialogWithHandles('inputFolder', false),
        onNavigateChapter: (idx) => this.openChapter(idx, { autoPlay: false }),
        onClickSegment: (targetSeg, altPressed, clickedSeg) => {
          this.player.seekToSegment(targetSeg, !altPressed);
          if (altPressed || this.editorUI?.isOpen) {
            this.editorUI?.focusFromBookSegment(clickedSeg || targetSeg, Boolean(altPressed));
          }
        },
        onClickUnalignedSegment: (seg, altPressed) => {
          if (altPressed || this.editorUI?.isOpen) {
            this.editorUI?.focusFromBookSegment(seg, Boolean(altPressed));
          }
        },
        onToggleBookmark: (seg) => this._toggleBookmarkForSegment(seg),
        onScrollProgress: (ratio) => this._scheduleSaveProgress({ scrollRatio: ratio }),
      });
      this.readerUI.viewMode = this.settingsUI.prefs.viewMode || 'paragraph';

      this.editorUI = new ns.SubtitleEditorUI({
        getCurrentAudioTime: () => this.player.getEffectiveTime(),
        getActiveBookSegIdx: () => this.player.activeSegIdx,
        getCurrentSubtitleOffset: () => this.player.subtitleOffset,
        onResetSubtitleOffset: () => {
          this.player.setSubtitleOffset(0);
          this._updateOffsetDisplay(0);
          this._saveCurrentTrackOffset(0);
        },
        onSeekAudio: (effSec, autoPlay) => {
          const rawSec = Math.max(0, effSec + this.player.subtitleOffset);
          this.player.seek(rawSec);
          if (autoPlay) this.player.play();
        },
        onRequestPause: () => this.player.pause(),
        onEditingSegmentChange: (segIdx, scrollPage) =>
          this.readerUI.setEditingTargetSegment(segIdx, scrollPage),
        onEditBookSegmentText: (segIdx, newText) =>
          this._handleEditBookSegmentText(segIdx, newText),
        onSplitBookSegment: (segIdx, leftText, rightText) =>
          this._handleSplitBookSegment(segIdx, leftText, rightText),
        onMergeBookSegment: (segIdx) => this._handleMergeBookSegment(segIdx),
        onPinBookSegmentToCue: (segIdx, cueIdx, cue) =>
          this._handlePinBookSegmentToCue(segIdx, cueIdx, cue),
        onSkipBookSegment: (segIdx) => this._handleSkipBookSegment(segIdx),
        onResetChapterManualLocks: () => this._handleResetChapterManualLocks(),
        onCueInlineUpdated: (track, cueIdx, cue, triggerRealign) =>
          this._handleCueInlineUpdated(track, cueIdx, cue, triggerRealign),
        onCuesStructuralChange: (track, focusCueIdx) =>
          this._handleCuesStructuralChange(track, focusCueIdx),
      });

      this.player = new ns.Player.AudioSyncController({
        onPlayStateChange: (playing) => {
          this.elBtnPlay.textContent = playing ? '⏸' : '▶';
          this.readerUI.setPlayState(playing);
        },
        onTimeSync: (state) => this._handleTimeSync(state),
        onEnded: () => this._handleTrackEnded(),
        onError: (err, track) => {
          console.error('音频解码错误:', err, track);
          alert(
            `无法解码音频 "${track?.title || ''}"（错误码 ${err?.code || '未知'}）。\n` +
            `常见原因：该 .m4b 带有 Apple FairPlay DRM 加密保护，或内部采用了浏览器不支持的 ALAC / AC-3 编码（标准 AAC 编码的 .m4b 可直接播放；若为 ALAC 可用 FFmpeg 转为 AAC 或 FLAC）。`
          );
        },
      });

      const savedRate = this.settingsUI.prefs.playbackRate || 1.0;
      this.elSelRate.value = String(savedRate);
      this.player.setPlaybackRate(savedRate);

      this._bindTopAndPlayerControls();
      this._bindDragAndDrop();
      this._bindKeyboardShortcuts();
      this.readerUI.renderWelcome();
    }

    _bindTopAndPlayerControls() {
      document.getElementById('btnToggleSidebar').addEventListener('click', () => {
        this.sidebarUI.toggleCollapse();
      });

      const inputEpub = document.getElementById('inputEpub');
      const inputFolder = document.getElementById('inputFolder');
      const inputAttachFiles = document.getElementById('inputAttachFiles');
      const inputAttach = document.getElementById('inputAttachFolder');

      document.getElementById('btnOpenEpub').addEventListener('click', () =>
        this._openFileDialogWithHandles('inputEpub')
      );
      document.getElementById('btnOpenFolder').addEventListener('click', () =>
        this._openDirectoryDialogWithHandles('inputFolder', false)
      );
      this.elBtnAttachAudioFiles.addEventListener('click', () =>
        this._openFileDialogWithHandles('inputAttachFiles', true)
      );
      this.elBtnAttachAudio.addEventListener('click', () =>
        this._openDirectoryDialogWithHandles('inputAttachFolder', true)
      );

      inputEpub.addEventListener('change', async () => {
        if (inputEpub.files && inputEpub.files.length) {
          await this.loadFiles(Array.from(inputEpub.files));
          inputEpub.value = '';
        }
      });

      inputFolder.addEventListener('change', async () => {
        if (inputFolder.files && inputFolder.files.length) {
          await this.loadFiles(Array.from(inputFolder.files));
          inputFolder.value = '';
        }
      });

      inputAttachFiles.addEventListener('change', async () => {
        if (inputAttachFiles.files && inputAttachFiles.files.length) {
          await this.attachExternalAudioFiles(Array.from(inputAttachFiles.files));
          inputAttachFiles.value = '';
        }
      });

      inputAttach.addEventListener('change', async () => {
        if (inputAttach.files && inputAttach.files.length) {
          await this.attachExternalAudioFiles(Array.from(inputAttach.files));
          inputAttach.value = '';
        }
      });

      // 手动为当前 EPUB 章节绑定/切换音轨
      this.elTrackBindSelect.addEventListener('change', () => {
        if (!this.book) return;
        const ch = this.book.chapters[this.currentChapterIndex];
        if (!ch) return;
        const trackId = this.elTrackBindSelect.value || null;
        this._bindTrackToChapter(ch, trackId, true);
      });

      document.getElementById('btnQuickSearch').addEventListener('click', () => {
        this.sidebarUI.openTab('search');
      });

      document.getElementById('btnBookmarkCurrent').addEventListener('click', () => {
        this._bookmarkActiveOrTopSegment();
      });

      // 底部播放控制
      this.elBtnPlay.addEventListener('click', () => this.player.togglePlay());
      document.getElementById('btnPrevSentence').addEventListener('click', () => {
        this.player.stepSentence(-1);
      });
      document.getElementById('btnNextSentence').addEventListener('click', () => {
        this.player.stepSentence(1);
      });
      document.getElementById('btnPrevChapter').addEventListener('click', () => {
        if (this.book && this.currentChapterIndex > 0) {
          this.openChapter(this.currentChapterIndex - 1, { autoPlay: !this.player.audio.paused });
        }
      });
      document.getElementById('btnNextChapter').addEventListener('click', () => {
        if (this.book && this.currentChapterIndex < this.book.chapters.length - 1) {
          this.openChapter(this.currentChapterIndex + 1, { autoPlay: !this.player.audio.paused });
        }
      });

      this.elBtnLoop.addEventListener('click', () => {
        const looped = this.player.toggleSentenceLoop();
        this.elBtnLoop.classList.toggle('active', Boolean(looped));
      });

      this.elSlider.addEventListener('input', () => {
        this._isDraggingSlider = true;
        const dur = this.player.audio.duration || 0;
        const previewSec = (Number(this.elSlider.value) / 1000) * dur;
        this.elTimeCur.textContent = ns.Player.formatClock(previewSec);
      });

      this.elSlider.addEventListener('change', () => {
        const dur = this.player.audio.duration || 0;
        const targetSec = (Number(this.elSlider.value) / 1000) * dur;
        this._isDraggingSlider = false;

        // 若是单文件大 .m4b 跨多章共享同一音轨，拖动总进度条到其他章节时间区间时自动翻到对应章节
        if (this.book && this.player.currentTrack) {
          const curCh = this.book.chapters[this.currentChapterIndex];
          const curTid = this.player.currentTrack.id;
          const outOfCurrent =
            curCh &&
            Number.isFinite(curCh.clipStart) &&
            Number.isFinite(curCh.clipEnd) &&
            (targetSec < curCh.clipStart - 2 || targetSec > curCh.clipEnd + 2);

          if (outOfCurrent) {
            const matchedCh = this.book.chapters.find(
              (c) =>
                c.audioTrackId === curTid &&
                Number.isFinite(c.clipStart) &&
                Number.isFinite(c.clipEnd) &&
                targetSec >= c.clipStart - 1 &&
                targetSec <= c.clipEnd + 1
            );
            if (matchedCh && matchedCh.index !== this.currentChapterIndex) {
              const wasPlaying = !this.player.audio.paused;
              this.openChapter(matchedCh.index, {
                autoPlay: wasPlaying,
                restoreTime: targetSec,
              });
              return;
            }
          }
        }

        this.player.seek(targetSec);
      });

      this.elSelRate.addEventListener('change', () => {
        const r = Number(this.elSelRate.value) || 1.0;
        this.player.setPlaybackRate(r);
        ns.Storage.savePrefs({ playbackRate: r });
      });

      document.getElementById('btnOffsetMinus').addEventListener('click', () => {
        const val = this.player.adjustSubtitleOffset(-0.1);
        this._updateOffsetDisplay(val);
        this._saveCurrentTrackOffset(val);
      });

      document.getElementById('btnOffsetPlus').addEventListener('click', () => {
        const val = this.player.adjustSubtitleOffset(0.1);
        this._updateOffsetDisplay(val);
        this._saveCurrentTrackOffset(val);
      });
    }

    _bindDragAndDrop() {
      const overlay = document.getElementById('dropOverlay');
      let dragDepth = 0;

      window.addEventListener('dragenter', (e) => {
        e.preventDefault();
        dragDepth++;
        overlay.classList.add('active');
      });

      window.addEventListener('dragover', (e) => {
        e.preventDefault();
      });

      window.addEventListener('dragleave', (e) => {
        e.preventDefault();
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) {
          overlay.classList.remove('active');
        }
      });

      window.addEventListener('drop', async (e) => {
        e.preventDefault();
        dragDepth = 0;
        overlay.classList.remove('active');
        const files = await extractFilesFromDataTransfer(e.dataTransfer);
        if (files.length) {
          await this.loadFiles(files);
        }
      });
    }

    _bindKeyboardShortcuts() {
      window.addEventListener('keydown', (e) => {
        const tag = (e.target?.tagName || '').toUpperCase();
        const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          if (this.book && this.player.hasTrack()) {
            e.preventDefault();
            this.editorUI.saveToDisk();
          }
          return;
        }

        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
          if (this.book) {
            e.preventDefault();
            this.sidebarUI.openTab('search');
          }
          return;
        }

        if (isInput || !this.book) return;

        if (e.key === 'e' || e.key === 'E') {
          if (this.player.hasTrack()) {
            e.preventDefault();
            this.editorUI.toggleOpen();
          }
          return;
        }

        if (e.code === 'Space') {
          if (this.player.hasTrack()) {
            e.preventDefault();
            this.player.togglePlay();
          }
        } else if (e.key === 'r' || e.key === 'R') {
          if (this.player.hasTrack()) {
            e.preventDefault();
            const looped = this.player.toggleSentenceLoop();
            this.elBtnLoop.classList.toggle('active', Boolean(looped));
          }
        } else if (e.key === 'ArrowUp') {
          if (this.player.hasTrack() && this.player.timedSegments.length) {
            e.preventDefault();
            this.player.stepSentence(-1);
          }
        } else if (e.key === 'ArrowDown') {
          if (this.player.hasTrack() && this.player.timedSegments.length) {
            e.preventDefault();
            this.player.stepSentence(1);
          }
        } else if (e.key === 'ArrowLeft') {
          if (this.player.hasTrack()) {
            e.preventDefault();
            this.player.seekRelative(-5);
          }
        } else if (e.key === 'ArrowRight') {
          if (this.player.hasTrack()) {
            e.preventDefault();
            this.player.seekRelative(5);
          }
        } else if (e.key === '[') {
          if (this.currentChapterIndex > 0) {
            this.openChapter(this.currentChapterIndex - 1, { autoPlay: false });
          }
        } else if (e.key === ']') {
          if (this.currentChapterIndex < this.book.chapters.length - 1) {
            this.openChapter(this.currentChapterIndex + 1, { autoPlay: false });
          }
        } else if (e.key === 'b' || e.key === 'B') {
          e.preventDefault();
          this._bookmarkActiveOrTopSegment();
        }
      });
    }

    _disposeCurrentBook() {
      this.player.loadTrack(null);
      if (this.book) {
        if (typeof this.book.dispose === 'function') {
          this.book.dispose();
        }
        const revoked = new Set();
        for (const tr of this.book.audioTracks || []) {
          const url = tr.sharedMedia?.objectUrl || tr.objectUrl;
          if (url && tr.file && !revoked.has(url)) {
            URL.revokeObjectURL(url);
            revoked.add(url);
          }
          if (tr.sharedMedia) tr.sharedMedia.objectUrl = null;
          tr.objectUrl = null;
          if (tr.m4bMeta?.coverUrl && !revoked.has(tr.m4bMeta.coverUrl)) {
            URL.revokeObjectURL(tr.m4bMeta.coverUrl);
            revoked.add(tr.m4bMeta.coverUrl);
          }
        }
      }
      this.book = null;
    }

    async loadFiles(files) {
      try {
        const epubFile = files.find((f) => getExt(f.name) === 'epub');
        const audioTracks = await buildAudioTracksFromFiles(files);

        if (!epubFile && !audioTracks.length) {
          // 检查是否为纯文本/字幕章节文件夹（无音频也无 EPUB）
          const textFiles = files
            .filter((f) => SUB_EXTS.has(getExt(f.name)))
            .sort((a, b) => collator.compare(getRelPath(a), getRelPath(b)));
          if (!textFiles.length) {
            alert('未在所选内容中找到 .epub 电子书、音频文件或字幕文本。');
            return;
          }
          await this._loadPureTextFilesBook(textFiles);
          return;
        }

        this._disposeCurrentBook();

        if (epubFile) {
          this.elTopTitle.textContent = '正在解析 EPUB 电子书...';
          const parsedEpub = await ns.EpubParser.parseEpubFile(epubFile);
          const bookId = ns.Storage.makeBookId(parsedEpub.title, parsedEpub.chapters.length);

          // 先恢复用户曾对本书做过的书页文本修订、高亮块拆合及人工锁定锚点，再执行自动对齐
          this._restoreBookRevisions(bookId, parsedEpub.chapters);

          const allTracks = [...(parsedEpub.smilTracks || []), ...audioTracks];

          if (audioTracks.length > 0) {
            ns.Aligner.autoBindTracksToEpubChapters(parsedEpub.chapters, audioTracks);
          }

          this.book = {
            id: bookId,
            title: parsedEpub.title,
            author: parsedEpub.author,
            coverUrl: parsedEpub.coverUrl,
            mode: allTracks.length > 0 ? 'hybrid' : 'epub',
            chapters: parsedEpub.chapters,
            audioTracks: allTracks,
            dispose: parsedEpub.dispose,
          };
        } else {
          // 有声书模式（支持 M4B 单文件多章节元数据/封面提取，以及常规音频 + SRT/LRC/TXT 目录）
          const firstMeta = audioTracks.find((t) => t.m4bMeta)?.m4bMeta || null;
          const firstRel = getRelPath(audioTracks[0].file);
          const rootFolderName =
            (firstMeta && firstMeta.title) ||
            (firstRel.includes('/')
              ? firstRel.split('/')[0]
              : getStem(audioTracks[0].file.name));

          const chapters = audioTracks.map((tr, idx) => {
            let segments =
              tr.cues && tr.cues.length
                ? ns.SubtitleParser.cuesToSegments(tr.cues)
                : tr.txtSegments || [];
            // 若单文件 M4B 有章节但无外部字幕，生成一个可点击从本章开头播放的章节提示句段
            if (!segments.length && Number.isFinite(tr.clipStart)) {
              segments = [
                {
                  idx: 0,
                  id: 'seg-0',
                  text: `▶ 点击从本章开头播放（${ns.Player.formatClock(tr.clipStart)} - ${ns.Player.formatClock(tr.clipEnd)}）`,
                  subText: '',
                  start: tr.clipStart,
                  end: tr.clipEnd,
                },
              ];
            }
            const paragraphs = ns.SubtitleParser.groupSegmentsIntoParagraphs(segments);
            return {
              id: 'ab-ch-' + idx,
              index: idx,
              title: tr.title,
              group: tr.group || '',
              type: tr.cues && tr.cues.length ? 'cues' : 'plain-text',
              html: null,
              paragraphs,
              segments,
              audioTrackId: tr.id,
              alignedCount: tr.cues ? tr.cues.length : 0,
            };
          });

          const bookId = ns.Storage.makeBookId(rootFolderName, chapters.length);
          this.book = {
            id: bookId,
            title: rootFolderName,
            author: (firstMeta && firstMeta.author) || '',
            coverUrl: (firstMeta && firstMeta.coverUrl) || null,
            mode: 'audiobook',
            chapters,
            audioTracks,
            dispose: null,
          };
        }

        this._afterBookLoaded();
      } catch (err) {
        console.error(err);
        alert('加载失败: ' + (err.message || err));
      }
    }

    async _loadPureTextFilesBook(textFiles) {
      this._disposeCurrentBook();
      const firstRel = getRelPath(textFiles[0]);
      const rootName = firstRel.includes('/') ? firstRel.split('/')[0] : getStem(textFiles[0].name);
      const chapters = [];

      for (let i = 0; i < textFiles.length; i++) {
        const tf = textFiles[i];
        const ext = getExt(tf.name);
        const raw = await tf.text();
        let segments = [];
        if (ext === 'srt' || ext === 'vtt') {
          segments = ns.SubtitleParser.cuesToSegments(ns.SubtitleParser.parseSrt(raw));
        } else if (ext === 'lrc') {
          segments = ns.SubtitleParser.cuesToSegments(ns.SubtitleParser.parseLrc(raw));
        } else {
          segments = ns.SubtitleParser.parseTxtToSegments(raw);
        }
        chapters.push({
          id: 'txt-ch-' + i,
          index: i,
          title: getStem(tf.name),
          group: '',
          type: 'plain-text',
          html: null,
          paragraphs: ns.SubtitleParser.groupSegmentsIntoParagraphs(segments),
          segments,
          audioTrackId: null,
          alignedCount: 0,
        });
      }

      const bookId = ns.Storage.makeBookId(rootName, chapters.length);
      this.book = {
        id: bookId,
        title: rootName,
        author: '',
        coverUrl: null,
        mode: 'epub',
        chapters,
        audioTracks: [],
        dispose: null,
      };
      this._afterBookLoaded();
    }

    /**
     * 在已打开 EPUB 的状态下，追加导入外部配套有声书文件夹并自动对齐原文
     */
    async attachExternalAudioFiles(files) {
      if (!this.book) {
        await this.loadFiles(files);
        return;
      }
      const newTracks = await buildAudioTracksFromFiles(files);
      if (!newTracks.length) {
        alert('所选目录中未找到支持的音频文件。');
        return;
      }

      const baseIdx = this.book.audioTracks.length;
      newTracks.forEach((tr, i) => {
        tr.id = 'ext-track-' + (baseIdx + i);
      });

      this.book.audioTracks.push(...newTracks);
      this.book.mode = 'hybrid';

      ns.Aligner.autoBindTracksToEpubChapters(this.book.chapters, newTracks);

      const saved = ns.Storage.loadProgress(this.book.id) || {};
      this.sidebarUI.setBook(this.book, saved.completedChapters || []);
      this._refreshTrackBindDropdown();

      // 刷新当前打开章节的音频与对齐状态
      this.openChapter(this.currentChapterIndex, { autoPlay: false });
    }

    _afterBookLoaded() {
      const saved = ns.Storage.loadProgress(this.book.id) || {};

      // 恢复用户曾经手动调整过的章节-音轨绑定
      if (saved.trackBindings && this.book.audioTracks.length) {
        for (const [chIdxStr, trackId] of Object.entries(saved.trackBindings)) {
          const ch = this.book.chapters[Number(chIdxStr)];
          const tr = this.book.audioTracks.find((t) => t.id === trackId);
          if (ch && tr) {
            ch.audioTrackId = tr.id;
            if (ch.type === 'epub-html' && tr.cues && tr.cues.length) {
              ns.Aligner.alignChapterWithCues(ch, tr.cues);
            }
          }
        }
      }

      const showAttach = this.book.mode === 'epub' || this.book.mode === 'hybrid';
      this.elBtnAttachAudioFiles.style.display = showAttach ? 'inline-flex' : 'none';
      this.elBtnAttachAudio.style.display = showAttach ? 'inline-flex' : 'none';

      this.sidebarUI.setBook(this.book, saved.completedChapters || []);
      const bmks = ns.Storage.loadBookmarks(this.book.id);
      this.sidebarUI.renderBookmarks(bmks);

      const startChapter = Math.min(
        Math.max(0, saved.chapterIndex || 0),
        Math.max(0, this.book.chapters.length - 1)
      );

      this.openChapter(startChapter, {
        autoPlay: false,
        restoreTime: saved.audioTime || 0,
        restoreScroll: saved.scrollRatio || 0,
      });
    }

    _refreshTrackBindDropdown() {
      if (!this.book || (this.book.mode !== 'epub' && this.book.mode !== 'hybrid') || !this.book.audioTracks.length) {
        this.elTrackBindSelect.style.display = 'none';
        return;
      }
      this.elTrackBindSelect.style.display = 'inline-block';
      this.elTrackBindSelect.innerHTML = '';

      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '🔇 本章不关联音频';
      this.elTrackBindSelect.appendChild(noneOpt);

      for (const tr of this.book.audioTracks) {
        const opt = document.createElement('option');
        opt.value = tr.id;
        const subTag = tr.cues && tr.cues.length ? ` (${tr.cues.length}句字幕)` : '';
        opt.textContent = `♪ ${tr.title}${subTag}`;
        this.elTrackBindSelect.appendChild(opt);
      }

      const curCh = this.book.chapters[this.currentChapterIndex];
      this.elTrackBindSelect.value = curCh?.audioTrackId || '';
    }

    _bindTrackToChapter(chapter, trackId, persist = true) {
      chapter.audioTrackId = trackId || null;
      const track = trackId
        ? this.book.audioTracks.find((t) => t.id === trackId) || null
        : null;

      if (chapter.type === 'epub-html') {
        ns.Aligner.alignChapterWithCues(
          chapter,
          track ? track.cues : [],
          track ? track.id : 'manual'
        );
        this.readerUI.refreshTimedClasses();
      }

      if (persist && this.book) {
        const saved = ns.Storage.loadProgress(this.book.id) || {};
        const bindings = Object.assign({}, saved.trackBindings || {});
        bindings[chapter.index] = trackId || '';
        ns.Storage.saveProgress(this.book.id, { trackBindings: bindings });
      }

      this.sidebarUI.renderToc();
      this._loadChapterAudio(chapter, false, 0);
    }

    openChapter(chapterIndex, opts = {}) {
      if (!this.book || !this.book.chapters[chapterIndex]) return;
      this.currentChapterIndex = chapterIndex;
      const ch = this.book.chapters[chapterIndex];

      this.elTopTitle.textContent = ch.title;
      this.sidebarUI.setActiveChapter(chapterIndex);
      this._refreshTrackBindDropdown();

      const bmks = ns.Storage.loadBookmarks(this.book.id);
      const bmkSet = new Set(
        bmks.filter((b) => b.chapterIndex === chapterIndex).map((b) => b.segIdx)
      );

      this.readerUI.renderChapter(ch, bmkSet, {
        totalChapters: this.book.chapters.length,
      });

      this._loadChapterAudio(ch, Boolean(opts.autoPlay), opts.restoreTime || 0);

      if (opts.restoreScroll && !opts.restoreTime) {
        this.readerUI.restoreScrollRatio(opts.restoreScroll);
      }

      this._scheduleSaveProgress({
        chapterIndex,
        audioTime: opts.restoreTime || 0,
      });
    }

    _loadChapterAudio(chapter, autoPlay, startTime) {
      const track = chapter.audioTrackId
        ? this.book.audioTracks.find((t) => t.id === chapter.audioTrackId) || null
        : null;

      this.elMainStage.classList.toggle('no-audio', !track);
      this.elBtnLoop.classList.remove('active');

      const saved = ns.Storage.loadProgress(this.book.id) || {};
      const offset =
        track && saved.subtitleOffsets ? Number(saved.subtitleOffsets[track.id] || 0) : 0;
      this._updateOffsetDisplay(offset);

      this.player.setChapterSegments(chapter.segments);
      this.player.loadTrack(track, offset, autoPlay, startTime, {
        clipStart: chapter.clipStart,
        clipEnd: chapter.clipEnd,
      });
      this.editorUI.setContext(chapter, track, startTime || chapter.clipStart || 0);
      this._refreshNowPlayingLabel(chapter, track);
    }

    jumpToLocation(chapterIndex, segIdx, time) {
      const needSwitch = chapterIndex !== this.currentChapterIndex;
      if (needSwitch) {
        this.openChapter(chapterIndex, { autoPlay: false });
      }
      setTimeout(
        () => {
          this.readerUI.scrollToSegment(segIdx, true);
          if (time !== null && time !== undefined && this.player.hasTrack()) {
            const ch = this.book.chapters[this.currentChapterIndex];
            const seg = ch?.segments[segIdx];
            if (seg) {
              if (seg.start !== null) {
                this.player.seekToSegment(seg, true);
              } else if (seg.seekStart !== null && seg.seekStart !== undefined) {
                const anchor =
                  seg.companionOf !== null && ch.segments[seg.companionOf]
                    ? ch.segments[seg.companionOf]
                    : { idx: seg.idx, start: seg.seekStart, end: seg.seekStart + 4 };
                this.player.seekToSegment(anchor, true);
              }
            }
          }
        },
        needSwitch ? 80 : 10
      );
    }

    _handleTimeSync(state) {
      if (!this._isDraggingSlider) {
        this.elTimeCur.textContent = ns.Player.formatClock(state.currentTime);
        this.elTimeTot.textContent = ns.Player.formatClock(state.duration);
        const permille =
          state.duration > 0 ? Math.round((state.currentTime / state.duration) * 1000) : 0;
        this.elSlider.value = String(Math.min(1000, Math.max(0, permille)));
      }

      this.readerUI.updateActiveSegment(
        state.activeSegIdx,
        state.loopSegIdx,
        true,
        Boolean(state.forceHighlightRefresh)
      );
      this.editorUI.onAudioTimeUpdate(state.effectiveTime, state.activeSegIdx);

      if (!this.player.audio.paused) {
        this._scheduleSaveProgress({
          chapterIndex: this.currentChapterIndex,
          audioTime: state.currentTime,
        });
      }
    }

    _handleTrackEnded() {
      if (!this.book) return;
      const saved = ns.Storage.loadProgress(this.book.id) || {};
      const completed = new Set(saved.completedChapters || []);
      completed.add(this.currentChapterIndex);
      ns.Storage.saveProgress(this.book.id, {
        completedChapters: Array.from(completed),
      });
      this.sidebarUI.markCompleted(this.currentChapterIndex);

      // 自动连续播放下一个带音频的章节（自动跨过夹在中间的纯插图页/空白分隔页）
      for (
        let nextIdx = this.currentChapterIndex + 1;
        nextIdx < Math.min(this.book.chapters.length, this.currentChapterIndex + 4);
        nextIdx++
      ) {
        const candidate = this.book.chapters[nextIdx];
        if (candidate && candidate.audioTrackId) {
          this.openChapter(candidate.index, { autoPlay: true });
          break;
        }
      }
    }

    _bookmarkActiveOrTopSegment() {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      if (!ch || !ch.segments.length) return;

      let targetSeg =
        this.player.activeSegIdx >= 0 ? ch.segments[this.player.activeSegIdx] : null;
      if (!targetSeg) {
        // 未播放音频时，取当前视口顶部可见的第一句保存为阅读书签
        const scrollTop = this.readerUI.elScroll.getBoundingClientRect().top;
        const els = Array.from(
          this.readerUI.elPage.querySelectorAll('.ab-seg[data-seg-idx]')
        );
        const visibleEl = els.find((el) => el.getBoundingClientRect().bottom > scrollTop + 40);
        const idx = visibleEl ? Number(visibleEl.getAttribute('data-seg-idx')) : 0;
        targetSeg = ch.segments[idx] || ch.segments[0];
      }

      if (targetSeg) {
        this._toggleBookmarkForSegment(targetSeg);
      }
    }

    _toggleBookmarkForSegment(seg) {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      const res = ns.Storage.toggleBookmark(this.book.id, {
        chapterIndex: ch.index,
        chapterTitle: ch.title,
        segIdx: seg.idx,
        time: seg.start,
        text: seg.text.slice(0, 140),
      });
      this.sidebarUI.renderBookmarks(res.list);
      this.readerUI.updateBookmarksForCurrentChapter(res.list, ch.index);
      if (res.saved) {
        this.readerUI.scrollToSegment(seg.idx, true);
      }
    }

    _deleteBookmark(bmkId) {
      if (!this.book) return;
      const list = ns.Storage.removeBookmarkById(this.book.id, bmkId);
      this.sidebarUI.renderBookmarks(list);
      this.readerUI.updateBookmarksForCurrentChapter(list, this.currentChapterIndex);
    }

    _updateOffsetDisplay(val) {
      const sign = val > 0 ? '+' : '';
      this.elLblOffset.textContent = `${sign}${val.toFixed(1)}s`;
    }

    _saveCurrentTrackOffset(val) {
      if (!this.book || !this.player.currentTrack) return;
      const saved = ns.Storage.loadProgress(this.book.id) || {};
      const offsets = Object.assign({}, saved.subtitleOffsets || {});
      offsets[this.player.currentTrack.id] = val;
      ns.Storage.saveProgress(this.book.id, { subtitleOffsets: offsets });
    }

    async _openDirectoryDialogWithHandles(fallbackInputId, isAttach = false) {
      if (typeof window.showDirectoryPicker === 'function') {
        try {
          const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
          const files = await collectFilesFromDirHandle(dirHandle, dirHandle.name);
          if (files.length) {
            if (isAttach) await this.attachExternalAudioFiles(files);
            else await this.loadFiles(files);
          }
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          // 在 file:// 等受限上下文自动无感回退至 <input webkitdirectory>
        }
      }
      document.getElementById(fallbackInputId)?.click();
    }

    async _openFileDialogWithHandles(fallbackInputId, isAttach = false) {
      if (typeof window.showOpenFilePicker === 'function') {
        try {
          const handles = await window.showOpenFilePicker({
            multiple: true,
            types: [
              {
                description: '电子书、有声书与字幕文件',
                accept: {
                  'application/epub+zip': ['.epub'],
                  'audio/*': ['.m4b', '.m4a', '.mp3', '.flac', '.wav', '.ogg', '.opus', '.aac'],
                  'text/plain': ['.srt', '.vtt', '.lrc', '.txt'],
                },
              },
            ],
          });
          const files = [];
          for (const h of handles) {
            const f = await h.getFile();
            f._relPath = f.name;
            f._fileHandle = h;
            files.push(f);
          }
          if (files.length) {
            if (isAttach) await this.attachExternalAudioFiles(files);
            else await this.loadFiles(files);
          }
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }
      document.getElementById(fallbackInputId)?.click();
    }

    _refreshNowPlayingLabel(chapter, track) {
      if (!track) {
        this.elNowPlaying.textContent = '';
        return;
      }
      let alignInfo = '';
      if (chapter.type === 'epub-html') {
        if (chapter.alignedCount > 0) {
          const compPart =
            chapter.companionCount > 0 ? ` + ${chapter.companionCount} 译文联动` : '';
          alignInfo = ` · 已对齐 ${chapter.alignedCount} 句${compPart}`;
        } else {
          alignInfo = ' · 纯伴读（无对齐字幕）';
        }
      }
      this.elNowPlaying.textContent = `${track.title}${alignInfo}`;
    }

    _restoreBookRevisions(bookId, chapters) {
      const revs = ns.Storage.loadBookRevisions(bookId);
      if (!revs || !revs.chapters) return;
      for (const ch of chapters) {
        const cr = revs.chapters[ch.index];
        if (!cr || !Array.isArray(cr.segments)) continue;
        if (cr.structureRevised && cr.html) {
          ch.html = cr.html;
          ch._structureRevised = true;
          ch.segments = cr.segments.map((s, idx) => ({
            idx,
            id: s.id || 'seg-' + idx,
            text: s.text,
            subText: s.subText || '',
            start: s.manualLock ? s.start : null,
            end: s.manualLock ? s.end : null,
            seekStart: s.manualLock ? s.start : null,
            manualLock: Boolean(s.manualLock),
            manualSkip: Boolean(s.manualSkip),
            pinnedCueIdx: Number.isInteger(s.pinnedCueIdx) ? s.pinnedCueIdx : null,
            _textRevised: Boolean(s.textRevised),
          }));
        } else if (cr.segments.length === ch.segments.length) {
          for (let i = 0; i < ch.segments.length; i++) {
            const rs = cr.segments[i];
            const target = ch.segments[i];
            if (rs.textRevised && rs.text) {
              target.text = rs.text;
              target._textRevised = true;
            }
            if (rs.manualLock && rs.start !== null && rs.end !== null) {
              target.manualLock = true;
              target.start = rs.start;
              target.end = rs.end;
              target.seekStart = rs.start;
              target.pinnedCueIdx = Number.isInteger(rs.pinnedCueIdx) ? rs.pinnedCueIdx : null;
            }
            if (rs.manualSkip) {
              target.manualSkip = true;
              target.start = null;
              target.end = null;
              target.seekStart = null;
            }
          }
          // 若有文本修订但未改结构，同步更新 ch.html 内对应 data-seg-idx 的文字
          if (cr.segments.some((s) => s.textRevised) && ch.html) {
            const tmp = document.createElement('div');
            tmp.innerHTML = ch.html;
            for (const s of ch.segments) {
              if (s._textRevised) {
                const el = tmp.querySelector(`.ab-seg[data-seg-idx="${s.idx}"]`);
                if (el) el.textContent = s.text;
              }
            }
            ch.html = tmp.innerHTML;
          }
        }
      }
    }

    _handleEditBookSegmentText(segIdx, newText) {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      const seg = ch?.segments[segIdx];
      if (!ch || !seg) return;
      seg.text = newText;
      seg._textRevised = true;
      this.readerUI.updateInlineSegmentDom(segIdx, seg);
      ns.Storage.saveChapterRevision(this.book.id, ch);
    }

    _handleSplitBookSegment(segIdx, leftText, rightText) {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      const seg = ch?.segments[segIdx];
      if (!ch || !seg || ch.type !== 'epub-html') return;

      let t1 = null;
      let t2 = null;
      if (seg.start !== null && seg.end !== null) {
        const now = this.player.getEffectiveTime();
        let splitSec;
        if (now > seg.start + 0.15 && now < seg.end - 0.15) {
          splitSec = Math.round(now * 1000) / 1000;
        } else {
          const ratio = leftText.length / Math.max(1, leftText.length + rightText.length);
          splitSec =
            Math.round(
              (seg.start + (seg.end - seg.start) * Math.min(0.88, Math.max(0.12, ratio))) * 1000
            ) / 1000;
        }
        t1 = { start: seg.start, end: splitSec, manualLock: true };
        t2 = { start: splitSec, end: Math.max(splitSec + 0.25, seg.end), manualLock: true };
      }

      if (this.readerUI.splitEpubSegmentDom(segIdx, leftText, rightText, t1, t2)) {
        ch.alignedCount = ch.segments.filter((s) => s.start !== null).length;
        this.player.setChapterSegments(ch.segments);
        this.player.refreshSyncNow();
        const track = this.book.audioTracks.find((t) => t.id === ch.audioTrackId) || null;
        this._refreshNowPlayingLabel(ch, track);
        ns.Storage.saveChapterRevision(this.book.id, ch);
      }
    }

    _handleMergeBookSegment(segIdx) {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      if (!ch || ch.type !== 'epub-html') return;

      if (this.readerUI.mergeEpubSegmentWithNextDom(segIdx)) {
        ch.alignedCount = ch.segments.filter((s) => s.start !== null).length;
        this.player.setChapterSegments(ch.segments);
        this.player.refreshSyncNow();
        const track = this.book.audioTracks.find((t) => t.id === ch.audioTrackId) || null;
        this._refreshNowPlayingLabel(ch, track);
        ns.Storage.saveChapterRevision(this.book.id, ch);
      }
    }

    _handlePinBookSegmentToCue(segIdx, cueIdx, cue) {
      if (!this.book || !cue) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      const seg = ch?.segments[segIdx];
      if (!ch || !seg) return;

      seg.start = cue.start;
      seg.end = cue.end;
      seg.seekStart = cue.start;
      seg.companionOf = null;
      seg.manualLock = true;
      seg.manualSkip = false;
      seg.pinnedCueIdx = cueIdx;

      const track = this.book.audioTracks.find((t) => t.id === ch.audioTrackId) || null;
      if (ch.type === 'epub-html' && track && track.cues && track.cues.length) {
        // 以最新加入的人工锁定硬锚点重新校准本章前后相邻句的对齐！
        ns.Aligner.alignChapterWithCues(ch, track.cues, track.id);
      } else {
        ch.alignedCount = ch.segments.filter((s) => s.start !== null).length;
      }

      this.readerUI.refreshTimedClasses();
      this.player.setChapterSegments(ch.segments);
      this.player.refreshSyncNow();
      this._refreshNowPlayingLabel(ch, track);
      this.sidebarUI.renderToc();
      ns.Storage.saveChapterRevision(this.book.id, ch);
    }

    _handleSkipBookSegment(segIdx) {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      const seg = ch?.segments[segIdx];
      if (!ch || !seg) return;

      seg.manualSkip = !seg.manualSkip;
      if (seg.manualSkip) {
        seg.manualLock = false;
        seg.pinnedCueIdx = null;
        seg.start = null;
        seg.end = null;
        seg.seekStart = null;
        seg.companionOf = null;
      }

      const track = this.book.audioTracks.find((t) => t.id === ch.audioTrackId) || null;
      if (ch.type === 'epub-html' && track && track.cues && track.cues.length) {
        ns.Aligner.alignChapterWithCues(ch, track.cues, track.id);
      }

      this.readerUI.refreshTimedClasses();
      this.player.setChapterSegments(ch.segments);
      this.player.refreshSyncNow();
      this._refreshNowPlayingLabel(ch, track);
      ns.Storage.saveChapterRevision(this.book.id, ch);
    }

    _handleResetChapterManualLocks() {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      if (!ch) return;
      for (const s of ch.segments) {
        s.manualLock = false;
        s.manualSkip = false;
        s.pinnedCueIdx = null;
      }
      const track = this.book.audioTracks.find((t) => t.id === ch.audioTrackId) || null;
      if (ch.type === 'epub-html') {
        ns.Aligner.clearExternalAlignment(ch, false);
        if (track && track.cues && track.cues.length) {
          ns.Aligner.alignChapterWithCues(ch, track.cues, track.id);
        }
      }
      this.readerUI.refreshTimedClasses();
      this.player.setChapterSegments(ch.segments);
      this.player.refreshSyncNow();
      this._refreshNowPlayingLabel(ch, track);
      ns.Storage.saveChapterRevision(this.book.id, ch);
    }

    _handleCueInlineUpdated(track, cueIdx, cue, triggerRealign) {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      if (!ch || ch.audioTrackId !== track.id) return;

      if (ch.type !== 'epub-html') {
        // 字幕/有声书模式：原地同步对应 segment 的文本与时间，并立即刷新当前秒高亮！
        const seg = ch.segments[cueIdx];
        if (seg) {
          seg.text = cue.text;
          seg.subText = cue.subText || '';
          seg.start = cue.start;
          seg.end = cue.end;
          this.readerUI.updateInlineSegmentDom(cueIdx, seg);
          this.player.timedSegments = ch.segments.filter(
            (s) => s.start !== null && s.end !== null
          );
          this.player.refreshSyncNow();
        }
      } else {
        // EPUB 模式：若修改了某条已被人工锁定绑定的字幕时间，同步刷新锁定句的起止秒数！
        let anyPinSynced = false;
        for (const s of ch.segments) {
          if (s.manualLock && s.pinnedCueIdx === cueIdx) {
            s.start = cue.start;
            s.end = cue.end;
            s.seekStart = cue.start;
            anyPinSynced = true;
          }
        }
        if (triggerRealign) {
          ns.Aligner.alignChapterWithCues(ch, track.cues, track.id);
          this._refreshNowPlayingLabel(ch, track);
          this.sidebarUI.renderToc();
        }
        if (anyPinSynced || triggerRealign) {
          if (anyPinSynced) {
            ns.Storage.saveChapterRevision(this.book.id, ch);
          }
          this.readerUI.refreshTimedClasses();
          this.player.timedSegments = ch.segments.filter(
            (s) => s.start !== null && s.end !== null
          );
          this.player.refreshSyncNow();
        }
      }
    }

    _handleCuesStructuralChange(track, focusCueIdx) {
      if (!this.book || !track) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      if (!ch || ch.audioTrackId !== track.id) return;

      const keepScrollTop = this.readerUI.elScroll.scrollTop;

      if (ch.type !== 'epub-html') {
        ch.segments = ns.SubtitleParser.cuesToSegments(track.cues);
        ch.paragraphs = ns.SubtitleParser.groupSegmentsIntoParagraphs(ch.segments);
        ch.type = track.cues.length ? 'cues' : 'plain-text';
        ch.alignedCount = track.cues.length;

        const bmks = ns.Storage.loadBookmarks(this.book.id);
        const bmkSet = new Set(
          bmks.filter((b) => b.chapterIndex === ch.index).map((b) => b.segIdx)
        );
        this.readerUI.renderChapter(ch, bmkSet, {
          totalChapters: this.book.chapters.length,
        });
        this.readerUI.elScroll.scrollTop = keepScrollTop;
      } else {
        // 字幕条数量或顺序变化后，按锁定时间戳重新刷新人工锁定句的 pinnedCueIdx，防止索引错位
        for (const s of ch.segments) {
          if (s.manualLock && s.start !== null) {
            const matchIdx = track.cues.findIndex((c) => Math.abs(c.start - s.start) < 0.05);
            s.pinnedCueIdx = matchIdx >= 0 ? matchIdx : null;
          }
        }
        ns.Aligner.alignChapterWithCues(ch, track.cues, track.id);
        this.readerUI.refreshTimedClasses();
        this._refreshNowPlayingLabel(ch, track);
        ns.Storage.saveChapterRevision(this.book.id, ch);
      }

      this.player.setChapterSegments(ch.segments);
      this.player.refreshSyncNow();
      this.sidebarUI.renderToc();
    }

    _scheduleSaveProgress(patch) {
      if (!this.book) return;
      this._pendingPatch = Object.assign(this._pendingPatch || {}, patch);
      if (this._saveTimer) return;
      this._saveTimer = setTimeout(() => {
        this._saveTimer = null;
        if (this.book && this._pendingPatch) {
          ns.Storage.saveProgress(this.book.id, this._pendingPatch);
          this._pendingPatch = null;
        }
      }, 900);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    ns.app = new AudiobookApp();
  });
})(window.ABPlayer);
