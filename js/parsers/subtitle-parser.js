/* ==========================================================================
   js/parsers/subtitle-parser.js — SRT / VTT / LRC / TXT 解析与自然段落聚合
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const SRT_TIME_RE =
    /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
  const LRC_TAG_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const TXT_TS_LINE_RE =
    /^\[(?:(\d{1,2}):)?(\d{2}):(\d{2})\s*-\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})\]\s*(.+)$/;

  function stripBom(str) {
    return str && str.charCodeAt(0) === 0xfeff ? str.slice(1) : (str || '');
  }

  function hmsToSec(h, m, s, msStr) {
    const ms = Number(String(msStr).padEnd(3, '0').slice(0, 3));
    return Number(h) * 3600 + Number(m) * 60 + Number(s) + ms / 1000;
  }

  /**
   * 解析 .srt 或 .vtt
   */
  function parseSrt(raw) {
    const text = stripBom(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = text.split(/\n{2,}/);
    const cues = [];

    for (const block of blocks) {
      const lines = block
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (!lines.length || lines[0].toUpperCase() === 'WEBVTT') continue;

      let timeLineIdx = -1;
      let match = null;
      for (let i = 0; i < Math.min(3, lines.length); i++) {
        const m = SRT_TIME_RE.exec(lines[i]);
        if (m) {
          timeLineIdx = i;
          match = m;
          break;
        }
      }
      if (timeLineIdx === -1 || !match) continue;

      const bodyLines = lines
        .slice(timeLineIdx + 1)
        .map((l) => l.replace(/<[^>]+>/g, '').trim())
        .filter(Boolean);
      if (!bodyLines.length) continue;

      const start = hmsToSec(match[1], match[2], match[3], match[4]);
      let end = hmsToSec(match[5], match[6], match[7], match[8]);
      if (end <= start) end = start + 0.5;

      cues.push({
        start,
        end,
        text: bodyLines[0],
        subText: bodyLines.length > 1 ? bodyLines.slice(1).join(' ') : '',
      });
    }

    cues.sort((a, b) => a.start - b.start);
    return cues;
  }

  /**
   * 解析 .lrc（兼容空白静音清屏行与同时间戳双语行）
   */
  function parseLrc(raw) {
    const lines = stripBom(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const rawItems = [];

    for (const line of lines) {
      LRC_TAG_RE.lastIndex = 0;
      const times = [];
      let lastIdx = 0;
      let m;
      while ((m = LRC_TAG_RE.exec(line)) !== null) {
        const mins = Number(m[1]);
        const secs = Number(m[2]);
        const fracStr = m[3] || '0';
        const frac =
          fracStr.length === 3 ? Number(fracStr) / 1000 : Number(fracStr.padEnd(2, '0')) / 100;
        times.push(mins * 60 + secs + frac);
        lastIdx = m.index + m[0].length;
      }
      if (!times.length) continue;

      const content = line.slice(lastIdx).trim();
      for (const t of times) {
        rawItems.push({ time: t, text: content });
      }
    }

    rawItems.sort((a, b) => a.time - b.time);

    // 合并同时间戳双语行，并用空白清屏时间戳确定上一句的结束时间
    const cues = [];
    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      if (!item.text) {
        // 空白清屏行：收束上一句的结束时间
        if (cues.length > 0 && cues[cues.length - 1]._explicitEnd !== true) {
          cues[cues.length - 1].end = Math.max(cues[cues.length - 1].start + 0.2, item.time);
          cues[cues.length - 1]._explicitEnd = true;
        }
        continue;
      }

      if (/^(（無音声|【無音声|\(no speech)/i.test(item.text) && rawItems.length <= 2) {
        continue;
      }

      const prev = cues[cues.length - 1];
      if (prev && Math.abs(prev.start - item.time) < 0.03) {
        // 同时间戳双语行
        prev.subText = prev.subText ? prev.subText + ' ' + item.text : item.text;
        continue;
      }

      if (prev && prev._explicitEnd !== true) {
        prev.end = Math.max(prev.start + 0.2, item.time);
      }

      cues.push({
        start: item.time,
        end: item.time + 4.0,
        text: item.text,
        subText: '',
      });
    }

    for (const c of cues) {
      delete c._explicitEnd;
    }
    return cues;
  }

  /**
   * 解析 .txt 纯文本（若含 [MM:SS - MM:SS] 前缀则自动还原时间轴！）
   */
  function parseTxtToSegments(raw) {
    const lines = stripBom(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const segments = [];

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('# ')) continue;

      const m = TXT_TS_LINE_RE.exec(line);
      if (m) {
        const start = Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        let end = Number(m[4] || 0) * 3600 + Number(m[5]) * 60 + Number(m[6]);
        if (end <= start) end = start + 1.0;
        segments.push({
          idx: segments.length,
          id: 'seg-' + segments.length,
          text: m[7].trim(),
          subText: '',
          start,
          end,
        });
      } else {
        segments.push({
          idx: segments.length,
          id: 'seg-' + segments.length,
          text: line,
          subText: '',
          start: null,
          end: null,
        });
      }
    }
    return segments;
  }

  function cuesToSegments(cues) {
    return cues.map((c, idx) => ({
      idx,
      id: 'seg-' + idx,
      text: c.text,
      subText: c.subText || '',
      start: c.start,
      end: c.end,
    }));
  }

  /**
   * 将零散字幕句子智能聚合为自然阅读段落（电子书段落流视图使用）
   */
  function groupSegmentsIntoParagraphs(segments) {
    const paragraphs = [];
    let current = [];
    let charCount = 0;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const prev = current[current.length - 1];

      if (prev) {
        const timeGap =
          seg.start !== null && prev.end !== null ? seg.start - prev.end : 0;
        const prevEndedSentence = /[。！？!?…—」』）”"']$/.test(prev.text);
        const speakerSwitch = /^[「『（(【]/.test(seg.text) && prevEndedSentence;

        if (
          timeGap > 1.8 ||
          speakerSwitch ||
          (charCount >= 115 && prevEndedSentence) ||
          current.length >= 6
        ) {
          paragraphs.push(current);
          current = [];
          charCount = 0;
        }
      }

      current.push(seg);
      charCount += seg.text.length;
    }

    if (current.length) {
      paragraphs.push(current);
    }
    return paragraphs;
  }

  ns.SubtitleParser = {
    parseSrt,
    parseLrc,
    parseTxtToSegments,
    cuesToSegments,
    groupSegmentsIntoParagraphs,
  };
})(window.ABPlayer);
