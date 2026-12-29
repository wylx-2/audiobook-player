window.ABPlayer = window.ABPlayer || {};
(function (ns) {
  'use strict';

  const el = id => document.getElementById(id);
  const { clock, seconds } = ns.ClipTime;
  const store = ns.VoiceStore;

  function download(blob, name) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }

  function message(error) {
    if (error.name === 'QuotaExceededError') return '浏览器存储空间不足，请先导出备份并腾出空间。';
    if (['SecurityError', 'InvalidStateError'].includes(error.name)) return '浏览器禁止本地存储，请在普通窗口中允许网站数据。';
    return error.message || '操作未完成，请重试。';
  }

  class VoiceLibrary {
    constructor(app) {
      this.app = app;
      this.dialog = el('voiceDialog');
      this.items = [];
      this.audio = new Audio();
      this.audio.controls = true;
      this.audio.onplay = () => app.player.pause();
      this.audio.onerror = () => this.status('浏览器无法播放此格式，可尝试下载音频。');
      app.player.audio.addEventListener('play', () => this.audio.pause());
      for (const tab of app.sidebarUI.tabs) {
        if (tab.dataset.tab !== 'voice') tab.addEventListener('click', () => this.audio.pause());
      }
      this.bind();
    }

    bind() {
      const page = this.app.readerUI.elPage;
      const floating = el('btnVoiceSelection');
      const position = () => {
        floating.hidden = true;
        const selection = window.getSelection();
        if (this.dialog.open || !this.app.player.hasTrack() || !selection?.rangeCount ||
            selection.isCollapsed || !page.contains(selection.anchorNode) || !page.contains(selection.focusNode)) return;
        const range = selection.getRangeAt(0);
        if (!range.toString().trim()) return;
        const rect = range.getBoundingClientRect();
        const area = this.app.readerUI.elScroll.getBoundingClientRect();
        if (rect.bottom < area.top || rect.top > area.bottom) return;
        floating.hidden = false;
        const width = floating.offsetWidth;
        const left = Math.max(8, Math.min(innerWidth - width - 8, (rect.left + rect.right - width) / 2));
        const top = rect.top > area.top + 45 ? rect.top - floating.offsetHeight - 6 :
          Math.min(rect.bottom + 6, area.bottom - floating.offsetHeight - 4);
        floating.style.left = left + 'px';
        floating.style.top = top + 'px';
      };
      let frame;
      const queue = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(position);
      };
      document.addEventListener('selectionchange', queue);
      this.app.readerUI.elScroll.addEventListener('scroll', queue, { passive: true });
      window.addEventListener('resize', queue);
      for (const button of [floating, el('btnVoiceCurrent')]) {
        button.addEventListener('mousedown', e => e.preventDefault());
        button.addEventListener('click', () => this.open());
      }
      el('tabVoice').addEventListener('click', () => this.refresh());
      el('voiceSearch').oninput = () => this.render();
      el('voiceClose').onclick = () => this.close();
      this.dialog.oncancel = event => { event.preventDefault(); this.close(); };
      el('voicePreview').onclick = () => this.preview();
      el('voiceSave').onclick = () => this.save();
      el('voiceWhole').onclick = () => {
        const d = this.draft;
        d.full = !d.full;
        this.setTimes(d.full ? d.fullStart : d.start, d.full ? d.fullEnd : d.end);
        el('voiceWhole').textContent = d.full ? '按选区估算' : '整条字幕';
      };
      for (const b of this.dialog.querySelectorAll('[data-shift]')) {
        b.onclick = () => {
          const input = el(b.dataset.input);
          const value = seconds(input.value) + Number(b.dataset.shift);
          if (Number.isFinite(value)) input.value = clock(this.clamp(value));
          this.updateTime();
        };
      }
      el('voiceStart').oninput = el('voiceEnd').oninput = () => this.updateTime();
      el('voiceExport').onclick = async () => {
        try {
          el('voiceExport').disabled = true;
          this.status('正在生成独立备份…');
          const clips = await store.list();
          if (!clips.length) return this.refresh();
          download(await store.backup(clips), '语音收藏-' + new Date().toISOString().slice(0, 10) + '.html');
          this.status('已生成 ' + clips.length + ' 条语音的备份，双击下载的 HTML 即可听。');
        } catch (err) { this.status(message(err)); }
        finally { el('voiceExport').disabled = !this.items.length; }
      };
      el('voiceImport').onclick = () => el('voiceFile').click();
      el('voiceFile').onchange = async event => {
        const file = event.target.files[0];
        event.target.value = '';
        if (!file) return;
        try {
          this.status('正在导入…');
          const added = await store.restore(file);
          el('voiceSearch').value = '';
          await this.refresh('新增 ' + added + ' 条，已跳过重复收藏。');
        } catch (err) { this.status(message(err)); }
      };
    }

    open() {
      if (this.dialog.open) return;
      const { player, readerUI, book } = this.app;
      const chapter = readerUI.chapter;
      const sel = window.getSelection();
      const selection = sel?.rangeCount && ns.EpubRange.selectedRange(readerUI.elPage, sel.getRangeAt(0));
      const active = player.activePart || player.segments[player.activeSegIdx];
      const pick = chapter && player.hasTrack() && ns.ClipTime.resolve(chapter.segments,
        player.timedSegments, selection, active, player.subtitleOffset);
      if (!pick?.text) {
        this.app.sidebarUI.openTab('voice');
        this.refresh(player.hasTrack() ? '请划选书页文字，或播放到要收藏的句子。' : '新建收藏需要打开带音频的书。已有收藏可直接播放。');
        return;
      }
      player.pause();
      this.audio.pause();
      this.draft = { ...pick, book: book.title || '未命名', chapter: chapter.title || '',
        track: player.currentTrack, duration: player.audio.duration };
      if (!Number.isFinite(pick.start)) {
        const now = player.audio.currentTime;
        this.draft.start = now;
        this.draft.end = now + 5;
        el('voiceHint').textContent = '所选文字没有时间标记，暂用当前播放位置。请先试听并手动调整范围。';
      } else {
        el('voiceHint').textContent = pick.estimated
          ? '选区落在字幕中间，已按字数估算时间。可试听微调，或切换到整条字幕。'
          : '按朗读时间截取并计入字幕偏移。可以输入时间或用按钮微调，单位为秒。';
      }
      el('voiceSource').textContent = [this.draft.book, this.draft.chapter].join(' · ');
      el('voiceText').textContent = pick.text;
      el('voiceWhole').hidden = !pick.estimated;
      el('voiceWhole').textContent = '整条字幕';
      el('btnVoiceSelection').hidden = true;
      this.setTimes(this.draft.start, this.draft.end);
      this.dialog.showModal();
    }

    clamp(t) {
      return Math.max(0, Math.min(this.draft.duration || Infinity, t));
    }

    setTimes(start, end) {
      el('voiceStart').value = clock(this.clamp(start));
      el('voiceEnd').value = clock(this.clamp(end));
      this.updateTime();
    }

    updateTime() {
      this.stopPreview();
      const start = seconds(el('voiceStart').value);
      const end = seconds(el('voiceEnd').value);
      let error = '';
      if (!Number.isFinite(start + end)) error = '请输入秒数或时:分:秒.毫秒。';
      else if (end <= start) error = '结束时间必须晚于开始时间。';
      else if (end > this.draft.duration + 0.001) error = '结束时间超过音频长度。';
      else if (end - start > 300) error = '一次可收藏最多 5 分钟，请缩短范围或分段保存。';
      el('voiceDuration').textContent = error ? '' : (end - start).toFixed(2) + ' 秒';
      el('voiceProgress').textContent = error;
      el('voicePreview').disabled = el('voiceSave').disabled = !!error;
      return error ? null : { start, end };
    }

    stopPreview() {
      this.previewJob?.abort();
      this.previewJob = null;
      el('voicePreview').textContent = '▶ 试听';
    }

    async preview() {
      if (this.previewJob) return this.stopPreview();
      const range = this.updateTime();
      if (!range) return;
      const job = this.previewJob = new AbortController();
      el('voicePreview').textContent = '■ 停止';
      try {
        await ns.ClipAudio.playWindow(this.draft.track.objectUrl, range.start, range.end, job.signal);
      } catch (err) {
        if (!job.signal.aborted) el('voiceProgress').textContent = message(err);
      } finally {
        if (this.previewJob === job) this.stopPreview();
      }
    }

    busy(value) {
      for (const b of this.dialog.querySelectorAll('button:not(#voiceClose), input')) b.disabled = value;
    }

    close() {
      this.stopPreview();
      this.saveJob?.abort();
      this.saveJob = null;
      this.draft = null;
      this.busy(false);
      this.dialog.close();
    }

    async save() {
      if (this.saveJob) return;
      const range = this.updateTime();
      if (!range) return;
      const { track, duration, text, book, chapter } = this.draft;
      const job = this.saveJob = new AbortController();
      this.busy(true);
      const status = el('voiceProgress');
      status.textContent = '正在截取音频…';
      try {
        const audio = await ns.ClipAudio.extract(track, duration, range.start, range.end, job.signal, ratio => {
          status.textContent = '正在本地截取，请保持页面打开 · ' + Math.round(100 * ratio) + '%';
        });
        job.signal.throwIfAborted();
        const id = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)),
          n => n.toString(16).padStart(2, '0')).join('');
        await store.save({ id, text, book, chapter, ...range, audio, created: Date.now() });
        if (job.signal.aborted) return;
        this.close();
        window.getSelection()?.removeAllRanges();
        this.app.sidebarUI.openTab('voice');
        el('voiceSearch').value = '';
        el('panelVoice').scrollTop = 0;
        await this.refresh('已保存文字和音频，可脱离原书播放。');
      } catch (err) {
        if (this.saveJob !== job) return;
        this.saveJob = null;
        this.busy(false);
        status.textContent = message(err);
      }
    }

    status(text) {
      el('voiceStatus').textContent = text;
    }

    async refresh(feedback = '') {
      try {
        this.items = await store.list();
        this.status(feedback);
        this.render();
      } catch (err) { this.status(message(err)); }
    }

    clearPlayback() {
      this.audio.pause();
      if (this.playButton) this.playButton.textContent = '▶ 播放';
      this.playButton = null;
      this.audio.remove();
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = null;
      this.audio.removeAttribute('src');
      this.audio.load();
    }

    render() {
      this.clearPlayback();
      const list = el('voiceList');
      list.replaceChildren();
      const query = el('voiceSearch').value.trim().toLowerCase();
      const found = this.items.filter(item => [item.book, item.chapter, item.text].join(' ').toLowerCase().includes(query));
      el('voiceCount').textContent = (query ? '搜索结果 ' : '全部书籍 ') + found.length;
      el('voiceExport').disabled = !this.items.length;
      const add = (parent, tag, cls, text) => {
        const elem = document.createElement(tag);
        elem.className = cls;
        elem.textContent = text;
        parent.appendChild(elem);
        return elem;
      };
      if (!found.length) add(list, 'p', 'voice-empty', query ? '没有匹配的收藏' :
        '还没有语音收藏。\n划选正文后点「收藏语音」，或在朗读时按 V 收藏当前句。');
      for (const item of found) {
        const card = add(list, 'article', 'list-card', '');
        add(card, 'div', 'voice-source', [item.book, item.chapter].filter(Boolean).join(' · '));
        add(card, 'p', '', item.text);
        const row = add(card, 'div', 'voice-row', '');
        const play = add(row, 'button', 'btn', '▶ 播放');
        const when = add(row, 'span', 'voice-when', ns.Player.formatClock(item.start) + ' · ' + (item.end - item.start).toFixed(1) + ' 秒');
        when.title = clock(item.start) + ' – ' + clock(item.end);
        play.onclick = async () => {
          if (this.audio.parentNode !== card) {
            this.clearPlayback();
            this.url = URL.createObjectURL(item.audio);
            this.audio.src = this.url;
            this.playButton = play;
            card.appendChild(this.audio);
          }
          if (!this.audio.paused) return this.audio.pause();
          this.audio.onplaying = () => { play.textContent = 'Ⅱ 暂停'; };
          this.audio.onpause = this.audio.onended = () => { play.textContent = '▶ 播放'; };
          try { await this.audio.play(); } catch (err) {
            if (err.name !== 'AbortError') this.status(message(err));
          }
        };
        const dl = add(row, 'button', 'btn-icon', '下载');
        dl.title = '单独下载这段音频';
        dl.onclick = () => download(item.audio, '语音-' + item.created + '.' + store.extension(item.audio));
        add(row, 'button', 'btn-icon', '删除').onclick = async () => {
          if (!confirm('删除这条语音收藏及其音频副本？\n' + item.text.slice(0, 60))) return;
          try {
            await store.remove(item.id);
            await this.refresh('已删除。');
          } catch (err) { this.status(message(err)); }
        };
      }
    }
  }

  ns.VoiceLibrary = VoiceLibrary;
})(window.ABPlayer);
