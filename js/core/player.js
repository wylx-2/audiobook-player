/* ==========================================================================
   js/core/player.js — 音频同步播放核心（毫秒级句段定位、单句循环、倍速、字幕偏移）
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  function formatClock(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const total = Math.floor(sec);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  /**
   * 修正本地文件 MIME 类型（Windows 下 .m4b 常为空或 audio/x-m4b，直接交给 <audio> 会报格式不支持；
   * 使用零拷贝 Blob.slice 强制声明为标准 audio/mp4 后浏览器即可原生硬解 AAC/MP4 容器）
   */
  function createPlayableObjectUrl(file) {
    const name = (file.name || '').toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    const mimeByExt = {
      m4b: 'audio/mp4',
      m4a: 'audio/mp4',
      mp4: 'audio/mp4',
      aac: 'audio/aac',
      mp3: 'audio/mpeg',
      flac: 'audio/flac',
      wav: 'audio/wav',
      ogg: 'audio/ogg',
      oga: 'audio/ogg',
      opus: 'audio/ogg',
      webm: 'audio/webm',
    };
    const targetMime = mimeByExt[ext];
    if (targetMime && file.type !== targetMime) {
      const typedBlob = file.slice(0, file.size, targetMime);
      return URL.createObjectURL(typedBlob);
    }
    return URL.createObjectURL(file);
  }

  class AudioSyncController {
    constructor(callbacks) {
      this.cb = callbacks || {};
      this.audio = new Audio();
      this.audio.preload = 'metadata';

      this.currentTrack = null;
      this.segments = [];
      this.timedSegments = [];
      this.subtitleOffset = 0; // 秒：正数表示字幕延后，负数表示字幕提前
      this.playbackRate = 1.0;

      this.activeSegIdx = -1;
      this.loopSegment = null; // { idx, start, end } | null
      this.activeClipStart = null;
      this.activeClipEnd = null;
      this._clipEndFired = false;
      this._rafId = null;

      this._bindAudioEvents();
    }

    _bindAudioEvents() {
      this.audio.addEventListener('play', () => {
        this._startRaf();
        if (this.cb.onPlayStateChange) this.cb.onPlayStateChange(true);
      });

      this.audio.addEventListener('pause', () => {
        this._stopRaf();
        this._emitSync();
        if (this.cb.onPlayStateChange) this.cb.onPlayStateChange(false);
      });

      this.audio.addEventListener('ended', () => {
        this._stopRaf();
        if (this.loopSegment) {
          this.seekToSegment(this.loopSegment, true);
          return;
        }
        if (this.cb.onPlayStateChange) this.cb.onPlayStateChange(false);
        if (this.cb.onEnded) this.cb.onEnded();
      });

      this.audio.addEventListener('loadedmetadata', () => {
        this.audio.playbackRate = this.playbackRate;
        this._emitSync();
      });

      this.audio.addEventListener('timeupdate', () => {
        if (this.audio.paused) {
          this._emitSync();
        }
      });

      this.audio.addEventListener('error', () => {
        const err = this.audio.error;
        if (err && this.currentTrack && this.cb.onError) {
          this.cb.onError(err, this.currentTrack);
        }
      });
    }

    _startRaf() {
      this._stopRaf();
      const tick = () => {
        this._checkLoopBoundary();
        this._emitSync();
        if (!this.audio.paused) {
          this._rafId = requestAnimationFrame(tick);
        }
      };
      this._rafId = requestAnimationFrame(tick);
    }

    _stopRaf() {
      if (this._rafId !== null) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
    }

    setChapterSegments(segments, preserveLoopIdx = -1) {
      this.segments = segments || [];
      this.timedSegments = this.segments.filter(
        (s) => s.start !== null && s.end !== null
      );
      this.activeSegIdx = -1;
      if (preserveLoopIdx >= 0 && this.segments[preserveLoopIdx]?.start !== null) {
        this.loopSegment = this.segments[preserveLoopIdx];
      } else {
        this.loopSegment = null;
      }
      this._emitSync(true);
    }

    refreshSyncNow() {
      this._emitSync(true);
    }

    setClipBounds(clipStart, clipEnd) {
      this.activeClipStart = Number.isFinite(clipStart) ? clipStart : null;
      this.activeClipEnd = Number.isFinite(clipEnd) ? clipEnd : null;
      const eff = this.getEffectiveTime();
      this._clipEndFired =
        Number.isFinite(this.activeClipEnd) && this.activeClipEnd > 0
          ? eff >= this.activeClipEnd
          : false;
    }

    loadTrack(track, offsetSec = 0, autoPlay = false, startTime = 0, chapterClip = null) {
      this.pause();
      this.loopSegment = null;
      this.subtitleOffset = Number(offsetSec) || 0;
      const cs =
        chapterClip && Number.isFinite(chapterClip.clipStart)
          ? chapterClip.clipStart
          : track && Number.isFinite(track.clipStart)
            ? track.clipStart
            : null;
      const ce =
        chapterClip && Number.isFinite(chapterClip.clipEnd)
          ? chapterClip.clipEnd
          : track && Number.isFinite(track.clipEnd)
            ? track.clipEnd
            : null;
      this.activeClipStart = cs;
      this.activeClipEnd = ce;
      this._clipEndFired = false;

      if (!track) {
        this.currentTrack = null;
        this.audio.removeAttribute('src');
        this.audio.load();
        this._emitSync();
        return;
      }

      if (!track.objectUrl && track.file) {
        if (track.sharedMedia) {
          if (!track.sharedMedia.objectUrl) {
            track.sharedMedia.objectUrl = createPlayableObjectUrl(track.file);
          }
          track.objectUrl = track.sharedMedia.objectUrl;
        } else {
          track.objectUrl = createPlayableObjectUrl(track.file);
        }
      }

      const initialSeek =
        startTime > 0
          ? startTime
          : Number.isFinite(this.activeClipStart) && this.activeClipStart > 0
            ? this.activeClipStart
            : 0;

      const sameSrc =
        this.currentTrack &&
        track.objectUrl &&
        this.currentTrack.objectUrl === track.objectUrl &&
        this.audio.readyState >= 1;

      this.currentTrack = track;
      this.audio.playbackRate = this.playbackRate;

      if (sameSrc) {
        this.audio.currentTime = initialSeek;
        this._emitSync();
        if (autoPlay) {
          this.play();
        }
        return;
      }

      this.audio.src = track.objectUrl || '';

      const onReady = () => {
        this.audio.removeEventListener('loadedmetadata', onReady);
        if (initialSeek > 0 && initialSeek < (this.audio.duration || Infinity)) {
          this.audio.currentTime = initialSeek;
        }
        this._emitSync();
        if (autoPlay) {
          this.play();
        }
      };
      this.audio.addEventListener('loadedmetadata', onReady);
      this.audio.load();
    }

    hasTrack() {
      return Boolean(this.currentTrack && this.currentTrack.objectUrl);
    }

    play() {
      if (!this.hasTrack()) return;
      this.audio.play().catch((err) => {
        console.warn('播放被阻止:', err);
      });
    }

    pause() {
      if (!this.audio.paused) {
        this.audio.pause();
      }
    }

    togglePlay() {
      if (!this.hasTrack()) return;
      if (this.audio.paused) {
        this.play();
      } else {
        this.pause();
      }
    }

    seek(sec) {
      if (!this.hasTrack()) return;
      const dur = this.audio.duration || 0;
      const clamped = Math.max(0, dur ? Math.min(sec, dur) : sec);
      this.audio.currentTime = clamped;
      this._clipEndFired =
        Number.isFinite(this.activeClipEnd) && this.activeClipEnd > 0
          ? this.getEffectiveTime() >= this.activeClipEnd
          : false;
      this._emitSync();
    }

    seekRelative(deltaSec) {
      if (!this.hasTrack()) return;
      this.seek((this.audio.currentTime || 0) + deltaSec);
    }

    seekToSegment(seg, autoPlay = true) {
      if (!seg || seg.start === null || !this.hasTrack()) return;
      if (this.loopSegment && this.loopSegment.idx !== seg.idx) {
        // 若处于单句循环模式，点击新句子时自动将循环焦点切到新句
        this.loopSegment = seg;
      }
      const targetAudioTime = Math.max(0, seg.start + this.subtitleOffset);
      this.seek(targetAudioTime);
      if (autoPlay) {
        this.play();
      }
    }

    stepSentence(direction) {
      if (!this.timedSegments.length || !this.hasTrack()) return null;
      const eff = this.getEffectiveTime();
      let curPos = this.timedSegments.findIndex((s) => s.idx === this.activeSegIdx);
      if (curPos === -1) {
        // 若当前处于静音间隙，找最近的一句
        curPos = this.timedSegments.findIndex((s) => s.start > eff);
        if (curPos === -1) curPos = this.timedSegments.length - 1;
        else if (direction < 0) curPos = Math.max(0, curPos - 1);
        else curPos = Math.max(0, curPos - 1);
      }
      const nextPos = Math.max(
        0,
        Math.min(this.timedSegments.length - 1, curPos + direction)
      );
      const target = this.timedSegments[nextPos];
      if (target) {
        this.seekToSegment(target, true);
      }
      return target;
    }

    toggleSentenceLoop() {
      if (!this.hasTrack() || !this.timedSegments.length) return null;
      if (this.loopSegment) {
        this.loopSegment = null;
        this._emitSync();
        return null;
      }
      let target = this.segments.find((s) => s.idx === this.activeSegIdx && s.start !== null);
      if (!target) {
        const eff = this.getEffectiveTime();
        target =
          this.timedSegments.find((s) => s.end >= eff) ||
          this.timedSegments[this.timedSegments.length - 1];
      }
      if (target) {
        this.loopSegment = target;
        if (this.audio.paused) {
          this.seekToSegment(target, true);
        } else {
          this._emitSync();
        }
      }
      return this.loopSegment;
    }

    setPlaybackRate(rate) {
      const r = Number(rate) || 1.0;
      this.playbackRate = r;
      this.audio.playbackRate = r;
    }

    adjustSubtitleOffset(delta) {
      this.subtitleOffset = Math.round((this.subtitleOffset + delta) * 10) / 10;
      this._emitSync();
      return this.subtitleOffset;
    }

    setSubtitleOffset(val) {
      this.subtitleOffset = Math.round((Number(val) || 0) * 10) / 10;
      this._emitSync();
      return this.subtitleOffset;
    }

    getEffectiveTime() {
      return (this.audio.currentTime || 0) - this.subtitleOffset;
    }

    _checkLoopBoundary() {
      if (!this.hasTrack()) return;
      if (this.loopSegment) {
        const eff = this.getEffectiveTime();
        if (eff >= this.loopSegment.end + 0.04) {
          this.audio.currentTime = Math.max(0, this.loopSegment.start + this.subtitleOffset);
        }
        return;
      }
      // 单文件多章节 M4B（或单文件 M4B 对齐多章 EPUB）：自然播放到达当前章节 clipEnd 时自动翻到下一章
      if (this.currentTrack && Number.isFinite(this.activeClipEnd) && this.activeClipEnd > 0) {
        const eff = this.getEffectiveTime();
        if (eff < this.activeClipEnd - 0.05) {
          this._clipEndFired = false;
        } else if (!this._clipEndFired && eff >= this.activeClipEnd && eff <= this.activeClipEnd + 3.0) {
          this._clipEndFired = true;
          this.pause();
          if (this.cb.onEnded) this.cb.onEnded();
        }
      }
    }

    _findActiveSegIdx(effTime) {
      if (this.loopSegment) {
        return this.loopSegment.idx;
      }
      const list = this.timedSegments;
      if (!list.length) return -1;

      // 二分查找最后一个 start <= effTime 的句段
      let lo = 0;
      let hi = list.length - 1;
      let candidate = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid].start <= effTime + 0.03) {
          candidate = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (candidate === -1) return -1;
      const seg = list[candidate];
      if (effTime <= seg.end + 0.12) {
        return seg.idx;
      }
      return -1;
    }

    _emitSync(forceChanged = false) {
      const currentTime = this.audio.currentTime || 0;
      const duration = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
      const effectiveTime = this.getEffectiveTime();
      const prevIdx = this.activeSegIdx;
      this.activeSegIdx = this._findActiveSegIdx(effectiveTime);

      if (this.cb.onTimeSync) {
        this.cb.onTimeSync({
          currentTime,
          duration,
          effectiveTime,
          activeSegIdx: this.activeSegIdx,
          segChanged: forceChanged || prevIdx !== this.activeSegIdx,
          forceHighlightRefresh: Boolean(forceChanged),
          loopSegIdx: this.loopSegment ? this.loopSegment.idx : -1,
          offset: this.subtitleOffset,
          clipStart: this.activeClipStart,
          clipEnd: this.activeClipEnd,
        });
      }
    }
  }

  ns.Player = {
    AudioSyncController,
    formatClock,
  };
})(window.ABPlayer);
