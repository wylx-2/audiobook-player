/* ==========================================================================
   js/ui/subtitle-editor.js — 阅读中实时字幕（SRT/LRC）与书页高亮对齐一体化校对工作台
   支持：
   1. 字幕层修订：改错字、填入划选原文、±0.1s/±0.5s 毫秒微调、抓当前播放秒、试听、拆合增删句、批量平移、原地写回磁盘。
   2. 书页高亮与对齐层修订（EPUB / 段落模式）：
      - 直接修改书页上高亮句显示的文本内容，以及拆开/合并书页高亮块范围；
      - 点击书页任意句子（含漏配未对齐句）一键绑定到指定字幕条、按当前播放秒补录漏识字幕并锁定、或设为跳过不高亮；
      - 修改时间或对齐关系的瞬间，即使处于暂停状态也 0ms 实时刷新书页上的黄色高亮显示！
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  function secToEditableStr(sec) {
    const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const ms = Math.round(s * 1000);
    const hrs = Math.floor(ms / 3600000);
    const mins = Math.floor(ms / 60000) % 60;
    const rem = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${rem}`;
    }
    return `${String(mins).padStart(2, '0')}:${rem}`;
  }

  function parseEditableTimeStr(str) {
    const clean = String(str || '').trim().replace(',', '.');
    if (!clean) return null;
    const parts = clean.split(':').map(Number);
    if (parts.length > 3 || parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 3) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
    if (parts.length === 2) return Math.max(0, parts[0] * 60 + parts[1]);
    return Math.max(0, parts[0]);
  }

  class SubtitleEditorUI {
    constructor(callbacks) {
      this.cb = callbacks || {};

      this.elMainStage = document.getElementById('mainStage');
      this.elDock = document.getElementById('subtitleEditorDock');
      this.elBtnToggleTop = document.getElementById('btnToggleEditor');
      this.elStatus = document.getElementById('edDirtyStatus');
      this.elCueCount = document.getElementById('edCuePosLabel');
      this.elCueList = document.getElementById('edCueList');

      // EPUB 书页高亮句修订控件
      this.elEpubSegBox = document.getElementById('edEpubSegBox');
      this.elBookSegStatus = document.getElementById('edBookSegStatus');
      this.elBookSegText = document.getElementById('edBookSegText');
      this.elFollow = document.getElementById('edFollow');
      this.history = [];
      this._selection = null;

      // 字幕条编辑控件
      this.elText = document.getElementById('edCueText');
      this.elSubText = document.getElementById('edCueSubText');
      this.elStart = document.getElementById('edStartInput');
      this.elEnd = document.getElementById('edEndInput');
      this.elSaveFormat = document.getElementById('edSaveFormat');
      this.elChkSyncBoth = document.getElementById('edChkSyncBoth');

      this.isOpen = false;
      this.chapter = null;
      this.track = null;
      this.selectedCueIdx = -1;
      this.selectedBookSegIdx = -1;
      this.playingCueIdx = -1;
      this.dirtyTracks = new Set();
      this._auditionEndSec = null;
      this._lastPageSelection = '';

      this._bindEvents();
    }

    _bindEvents() {
      this.elFollow.addEventListener('change', () => {
        if (this.elFollow.checked) this._followPlayback(this.cb.getCurrentAudioTime(), true);
      });
      this.elDock.addEventListener('focusin', (e) => {
        if (e.target.matches('textarea, input[type="text"]')) this.holdSelection();
      });
      this.elDock.addEventListener('click', (e) => {
        if (e.target.closest('button') && !e.target.closest('#edBtnClose, #edBtnSaveFile')) this.holdSelection();
      }, true);

      const page = document.getElementById('bookPage');
      const capture = () => {
        const sel = window.getSelection();
        if (!sel?.rangeCount || sel.isCollapsed || !page.contains(sel.anchorNode) || !page.contains(sel.focusNode)) return;
        if (!this.isOpen || this.chapter?.type !== 'epub-html') {
          this._lastPageSelection = sel.toString().replace(/\s+/g, ' ').trim();
          return;
        }
        const range = ns.EpubRange.selectedRange(page.querySelector('.epub-body'), sel.getRangeAt(0));
        if (!range) return;
        this.holdSelection();
        this._selection = range;
        this._lastPageSelection = range.text;
        this.selectedBookSegIdx = range.first.idx;
        this.cb.onEditingSegmentChange(range.first.idx, false);
        this._refreshBookSegUI();
      };
      let frame;
      document.addEventListener('selectionchange', () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(capture);
      });
      page.addEventListener('pointerup', capture);
      page.addEventListener('pointerdown', () => {
        if (this.isOpen && this.chapter?.type === 'epub-html') {
          this.holdSelection();
          this._selection = null;
          this._lastPageSelection = '';
          this._refreshBookSegUI();
        }
      });

      this.elBtnToggleTop.addEventListener('click', () => this.toggleOpen());
      document.getElementById('edBtnClose').addEventListener('click', () => this.setOpen(false));

      // ============ EPUB 书页高亮句文本与对齐修订事件 ============
      document.getElementById('edBtnPrevBookSeg').addEventListener('click', () => {
        if (this.chapter && this.selectedBookSegIdx > 0) {
          this.selectBookSegment(this.selectedBookSegIdx - 1, true);
        }
      });

      document.getElementById('edBtnNextBookSeg').addEventListener('click', () => {
        if (this.chapter && this.selectedBookSegIdx + 1 < this.chapter.segments.length) {
          this.selectBookSegment(this.selectedBookSegIdx + 1, true);
        }
      });

      this.elBookSegText.addEventListener('input', () => {
        if (!this.chapter || this.selectedBookSegIdx < 0) return;
        const newText = this.elBookSegText.value;
        if (this.cb.onEditBookSegmentText) {
          this._selection = null;
          this.cb.onEditBookSegmentText(this.selectedBookSegIdx, newText);
          this._refreshActions();
        }
      });

      document.getElementById('edBtnSplitBookSeg').addEventListener('click', () => {
        this._handleSplitBookSegment();
      });

      document.getElementById('edBtnMergeBookSeg').addEventListener('click', () => {
        this._handleMergeBookSegment();
      });

      document.getElementById('edBtnCopySegToCue').addEventListener('click', () => {
        const seg = this._getCurrentBookSeg();
        const cue = this._getCurrentCue();
        if (!seg || !cue) return;
        this.elText.value = this._selection?.text || seg.text;
        this._applyFormToCurrentCue(true);
      });

      document.getElementById('edBtnBindCueToSeg').addEventListener('click', () => this.bind(false));
      document.getElementById('edBtnBindNext').addEventListener('click', () => this.bind(true));
      document.getElementById('edBtnUndo').addEventListener('click', () => this.undo());
      document.getElementById('edBtnUnlock').addEventListener('click', () => {
        this.cb.onChangeManualMark(this.selectedBookSegIdx, false);
        this.selectBookSegment(this.selectedBookSegIdx);
        this.feedback('已恢复本句的自动对齐。');
      });
      document.getElementById('edBtnCreateCueFromSeg').addEventListener('click', () => {
        const seg = this._getCurrentBookSeg();
        if (seg) this._createCueForBookSegment(seg);
      });
      document.getElementById('edBtnSkipBookSeg').addEventListener('click', () => {
        const seg = this._getCurrentBookSeg();
        if (!seg) return;
        this.cb.onChangeManualMark(seg.idx, !seg.manualSkip);
        this.selectBookSegment(seg.idx);
      });
      document.getElementById('edBtnResetLocks').addEventListener('click', () => {
        if (!this.chapter || !confirm('取消本章所有手动绑定和跳过标记？书页文字与字幕文件会保留。')) return;
        this.cb.onResetChapterManualLocks();
        this.selectBookSegment(this.selectedBookSegIdx);
        this.feedback('本章已恢复自动对齐，可撤销。');
      });
      this.elBookSegText.addEventListener('blur', () => { this._editingText = false; });

      // ============ 字幕条 (.srt / .lrc) 文本与时间轴修订事件 ============
      this.elText.addEventListener('input', () => this._applyFormToCurrentCue(false));
      this.elSubText.addEventListener('input', () => this._applyFormToCurrentCue(false));

      this.elText.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          this._applyFormToCurrentCue(true);
          if (this.track && this.selectedCueIdx + 1 < this.track.cues.length) {
            this.selectCue(this.selectedCueIdx + 1, true);
          }
        }
      });

      const onTimeCommit = () => this._commitManualTimeInputs();
      this.elStart.addEventListener('change', onTimeCommit);
      this.elEnd.addEventListener('change', onTimeCommit);

      for (const btn of Array.from(this.elDock.querySelectorAll('[data-nudge-target]'))) {
        btn.addEventListener('click', () => {
          const target = btn.getAttribute('data-nudge-target');
          const delta = Number(btn.getAttribute('data-nudge-delta')) || 0;
          this._nudgeTime(target, delta);
        });
      }

      document.getElementById('edBtnGrabStart').addEventListener('click', () => {
        if (!this.cb.getCurrentAudioTime) return;
        this._setCueBoundary('start', this.cb.getCurrentAudioTime());
      });

      document.getElementById('edBtnGrabEnd').addEventListener('click', () => {
        if (!this.cb.getCurrentAudioTime) return;
        this._setCueBoundary('end', this.cb.getCurrentAudioTime());
      });

      document.getElementById('edBtnFillSelection').addEventListener('click', () => {
        if (!this._lastPageSelection) {
          alert('请先在上方书页正文中用鼠标划选一段正确的文字，再点击此按钮即可一键覆盖当前错字。');
          return;
        }
        if (!this._getCurrentCue()) return;
        this.elText.value = this._lastPageSelection;
        this._applyFormToCurrentCue(true);
      });

      document.getElementById('edBtnAudition').addEventListener('click', () => {
        this.auditionCurrentCue();
      });

      document.getElementById('edBtnMergeNext').addEventListener('click', () => {
        this.mergeWithNextCue();
      });

      document.getElementById('edBtnSplit').addEventListener('click', () => {
        this.splitCueAtCaret();
      });

      document.getElementById('edBtnInsertAfter').addEventListener('click', () => {
        this.insertCueAfter();
      });

      document.getElementById('edBtnDelete').addEventListener('click', () => {
        this.deleteCurrentCue();
      });

      document.getElementById('edBtnShiftSubsequent').addEventListener('click', () => {
        this.promptShiftSubsequent();
      });

      document.getElementById('edBtnRealign').addEventListener('click', () => {
        if (this.cb.onCuesStructuralChange) {
          this.cb.onCuesStructuralChange(this.track, this.selectedCueIdx);
        }
        this._refreshBookSegUI();
        this.feedback(`本章已重新对齐 ${this.chapter.alignedCount} 句，已保留手动绑定。`);
      });

      document.getElementById('edBtnSaveFile').addEventListener('click', () => {
        this.saveToDisk();
      });

      window.addEventListener('beforeunload', (e) => {
        if (this.dirtyTracks.size > 0) {
          e.preventDefault();
          e.returnValue = '';
        }
      });
    }

    holdSelection() {
      this.elFollow.checked = false;
    }

    _followPlayback(time, scroll = false) {
      const idx = this._findCueIdxAtTime(time);
      let active = this.cb.getActiveBookSegIdx();
      if (idx >= 0) this.selectCue(idx);
      else if (this.track?.cues.length) this.focusCueNearTime(time);
      else this._clearForm();
      if (this.chapter?.segments.length) {
        if (active < 0 && this._getCurrentCue()) {
          const cueTime = this._getCurrentCue().start;
          active = this.chapter.segments.findIndex((s) => s.start <= cueTime && s.end > cueTime);
        }
        this.selectBookSegment(active >= 0 ? active : Math.max(0, this.selectedBookSegIdx), scroll);
      } else {
        this._refreshBookSegUI();
      }
    }

    feedback(text) {
      const hint = document.getElementById('edAlignHint');
      hint.classList.add('feedback');
      hint.textContent = this.saveFailed ? '浏览器存储空间不足，书页修改仅在本次打开期间有效。' : text;
      hint.title = hint.textContent;
    }

    updateUndo() {
      document.getElementById('edBtnUndo').disabled = !this.history.length;
    }

    undo() {
      if (!this.history.length) return;
      this.holdSelection();
      this.cb.onUndoBookEdit();
      this.feedback('已撤销上一次书页修改。');
    }

    bind(advance) {
      const cue = this._getCurrentCue();
      if (!cue || !this._getCurrentBookSeg()) return;
      const idx = this.selectedCueIdx;
      const result = this.cb.onPinBookSegmentToCue(this.selectedBookSegIdx, idx, cue, this._selection);
      if (!result) return;
      const { start, end } = result;
      let next = end + 1;
      const segs = this.chapter.segments;
      while (next < segs.length && (segs[next].manualSkip || segs[next].manualJoin ||
        segs[next].isTranslation)) next++;
      const move = advance && idx + 1 < this.track.cues.length && next < segs.length;
      this.selectBookSegment(move ? next : start, move);
      if (move) this.selectCue(idx + 1);
      const label = start === end ? '#' + (start + 1) : '#' + (start + 1) + '–' + (end + 1);
      this.feedback(`字幕 #${idx + 1} 已绑定原文 ${label}，${move ? '已选中下一组。' : '可试听或撤销。'}`);
      return true;
    }

    _refreshActions() {
      const seg = this._getCurrentBookSeg();
      const cue = this._getCurrentCue();
      const range = this._selection;
      const button = document.getElementById('edBtnBindCueToSeg');
      button.disabled = !seg || !cue;
      button.textContent = !seg || !cue ? '绑定高亮' :
        `绑定 #${this.selectedCueIdx + 1} → ${range ? '选区' : '原文 #' + (seg.idx + 1)}`;
      document.getElementById('edBtnBindNext').disabled = button.disabled;
      document.getElementById('edBtnAudition').disabled = !cue;
      document.getElementById('edBtnRealign').disabled = !cue || this.chapter?.type !== 'epub-html';
      document.getElementById('edBtnSplitBookSeg').disabled = !seg;
      document.getElementById('edBtnMergeBookSeg').disabled = !seg || seg.idx >= this.chapter.segments.length - 1;
      document.getElementById('edBtnUnlock').disabled = !seg || !(seg.manualLock || seg.manualSkip || seg.manualJoin);
      document.getElementById('edBtnSkipBookSeg').textContent = seg?.manualSkip ? '取消跳过' : '跳过本句';
      document.getElementById('edBtnPrevBookSeg').disabled = !seg || seg.idx <= 0;
      document.getElementById('edBtnNextBookSeg').disabled = !seg || seg.idx + 1 >= this.chapter.segments.length;
      document.getElementById('edBtnCreateCueFromSeg').disabled = !this.track || !seg;
      document.getElementById('edBtnCopySegToCue').disabled = !cue || !seg;
      this.updateUndo();
      const hint = document.getElementById('edAlignHint');
      hint.classList.remove('feedback');
      hint.textContent = range ? '选区 · ' + range.text :
        !this.track ? '可修订原文。关联音频后可绑定字幕。' :
        !cue ? '点原文，再按当前播放时间补录一条字幕。' :
        '选左侧字幕，再点选一句或拖选原文。绑定自动保存在本浏览器，原文和字幕文字不变。';
      hint.title = hint.textContent;
      if (this.saveFailed) this.feedback('');
    }

    hasUnsavedChanges() {
      return this.dirtyTracks.size > 0;
    }

    toggleOpen() {
      this.setOpen(!this.isOpen);
    }

    setOpen(open) {
      this.isOpen = Boolean(open);
      this.elDock.classList.toggle('open', this.isOpen);
      this.elBtnToggleTop.classList.toggle('active', this.isOpen);
      this.elMainStage.classList.toggle('editor-open', this.isOpen);

      if (!this.isOpen) {
        if (this.cb.onEditingSegmentChange) this.cb.onEditingSegmentChange(-1, false);
        return;
      }

      this._updateEpubBoxVisibility();
      this.renderCueList();

      this.elFollow.checked = true;
      this._followPlayback(this.cb.getCurrentAudioTime(), true);
    }

    setContext(chapter, track, initialTimeSec = 0) {
      this._lastPageSelection = '';
      this._selection = null;
      this._editingText = false;
      this.saveFailed = false;
      this.history.length = 0;
      this.elFollow.checked = true;
      this.chapter = chapter || null;
      this.track = track || null;
      this.selectedCueIdx = -1;
      this.selectedBookSegIdx = -1;
      this.playingCueIdx = -1;
      this._auditionEndSec = null;

      if (track) {
        track.cues = track.cues || [];
        if (track.subFormat === 'lrc' || track.subFormat === 'srt') {
          this.elSaveFormat.value = track.subFormat;
        }
      }

      this._updateEpubBoxVisibility();
      this._updateDirtyLabel();

      if (this.isOpen) {
        this.renderCueList();
        this._followPlayback(initialTimeSec);
      }
    }

    _updateEpubBoxVisibility() {
      const isEpub = Boolean(this.chapter && this.chapter.type === 'epub-html');
      this.elEpubSegBox.style.display = isEpub ? 'flex' : 'none';
      const audition = document.getElementById('edBtnAudition');
      const actions = this.elEpubSegBox.querySelector('.align-actions');
      if (isEpub) actions.prepend(audition);
      else document.getElementById('edTimingRow').append(audition);
      document.getElementById('edBtnRealign').disabled = !this.track?.cues?.length || !isEpub;
      document.getElementById('edBtnSaveFile').disabled = !this.track;
    }

    _getCurrentBookSeg() {
      if (!this.chapter || !this.chapter.segments) return null;
      return this.chapter.segments[this.selectedBookSegIdx] || null;
    }

    selectBookSegment(segIdx, scrollPage = false) {
      if (this._selection) window.getSelection()?.removeAllRanges();
      this._selection = null;
      this._editingText = false;
      if (!this.chapter || !this.chapter.segments.length) {
        this.selectedBookSegIdx = -1;
        this._refreshBookSegUI();
        return;
      }
      const clamped = Math.max(0, Math.min(this.chapter.segments.length - 1, segIdx));
      this.selectedBookSegIdx = clamped;
      this._refreshBookSegUI();

      if (this.cb.onEditingSegmentChange) {
        this.cb.onEditingSegmentChange(clamped, scrollPage);
      }
    }

    _refreshBookSegUI() {
      const seg = this._getCurrentBookSeg();
      this._refreshActions();
      if (!seg) {
        this.elBookSegStatus.textContent = '未选中书页句（点击上方书页任意句子即可选中）';
        this.elBookSegText.value = '';
        return;
      }

      let stateTag = '未对齐';
      if (seg.manualSkip) {
        stateTag = '已跳过';
      } else if (seg.manualJoin) {
        stateTag = '与 #' + (seg.companionOf + 1) + ' 同步';
      } else if (seg.start !== null) {
        const lockIcon = seg.manualLock ? '已绑定 ' : '';
        stateTag = `${lockIcon}${secToEditableStr(seg.start)}~${secToEditableStr(seg.end)}`;
      } else if (seg.seekStart !== null && seg.seekStart !== undefined) {
        stateTag = `译文联动 → #${(seg.companionOf ?? 0) + 1}`;
      }

      this.elBookSegStatus.textContent = `#${seg.idx + 1}/${this.chapter.segments.length} · ${stateTag}`;
      if (document.activeElement !== this.elBookSegText) {
        this.elBookSegText.value = seg.text || '';
      }
    }

    _handleSplitBookSegment() {
      const seg = this._getCurrentBookSeg();
      if (!seg) return;
      const full = this.elBookSegText.value;
      let caret = this.elBookSegText.selectionStart;
      if (!caret || caret <= 0 || caret >= full.length) {
        return this.feedback('请先在原文输入框中将光标放在要拆开的位置。');
      }
      const leftText = full.slice(0, caret).trim();
      const rightText = full.slice(caret).trim();
      if (!leftText || !rightText) {
        alert('请先在「书页高亮句」输入框中把光标放到要拆开的位置，再点击「✂ 拆开高亮块」。');
        return;
      }
      if (this.cb.onSplitBookSegment) {
        if (this.cb.onSplitBookSegment(seg.idx, leftText, rightText)) this.selectBookSegment(seg.idx);
      }
    }

    _handleMergeBookSegment() {
      const seg = this._getCurrentBookSeg();
      if (!seg || !this.chapter || seg.idx + 1 >= this.chapter.segments.length) return;
      if (this.cb.onMergeBookSegment) {
        if (this.cb.onMergeBookSegment(seg.idx)) this.selectBookSegment(seg.idx);
      }
    }

    _createCueForBookSegment(seg) {
      if (!this.track) {
        alert('当前章节尚未关联任何音轨，请先关联音频文件。');
        return;
      }
      this.track.cues = this.track.cues || [];
      const now = this.cb.getCurrentAudioTime ? this.cb.getCurrentAudioTime() : 0;
      const startSec = Math.max(0, Math.round(now * 1000) / 1000);
      const existing = this.track.cues.findIndex((c) => Math.abs(c.start - startSec) < 0.001);
      if (existing >= 0) {
        this.selectCue(existing);
        return this.feedback('此时已有字幕，已选中。可直接绑定，或调整播放位置再补录。');
      }
      // 根据句子字数估算一个合理的默认结束时间（约每秒 4.5 个字，最少 1.5s，最多 12s）
      const estDur = Math.min(12.0, Math.max(1.5, Math.round((seg.text.length / 4.5) * 10) / 10));
      const endSec = Math.round((startSec + estDur) * 1000) / 1000;

      const newCue = {
        start: startSec,
        end: endSec,
        text: this._selection?.text || seg.text,
        subText: '',
      };

      // 按时间顺序插入
      let insertIdx = this.track.cues.findIndex((c) => c.start > startSec);
      if (insertIdx === -1) insertIdx = this.track.cues.length;
      const next = this.track.cues[insertIdx];
      if (next && next.start > startSec) newCue.end = Math.min(newCue.end, next.start);
      this.track.cues.splice(insertIdx, 0, newCue);
      ns.Aligner.refreshPins(this.chapter, this.track);

      this.renderCueList();
      this.selectCue(insertIdx, false);

      if (this.bind(false)) {
        this._markDirty();
      } else {
        this.track.cues.splice(insertIdx, 1);
        ns.Aligner.refreshPins(this.chapter, this.track);
        this.renderCueList();
        this.selectCue(Math.min(insertIdx, this.track.cues.length - 1));
        this.feedback('补录与已有绑定冲突，未插入字幕。请先检查时间和原文位置。');
      }
    }

    onAudioTimeUpdate(effectiveTime, activeBookSegIdx = -1) {
      if (!this.track || !this.track.cues) return;

      if (this._auditionEndSec !== null && effectiveTime >= this._auditionEndSec) {
        this._auditionEndSec = null;
        if (this.cb.onRequestPause) this.cb.onRequestPause();
      }

      if (!this.isOpen) return;

      const follow = this.elFollow.checked;
      if (follow && activeBookSegIdx >= 0 && activeBookSegIdx !== this.selectedBookSegIdx) {
        this.selectedBookSegIdx = activeBookSegIdx;
        this._refreshBookSegUI();
        if (this.cb.onEditingSegmentChange) {
          this.cb.onEditingSegmentChange(activeBookSegIdx, false);
        }
      }

      if (!this.track.cues.length) return;

      const idx = this._findCueIdxAtTime(effectiveTime);
      if (idx !== this.playingCueIdx) {
        const prevEl = this.elCueList.querySelector(
          `.editor-cue-item[data-cue-idx="${this.playingCueIdx}"]`
        );
        if (prevEl) prevEl.classList.remove('playing');

        this.playingCueIdx = idx;
        const curEl = this.elCueList.querySelector(
          `.editor-cue-item[data-cue-idx="${idx}"]`
        );
        if (curEl) {
          curEl.classList.add('playing');
          if (follow && idx >= 0) {
            this.selectCue(idx, false);
          }
        }
      }
    }

    /**
     * 当用户在书页上点击某句时，同步选中该书页句与对应时间戳的字幕条
     */
    focusFromBookSegment(seg, openIfClosed = false) {
      if (openIfClosed && !this.isOpen) {
        this.setOpen(true);
      }
      if (!this.isOpen || !seg) return;
      this.holdSelection();
      this.selectBookSegment(seg.idx, openIfClosed);
      const time = seg.start ?? seg.seekStart;
      if (Number.isFinite(time) && (openIfClosed || this.chapter.type !== 'epub-html')) {
        this.focusCueNearTime(time);
      }
    }

    focusCueNearTime(timeSec, openIfClosed = false) {
      if (!this.track || !this.track.cues) return;
      if (openIfClosed && !this.isOpen) {
        this.setOpen(true);
      }
      if (!this.isOpen || !this.track.cues.length) return;

      const active = this._findCueIdxAtTime(timeSec);
      if (active >= 0) return this.selectCue(active);
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < this.track.cues.length; i++) {
        const d = Math.abs(this.track.cues[i].start - timeSec);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      this.selectCue(bestIdx, false);
    }

    _findCueIdxAtTime(effTime) {
      return ns.Player.findTimedIndex(this.track?.cues || [], effTime);
    }

    _getCurrentCue() {
      if (!this.track || !this.track.cues) return null;
      return this.track.cues[this.selectedCueIdx] || null;
    }

    _clearForm() {
      this.selectedCueIdx = -1;
      this._refreshActions();
      this.elCueCount.textContent = this.track ? '0 / 0（可点击「+ 后插新句」创建字幕）' : '未加载音轨';
      this.elText.value = '';
      this.elSubText.value = '';
      this.elStart.value = '00:00.00';
      this.elEnd.value = '00:02.00';
    }

    renderCueList() {
      this.elCueList.innerHTML = '';
      if (!this.track || !this.track.cues || !this.track.cues.length) {
        const empty = document.createElement('div');
        empty.style.padding = '12px 8px';
        empty.style.fontSize = '12px';
        empty.style.color = 'var(--text-muted)';
        empty.textContent = this.track
          ? '当前音轨尚无字幕条，可点击书页句子后点「➕ 按当前秒补录字幕并绑定」或「➕ 后插新句」。'
          : '当前章节未绑定音频。';
        this.elCueList.appendChild(empty);
        return;
      }

      const frag = document.createDocumentFragment();
      this.track.cues.forEach((cue, idx) => {
        const row = document.createElement('div');
        row.className =
          'editor-cue-item' +
          (idx === this.selectedCueIdx ? ' selected' : '') +
          (idx === this.playingCueIdx ? ' playing' : '');
        row.setAttribute('data-cue-idx', String(idx));

        const tm = document.createElement('span');
        tm.className = 'editor-cue-time';
        tm.textContent = secToEditableStr(cue.start);

        const tx = document.createElement('span');
        tx.className = 'editor-cue-text';
        tx.textContent = cue.text || '（空）';

        row.appendChild(tm);
        row.appendChild(tx);
        row.title = cue.text;
        row.addEventListener('click', () => {
          this.holdSelection();
          this._auditionEndSec = null;
          this.selectCue(idx, this.chapter?.type !== 'epub-html');
        });
        frag.appendChild(row);
      });
      this.elCueList.appendChild(frag);
    }

    selectCue(idx, seekAudio = false) {
      if (!this.track || !this.track.cues || idx < 0 || idx >= this.track.cues.length) {
        this._clearForm();
        return;
      }

      const prevSelected = this.elCueList.querySelector('.editor-cue-item.selected');
      if (prevSelected) prevSelected.classList.remove('selected');

      this.selectedCueIdx = idx;
      this._refreshActions();
      const curRow = this.elCueList.querySelector(`.editor-cue-item[data-cue-idx="${idx}"]`);
      if (curRow) {
        curRow.classList.add('selected');
        curRow.scrollIntoView({ block: 'nearest' });
      }

      const cue = this.track.cues[idx];
      this.elCueCount.textContent = `#${idx + 1} / ${this.track.cues.length}`;
      this.elText.value = cue.text || '';
      this.elSubText.value = cue.subText || '';
      this.elStart.value = secToEditableStr(cue.start);
      this.elEnd.value = secToEditableStr(cue.end);

      // 若在字幕模式（书页句 === 字幕条），同步更新书页编辑虚线框
      if (this.chapter && this.chapter.type !== 'epub-html') {
        this.selectedBookSegIdx = idx;
        if (this.cb.onEditingSegmentChange) {
          this.cb.onEditingSegmentChange(idx, false);
        }
      }

      if (seekAudio && this.cb.onSeekAudio) {
        this._auditionEndSec = null;
        this.cb.onSeekAudio(cue.start, false);
      }
    }

    _markDirty() {
      if (!this.track) return;
      const key = this.track.sharedMedia ? this.track.relPath : this.track.id;
      this.history.length = 0;
      this.updateUndo();
      this.dirtyTracks.add(key);
      this._updateDirtyLabel();
    }

    _clearDirty() {
      if (!this.track) return;
      const key = this.track.sharedMedia ? this.track.relPath : this.track.id;
      this.dirtyTracks.delete(key);
      this._updateDirtyLabel();
    }

    _updateDirtyLabel(customMsg) {
      if (customMsg) {
        this.elStatus.textContent = customMsg;
        this.elStatus.classList.remove('dirty');
        return;
      }
      if (!this.track) {
        this.elStatus.textContent = '';
        this.elStatus.classList.remove('dirty');
        return;
      }
      const key = this.track.sharedMedia ? this.track.relPath : this.track.id;
      if (this.dirtyTracks.has(key)) {
        this.elStatus.textContent = '● 字幕有未保存修改 (Ctrl+S 写回文件)';
        this.elStatus.classList.add('dirty');
      } else {
        const fname = `${this.track.fileStem || this.track.title}.${this.track.subFormat || 'srt'}`;
        this.elStatus.textContent = `字幕文件: ${fname}`;
        this.elStatus.classList.remove('dirty');
      }
    }

    _applyFormToCurrentCue(triggerRealign = false) {
      const cue = this._getCurrentCue();
      if (!cue) return;
      cue.text = this.elText.value.replace(/\r?\n/g, ' ').trim();
      cue.subText = this.elSubText.value.trim();

      const rowTx = this.elCueList.querySelector(
        `.editor-cue-item[data-cue-idx="${this.selectedCueIdx}"] .editor-cue-text`
      );
      if (rowTx) {
        rowTx.textContent = cue.text || '（空）';
        rowTx.parentNode.title = rowTx.textContent;
      }

      this._markDirty();
      if (this.cb.onCueInlineUpdated) {
        this.cb.onCueInlineUpdated(this.track, this.selectedCueIdx, cue, triggerRealign);
      }
      this._refreshBookSegUI();
    }

    _commitManualTimeInputs() {
      const cue = this._getCurrentCue();
      if (!cue) return;
      const newStart = parseEditableTimeStr(this.elStart.value);
      const newEnd = parseEditableTimeStr(this.elEnd.value);
      if (newStart !== null) cue.start = Math.round(newStart * 1000) / 1000;
      if (newEnd !== null) cue.end = Math.round(newEnd * 1000) / 1000;
      if (cue.end <= cue.start) cue.end = Math.round((cue.start + 0.3) * 1000) / 1000;

      this._commitTimeChange(cue);
    }

    _nudgeTime(which, delta) {
      const cue = this._getCurrentCue();
      if (!cue) return;
      if (which === 'start') {
        cue.start = Math.max(0, Math.round((cue.start + delta) * 1000) / 1000);
        if (cue.end <= cue.start) {
          cue.end = Math.round((cue.start + 0.3) * 1000) / 1000;
        }
      } else {
        cue.end = Math.max(
          Math.round((cue.start + 0.15) * 1000) / 1000,
          Math.round((cue.end + delta) * 1000) / 1000
        );
      }
      this._commitTimeChange(cue);
    }

    _setCueBoundary(which, sec) {
      const cue = this._getCurrentCue();
      if (!cue || !Number.isFinite(sec)) return;
      const rounded = Math.max(0, Math.round(sec * 1000) / 1000);
      if (which === 'start') {
        cue.start = rounded;
        if (cue.end <= cue.start) cue.end = Math.round((cue.start + 1.5) * 1000) / 1000;
      } else {
        cue.end = Math.max(Math.round((cue.start + 0.15) * 1000) / 1000, rounded);
      }
      this._commitTimeChange(cue);
    }

    _commitTimeChange(cue) {
      const list = this.track.cues;
      const idx = this.selectedCueIdx;
      this._markDirty();
      if (list[idx - 1]?.start > cue.start || list[idx + 1]?.start < cue.start) {
        list.sort((a, b) => a.start - b.start);
        this.renderCueList();
        this.selectCue(list.indexOf(cue));
        this.cb.onCuesStructuralChange(this.track, this.selectedCueIdx);
      } else {
        this.elStart.value = secToEditableStr(cue.start);
        this.elEnd.value = secToEditableStr(cue.end);
        this._refreshRowTimeLabel(idx, cue.start);
        this.cb.onCueInlineUpdated(this.track, idx, cue, true);
      }
      this._refreshBookSegUI();
    }

    _refreshRowTimeLabel(idx, startSec) {
      const rowTm = this.elCueList.querySelector(
        `.editor-cue-item[data-cue-idx="${idx}"] .editor-cue-time`
      );
      if (rowTm) rowTm.textContent = secToEditableStr(startSec);
    }

    auditionCurrentCue() {
      const cue = this._getCurrentCue();
      if (!cue || !this.cb.onSeekAudio) return;
      this._auditionEndSec = cue.end;
      this.cb.onSeekAudio(cue.start, true);
    }

    mergeWithNextCue() {
      if (!this.track || !this.track.cues) return;
      const idx = this.selectedCueIdx;
      if (idx < 0 || idx + 1 >= this.track.cues.length) return;

      const cur = this.track.cues[idx];
      const nxt = this.track.cues[idx + 1];
      const joiner = /^[a-zA-Z0-9]/.test(nxt.text) ? ' ' : '';
      cur.text = `${cur.text}${joiner}${nxt.text}`.trim();
      if (nxt.subText) {
        cur.subText = cur.subText ? `${cur.subText} ${nxt.subText}` : nxt.subText;
      }
      cur.end = Math.max(cur.end, nxt.end);

      this.track.cues.splice(idx + 1, 1);
      this._markDirty();
      this.renderCueList();
      this.selectCue(idx, false);

      if (this.cb.onCuesStructuralChange) {
        this.cb.onCuesStructuralChange(this.track, idx);
      }
      this._refreshBookSegUI();
    }

    splitCueAtCaret() {
      const cue = this._getCurrentCue();
      if (!cue) return;
      const full = this.elText.value;
      let caret = this.elText.selectionStart;
      if (!caret || caret <= 0 || caret >= full.length) {
        caret = Math.floor(full.length / 2);
      }
      const leftText = full.slice(0, caret).trim();
      const rightText = full.slice(caret).trim();
      if (!leftText || !rightText) {
        alert('请先将字幕文本框光标放在要拆分的两个词/两句话中间，再点击「✂ 光标处拆分」。');
        return;
      }

      let splitSec = null;
      if (this.cb.getCurrentAudioTime) {
        const now = this.cb.getCurrentAudioTime();
        if (now > cue.start + 0.15 && now < cue.end - 0.15) {
          splitSec = Math.round(now * 1000) / 1000;
        }
      }
      if (splitSec === null) {
        const ratio = leftText.length / Math.max(1, leftText.length + rightText.length);
        splitSec =
          Math.round((cue.start + (cue.end - cue.start) * Math.min(0.88, Math.max(0.12, ratio))) * 1000) /
          1000;
      }

      const oldEnd = cue.end;
      cue.text = leftText;
      cue.end = splitSec;

      const secondCue = {
        start: splitSec,
        end: Math.max(splitSec + 0.3, oldEnd),
        text: rightText,
        subText: '',
      };

      const idx = this.selectedCueIdx;
      this.track.cues.splice(idx + 1, 0, secondCue);
      this._markDirty();
      this.renderCueList();
      this.selectCue(idx + 1, false);

      if (this.cb.onCuesStructuralChange) {
        this.cb.onCuesStructuralChange(this.track, idx + 1);
      }
      this._refreshBookSegUI();
    }

    insertCueAfter() {
      if (!this.track) return;
      this.track.cues = this.track.cues || [];
      const now = this.cb.getCurrentAudioTime ? this.cb.getCurrentAudioTime() : 0;

      let insertIdx = 0;
      let startSec = Math.max(0, Math.round(now * 1000) / 1000);
      let endSec = startSec + 2.5;

      if (this.selectedCueIdx >= 0 && this.selectedCueIdx < this.track.cues.length) {
        const cur = this.track.cues[this.selectedCueIdx];
        const nxt = this.track.cues[this.selectedCueIdx + 1];
        insertIdx = this.selectedCueIdx + 1;
        startSec = cur.end;
        endSec = nxt ? Math.max(startSec + 0.4, Math.min(startSec + 3.0, nxt.start)) : startSec + 2.5;
      }

      this.track.cues.splice(insertIdx, 0, {
        start: startSec,
        end: endSec,
        text: '新台词',
        subText: '',
      });

      this._markDirty();
      this.renderCueList();
      this.selectCue(insertIdx, false);
      this.elText.focus();
      this.elText.select();

      if (this.cb.onCuesStructuralChange) {
        this.cb.onCuesStructuralChange(this.track, insertIdx);
      }
    }

    deleteCurrentCue() {
      if (!this.track || !this.track.cues) return;
      const idx = this.selectedCueIdx;
      if (idx < 0 || idx >= this.track.cues.length) return;

      this.track.cues.splice(idx, 1);
      this._markDirty();
      this.renderCueList();
      const nextIdx = Math.min(idx, this.track.cues.length - 1);
      if (nextIdx >= 0) {
        this.selectCue(nextIdx, false);
      } else {
        this._clearForm();
      }

      if (this.cb.onCuesStructuralChange) {
        this.cb.onCuesStructuralChange(this.track, Math.max(0, nextIdx));
      }
      this._refreshBookSegUI();
    }

    promptShiftSubsequent() {
      if (!this.track || !this.track.cues || !this.track.cues.length) return;
      const fromIdx = Math.max(0, this.selectedCueIdx);
      const raw = prompt(
        `请输入要平移的秒数（正数延后，负数提前，例如 +0.5 或 -0.4）：\n将应用于从第 #${fromIdx + 1} 条起到本轨末尾的所有字幕。`,
        '0.5'
      );
      if (raw === null) return;
      const delta = Number(raw.trim());
      if (!Number.isFinite(delta) || delta === 0) return;

      for (let i = fromIdx; i < this.track.cues.length; i++) {
        const c = this.track.cues[i];
        const dur = Math.max(0.2, c.end - c.start);
        c.start = Math.max(0, Math.round((c.start + delta) * 1000) / 1000);
        c.end = Math.round((c.start + dur) * 1000) / 1000;
      }

      this._markDirty();
      const selected = this.track.cues[fromIdx];
      this.track.cues.sort((a, b) => a.start - b.start);
      this.renderCueList();
      this.selectCue(this.track.cues.indexOf(selected));

      if (this.cb.onCuesStructuralChange) {
        this.cb.onCuesStructuralChange(this.track, this.selectedCueIdx);
      }
      this._refreshBookSegUI();
    }

    async saveToDisk() {
      if (!this.track) return;
      try {
        const currentOffset = this.cb.getCurrentSubtitleOffset
          ? this.cb.getCurrentSubtitleOffset()
          : 0;
        let bakeOffset = 0;
        if (Math.abs(currentOffset) >= 0.05) {
          const wantBake = confirm(
            `检测到当前底部播放栏设置了全局字幕偏移 (${currentOffset > 0 ? '+' : ''}${currentOffset.toFixed(1)}s)。\n是否将该全局偏移永久写入字幕文件时间戳并将偏移归零？`
          );
          if (wantBake) {
            bakeOffset = currentOffset;
            for (const c of this.track.cues) {
              c.start = Math.max(0, Math.round((c.start + bakeOffset) * 1000) / 1000);
              c.end = Math.max(c.start + 0.2, Math.round((c.end + bakeOffset) * 1000) / 1000);
            }
            if (this.cb.onResetSubtitleOffset) this.cb.onResetSubtitleOffset();
          }
        }

        const selected = this._getCurrentCue();
        this.track.cues.sort((a, b) => a.start - b.start);
        this.selectedCueIdx = this.track.cues.indexOf(selected);

        const res = await ns.SubtitleWriter.saveTrackSubtitles(this.track, {
          format: this.elSaveFormat.value,
          syncBoth: this.elChkSyncBoth.checked,
          bakeOffsetSec: 0,
        });

        if (res.method === 'cancelled') return;

        this._clearDirty();
        this.renderCueList();
        if (this.selectedCueIdx >= 0) {
          this.selectCue(Math.min(this.selectedCueIdx, this.track.cues.length - 1), false);
        }

        if (res.method === 'direct') {
          this._updateDirtyLabel(`✓ 已直接写回原文件: ${res.files.join(', ')}`);
        } else {
          this._updateDirtyLabel(`✓ 已导出下载: ${res.files.join(', ')}（用 启动阅读器.bat 打开可支持免下载原地直写）`);
        }

        if (this.cb.onCuesStructuralChange) {
          this.cb.onCuesStructuralChange(this.track, this.selectedCueIdx);
        }
        this._refreshBookSegUI();
      } catch (err) {
        console.error('保存字幕失败:', err);
        alert('保存字幕失败: ' + (err.message || err));
      }
    }
  }

  ns.SubtitleEditorUI = SubtitleEditorUI;
})(window.ABPlayer);
