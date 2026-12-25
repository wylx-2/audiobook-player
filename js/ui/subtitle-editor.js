/* ==========================================================================
   js/ui/subtitle-editor.js — 阅读中实时字幕/歌词（SRT / LRC）校对与打轴工作台
   支持：改错字、填入划选原文、±0.1s/±0.5s 微调起止时间、抓取当前播放秒数、
         单句试听、光标处拆句、合并下句、增删句、后续批量时间平移、原地保存回磁盘
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  function secToEditableStr(sec) {
    const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = (s % 60).toFixed(2).padStart(5, '0');
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${rem}`;
    }
    return `${String(mins).padStart(2, '0')}:${rem}`;
  }

  function parseEditableTimeStr(str) {
    const clean = String(str || '').trim().replace(',', '.');
    if (!clean) return null;
    const parts = clean.split(':').map(Number);
    if (parts.some((n) => Number.isNaN(n))) return null;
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

      this.elText = document.getElementById('edCueText');
      this.elSubText = document.getElementById('edCueSubText');
      this.elStart = document.getElementById('edStartInput');
      this.elEnd = document.getElementById('edEndInput');
      this.elSaveFormat = document.getElementById('edSaveFormat');
      this.elChkSyncBoth = document.getElementById('edChkSyncBoth');

      this.isOpen = false;
      this.track = null;
      this.selectedCueIdx = -1;
      this.playingCueIdx = -1;
      this.dirtyTracks = new Set();
      this._auditionEndSec = null;
      this._lastPageSelection = '';

      this._bindEvents();
    }

    _bindEvents() {
      // 记录用户在电子书正文中最后一次划选的文字，方便一键填入纠错（selectionchange 防止点击按钮时选区消失）
      document.addEventListener('selectionchange', () => {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        const txt = sel.toString().trim();
        if (txt && document.getElementById('bookPage')?.contains(sel.anchorNode)) {
          this._lastPageSelection = txt.replace(/\s+/g, ' ');
        }
      });

      this.elBtnToggleTop.addEventListener('click', () => this.toggleOpen());
      document.getElementById('edBtnClose').addEventListener('click', () => this.setOpen(false));

      // 文本修改：实时或按 Enter 应用并跳下一条
      this.elText.addEventListener('input', () => this._applyFormToCurrentCue(false));
      this.elSubText.addEventListener('input', () => this._applyFormToCurrentCue(false));

      this.elText.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          this._applyFormToCurrentCue(true);
          if (this.track && this.selectedCueIdx + 1 < this.track.cues.length) {
            this.selectCue(this.selectedCueIdx + 1, true);
          }
        }
      });

      // 时间输入框回车或失焦应用
      const onTimeCommit = () => this._commitManualTimeInputs();
      this.elStart.addEventListener('change', onTimeCommit);
      this.elEnd.addEventListener('change', onTimeCommit);

      // 起止时间 ±0.1s / ±0.5s 快捷微调按钮
      for (const btn of Array.from(this.elDock.querySelectorAll('[data-nudge-target]'))) {
        btn.addEventListener('click', () => {
          const target = btn.getAttribute('data-nudge-target'); // 'start' | 'end'
          const delta = Number(btn.getAttribute('data-nudge-delta')) || 0;
          this._nudgeTime(target, delta);
        });
      }

      // 抓取当前播放指针秒数作为起/止时间
      document.getElementById('edBtnGrabStart').addEventListener('click', () => {
        if (!this.cb.getCurrentAudioTime) return;
        this._setCueBoundary('start', this.cb.getCurrentAudioTime());
      });

      document.getElementById('edBtnGrabEnd').addEventListener('click', () => {
        if (!this.cb.getCurrentAudioTime) return;
        this._setCueBoundary('end', this.cb.getCurrentAudioTime());
      });

      // 填入书页划选的正确原文（EPUB + SRT 校对利器）
      document.getElementById('edBtnFillSelection').addEventListener('click', () => {
        if (!this._lastPageSelection) {
          alert('请先在上方书页正文中用鼠标划选一段正确的文字，再点击此按钮即可一键覆盖当前错字。');
          return;
        }
        if (!this._getCurrentCue()) return;
        this.elText.value = this._lastPageSelection;
        this._applyFormToCurrentCue(true);
      });

      // 试听本句
      document.getElementById('edBtnAudition').addEventListener('click', () => {
        this.auditionCurrentCue();
      });

      // 合并下一句
      document.getElementById('edBtnMergeNext').addEventListener('click', () => {
        this.mergeWithNextCue();
      });

      // 在光标处拆分为两句
      document.getElementById('edBtnSplit').addEventListener('click', () => {
        this.splitCueAtCaret();
      });

      // 在此后插入新句
      document.getElementById('edBtnInsertAfter').addEventListener('click', () => {
        this.insertCueAfter();
      });

      // 删除当前句
      document.getElementById('edBtnDelete').addEventListener('click', () => {
        this.deleteCurrentCue();
      });

      // 从当前句起后续全部平移
      document.getElementById('edBtnShiftSubsequent').addEventListener('click', () => {
        this.promptShiftSubsequent();
      });

      // 重新对齐/刷新书页
      document.getElementById('edBtnRealign').addEventListener('click', () => {
        if (this.cb.onCuesStructuralChange) {
          this.cb.onCuesStructuralChange(this.track, this.selectedCueIdx);
        }
      });

      // 保存回磁盘原文件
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
      if (this.isOpen) {
        this.renderCueList();
        if (this.playingCueIdx >= 0) {
          this.selectCue(this.playingCueIdx, false);
        } else if (this.selectedCueIdx < 0 && this.track?.cues?.length) {
          this.selectCue(0, false);
        }
      }
    }

    setTrack(track, initialTimeSec = 0) {
      this.track = track || null;
      this.selectedCueIdx = -1;
      this.playingCueIdx = -1;
      this._auditionEndSec = null;

      if (track) {
        track.cues = track.cues || [];
        if (track.subFormat === 'lrc' || track.subFormat === 'srt') {
          this.elSaveFormat.value = track.subFormat;
        }
      }

      this._updateDirtyLabel();
      if (this.isOpen) {
        this.renderCueList();
        if (track && track.cues.length > 0) {
          if (initialTimeSec > 0) {
            this.focusCueNearTime(initialTimeSec, false);
          } else {
            this.selectCue(0, false);
          }
        } else {
          this._clearForm();
        }
      }
    }

    onAudioTimeUpdate(effectiveTime) {
      if (!this.track || !this.track.cues) return;

      // 单句试听结束自动停下
      if (this._auditionEndSec !== null && effectiveTime >= this._auditionEndSec) {
        this._auditionEndSec = null;
        if (this.cb.onRequestPause) this.cb.onRequestPause();
      }

      if (!this.isOpen || !this.track.cues.length) return;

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
          // 若用户当前没有正在输入框里打字，自动将编辑焦点跟随到当前播放条
          const activeTag = document.activeElement?.tagName;
          const isTypingInEditor =
            this.elDock.contains(document.activeElement) &&
            (activeTag === 'TEXTAREA' || activeTag === 'INPUT');
          if (!isTypingInEditor && idx >= 0) {
            this.selectCue(idx, false);
          }
        }
      }
    }

    /**
     * 当用户在书页上点击/选中某句时，若校对台已展开，自动同步选中对应时间戳的字幕条
     */
    focusCueNearTime(timeSec, openIfClosed = false) {
      if (!this.track || !this.track.cues) return;
      if (openIfClosed && !this.isOpen) {
        this.setOpen(true);
      }
      if (!this.isOpen) return;
      if (!this.track.cues.length) return;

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
      const list = this.track?.cues || [];
      for (let i = 0; i < list.length; i++) {
        if (effTime >= list[i].start - 0.03 && effTime <= list[i].end + 0.1) {
          return i;
        }
      }
      return -1;
    }

    _getCurrentCue() {
      if (!this.track || !this.track.cues) return null;
      return this.track.cues[this.selectedCueIdx] || null;
    }

    _clearForm() {
      this.elCueCount.textContent = this.track ? '0 / 0（可点击「+ 新句」创建首条字幕）' : '未加载音轨';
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
          ? '当前音轨尚无字幕条，点击右侧「+ 后插新句」可从零开始打轴并保存为 .srt/.lrc。'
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
        row.addEventListener('click', () => {
          this.selectCue(idx, true);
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

      if (seekAudio && this.cb.onSeekAudio) {
        this._auditionEndSec = null;
        this.cb.onSeekAudio(cue.start, false);
      }
    }

    _markDirty() {
      if (!this.track) return;
      const key = this.track.sharedMedia ? this.track.relPath : this.track.id;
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
        this.elStatus.textContent = '● 有未保存修改 (按 Ctrl+S 保存)';
        this.elStatus.classList.add('dirty');
      } else {
        const fname = `${this.track.fileStem || this.track.title}.${this.track.subFormat || 'srt'}`;
        this.elStatus.textContent = `当前文件: ${fname}`;
        this.elStatus.classList.remove('dirty');
      }
    }

    _applyFormToCurrentCue(triggerRealign = false) {
      const cue = this._getCurrentCue();
      if (!cue) return;
      cue.text = this.elText.value.replace(/\r?\n/g, ' ').trim();
      cue.subText = this.elSubText.value.trim();

      // 实时同步左侧列表预览与书页文字
      const rowTx = this.elCueList.querySelector(
        `.editor-cue-item[data-cue-idx="${this.selectedCueIdx}"] .editor-cue-text`
      );
      if (rowTx) rowTx.textContent = cue.text || '（空）';

      this._markDirty();
      if (this.cb.onCueInlineUpdated) {
        this.cb.onCueInlineUpdated(this.track, this.selectedCueIdx, cue, triggerRealign);
      }
    }

    _commitManualTimeInputs() {
      const cue = this._getCurrentCue();
      if (!cue) return;
      const newStart = parseEditableTimeStr(this.elStart.value);
      const newEnd = parseEditableTimeStr(this.elEnd.value);
      if (newStart !== null) cue.start = Math.round(newStart * 1000) / 1000;
      if (newEnd !== null) cue.end = Math.round(newEnd * 1000) / 1000;
      if (cue.end <= cue.start) cue.end = Math.round((cue.start + 0.3) * 1000) / 1000;

      this.elStart.value = secToEditableStr(cue.start);
      this.elEnd.value = secToEditableStr(cue.end);
      this._refreshRowTimeLabel(this.selectedCueIdx, cue.start);
      this._markDirty();

      if (this.cb.onCueInlineUpdated) {
        this.cb.onCueInlineUpdated(this.track, this.selectedCueIdx, cue, true);
      }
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
      this.elStart.value = secToEditableStr(cue.start);
      this.elEnd.value = secToEditableStr(cue.end);
      this._refreshRowTimeLabel(this.selectedCueIdx, cue.start);
      this._markDirty();

      if (this.cb.onCueInlineUpdated) {
        this.cb.onCueInlineUpdated(this.track, this.selectedCueIdx, cue, true);
      }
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
      this.elStart.value = secToEditableStr(cue.start);
      this.elEnd.value = secToEditableStr(cue.end);
      this._refreshRowTimeLabel(this.selectedCueIdx, cue.start);
      this._markDirty();

      if (this.cb.onCueInlineUpdated) {
        this.cb.onCueInlineUpdated(this.track, this.selectedCueIdx, cue, true);
      }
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
        alert('请先将输入框光标放在要拆分的两个词/两句话中间，再点击「光标处拆分」。');
        return;
      }

      // 若当前播放指针恰好位于本句时间范围内，优先以真实音频指针秒数切分；否则按字数比例切分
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
      this.renderCueList();
      this.selectCue(fromIdx, false);

      if (this.cb.onCuesStructuralChange) {
        this.cb.onCuesStructuralChange(this.track, fromIdx);
      }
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
            `检测到当前底部播放栏设置了全局字幕偏移 (${currentOffset > 0 ? '+' : ''}${currentOffset.toFixed(1)}s)。\n是否将该全局偏移永久写入字幕文件时间戳并将偏移归零？\n（点击「确定」一并写入，点击「取消」仅保存单条修改）`
          );
          if (wantBake) {
            bakeOffset = currentOffset;
            for (const c of this.track.cues) {
              c.start = Math.max(0, Math.round((c.start + bakeOffset) * 1000) / 1000);
              c.end = Math.max(c.start + 0.2, Math.round((c.end + bakeOffset) * 1000) / 1000);
            }
            bakeOffset = 0; // 已原地加到 cues 上
            if (this.cb.onResetSubtitleOffset) this.cb.onResetSubtitleOffset();
          }
        }

        // 保存前按开始时间重新排序，确保时间轴合法
        this.track.cues.sort((a, b) => a.start - b.start);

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
      } catch (err) {
        console.error('保存字幕失败:', err);
        alert('保存字幕失败: ' + (err.message || err));
      }
    }
  }

  ns.SubtitleEditorUI = SubtitleEditorUI;
})(window.ABPlayer);
