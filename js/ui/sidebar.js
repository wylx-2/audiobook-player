/* ==========================================================================
   js/ui/sidebar.js — 左侧抽屉组件（书籍信息、章节目录、全文搜索、书签管理）
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  class SidebarUI {
    constructor(callbacks) {
      this.cb = callbacks || {};
      this.elSidebar = document.getElementById('sidebar');
      this.elCover = document.getElementById('bookCoverThumb');
      this.elTitle = document.getElementById('bookTitle');
      this.elAuthor = document.getElementById('bookAuthor');

      this.tabs = Array.from(document.querySelectorAll('.sidebar-tab'));
      this.panels = {
        toc: document.getElementById('panelToc'),
        search: document.getElementById('panelSearch'),
        bookmarks: document.getElementById('panelBookmarks'),
        voice: document.getElementById('panelVoice'),
      };

      this.elTocList = document.getElementById('tocList');
      this.elSearchInput = document.getElementById('searchInput');
      this.elSearchStats = document.getElementById('searchStats');
      this.elSearchResults = document.getElementById('searchResults');
      this.elBookmarkList = document.getElementById('bookmarkList');

      this.book = null;
      this.currentChapterIdx = 0;
      this.completedSet = new Set();
      this._searchTimer = null;

      this._bindEvents();
    }

    _bindEvents() {
      for (const tab of this.tabs) {
        tab.addEventListener('click', () => {
          this.switchTab(tab.getAttribute('data-tab'));
        });
      }

      this.elSearchInput.addEventListener('input', () => {
        clearTimeout(this._searchTimer);
        this._searchTimer = setTimeout(() => {
          this._runSearch();
        }, 160);
      });
    }

    toggleCollapse() {
      this.elSidebar.classList.toggle('collapsed');
    }

    openTab(tabName) {
      this.elSidebar.classList.remove('collapsed');
      this.switchTab(tabName);
      if (tabName === 'search') {
        setTimeout(() => this.elSearchInput.focus(), 40);
      }
    }

    switchTab(tabName) {
      for (const t of this.tabs) {
        t.classList.toggle('active', t.getAttribute('data-tab') === tabName);
      }
      for (const [key, panel] of Object.entries(this.panels)) {
        panel.classList.toggle('active', key === tabName);
      }
    }

    setBook(book, completedChapters = []) {
      this.book = book;
      this.completedSet = new Set(completedChapters || []);

      if (!book) {
        this.elTitle.textContent = '未加载书籍';
        this.elAuthor.textContent = '支持 EPUB 电子书与有声书目录';
        this.elCover.innerHTML = '📖';
        this.elTocList.innerHTML = '';
        this.elSearchResults.innerHTML = '';
        this.elSearchStats.textContent = '';
        this.elBookmarkList.innerHTML = '';
        return;
      }

      this.elTitle.textContent = book.title || '未命名书籍';
      const trackCount = (book.audioTracks || []).length;
      const subInfo = book.author
        ? book.author
        : `${book.chapters.length} 章` + (trackCount ? ` · ${trackCount} 音轨` : '');
      this.elAuthor.textContent = subInfo;

      if (book.coverUrl) {
        this.elCover.innerHTML = '';
        const img = document.createElement('img');
        img.src = book.coverUrl;
        img.alt = 'cover';
        img.className = 'book-cover-thumb';
        this.elCover.replaceWith(img);
        img.id = 'bookCoverThumb';
        this.elCover = img;
      } else {
        if (this.elCover.tagName === 'IMG') {
          const div = document.createElement('div');
          div.id = 'bookCoverThumb';
          div.className = 'book-cover-thumb';
          div.textContent = book.mode === 'epub' ? '📕' : '🎧';
          this.elCover.replaceWith(div);
          this.elCover = div;
        } else {
          this.elCover.textContent = book.mode === 'epub' ? '📕' : '🎧';
        }
      }

      this.renderToc();
      this._runSearch();
    }

    markCompleted(chapterIndex) {
      this.completedSet.add(chapterIndex);
      this.renderToc();
    }

    setActiveChapter(chapterIndex) {
      this.currentChapterIdx = chapterIndex;
      const items = Array.from(this.elTocList.querySelectorAll('.toc-item'));
      for (const it of items) {
        const idx = Number(it.getAttribute('data-ch-idx'));
        const active = idx === chapterIndex;
        it.classList.toggle('active', active);
        if (active) {
          it.scrollIntoView({ block: 'nearest' });
        }
      }
    }

    renderToc() {
      this.elTocList.innerHTML = '';
      if (!this.book || !this.book.chapters.length) return;

      let lastGroup = null;
      const frag = document.createDocumentFragment();

      for (const ch of this.book.chapters) {
        if (ch.group && ch.group !== lastGroup) {
          lastGroup = ch.group;
          const grpEl = document.createElement('div');
          grpEl.className = 'toc-group-title';
          grpEl.textContent = ch.group;
          frag.appendChild(grpEl);
        }

        const item = document.createElement('div');
        item.className = 'toc-item' + (ch.index === this.currentChapterIdx ? ' active' : '');
        item.setAttribute('data-ch-idx', String(ch.index));

        const titleSpan = document.createElement('span');
        titleSpan.className = 'toc-item-title';
        titleSpan.textContent = ch.title;
        titleSpan.title = ch.title;
        item.appendChild(titleSpan);

        const badges = document.createElement('span');
        badges.className = 'toc-badges';

        if (ch.audioTrackId) {
          const b = document.createElement('span');
          b.className = 'badge badge-audio';
          b.textContent = ch.alignedCount > 0 ? '♪同步' : '♪音频';
          badges.appendChild(b);
        }

        if (this.completedSet.has(ch.index)) {
          const done = document.createElement('span');
          done.className = 'badge';
          done.textContent = '✓';
          done.title = '已读完';
          badges.appendChild(done);
        }

        item.appendChild(badges);
        item.addEventListener('click', () => {
          if (this.cb.onSelectChapter) this.cb.onSelectChapter(ch.index);
        });
        frag.appendChild(item);
      }

      this.elTocList.appendChild(frag);
    }

    _runSearch() {
      const q = this.elSearchInput.value.trim();
      this.elSearchResults.innerHTML = '';
      if (!this.book || !q) {
        this.elSearchStats.textContent = this.book ? '输入关键词检索全书/全部台词' : '';
        return;
      }

      const res = ns.Search.searchBook(this.book, q);
      this.elSearchStats.textContent = res.truncated
        ? `共找到 ${res.totalMatches} 处（仅展示前 ${res.items.length} 条）`
        : `共找到 ${res.totalMatches} 处匹配`;

      const frag = document.createDocumentFragment();
      for (const hit of res.items) {
        const card = document.createElement('div');
        card.className = 'list-card';

        const header = document.createElement('div');
        header.className = 'list-card-header';

        const chSpan = document.createElement('span');
        chSpan.className = 'list-card-chapter';
        chSpan.textContent = hit.chapterTitle;
        header.appendChild(chSpan);

        if (hit.time !== null && hit.time !== undefined) {
          const tmSpan = document.createElement('span');
          tmSpan.textContent = ns.Player.formatClock(hit.time);
          header.appendChild(tmSpan);
        }

        const body = document.createElement('div');
        body.className = 'list-card-body';
        body.innerHTML = hit.snippetHtml;

        card.appendChild(header);
        card.appendChild(body);
        card.addEventListener('click', () => {
          if (this.cb.onJumpToSegment) {
            this.cb.onJumpToSegment(hit.chapterIndex, hit.segIdx, hit.time);
          }
        });
        frag.appendChild(card);
      }
      this.elSearchResults.appendChild(frag);
    }

    renderBookmarks(bookmarks) {
      this.elBookmarkList.innerHTML = '';
      if (!bookmarks || !bookmarks.length) {
        const empty = document.createElement('div');
        empty.className = 'search-stats';
        empty.textContent = '暂无书签。阅读时点击句子旁的 ★ 或按快捷键 B 即可收藏。';
        this.elBookmarkList.appendChild(empty);
        return;
      }

      const frag = document.createDocumentFragment();
      for (const bmk of bookmarks) {
        const card = document.createElement('div');
        card.className = 'list-card';

        const header = document.createElement('div');
        header.className = 'list-card-header';

        const chSpan = document.createElement('span');
        chSpan.className = 'list-card-chapter';
        const timePart =
          bmk.time !== null && bmk.time !== undefined
            ? ` · ${ns.Player.formatClock(bmk.time)}`
            : '';
        chSpan.textContent = `${bmk.chapterTitle}${timePart}`;
        header.appendChild(chSpan);

        const delBtn = document.createElement('button');
        delBtn.className = 'card-delete-btn';
        delBtn.textContent = '✕';
        delBtn.title = '删除书签';
        delBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.cb.onDeleteBookmark) this.cb.onDeleteBookmark(bmk.id);
        });
        header.appendChild(delBtn);

        const body = document.createElement('div');
        body.className = 'list-card-body';
        body.textContent = bmk.text;

        card.appendChild(header);
        card.appendChild(body);
        card.addEventListener('click', () => {
          if (this.cb.onJumpToSegment) {
            this.cb.onJumpToSegment(bmk.chapterIndex, bmk.segIdx, bmk.time);
          }
        });
        frag.appendChild(card);
      }
      this.elBookmarkList.appendChild(frag);
    }
  }

  ns.SidebarUI = SidebarUI;
})(window.ABPlayer);
