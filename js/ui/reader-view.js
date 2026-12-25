/* ==========================================================================
   js/ui/reader-view.js — 中央电子书书页渲染、句段同步高亮与防抢焦点滚动跟随
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  class ReaderViewUI {
    constructor(callbacks) {
      this.cb = callbacks || {};
      this.elScroll = document.getElementById('readerScroll');
      this.elPage = document.getElementById('bookPage');
      this.elFollowBtn = document.getElementById('btnFollowCurrent');

      this.chapter = null;
      this.viewMode = 'paragraph'; // 'paragraph' | 'lines'
      this.bookmarkedSegSet = new Set();

      this.activeSegIdx = -1;
      this.loopSegIdx = -1;
      this.isPlaying = false;
      this._manualScrollUntil = 0;
      this._programmaticScroll = false;

      this._bindScrollEvents();
    }

    _bindScrollEvents() {
      const markUserScroll = () => {
        if (this._programmaticScroll) return;
        this._manualScrollUntil = Date.now() + 5500;
        this._updateFollowBtnVisibility();
      };

      this.elScroll.addEventListener('wheel', markUserScroll, { passive: true });
      this.elScroll.addEventListener('touchmove', markUserScroll, { passive: true });
      this.elScroll.addEventListener(
        'scroll',
        () => {
          if (!this._programmaticScroll && this.cb.onScrollProgress) {
            const max = this.elScroll.scrollHeight - this.elScroll.clientHeight;
            const ratio = max > 0 ? this.elScroll.scrollTop / max : 0;
            this.cb.onScrollProgress(ratio);
          }
        },
        { passive: true }
      );

      this.elFollowBtn.addEventListener('click', () => {
        this._manualScrollUntil = 0;
        this._updateFollowBtnVisibility();
        this.scrollToSegment(this.activeSegIdx, true);
      });
    }

    setPlayState(isPlaying) {
      this.isPlaying = isPlaying;
      this._updateFollowBtnVisibility();
    }

    _updateFollowBtnVisibility() {
      const shouldShow =
        this.isPlaying &&
        this.activeSegIdx >= 0 &&
        Date.now() < this._manualScrollUntil;
      this.elFollowBtn.classList.toggle('visible', shouldShow);
    }

    setViewMode(mode) {
      this.viewMode = mode;
      if (this.chapter) {
        const keepSeg = this.activeSegIdx;
        this.renderChapter(this.chapter, this.bookmarkedSegSet, { totalChapters: this._totalChapters });
        if (keepSeg >= 0) {
          this.updateActiveSegment(keepSeg, this.loopSegIdx, false);
        }
      }
    }

    updateBookmarksForCurrentChapter(bookmarks, chapterIndex) {
      this.bookmarkedSegSet = new Set(
        (bookmarks || [])
          .filter((b) => b.chapterIndex === chapterIndex)
          .map((b) => b.segIdx)
      );
      const btns = Array.from(this.elPage.querySelectorAll('.seg-bmk-btn'));
      for (const btn of btns) {
        const sidx = Number(btn.getAttribute('data-bmk-seg'));
        const saved = this.bookmarkedSegSet.has(sidx);
        btn.classList.toggle('saved', saved);
        btn.textContent = saved ? '★' : '☆';
      }
    }

    renderWelcome() {
      this.chapter = null;
      this.activeSegIdx = -1;
      this.elPage.innerHTML = `
        <div class="welcome-view">
          <div class="welcome-icon">📚</div>
          <h1 class="welcome-title">本地电子有声书阅读器</h1>
          <p class="welcome-desc">
            支持直接阅读 <strong>.epub</strong> 电子书、<strong>.m4b</strong> 有声书（自动解析内嵌章节与封面），或打开包含音频与字幕（<strong>.srt / .lrc / .txt</strong>）的有声书目录，实现书本排版阅读、逐句同步高亮、点击原文即刻跳转与全书检索。
          </p>
          <div class="welcome-actions">
            <button class="btn btn-primary" id="welcomeBtnEpub">📖 打开 EPUB / M4B 文件</button>
            <button class="btn" id="welcomeBtnFolder">🎧 打开有声书文件夹</button>
          </div>
          <div class="welcome-tips">
            <h4>常用功能与快捷键</h4>
            <ul>
              <li><strong>直接拖拽</strong>：可将 <code>.epub</code> 文件或整个有声书目录直接拖入本页面任意位置。</li>
              <li><strong>EPUB + 外部有声书联动</strong>：先打开 <code>.epub</code>，再点击顶部「导入配套音频」，若含同名 <code>.srt/.lrc</code> 将自动把时间戳对齐到 EPUB 原文句子上（完整保留插图与日语振假名）。</li>
              <li><strong>边听边改字幕</strong>：按 <span class="kbd">E</span>（或点顶部「✎ 校对字幕」、或 <span class="kbd">Alt+单击</span> 任意句子）直接修改 <code>.srt/.lrc</code> 错字与起止时间，<span class="kbd">Ctrl+S</span> 直接保存回原文件（双击 <code>启动阅读器.bat</code> 打开可享免下载原地覆写）。</li>
              <li><strong>快捷键</strong>：<span class="kbd">Space</span> 播放/暂停 · <span class="kbd">R</span> 单句循环 · <span class="kbd">E</span> 校对字幕 · <span class="kbd">↑</span>/<span class="kbd">↓</span> 上/下一句 · <span class="kbd">←</span>/<span class="kbd">→</span> 快退/快进 5 秒 · <span class="kbd">B</span> 收藏当前句 · <span class="kbd">Ctrl+F</span> 全书搜索。</li>
            </ul>
          </div>
        </div>
      `;

      document.getElementById('welcomeBtnEpub')?.addEventListener('click', () => {
        if (this.cb.onRequestOpenEpub) this.cb.onRequestOpenEpub();
      });
      document.getElementById('welcomeBtnFolder')?.addEventListener('click', () => {
        if (this.cb.onRequestOpenFolder) this.cb.onRequestOpenFolder();
      });
    }

    renderChapter(chapter, bookmarkedSegSet, meta = {}) {
      this.chapter = chapter;
      this._totalChapters = meta.totalChapters || 1;
      this.bookmarkedSegSet = bookmarkedSegSet || new Set();
      this.activeSegIdx = -1;
      this.loopSegIdx = -1;
      this._manualScrollUntil = 0;
      this._updateFollowBtnVisibility();

      this.elPage.innerHTML = '';

      if (!chapter) {
        this.renderWelcome();
        return;
      }

      const frag = document.createDocumentFragment();

      if (chapter.type === 'epub-html') {
        this._renderEpubHtmlChapter(chapter, frag);
      } else if (this.viewMode === 'lines') {
        this._renderLinesChapter(chapter, frag);
      } else {
        this._renderParagraphChapter(chapter, frag);
      }

      // 章节尾页上下章切换栏
      const navFooter = document.createElement('div');
      navFooter.className = 'chapter-nav-footer';

      const prevBtn = document.createElement('button');
      prevBtn.className = 'btn';
      prevBtn.textContent = '← 上一章';
      prevBtn.disabled = chapter.index <= 0;
      prevBtn.addEventListener('click', () => {
        if (this.cb.onNavigateChapter) this.cb.onNavigateChapter(chapter.index - 1);
      });

      const nextBtn = document.createElement('button');
      nextBtn.className = 'btn';
      nextBtn.textContent = '下一章 →';
      nextBtn.disabled = chapter.index >= this._totalChapters - 1;
      nextBtn.addEventListener('click', () => {
        if (this.cb.onNavigateChapter) this.cb.onNavigateChapter(chapter.index + 1);
      });

      navFooter.appendChild(prevBtn);
      navFooter.appendChild(nextBtn);
      frag.appendChild(navFooter);

      this.elPage.appendChild(frag);
      this._bindSegmentClicks();

      this._programmaticScroll = true;
      this.elScroll.scrollTop = 0;
      setTimeout(() => {
        this._programmaticScroll = false;
      }, 120);
    }

    _renderEpubHtmlChapter(chapter, frag) {
      const content = document.createElement('div');
      content.className = 'reader-content epub-body';
      content.innerHTML = chapter.html || '';

      // 若原 XHTML 开头没有标题标签，则补充章节标题
      const firstHeading = content.querySelector('h1, h2, h3');
      if (!firstHeading) {
        const h1 = document.createElement('h1');
        h1.className = 'chapter-heading';
        h1.textContent = chapter.title;
        frag.appendChild(h1);
      }

      // 根据当前对齐状态标记可点击句段（包含已对齐原文句与联动的双语译文句）
      const segEls = Array.from(content.querySelectorAll('.ab-seg[data-seg-idx]'));
      for (const el of segEls) {
        const idx = Number(el.getAttribute('data-seg-idx'));
        const seg = chapter.segments[idx];
        const jumpTime = seg ? (seg.start !== null ? seg.start : (seg.seekStart ?? null)) : null;
        if (jumpTime !== null) {
          el.classList.add('has-time');
          el.title = ns.Player.formatClock(jumpTime) + (seg.start === null ? ' (译文联动)' : '');
        } else {
          el.classList.remove('has-time');
          el.removeAttribute('title');
        }
      }

      frag.appendChild(content);
    }

    _renderParagraphChapter(chapter, frag) {
      const h1 = document.createElement('h1');
      h1.className = 'chapter-heading';
      h1.textContent = chapter.title;
      frag.appendChild(h1);

      const content = document.createElement('div');
      content.className = 'reader-content mode-paragraph';

      const paragraphs =
        chapter.paragraphs && chapter.paragraphs.length
          ? chapter.paragraphs
          : ns.SubtitleParser.groupSegmentsIntoParagraphs(chapter.segments || []);

      if (!paragraphs.length) {
        const p = document.createElement('p');
        p.style.color = 'var(--text-muted)';
        p.textContent = '（本章无文本台词）';
        content.appendChild(p);
      }

      for (const para of paragraphs) {
        const p = document.createElement('p');
        p.className = 'ab-para';

        for (let i = 0; i < para.length; i++) {
          const seg = para[i];
          const span = document.createElement('span');
          span.className = 'ab-seg' + (seg.start !== null ? ' has-time' : '');
          span.setAttribute('data-seg-idx', String(seg.idx));
          if (seg.start !== null) {
            span.title = ns.Player.formatClock(seg.start);
          }
          span.textContent = seg.text;

          if (seg.subText) {
            const sub = document.createElement('span');
            sub.className = 'seg-subtext';
            sub.textContent = seg.subText;
            span.appendChild(sub);
          }

          p.appendChild(span);
          if (i < para.length - 1) {
            // 若句末无全角标点，插入一个轻空格保持可读性
            if (!/[。！？!?、，」』）”"']$/.test(seg.text)) {
              p.appendChild(document.createTextNode('　'));
            }
          }
        }
        content.appendChild(p);
      }

      frag.appendChild(content);
    }

    _renderLinesChapter(chapter, frag) {
      const h1 = document.createElement('h1');
      h1.className = 'chapter-heading';
      h1.textContent = chapter.title;
      frag.appendChild(h1);

      const content = document.createElement('div');
      content.className = 'reader-content mode-lines';

      if (!chapter.segments || !chapter.segments.length) {
        const p = document.createElement('p');
        p.style.color = 'var(--text-muted)';
        p.textContent = '（本章无文本台词）';
        content.appendChild(p);
      } else {
        for (const seg of chapter.segments) {
          const row = document.createElement('div');
          row.className = 'ab-line-row' + (seg.start !== null ? ' has-time' : '');
          row.setAttribute('data-row-idx', String(seg.idx));

          if (seg.start !== null) {
            const tm = document.createElement('span');
            tm.className = 'seg-time';
            tm.textContent = ns.Player.formatClock(seg.start);
            row.appendChild(tm);
          }

          const span = document.createElement('span');
          span.className = 'ab-seg' + (seg.start !== null ? ' has-time' : '');
          span.setAttribute('data-seg-idx', String(seg.idx));
          span.textContent = seg.text;

          if (seg.subText) {
            const sub = document.createElement('span');
            sub.className = 'seg-subtext';
            sub.textContent = seg.subText;
            span.appendChild(sub);
          }
          row.appendChild(span);

          const saved = this.bookmarkedSegSet.has(seg.idx);
          const bmkBtn = document.createElement('button');
          bmkBtn.className = 'seg-bmk-btn' + (saved ? ' saved' : '');
          bmkBtn.setAttribute('data-bmk-seg', String(seg.idx));
          bmkBtn.textContent = saved ? '★' : '☆';
          bmkBtn.title = '收藏此句书签';
          bmkBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.cb.onToggleBookmark) this.cb.onToggleBookmark(seg);
          });
          row.appendChild(bmkBtn);

          content.appendChild(row);
        }
      }

      frag.appendChild(content);
    }

    _bindSegmentClicks() {
      this.elPage.onclick = (e) => {
        // 如果用户正在拖拽划选文本复制，不触发跳转
        const sel = window.getSelection();
        if (sel && sel.toString().trim().length > 0) {
          return;
        }
        if (e.target.closest('button, a')) return;

        const segEl =
          e.target.closest('.ab-seg[data-seg-idx]') ||
          e.target.closest('.ab-line-row[data-row-idx]');
        if (!segEl || !this.chapter) return;

        const idxAttr =
          segEl.getAttribute('data-seg-idx') ?? segEl.getAttribute('data-row-idx');
        const idx = Number(idxAttr);
        const seg = this.chapter.segments[idx];
        if (!seg || !this.cb.onClickSegment) return;

        if (seg.start !== null) {
          this.cb.onClickSegment(seg, e.altKey);
        } else if (seg.seekStart !== null && seg.seekStart !== undefined) {
          // 点击了双语电子书的译文句：自动定位到配对的朗读原文句跳转（单句循环也能精准锁定原文句区间）
          const anchorSeg =
            seg.companionOf !== null &&
            seg.companionOf !== undefined &&
            this.chapter.segments[seg.companionOf]
              ? this.chapter.segments[seg.companionOf]
              : { idx: seg.idx, start: seg.seekStart, end: seg.seekStart + 4 };
          this.cb.onClickSegment(anchorSeg, e.altKey);
        }
      };
    }

    /**
     * 在有声书字幕模式下，当用户在校对台修改了某句文本或时间时，原地无闪烁更新书页上的 DOM 节点
     */
    updateInlineSegmentDom(segIdx, seg) {
      if (!this.chapter || this.chapter.type === 'epub-html') return;
      const span = this.elPage.querySelector(`.ab-seg[data-seg-idx="${segIdx}"]`);
      if (span) {
        span.textContent = seg.text;
        if (seg.subText) {
          const sub = document.createElement('span');
          sub.className = 'seg-subtext';
          sub.textContent = seg.subText;
          span.appendChild(sub);
        }
        if (seg.start !== null) {
          span.title = ns.Player.formatClock(seg.start);
        }
      }
      const rowTm = this.elPage.querySelector(
        `.ab-line-row[data-row-idx="${segIdx}"] .seg-time`
      );
      if (rowTm && seg.start !== null) {
        rowTm.textContent = ns.Player.formatClock(seg.start);
      }
    }

    refreshTimedClasses() {
      if (!this.chapter) return;
      const segEls = Array.from(this.elPage.querySelectorAll('.ab-seg[data-seg-idx]'));
      for (const el of segEls) {
        const idx = Number(el.getAttribute('data-seg-idx'));
        const seg = this.chapter.segments[idx];
        const jumpTime = seg ? (seg.start !== null ? seg.start : (seg.seekStart ?? null)) : null;
        if (jumpTime !== null) {
          el.classList.add('has-time');
          el.title = ns.Player.formatClock(jumpTime) + (seg.start === null ? ' (译文联动)' : '');
        } else {
          el.classList.remove('has-time');
          el.removeAttribute('title');
        }
      }
    }

    updateActiveSegment(activeIdx, loopIdx, allowAutoScroll = true) {
      const prevActive = this.activeSegIdx;
      const prevLoop = this.loopSegIdx;
      if (prevActive === activeIdx && prevLoop === loopIdx) return;

      // 移除旧高亮与双语伴随高亮
      if (prevActive >= 0) {
        this.elPage
          .querySelector(`.ab-seg[data-seg-idx="${prevActive}"]`)
          ?.classList.remove('active', 'looping');
        this.elPage
          .querySelector(`.ab-line-row[data-row-idx="${prevActive}"]`)
          ?.classList.remove('active', 'looping');
      }
      if (this._companionEls && this._companionEls.length) {
        for (const el of this._companionEls) {
          el.classList.remove('companion-active');
        }
      }
      this._companionEls = [];

      this.activeSegIdx = activeIdx;
      this.loopSegIdx = loopIdx;

      if (activeIdx >= 0) {
        const isLoop = loopIdx === activeIdx;
        const segEl = this.elPage.querySelector(`.ab-seg[data-seg-idx="${activeIdx}"]`);
        const rowEl = this.elPage.querySelector(`.ab-line-row[data-row-idx="${activeIdx}"]`);
        if (segEl) {
          segEl.classList.add('active');
          segEl.classList.toggle('looping', isLoop);
        }
        if (rowEl) {
          rowEl.classList.add('active');
          rowEl.classList.toggle('looping', isLoop);
        }

        // 若紧邻后续句子是关联到本句的双语译文句，同步点亮柔和伴随高亮
        if (this.chapter && this.chapter.segments) {
          for (
            let k = activeIdx + 1;
            k < Math.min(this.chapter.segments.length, activeIdx + 6);
            k++
          ) {
            if (this.chapter.segments[k].companionOf === activeIdx) {
              const compEl = this.elPage.querySelector(`.ab-seg[data-seg-idx="${k}"]`);
              if (compEl) {
                compEl.classList.add('companion-active');
                this._companionEls.push(compEl);
              }
            }
          }
        }

        if (allowAutoScroll && Date.now() >= this._manualScrollUntil) {
          this.scrollToSegment(activeIdx, false);
        }
      }
      this._updateFollowBtnVisibility();
    }

    scrollToSegment(segIdx, flash = false) {
      if (segIdx < 0) return;
      const target =
        this.elPage.querySelector(`.ab-line-row[data-row-idx="${segIdx}"]`) ||
        this.elPage.querySelector(`.ab-seg[data-seg-idx="${segIdx}"]`);
      if (!target) return;

      const containerRect = this.elScroll.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const relTop = targetRect.top - containerRect.top;

      // 当目标离开舒适阅读视区（上方 18% ~ 下方 72%）或强制跳转时才滚动，避免频繁微抖
      if (flash || relTop < containerRect.height * 0.18 || relTop > containerRect.height * 0.72) {
        const desiredTop =
          this.elScroll.scrollTop + relTop - containerRect.height * 0.36;
        this._programmaticScroll = true;
        this.elScroll.scrollTo({
          top: Math.max(0, desiredTop),
          behavior: 'smooth',
        });
        setTimeout(() => {
          this._programmaticScroll = false;
        }, 420);
      }

      if (flash) {
        const segSpan =
          this.elPage.querySelector(`.ab-seg[data-seg-idx="${segIdx}"]`) || target;
        segSpan.classList.remove('flash-locate');
        void segSpan.offsetWidth;
        segSpan.classList.add('flash-locate');
      }
    }

    restoreScrollRatio(ratio) {
      if (!ratio || ratio <= 0) return;
      setTimeout(() => {
        const max = this.elScroll.scrollHeight - this.elScroll.clientHeight;
        if (max > 0) {
          this._programmaticScroll = true;
          this.elScroll.scrollTop = max * ratio;
          setTimeout(() => {
            this._programmaticScroll = false;
          }, 150);
        }
      }, 60);
    }
  }

  ns.ReaderViewUI = ReaderViewUI;
})(window.ABPlayer);
