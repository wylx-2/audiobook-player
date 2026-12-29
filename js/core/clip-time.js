/* 从原文或译文选区查找实际播放时间，不改动书页的切分和绑定。 */
window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const normalize = s => ns.Aligner.normalizeForMatch(s || '');

  function excerpt(text, lo, hi) {
    let start = 0, end = text.length, pos = 0, cursor = 0;
    for (const ch of text) {
      const n = normalize(ch).length;
      if (n && pos === lo && lo) start = cursor;
      if (n && pos === hi) { end = cursor; break; }
      pos += n;
      cursor += ch.length;
    }
    return text.slice(start, end).trim();
  }

  // 跳转和高亮共用同一个时间轴。一个时间段可能跨句，也可能有多句译文。
  function resolve(segments, timeline, selection, active, offset) {
    const spans = [];
    if (!selection) {
      if (!active) return null;
      const text = (active.pieces || [{ idx: active.idx }]).map(p => {
        const s = segments[p.idx];
        const main = p.total ? excerpt(s.text, p.lo, p.hi) : s.text;
        return [main, s.subText].filter(Boolean).join('\n');
      }).join(' ');
      return { text, start: active.start + offset, end: active.end + offset, estimated: false };
    }

    const selected = new Map(selection.parts.map(p => [p.idx, p]));
    for (const item of timeline) {
      const pieces = item.pieces || [{ idx: item.idx }];
      const sizes = pieces.map(p => p.total ? p.hi - p.lo : normalize(segments[p.idx].text).length || 1);
      const total = sizes.reduce((a, b) => a + b, 0);
      let cursor = 0;
      for (let i = 0; i < pieces.length; i++) {
        const p = pieces[i], seg = segments[p.idx];
        const match = (idx, slice) => {
          const part = selected.get(idx);
          if (!part) return;
          const whole = normalize(segments[idx].text);
          let a = normalize(part.text.slice(0, part.from)).length;
          let b = normalize(part.text.slice(0, part.to)).length;
          // 纯字幕模式的第二行可能是译文；无独立时间戳时沿用本条字幕。
          if (a >= whole.length || b <= a) { a = 0; b = whole.length || 1; }
          const lo = slice?.lo ?? 0, hi = slice?.hi ?? (whole.length || 1);
          if (a >= hi || b <= lo) return;
          const unit = (item.end - item.start) / total;
          const at = n => item.start + (cursor + sizes[i] * (n - lo) / (hi - lo)) * unit;
          spans.push({ start: at(Math.max(a, lo)), end: at(Math.min(b, hi)),
            fullStart: item.start, fullEnd: item.end });
        };
        match(p.idx, p);
        for (const idx of seg.links || []) match(idx, p.translation?.idx === idx ? p.translation : null);
        for (let j = seg.idx + 1; segments[j]?.manualJoin && segments[j].companionOf === seg.idx; j++) {
          match(j, null);
        }
        cursor += sizes[i];
      }
    }
    if (!spans.length) return { text: selection.text };
    const start = Math.min(...spans.map(x => x.start)) + offset;
    const end = Math.max(...spans.map(x => x.end)) + offset;
    const fullStart = Math.min(...spans.map(x => x.fullStart)) + offset;
    const fullEnd = Math.max(...spans.map(x => x.fullEnd)) + offset;
    return { text: selection.text, start, end, fullStart, fullEnd,
      estimated: start - fullStart > 0.001 || fullEnd - end > 0.001 };
  }

  function clock(seconds) {
    const ms = Math.round(seconds * 1000);
    return [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
      .map(n => String(n).padStart(2, '0')).join(':') + '.' + String(ms % 1000).padStart(3, '0');
  }

  function seconds(value) {
    const m = /^(?:(?:(\d+):)?(\d{1,2}):)?(\d+)(?:[.,](\d{1,3}))?$/.exec(value.trim());
    if (!m || +m[2] >= 60 || (m[2] && +m[3] >= 60)) return NaN;
    return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] + '.' + (m[4] || 0));
  }

  ns.ClipTime = { resolve, clock, seconds };
})(window.ABPlayer);
