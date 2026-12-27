/* EPUB 段落配对和字幕边界细化。只产生本次播放的映射，不改变原文、书签编号或字幕。 */
window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  function blocksOf(segments) {
    const blocks = [];
    for (const s of segments) {
      const last = blocks[blocks.length - 1];
      if (s.blockIdx == null || !last || last[0].blockIdx !== s.blockIdx) blocks.push([s]);
      else last.push(s);
    }
    return blocks;
  }

  // 从整章的交替规律推断短台词的语种，避免「真的？」等短译文参与日文时间轴。
  function detectParagraphPairs(segments, mode) {
    const roles = new Map();
    if (mode !== 'ja' || !segments.some(s => s.blockIdx != null)) return roles;
    const blocks = blocksOf(segments);
    const scripts = blocks.map(block => ns.Aligner.analyzeScript(block.map(s => s.text).join('')));
    const evidence = scripts.map(({ kana, hanzi }) => kana ? 1 : hanzi >= 2 ? -1 : 0);
    // 在长篇稳定交替排版中，中文段里偶尔引用日语、整段省略号都沿用该章顺序。
    const hits = [0, 0];
    for (let i = 0; i + 1 < blocks.length; i++) {
      if (evidence[i] === 1 && evidence[i + 1] === -1) hits[i % 2]++;
    }
    const parity = Number(hits[1] > hits[0]);
    const regular = hits[parity] >= 5 && hits[parity] >= blocks.length * 0.40 && hits[1 - parity] <= hits[parity] * 0.02;
    const start = regular ? parity : 0;
    const nearby = k => evidence[k] === 1 && evidence[k + 1] === -1;
    for (let i = start; i + 1 < blocks.length; i++) {
      const context = nearby(i - 2) || nearby(i + 2);
      // 单语日文书里孤立的“先生”“東京駅”等短句也可能只有汉字。
      const direct = nearby(i) && (scripts[i + 1].hanzi >= 5 || context);
      const inferred = context && evidence[i + 1] !== 1 &&
        (evidence[i] === 1 || nearby(i + 4) || nearby(i - 4));
      if (!direct && !regular && !inferred) continue;
      for (const s of blocks[i]) roles.set(s.idx, false);
      for (const s of blocks[i + 1]) roles.set(s.idx, true);
      i++;
    }
    return roles;
  }

  // 在已定位的小窗口内回溯编辑距离，得到每个字幕边界对应的原文字位。
  // 只接受文本相近的窗口，限制矩阵大小，避免超长无标点段落占用过多内存。
  function alignCharacters(source, spoken, boundaries, breaks) {
    const n = source.length, m = spoken.length;
    if (!m || !n || Math.max(n, m) > 2400 || n * m > 900000 ||
        Math.min(n, m) < Math.max(n, m) * 0.55) return null;
    const w = m + 1;
    // 编辑距离相同时，让字幕边界优先落在原句末尾或逗号处。否则一个“私”
    // 对应“わたし”时，回溯容易把“わた”误塞到前一句里。
    const step = 4;
    const d = new Uint16Array((n + 1) * w);
    const path = new Uint8Array(d.length);
    for (let j = 1; j <= m; j++) d[j] = j * step;
    for (let i = 1; i <= n; i++) {
      const row = i * w;
      d[row] = i * step;
      for (let j = 1; j <= m; j++) {
        const k = row + j;
        const penalty = breaks[j] ? boundaries[i] : 0;
        const diag = d[k - w - 1] + (source[i - 1] === spoken[j - 1] ? 0 : step) + penalty;
        const left = d[k - 1] + step + penalty;
        const up = d[k - w] + step;
        d[k] = Math.min(diag, left, up);
        path[k] = diag === d[k] ? 0 : left === d[k] ? 1 : 2;
      }
    }
    const cuts = new Uint16Array(m + 1);
    const same = new Uint8Array(m);
    let i = n, j = m, edits = 0;
    while (i || j) {
      const move = path[i * w + j];
      if (i && j && move === 0) {
        if (source[i - 1] === spoken[j - 1]) same[j - 1] = 1;
        else edits++;
        cuts[j--] = i--;
      } else {
        if (i && (!j || move === 2)) i--;
        else cuts[j--] = i;
        edits++;
      }
    }
    if (edits > Math.max(n, m) * 0.44) return null;
    cuts[m] = n;
    return { cuts, same };
  }

  // 只学习本章中至少三处有充分相同上下文的异写。只在匹配副本里替换，不改字幕。
  function collectVariants(indices, records, cues, matches) {
    const variants = new Map();
    for (const i of indices) {
      const m = matches[i];
      if (!m || m.firstJ !== m.lastJ) continue;
      const a = records[i].norm, b = cues[m.firstJ].norm;
      const len = Math.min(a.length, b.length);
      if (a === b || len < 7) continue;
      let lo = 0, tail = 0;
      while (lo < len && a[lo] === b[lo]) lo++;
      while (lo + tail < len && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
      if (lo + tail < 6) continue;
      const book = a.slice(lo, a.length - tail), sub = b.slice(lo, b.length - tail);
      if (!book || !sub || Math.max(book.length, sub.length) > 7 ||
          (sub.length < 2 && !/[\u3400-\u9fff]/.test(sub))) continue;
      const key = sub + '/' + book;
      if (!variants.has(key)) variants.set(key, { sub, book, contexts: new Set() });
      variants.get(key).contexts.add(a);
    }
    return Array.from(variants.values()).filter(v => v.contexts.size >= 3)
      .sort((a, b) => b.sub.length - a.sub.length || b.contexts.size - a.contexts.size).slice(0, 64);
  }

  // 一条字幕可落在两句原文上，一句原文也可以有多个互不相连的播放区间。
  function refineWindow(records, cues, matches, indices, from, to, variants) {
    if (!indices.length || from >= to || to - from > 64 || indices.length > 64) return;
    if (indices.length === 1 && to - from === 1 && matches[indices[0]]) return;
    const lines = cues.slice(from, to);
    // 音轨切换或长停顿前后分开处理，避免一段未朗读的文字影响下一段。
    const gap = lines.findIndex((c, k) => k && (c.trackId !== lines[k - 1].trackId ||
      c.start < lines[k - 1].start || c.start - lines[k - 1].end > 6));
    if (gap > 0) {
      const mid = from + gap;
      const left = indices.findLastIndex(i => matches[i]?.lastJ < mid);
      const right = indices.findIndex(i => matches[i]?.firstJ >= mid);
      if (left >= 0) refineWindow(records, cues, matches, indices.slice(0, left + 1), from, mid, variants);
      if (right >= 0) refineWindow(records, cues, matches, indices.slice(right), mid, to, variants);
      return;
    }
    if (lines.some(c => !c.norm)) return;
    const source = indices.map(i => records[i].norm).join('');
    const texts = lines.map(c => c.norm);
    for (const { sub, book } of variants) {
      if (source.includes(sub) || !source.includes(book)) continue;
      const count = texts.reduce((n, t) => n + t.split(sub).length - 1, 0);
      if (!count || count !== source.split(book).length - 1) continue;
      for (let k = 0; k < texts.length; k++) texts[k] = texts[k].replaceAll(sub, book);
    }
    const spoken = texts.join('');
    const boundaries = new Uint8Array(source.length + 1).fill(6);
    const breaks = new Uint8Array(spoken.length + 1);
    let cursor = 0;
    for (const i of indices) {
      for (const cut of records[i].stops) boundaries[cursor + cut] = 2;
      cursor += records[i].norm.length;
      boundaries[cursor] = 0;
    }
    cursor = 0;
    for (const text of texts) breaks[cursor += text.length] = 1;
    const result = alignCharacters(source, spoken, boundaries, breaks);
    if (!result) {
      // 两个锚点间的短问答有时只是在复述同一个词（书中是假名，字幕是汉字）。
      // 必须两侧均出现完整复述，且问句前多出的字完全相同。
      if (indices.length !== 2 || texts.length !== 2 || indices.some(i => matches[i])) return;
      const [a, b] = indices.map(i => records[i].norm);
      const [x, y] = texts;
      const prefix = a.slice(0, -b.length);
      if (!prefix || b.length < 2 || y.length < 2 || !a.endsWith(b) || x !== prefix + y) return;
      indices.forEach((i, k) => {
        const { start, end, trackId } = lines[k];
        matches[i] = { firstJ: from + k, lastJ: from + k, start, end, trackId };
      });
      return;
    }
    const { cuts, same } = result;
    let offset = 0, pos = 0, line = 0;
    let uncertain = 0;
    const updates = new Map();
    for (let k = 0; k < lines.length; k++) {
      const cue = lines[k];
      const start = cuts[offset];
      let exact = 0;
      const len = texts[k].length;
      for (let t = 0; t < len; t++) exact += same[offset++];
      const end = cuts[offset];
      // 书页只有省略号、音频有叹气等短音时，保留空白，继续匹配下一条。
      if (end === start && len <= 3 && lines.length > 2) continue;
      if (end <= start) return;
      // 人名异写、汉字和假名的转换会局部失配。仅在两侧字串可靠、歧义范围短时接受。
      if (exact < Math.max(len, end - start) * 0.36) {
        const before = same.slice(Math.max(0, offset - len - 12), offset - len);
        const after = same.slice(offset, offset + 12);
        const reliable = side => !side.length || side.reduce((a, b) => a + b, 0) >= side.length * 0.5;
        uncertain += Math.max(len, end - start) - exact;
        if (Math.max(len, end - start) - exact > 10 || uncertain > spoken.length * 0.23 ||
            !reliable(before) || !reliable(after)) return;
      }
      const part = { start: cue.start, end: cue.end, pieces: [] };
      while (line < indices.length && pos < end) {
        const i = indices[line], rec = records[i];
        const next = pos + rec.norm.length;
        const lo = Math.max(start - pos, 0), hi = Math.min(end, next) - pos;
        if (hi > lo) {
          part.pieces.push({ idx: rec.segIdx, lo, hi, total: rec.norm.length });
          if (!updates.has(i)) updates.set(i, {
            firstJ: from + k, start: cue.start, trackId: cue.trackId, parts: [],
          });
          const update = updates.get(i);
          update.lastJ = from + k;
          update.end = cue.end;
          update.parts.push(part);
        }
        if (next > end) break;
        pos = next;
        line++;
      }
      part.idx = part.pieces[0].idx;
    }
    for (const [i, m] of updates) {
      // 单句只对应单条时仍用轻量的常规路径。
      if (m.parts.length === 1 && m.parts[0].pieces.length === 1) delete m.parts;
      matches[i] = m;
    }
  }

  function refineTimings(records, cues, matches) {
    // 以完全命中的整句为左右边界，另在章节、音轨和手动跳过处断开。
    let start = 0;
    while (start < records.length) {
      const ch = records[start].chIdx;
      const spoken = [];
      let end = start;
      while (end < records.length && records[end].chIdx === ch && !records[end].manualSkip) {
        if (!records[end].isTrans && records[end].norm) spoken.push(end);
        end++;
      }
      const located = spoken.filter(i => matches[i]);
      if (located.length) {
        const first = matches[located[0]], last = matches[located[located.length - 1]];
        let from = first.firstJ, to = last.lastJ + 1;
        // 章节首尾长句可能只命中中间一条，向两端寻找连贯的开头/结尾。
        const head = records[spoken[0]].norm, tail = records[spoken[spoken.length - 1]].norm;
        let left = start - 1, right = end;
        while (left >= 0 && !matches[left]) left--;
        while (right < matches.length && !matches[right]) right++;
        const prev = matches[left], next = matches[right];
        const min = Math.max((prev?.lastJ ?? -1) + 1, from - 5);
        const max = Math.min(next?.firstJ ?? cues.length, to + 5);
        for (let j = from - 1; j >= min; j--) {
          if (cues[j].trackId !== first.trackId || cues[j + 1].start - cues[j].end > 2.5) break;
          if (cues[j].norm.length >= 3 && head.startsWith(cues[j].norm.slice(0, 5))) from = j;
        }
        for (let j = to; j < max; j++) {
          if (cues[j].trackId !== last.trackId || cues[j].start - cues[j - 1].end > 2.5) break;
          if (cues[j].norm.length >= 3 && tail.endsWith(cues[j].norm.slice(-5))) to = j + 1;
        }
        const variants = collectVariants(spoken, records, cues, matches);
        let group = [];
        for (const i of spoken) {
          const m = matches[i];
          if (m && m.firstJ === m.lastJ && cues[m.firstJ].norm.length >= 4 &&
              (records[i].norm === cues[m.firstJ].norm || records[i].reading === cues[m.firstJ].norm)) {
            refineWindow(records, cues, matches, group, from, m.firstJ, variants);
            group = [];
            from = m.lastJ + 1;
          } else group.push(i);
        }
        refineWindow(records, cues, matches, group, from, to, variants);
      }
      start = records[end]?.manualSkip ? end + 1 : end;
    }
  }

  // 两边数量不同，把较多的一侧切成连续组。优先根据有效字数分配，用问句、引号和共用汉字消歧。
  function pairSentences(jp, zh, link) {
    if (!jp.length || !zh.length) return;
    if (jp.length === zh.length) {
      jp.forEach((s, i) => link(s, zh[i]));
      return;
    }
    const reverse = jp.length > zh.length;
    const small = reverse ? zh : jp, large = reverse ? jp : zh;
    const n = small.length, m = large.length;
    function connect(i, j) {
      if (reverse) link(large[j], small[i]);
      else link(small[i], large[j]);
    }
    if (n === 1 || m > 48) {
      for (let j = 0; j < m; j++) connect(Math.floor(j * n / m), j);
      return;
    }
    const length = s => Math.max(2, ns.Aligner.normalizeForMatch(s.text).length);
    const ratio = large.reduce((a, s) => a + length(s), 0) / small.reduce((a, s) => a + length(s), 0);
    const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(Infinity));
    const back = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    dp[0][0] = 0;
    for (let i = 1; i <= n; i++) {
      const text = small[i - 1].text, expected = length(small[i - 1]) * ratio;
      for (let j = i; j <= m - n + i; j++) {
        let size = 0, group = '';
        for (let k = j - 1; k >= i - 1; k--) {
          size += length(large[k]);
          group = large[k].text + group;
          if (!Number.isFinite(dp[i - 1][k])) continue;
          let cost = Math.pow(Math.log((size + 2) / (expected + 2)), 2);
          if (/[？?]/.test(text) !== /[？?]/.test(group)) cost += 0.7;
          if (/^[「『“]/.test(text) !== /^[「『“]/.test(group)) cost += 0.2;
          const common = new Set((text.match(/[\u4e00-\u9fff]/g) || []).filter(c => group.includes(c)));
          cost -= Math.min(4, common.size) * 0.12;
          if (dp[i - 1][k] + cost < dp[i][j]) {
            dp[i][j] = dp[i - 1][k] + cost;
            back[i][j] = k;
          }
        }
      }
    }
    for (let i = n, j = m; i > 0; i--) {
      const first = back[i][j];
      for (let k = first; k < j; k++) connect(i - 1, k);
      j = first;
    }
  }

  // 只有一对一的译句且每个切口附近有自然停顿才细分，否则保留完整译句。
  function splitTranslation(s, t) {
    const total = ns.Aligner.normalizeForMatch(t.text).length;
    const stops = [];
    let pos = 0;
    for (const ch of t.text) {
      if (/[，、：；,;:！？”」]/.test(ch) && pos && pos < total) stops.push(pos);
      pos += ns.Aligner.normalizeForMatch(ch).length;
    }
    const pieces = s.parts.map(p => p.pieces.find(piece => piece.idx === s.idx));
    const bounds = [0];
    for (const piece of pieces.slice(0, -1)) {
      const expected = total * piece.hi / piece.total;
      const stop = stops.filter(x => x > bounds[bounds.length - 1])
        .sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected))[0];
      if (stop == null || Math.abs(stop - expected) > Math.min(6, total * 0.18)) return;
      bounds.push(stop);
    }
    bounds.push(total);
    pieces.forEach((p, k) => {
      p.translation = { idx: t.idx, lo: bounds[k], hi: bounds[k + 1], total };
    });
  }

  function linkTranslations(segments, records) {
    const owners = new Map();
    let count = 0;
    function link(s, t) {
      const anchor = s.manualJoin ? segments[s.companionOf] : s;
      if (!anchor || !Number.isFinite(anchor.start) || t.manualSkip || t.manualLock || t.manualJoin) return;
      if (!anchor.links) anchor.links = [];
      if (anchor.links.includes(t.idx)) return;
      anchor.links.push(t.idx);
      owners.set(t.idx, (owners.get(t.idx) || 0) + 1);
      if (t.companionOf == null) {
        t.companionOf = anchor.idx;
        t.seekStart = anchor.start;
        count++;
      }
    }
    const blocks = blocksOf(segments);
    for (let k = 0; k + 1 < blocks.length; k++) {
      if (records[blocks[k][0].idx]?.role !== false || records[blocks[k + 1][0].idx]?.role !== true) continue;
      pairSentences(blocks[k], blocks[k + 1], link);
      k++;
    }
    // 普通段内交错排版、旧版纯文本等缺少段落编号时，按连续的原文/译文组配对。
    let jp = [], zh = [];
    function flush() {
      pairSentences(jp, zh, link);
      jp = [];
      zh = [];
    }
    for (const s of segments) {
      const rec = records[s.idx];
      if (rec?.role != null || s.manualSkip) {
        if (jp.length || zh.length) flush();
      } else if (s.isTranslation) {
        if (jp.length) zh.push(s);
      } else {
        if (zh.length || (jp.length && s.blockIdx != null && jp[0].blockIdx !== s.blockIdx)) flush();
        jp.push(s);
      }
    }
    flush();
    for (const s of segments) {
      if (s.parts?.length > 1 && s.links?.length === 1 && owners.get(s.links[0]) === 1) {
        splitTranslation(s, segments[s.links[0]]);
      }
    }
    return count;
  }

  ns.ParallelAlign = { detectParagraphPairs, refineTimings, linkTranslations };
})(window.ABPlayer);
