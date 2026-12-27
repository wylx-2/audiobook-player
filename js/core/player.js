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

  // 书页、校对列表和进度预览使用同一边界。相邻字幕交接时优先新一句。
  function findTimedIndex(list, time) {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].start <= time + 1e-6) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && time < list[lo - 1].end ? lo - 1 : -1;
  }

  // 跨句的同一条字幕只入时间轴一次。保留字幕间的停顿，不用整句起止时间填满间隙。
  function timelineFor(segments) {
    const list = [];
    for (const s of segments) {
      if (s.parts?.length) {
        for (const part of s.parts) if (part.idx === s.idx) list.push(part);
      } else if (Number.isFinite(s.start) && s.end > s.start) list.push(s);
    }
    return list.sort((a, b) => a.start - b.start || Number(!!a.manualLock) - Number(!!b.manualLock));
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
      this.timedSegments = timelineFor(this.segments);
      this.activePart = null;
      this.activeSegIdx = -1;
      if (preserveLoopIdx >= 0 && Number.isFinite(this.segments[preserveLoopIdx]?.start)) {
        const seg = this.segments[preserveLoopIdx];
        this.loopSegment = seg.parts?.find(p => p.start === this.loopSegment?.start) || seg.parts?.[0] || seg;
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
      seg = seg.parts?.[0] || seg;
      if (this.loopSegment && this.loopSegment !== seg) {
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
      let curPos = this.activePart ? this.timedSegments.indexOf(this.activePart)
        : this.timedSegments.findIndex((s) => s.idx === this.activeSegIdx);
      if (curPos === -1) {
        // 停顿中向后回到刚读完的字幕，向前跳到下一条。
        const next = this.timedSegments.findIndex((s) => s.start > eff);
        curPos = (next < 0 ? this.timedSegments.length : next) - (direction > 0 ? 1 : 0);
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
      let target = this.activePart || this.segments.find((s) => s.idx === this.activeSegIdx && s.start !== null);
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
      const current = this.loopSegment || this.timedSegments[findTimedIndex(this.timedSegments, effTime)];
      this.activePart = current?.pieces ? current : null;
      return current?.idx ?? -1;
    }

    _emitSync(forceChanged = false) {
      const currentTime = this.audio.currentTime || 0;
      const duration = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
      const effectiveTime = this.getEffectiveTime();
      const prevIdx = this.activeSegIdx;
      const prevPart = this.activePart;
      this.activeSegIdx = this._findActiveSegIdx(effectiveTime);

      if (this.cb.onTimeSync) {
        this.cb.onTimeSync({
          currentTime,
          duration,
          effectiveTime,
          activeSegIdx: this.activeSegIdx,
          activePart: this.activePart,
          segChanged: forceChanged || prevIdx !== this.activeSegIdx || prevPart !== this.activePart,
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
    findTimedIndex,
    timelineFor,
    formatClock,
  };
})(window.ABPlayer);
