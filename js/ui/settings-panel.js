/* ==========================================================================
   js/ui/settings-panel.js — 阅读排版偏好设置面板（主题、字体、字号、行距、视图模式）
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  class SettingsPanelUI {
    constructor(callbacks) {
      this.cb = callbacks || {};
      this.elPopover = document.getElementById('settingsPopover');
      this.elBtnToggle = document.getElementById('btnSettingsToggle');
      this.elFontSizeLabel = document.getElementById('lblFontSize');

      this.prefs = ns.Storage.loadPrefs();
      this._bindEvents();
      this.applyAll();
    }

    _bindEvents() {
      this.elBtnToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        this.elPopover.classList.toggle('open');
      });

      document.addEventListener('click', (e) => {
        if (
          this.elPopover.classList.contains('open') &&
          !this.elPopover.contains(e.target) &&
          e.target !== this.elBtnToggle
        ) {
          this.elPopover.classList.remove('open');
        }
      });

      // 主题按钮组
      this._bindSegmented('data-set-theme', (val) => {
        this.prefs = ns.Storage.savePrefs({ theme: val });
        this.applyAll();
      });

      // 字体按钮组
      this._bindSegmented('data-set-font', (val) => {
        this.prefs = ns.Storage.savePrefs({ fontFamily: val });
        this.applyAll();
      });

      // 行高按钮组
      this._bindSegmented('data-set-lh', (val) => {
        this.prefs = ns.Storage.savePrefs({ lineHeight: Number(val) });
        this.applyAll();
      });

      // 版心宽度按钮组
      this._bindSegmented('data-set-width', (val) => {
        this.prefs = ns.Storage.savePrefs({ maxWidth: Number(val) });
        this.applyAll();
      });

      // 字幕视图模式（段落书本流 vs 逐行台本）
      this._bindSegmented('data-set-view', (val) => {
        this.prefs = ns.Storage.savePrefs({ viewMode: val });
        this.applyAll();
        if (this.cb.onViewModeChange) this.cb.onViewModeChange(val);
      });

      // 字号加减
      document.getElementById('btnFontSmaller')?.addEventListener('click', () => {
        const next = Math.max(14, (this.prefs.fontSize || 19) - 1);
        this.prefs = ns.Storage.savePrefs({ fontSize: next });
        this.applyAll();
      });

      document.getElementById('btnFontLarger')?.addEventListener('click', () => {
        const next = Math.min(32, (this.prefs.fontSize || 19) + 1);
        this.prefs = ns.Storage.savePrefs({ fontSize: next });
        this.applyAll();
      });

      // 时间戳与译文遮罩开关
      const chkTs = document.getElementById('chkShowTimestamps');
      if (chkTs) {
        chkTs.checked = Boolean(this.prefs.showTimestamps);
        chkTs.addEventListener('change', () => {
          this.prefs = ns.Storage.savePrefs({ showTimestamps: chkTs.checked });
          this.applyAll();
        });
      }

      const chkMask = document.getElementById('chkMaskSubtext');
      if (chkMask) {
        chkMask.checked = Boolean(this.prefs.maskSubtext);
        chkMask.addEventListener('change', () => {
          this.prefs = ns.Storage.savePrefs({ maskSubtext: chkMask.checked });
          this.applyAll();
        });
      }
    }

    _bindSegmented(attrName, onSelect) {
      const btns = Array.from(this.elPopover.querySelectorAll(`[${attrName}]`));
      for (const b of btns) {
        b.addEventListener('click', () => {
          onSelect(b.getAttribute(attrName));
        });
      }
    }

    _syncSegmentedActive(attrName, currentVal) {
      const btns = Array.from(this.elPopover.querySelectorAll(`[${attrName}]`));
      for (const b of btns) {
        b.classList.toggle('active', String(b.getAttribute(attrName)) === String(currentVal));
      }
    }

    applyAll() {
      const root = document.documentElement;
      const p = this.prefs;

      root.setAttribute('data-theme', p.theme || 'sepia');
      root.style.setProperty(
        '--reader-font-family',
        p.fontFamily === 'sans' ? 'var(--font-sans)' : 'var(--font-serif)'
      );
      root.style.setProperty('--reader-font-size', `${p.fontSize || 19}px`);
      root.style.setProperty('--reader-line-height', String(p.lineHeight || 1.95));
      root.style.setProperty('--reader-max-width', `${p.maxWidth || 740}px`);

      document.body.classList.toggle('hide-timestamps', !p.showTimestamps);
      document.body.classList.toggle('mask-subtext', Boolean(p.maskSubtext));

      if (this.elFontSizeLabel) {
        this.elFontSizeLabel.textContent = `${p.fontSize || 19}px`;
      }

      this._syncSegmentedActive('data-set-theme', p.theme);
      this._syncSegmentedActive('data-set-font', p.fontFamily);
      this._syncSegmentedActive('data-set-lh', p.lineHeight);
      this._syncSegmentedActive('data-set-width', p.maxWidth);
      this._syncSegmentedActive('data-set-view', p.viewMode);
    }
  }

  ns.SettingsPanelUI = SettingsPanelUI;
})(window.ABPlayer);
