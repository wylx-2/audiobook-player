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
      this.elSliderWrap = document.getElementById('progressSliderWrap');
      this.elChapterBand = document.getElementById('progressChapterBand');
      this.elHoverTip = document.getElementById('progressHoverTip');
      this.elBtnProgressScope = document.getElementById('btnProgressScope');
      this.elTimeCur = document.getElementById('lblTimeCurrent');
      this.elTimeTot = document.getElementById('lblTimeTotal');
      this.elGlobalTime = document.getElementById('lblGlobalTime');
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
          if (this.editorUI?.chapter?.type !== 'epub-html' || (!altPressed && !this.editorUI.isOpen)) {
            this.player.seekToSegment(targetSeg, !altPressed);
          }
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
          this.player.loopSegment = null;
          this.elBtnLoop.classList.remove('active');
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
        onPinBookSegmentToCue: (...args) => this._handlePinBookSegmentToCue(...args),
        onChangeManualMark: (segIdx, skip) => this._changeManualMark(segIdx, skip),
        onUndoBookEdit: () => this._undoBookEdit(),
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
      this.progressScope =
        this.settingsUI.prefs.progressScope === 'full' ? 'full' : 'chapter';
      this.showRemainingTime = Boolean(this.settingsUI.prefs.showRemainingTime);

      this.voiceLibrary = new ns.VoiceLibrary(this);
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

      const toggleScope = () => {
        this.progressScope = this.progressScope === 'chapter' ? 'full' : 'chapter';
        ns.Storage.savePrefs({ progressScope: this.progressScope });
        this._renderProgressBar(
          this.player.audio.currentTime || 0,
          this.player.audio.duration || 0
        );
      };
      this.elBtnProgressScope.addEventListener('click', toggleScope);
      this.elGlobalTime.addEventListener('click', toggleScope);

      this.elTimeTot.addEventListener('click', () => {
        this.showRemainingTime = !this.showRemainingTime;
        ns.Storage.savePrefs({ showRemainingTime: this.showRemainingTime });
        this._renderProgressBar(
          this.player.audio.currentTime || 0,
          this.player.audio.duration || 0
        );
      });

      this.elSliderWrap.addEventListener('mousemove', (e) => {
        const rect = this.elSliderWrap.getBoundingClientRect();
        if (!rect.width) return;
        const ratio = (e.clientX - rect.left) / rect.width;
        this._updateProgressHoverTip(ratio);
      });

      this.elSliderWrap.addEventListener('mouseleave', () => {
        if (!this._isDraggingSlider) {
          this.elHoverTip.classList.remove('visible');
        }
      });

      // 鼠标悬停进度条时滚轮微调（默认 ±2 秒，按住 Shift 为 ±0.5 秒精调）
      this.elSliderWrap.addEventListener(
        'wheel',
        (e) => {
          if (!this.player.hasTrack()) return;
          e.preventDefault();
          const step = e.shiftKey ? 0.5 : 2.0;
          const dir = e.deltaY < 0 ? 1 : -1;
          const win = this._getProgressWindow();
          let nextSec = (this.player.audio.currentTime || 0) + dir * step;
          if (win.useChapterScope && win.winDur > 0) {
            nextSec = Math.max(win.winStart, Math.min(win.winEnd - 0.05, nextSec));
          }
          this.player.seek(nextSec);
        },
        { passive: false }
      );

      this.elSlider.addEventListener('input', () => {
        this._isDraggingSlider = true;
        const win = this._getProgressWindow();
        const ratio = Number(this.elSlider.value) / 10000;
        const relSec = ratio * win.winDur;
        const previewAudioSec = win.winStart + relSec;

        this.elSlider.style.setProperty('--progress-pct', `${(ratio * 100).toFixed(2)}%`);
        this.elTimeCur.textContent = ns.Player.formatClock(relSec);
        if (this.showRemainingTime && win.winDur > 0) {
          this.elTimeTot.textContent =
            '-' + ns.Player.formatClock(Math.max(0, win.winDur - relSec));
        }
        if (win.isSubChapter) {
          if (win.useChapterScope && win.dur > 0) {
            this.elGlobalTime.textContent = `全书 ${ns.Player.formatClock(previewAudioSec)} / ${ns.Player.formatClock(win.dur)}`;
          } else if (!win.useChapterScope) {
            const chapRel = Math.max(0, Math.min(win.chapDur, previewAudioSec - win.chapStart));
            this.elGlobalTime.textContent = `本章 ${ns.Player.formatClock(chapRel)} / ${ns.Player.formatClock(win.chapDur)}`;
          }
        }
        this._updateProgressHoverTip(ratio);
      });

      this.elSlider.addEventListener('change', () => {
        const win = this._getProgressWindow();
        const ratio = Number(this.elSlider.value) / 10000;
        const targetSec = win.winStart + ratio * win.winDur;
        this._isDraggingSlider = false;
        this.elHoverTip.classList.remove('visible');

        // 若处于「全书总进度」模式且跨章节拖动到其他章节的时间范围，自动翻到对应章节
        if (!win.useChapterScope && this.book && this.player.currentTrack) {
          const matchedCh = this._findChapterAtGlobalAudioTime(targetSec);
          if (matchedCh && matchedCh.index !== this.currentChapterIndex) {
            const wasPlaying = !this.player.audio.paused;
            this.openChapter(matchedCh.index, {
              autoPlay: wasPlaying,
              restoreTime: targetSec,
            });
            return;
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
        if (this.voiceLibrary.dialog.open || e.target.closest?.('#panelVoice audio')) return;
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

        if (isInput || !this.book || e.isComposing) return;
        if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'v') {
          e.preventDefault();
          this.voiceLibrary.open();
          return;
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey &&
            this.editorUI.isOpen && this.editorUI.history.length) {
          e.preventDefault();
          this.editorUI.undo();
          return;
        }

        if (e.key === 'e' || e.key === 'E') {
          if (this.player.hasTrack() || this.editorUI.chapter?.type === 'epub-html') {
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
      this.voiceLibrary.close();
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
              ns.Aligner.alignChapterWithCues(ch, tr.cues, tr.id);
            }
          }
        }
        if (ns.Aligner.refineSharedTrackChapterBounds) {
          ns.Aligner.refineSharedTrackChapterBounds(this.book.chapters);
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
        if (ns.Aligner.refineSharedTrackChapterBounds) {
          ns.Aligner.refineSharedTrackChapterBounds(this.book.chapters);
        }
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

      const bounds = this._resolveChapterBounds(chapter, track);
      this.player.setChapterSegments(chapter.segments);
      this.player.loadTrack(track, offset, autoPlay, startTime, {
        clipStart: bounds.clipStart,
        clipEnd: bounds.clipEnd,
      });
      this.editorUI.setContext(chapter, track, (startTime || bounds.clipStart || 0) - offset);
      this._refreshNowPlayingLabel(chapter, track);
      this._renderProgressBar(
        startTime || bounds.clipStart || 0,
        this.player.audio.duration || 0
      );
    }

    /**
     * 解析当前章节在音频文件中的实际时间边界：
     * 1) 多章节共享同一长音频（如无内嵌章节表的单文件 .m4b）-> 采用章节对齐边界 [chapter.clipStart, chapter.clipEnd]
     * 2) .m4b 内嵌多章节切片（sharedMedia）-> 采用容器章节标记 [track.clipStart, track.clipEnd]
     * 3) 单章手动绑定到一条明显更长的合集音频 -> 采用章节对齐子区间
     * 4) 一章一音频文件（如 01.mp3）-> 整条音轨本身就是本章 [0, dur]，不截断片头片尾
     */
    _resolveChapterBounds(chapter, track, audioDuration = 0) {
      if (!chapter || !track) {
        return { clipStart: null, clipEnd: null, isSubChapter: false };
      }
      const metaDur =
        Number(
          track.m4bMeta?.duration ||
            track.sharedMedia?.tracks?.[0]?.m4bMeta?.duration
        ) || 0;
      const dur =
        Number.isFinite(audioDuration) && audioDuration > 0
          ? audioDuration
          : Number.isFinite(this.player?.audio?.duration) && this.player.audio.duration > 0
            ? this.player.audio.duration
            : metaDur;

      const sharedCount = this.book
        ? this.book.chapters.filter((c) => c.audioTrackId === track.id).length
        : 1;

      let rawStart = null;
      let rawEnd = null;

      if (sharedCount > 1 && Number.isFinite(chapter.clipStart) && Number.isFinite(chapter.clipEnd)) {
        rawStart = chapter.clipStart;
        rawEnd = chapter.clipEnd;
      } else if (Number.isFinite(track.clipStart) && Number.isFinite(track.clipEnd)) {
        rawStart = track.clipStart;
        rawEnd = track.clipEnd;
      } else if (Number.isFinite(chapter.clipStart) && Number.isFinite(chapter.clipEnd)) {
        const span = chapter.clipEnd - chapter.clipStart;
        if (
          (dur > 0 && span > 0 && span < dur * 0.82 && dur - span > 90) ||
          (dur === 0 && chapter.clipStart > 60)
        ) {
          rawStart = chapter.clipStart;
          rawEnd = chapter.clipEnd;
        }
      }

      if (Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart) {
        const winStart = Math.max(0, rawStart);
        const winEnd = dur > 0 ? Math.min(dur, Math.max(winStart + 0.5, rawEnd)) : rawEnd;
        const isSubChapter =
          dur > 0
            ? winEnd - winStart < dur * 0.98 && dur - (winEnd - winStart) > 3
            : Boolean(track.sharedMedia || sharedCount > 1 || winStart > 60);
        if (isSubChapter) {
          return { clipStart: winStart, clipEnd: winEnd, isSubChapter: true };
        }
      }

      return { clipStart: null, clipEnd: null, isSubChapter: false };
    }

    _syncCurrentChapterBoundsToPlayer() {
      if (!this.book) return;
      const ch = this.book.chapters[this.currentChapterIndex];
      const track =
        ch && ch.audioTrackId
          ? this.book.audioTracks.find((t) => t.id === ch.audioTrackId) || null
          : null;
      if (track && ns.Aligner.refineSharedTrackChapterBounds) {
        ns.Aligner.refineSharedTrackChapterBounds(this.book.chapters, track.id);
      }
      const bounds = this._resolveChapterBounds(ch, track);
      this.player.setClipBounds(bounds.clipStart, bounds.clipEnd);
    }

    _getProgressWindow(durationOverride = 0) {
      const dur =
        Number.isFinite(durationOverride) && durationOverride > 0
          ? durationOverride
          : Number.isFinite(this.player.audio.duration) && this.player.audio.duration > 0
            ? this.player.audio.duration
            : 0;
      const ch = this.book ? this.book.chapters[this.currentChapterIndex] : null;
      const track = this.player.currentTrack;
      const bounds = this._resolveChapterBounds(ch, track, dur);

      if (
        dur > 0 &&
        (bounds.clipStart !== this.player.activeClipStart ||
          bounds.clipEnd !== this.player.activeClipEnd)
      ) {
        this.player.setClipBounds(bounds.clipStart, bounds.clipEnd);
      }

      const isSubChapter = bounds.isSubChapter;
      const chapStart = isSubChapter ? bounds.clipStart : 0;
      const chapEnd = isSubChapter
        ? dur > 0
          ? Math.min(dur, bounds.clipEnd)
          : bounds.clipEnd
        : dur;
      const chapDur = Math.max(0, chapEnd - chapStart);

      const useChapterScope = isSubChapter && this.progressScope === 'chapter';
      const winStart = useChapterScope ? chapStart : 0;
      const winEnd = useChapterScope ? chapEnd : dur;
      const winDur = Math.max(0, winEnd - winStart);

      return {
        dur,
        isSubChapter,
        useChapterScope,
        winStart,
        winEnd,
        winDur,
        chapStart,
        chapEnd,
        chapDur,
      };
    }

    _findChapterAtGlobalAudioTime(targetSec) {
      if (!this.book || !this.player.currentTrack) return null;
      const curTrack = this.player.currentTrack;
      const sameAudioTrackIds = new Set([curTrack.id]);
      if (curTrack.sharedMedia && Array.isArray(curTrack.sharedMedia.tracks)) {
        for (const t of curTrack.sharedMedia.tracks) sameAudioTrackIds.add(t.id);
      }
      for (const ch of this.book.chapters) {
        if (!ch.audioTrackId || !sameAudioTrackIds.has(ch.audioTrackId)) continue;
        const tr = this.book.audioTracks.find((t) => t.id === ch.audioTrackId);
        const b = this._resolveChapterBounds(ch, tr);
        if (b.isSubChapter && targetSec >= b.clipStart - 0.5 && targetSec < b.clipEnd + 0.5) {
          return ch;
        }
      }
      return null;
    }

    _renderProgressBar(currentTime, duration) {
      const win = this._getProgressWindow(duration);

      if (win.isSubChapter) {
        this.elBtnProgressScope.style.display = 'inline-flex';
        this.elBtnProgressScope.textContent = win.useChapterScope ? '本章' : '全书';
        this.elBtnProgressScope.classList.toggle('scope-full', !win.useChapterScope);
        this.elBtnProgressScope.title = win.useChapterScope
          ? '当前进度条已细化到本章区间，点击切换为全书总进度'
          : '当前为全书总音频进度，点击细化回当前章节进度';

        this.elGlobalTime.style.display = 'inline';
        if (win.useChapterScope) {
          this.elGlobalTime.textContent =
            win.dur > 0
              ? `全书 ${ns.Player.formatClock(currentTime)} / ${ns.Player.formatClock(win.dur)}`
              : '';
        } else {
          const chapElapsed = Math.max(0, Math.min(win.chapDur, currentTime - win.chapStart));
          this.elGlobalTime.textContent = `本章 ${ns.Player.formatClock(chapElapsed)} / ${ns.Player.formatClock(win.chapDur)}`;
        }
      } else {
        this.elBtnProgressScope.style.display = 'none';
        this.elGlobalTime.style.display = 'none';
      }

      if (win.isSubChapter && !win.useChapterScope && win.dur > 0) {
        const leftPct = Math.max(0, Math.min(100, (win.chapStart / win.dur) * 100));
        const widthPct = Math.max(0.4, Math.min(100 - leftPct, (win.chapDur / win.dur) * 100));
        this.elChapterBand.style.display = 'block';
        this.elChapterBand.style.left = `${leftPct.toFixed(2)}%`;
        this.elChapterBand.style.width = `${widthPct.toFixed(2)}%`;
      } else {
        this.elChapterBand.style.display = 'none';
      }

      const relPos = Math.max(0, Math.min(win.winDur, currentTime - win.winStart));
      this.elTimeCur.textContent = ns.Player.formatClock(relPos);
      if (this.showRemainingTime && win.winDur > 0) {
        this.elTimeTot.textContent =
          '-' + ns.Player.formatClock(Math.max(0, win.winDur - relPos));
      } else {
        this.elTimeTot.textContent = ns.Player.formatClock(win.winDur);
      }

      const sliderMax = 10000;
      const val = win.winDur > 0 ? Math.round((relPos / win.winDur) * sliderMax) : 0;
      const clampedVal = Math.min(sliderMax, Math.max(0, val));
      this.elSlider.value = String(clampedVal);
      this.elSlider.style.setProperty('--progress-pct', `${(clampedVal / 100).toFixed(2)}%`);
    }

    _updateProgressHoverTip(ratio) {
      if (!this.elHoverTip || !this.player.hasTrack()) return;
      const clampedRatio = Math.max(0, Math.min(1, ratio));
      const win = this._getProgressWindow();
      if (win.winDur <= 0) {
        this.elHoverTip.classList.remove('visible');
        return;
      }

      const relSec = clampedRatio * win.winDur;
      const globalSec = win.winStart + relSec;
      const effSec = globalSec - this.player.subtitleOffset;

      let timeLabel = '';
      let targetCh = this.book ? this.book.chapters[this.currentChapterIndex] : null;

      if (win.isSubChapter) {
        if (win.useChapterScope) {
          timeLabel = `${ns.Player.formatClock(relSec)} · 全书 ${ns.Player.formatClock(globalSec)}`;
        } else {
          const hitCh = this._findChapterAtGlobalAudioTime(globalSec);
          if (hitCh) {
            targetCh = hitCh;
            const hitTr = this.book.audioTracks.find((t) => t.id === hitCh.audioTrackId);
            const hb = this._resolveChapterBounds(hitCh, hitTr, win.dur);
            const chapRel = hb.isSubChapter ? Math.max(0, globalSec - hb.clipStart) : globalSec;
            const shortTitle =
              hitCh.title.length > 16 ? hitCh.title.slice(0, 16) + '…' : hitCh.title;
            timeLabel = `${ns.Player.formatClock(globalSec)} · ${shortTitle} (${ns.Player.formatClock(chapRel)})`;
          } else {
            timeLabel = ns.Player.formatClock(globalSec);
          }
        }
      } else {
        timeLabel = ns.Player.formatClock(relSec);
      }

      let previewText = '';
      const segs = targetCh && Array.isArray(targetCh.segments) ? targetCh.segments : [];
      let bestSeg = null;
      let bestDist = Infinity;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (s.start === null || s.end === null) continue;
        if (effSec >= s.start && effSec < s.end) {
          if (bestDist !== 0 || s.start >= bestSeg.start) bestSeg = s;
          bestDist = 0;
          continue;
        }
        const dist = effSec < s.start ? s.start - effSec : effSec - s.end;
        if (dist < bestDist && dist <= 4.0) {
          bestDist = dist;
          bestSeg = s;
        }
      }
      if (bestSeg && bestSeg.text) {
        const clean = bestSeg.text.replace(/\s+/g, ' ').trim();
        previewText = clean.length > 34 ? clean.slice(0, 34) + '…' : clean;
      }

      this.elHoverTip.innerHTML = '';
      const spanTime = document.createElement('span');
      spanTime.className = 'tip-time';
      spanTime.textContent = timeLabel;
      this.elHoverTip.appendChild(spanTime);

      if (previewText) {
        const spanTxt = document.createElement('span');
        spanTxt.className = 'tip-text';
        spanTxt.textContent = previewText;
        this.elHoverTip.appendChild(spanTxt);
      }

      const wrapWidth = this.elSliderWrap.clientWidth || 300;
      this.elHoverTip.classList.add('visible');
      const tipWidth = this.elHoverTip.offsetWidth || 120;
      const half = Math.min(wrapWidth / 2, tipWidth / 2);
      const rawPx = clampedRatio * wrapWidth;
      const clampedPx = Math.max(half, Math.min(wrapWidth - half, rawPx));
      this.elHoverTip.style.left = `${clampedPx}px`;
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
        this._renderProgressBar(state.currentTime, state.duration);
      }

      this.readerUI.updateActiveSegment(
        state.activeSegIdx,
        state.loopSegIdx,
        !this.editorUI.isOpen || this.editorUI.elFollow.checked,
        Boolean(state.forceHighlightRefresh),
        state.activePart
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
          // 每次重新打开 EPUB 时图片的 blob 地址都会变化，使用本次解析的地址。
          const fresh = document.createElement('template');
          const saved = document.createElement('template');
          fresh.innerHTML = ch.html;
          saved.innerHTML = cr.html;
          const images = fresh.content.querySelectorAll('img');
          saved.content.querySelectorAll('img').forEach((image, i) => {
            if (images[i]?.hasAttribute('src')) image.src = images[i].getAttribute('src');
          });
          ch.html = saved.innerHTML;
          ch._structureRevised = true;
          ch.segments = cr.segments.map((s, idx) => ({
            idx,
            id: s.id || 'seg-' + idx,
            blockIdx: s.blockIdx,
            reading: s.reading,
            text: s.text,
            subText: s.subText || '',
            start: s.manualLock || s.smilAudioPath ? s.start : null,
            end: s.manualLock || s.smilAudioPath ? s.end : null,
            smilAudioPath: s.smilAudioPath || null,
            manualJoin: Boolean(s.manualJoin),
            pinTrackKey: s.pinTrackKey || null,
            seekStart: s.manualLock ? s.start : null,
            manualLock: Boolean(s.manualLock),
            manualSkip: Boolean(s.manualSkip),
            pinnedCueIdx: Number.isInteger(s.pinnedCueIdx) ? s.pinnedCueIdx : null,
            _textRevised: Boolean(s.textRevised),
          }));
          if (ch.segments.some((s) => s.blockIdx == null)) {
            // 旧版书页修订没有段落编号，从已保存的排版恢复。
            const blocks = new Map();
            for (const el of saved.content.querySelectorAll('.ab-seg[data-seg-idx]')) {
              const parent = el.parentNode;
              const idx = Number(el.dataset.segIdx);
              if (!blocks.has(parent)) blocks.set(parent, idx);
              if (ch.segments[idx]) ch.segments[idx].blockIdx = blocks.get(parent);
            }
          }
        } else if (cr.segments.length === ch.segments.length) {
          for (let i = 0; i < ch.segments.length; i++) {
            const rs = cr.segments[i];
            const target = ch.segments[i];
            target.pinTrackKey = rs.pinTrackKey || null;
            target.manualJoin = Boolean(rs.manualJoin);
            if (rs.textRevised && typeof rs.text === 'string') {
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

    _recordBookEdit(ch, typing = false) {
      const ui = this.editorUI;
      if (typing && ui._editingText) return;
      ui._editingText = typing;
      ui.history.push({
        html: ch.html, structure: ch._structureRevised,
        scrollTop: this.readerUI.elScroll.scrollTop,
        bounds: { _rawClipStart: ch._rawClipStart, _rawClipEnd: ch._rawClipEnd,
          clipStart: ch.clipStart, clipEnd: ch.clipEnd, companionCount: ch.companionCount },
        segments: ch.segments.map((s) => ({ ...s })),
        selected: ui.selectedBookSegIdx, cue: ui.selectedCueIdx,
      });
      if (ui.history.length > 12) ui.history.shift();
      ui.updateUndo();
    }

    _undoBookEdit() {
      const ui = this.editorUI;
      const snapshot = ui.history.pop();
      if (!snapshot || !ui.chapter) return;
      const ch = ui.chapter;
      Object.assign(ch, snapshot.bounds);
      ch.html = snapshot.html;
      ch._structureRevised = snapshot.structure;
      ch.segments = snapshot.segments;
      const body = this.readerUI.elPage.querySelector('.epub-body');
      body.innerHTML = ch.html;
      this._finishBookEdit(ch, false);
      ui.selectBookSegment(snapshot.selected);
      this.readerUI.elScroll.scrollTo({ top: snapshot.scrollTop, behavior: 'instant' });
      ui.selectCue(snapshot.cue);
      ui.updateUndo();
    }

    _saveBookEdit(ch) {
      this.editorUI.saveFailed = !ns.Storage.saveChapterRevision(this.book.id, ch);
    }

    _finishBookEdit(ch, realign = true) {
      const track = this.editorUI.track;
      if (realign && track) {
        ns.Aligner.refreshPins(ch, track);
        ns.Aligner.alignChapterWithCues(ch, track.cues, track.id, this.book.chapters);
      } else {
        ch.alignedCount = ch.segments.filter((s) => Number.isFinite(s.start)).length;
      }
      this.readerUI.refreshTimedClasses();
      this._syncCurrentChapterBoundsToPlayer();
      this.player.setChapterSegments(ch.segments);
      this.elBtnLoop.classList.remove('active');
      this._refreshNowPlayingLabel(ch, track);
      this.sidebarUI.renderToc();
      this._saveBookEdit(ch);
    }

    _handleEditBookSegmentText(segIdx, newText) {
      const ch = this.editorUI.chapter;
      const seg = ch?.segments[segIdx];
      if (!seg || ch.type !== 'epub-html') return;
      this._recordBookEdit(ch, true);
      seg.text = newText;
      seg._textRevised = true;
      this.readerUI.updateInlineSegmentDom(segIdx, seg);
      this._saveBookEdit(ch);
    }

    _handleSplitBookSegment(segIdx, leftText, rightText) {
      const ch = this.editorUI.chapter;
      const seg = ch?.segments[segIdx];
      if (!seg || ch.type !== 'epub-html') return;
      if (seg.manualJoin || ch.segments[segIdx + 1]?.manualJoin) {
        return this.editorUI.feedback('这段文字已跨句绑定，请先点「恢复自动」或直接重新划选绑定。');
      }
      let t1 = null, t2 = null;
      if (Number.isFinite(seg.start) && seg.end > seg.start) {
        const now = this.player.getEffectiveTime();
        const ratio = leftText.length / (leftText.length + rightText.length);
        const split = now > seg.start + 0.15 && now < seg.end - 0.15
          ? now : seg.start + (seg.end - seg.start) * Math.min(0.88, Math.max(0.12, ratio));
        t1 = { start: seg.start, end: split, manualLock: true };
        t2 = { start: split, end: seg.end, manualLock: true };
      }
      this._recordBookEdit(ch);
      if (!this.readerUI.splitEpubSegmentDom(segIdx, leftText, rightText, t1, t2)) {
        this.editorUI.history.pop();
        this.editorUI.updateUndo();
        return this.editorUI.feedback('请在完整的字词或注音组之间拆开。');
      }
      const key = this.editorUI.track && ns.Aligner.trackKey(this.editorUI.track);
      ch.segments[segIdx].pinTrackKey = ch.segments[segIdx + 1].pinTrackKey = key;
      this._finishBookEdit(ch);
      return true;
    }

    _handleMergeBookSegment(segIdx) {
      const ch = this.editorUI.chapter;
      if (!ch || ch.type !== 'epub-html') return;
      if (ch.segments.slice(segIdx, segIdx + 3).some((s) => s.manualJoin)) {
        return this.editorUI.feedback('请先解除跨句绑定，或直接重新划选原文。');
      }
      this._recordBookEdit(ch);
      if (!this.readerUI.mergeEpubSegmentWithNextDom(segIdx)) {
        this.editorUI.history.pop();
        this.editorUI.updateUndo();
        return this.editorUI.feedback('只能合并同段的相邻两句。跨段请直接划选后绑定。');
      }
      if (this.editorUI.track) ch.segments[segIdx].pinTrackKey = ns.Aligner.trackKey(this.editorUI.track);
      this._finishBookEdit(ch);
      return true;
    }

    _handlePinBookSegmentToCue(segIdx, cueIdx, cue, selection) {
      const ui = this.editorUI;
      const ch = ui.chapter;
      if (!ch?.segments[segIdx] || !cue || !ui.track || ch.type !== 'epub-html') return;
      const segs = ch.segments;
      const first = selection?.first.idx ?? segIdx;
      const last = selection?.last.idx ?? segIdx;
      const drop = [];
      for (const s of segs) {
        if (!s.manualLock) continue;
        let end = s.idx;
        while (segs[end + 1]?.manualJoin) end++;
        if ((s.idx <= last && end >= first) || s.pinnedCueIdx === cueIdx ||
            (s.pinnedCueIdx == null && s.start < cue.end && s.end > cue.start)) {
          drop.push(s.idx);
        } else if ((s.idx < first && s.start >= cue.start) || (s.idx > last && s.start <= cue.start)) {
          return ui.feedback(`与原文 #${s.idx + 1} 的手动绑定顺序冲突。请先选中那句并点「恢复自动」。`);
        }
      }
      this._recordBookEdit(ch);
      for (const idx of drop) ns.Aligner.releaseGroup(segs, idx);
      const range = selection ? this.readerUI.isolateSelection(selection) : { start: segIdx, end: segIdx };
      if (!range) {
        ch.segments = ui.history.pop().segments;
        ui.updateUndo();
        this.player.setChapterSegments(ch.segments);
        return ui.feedback('原文已变动，请重新划选。');
      }
      for (let k = range.start; k <= range.end; k++) {
        Object.assign(segs[k], {
          manualLock: k === range.start, manualJoin: k > range.start, manualSkip: false,
          start: k === range.start ? cue.start : null, end: k === range.start ? cue.end : null,
          pinnedCueIdx: k === range.start ? cueIdx : null, pinTrackKey: ns.Aligner.trackKey(ui.track),
          _pinnedCue: k === range.start ? cue : null, _pinSource: k === range.start ? ui.track.cues : null,
        });
      }
      this._finishBookEdit(ch);
      return range;
    }

    _changeManualMark(segIdx, skip) {
      const ch = this.editorUI.chapter;
      if (!ch?.segments[segIdx]) return;
      this._recordBookEdit(ch);
      ns.Aligner.releaseGroup(ch.segments, segIdx);
      ch.segments[segIdx].manualSkip = skip;
      this._finishBookEdit(ch);
    }

    _handleResetChapterManualLocks() {
      const ch = this.editorUI.chapter;
      if (!ch) return;
      this._recordBookEdit(ch);
      for (const seg of ch.segments) {
        if (seg.manualLock || seg.manualSkip || seg.manualJoin) ns.Aligner.releaseGroup(ch.segments, seg.idx);
      }
      this._finishBookEdit(ch);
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
          this.player.setChapterSegments(ch.segments, this.player.loopSegment?.idx);
        }
      } else if (triggerRealign) {
        this._finishBookEdit(ch);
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
        this._finishBookEdit(ch);
        return;
      }

      this._syncCurrentChapterBoundsToPlayer();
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
