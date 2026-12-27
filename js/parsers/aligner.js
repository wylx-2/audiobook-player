/* ==========================================================================
   js/parsers/aligner.js — 全书跨章双语容错对齐引擎 (Global Seed-and-Extend Aligner)
   核心能力：
   1. 跨全书全局倒排 N-gram 种子检索 + 加权最长单调链动态规划（Weighted LIS）：
      即使 .m4b 是无章节切分的数小时大单文件，也能将整本 .srt 自动分发对齐到 EPUB 各章。
   2. 自动整页跳过封面页、插图页、目录页、版权页、译者序/后记等未朗读内容，绝不挤占时间轴。
   3. 双语电子书智能识别（中日双语 / 英中双语等）：
      自动识别音频实际朗读语种特征，过滤未朗读的译文句防止累积漂移，
      并将译文句智能联动到相邻原文句的时间点（点击原文或译文均可精准跳播、同步伴随高亮）。
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  /**
   * 统计文本的语种字符构成，用于双语电子书中区分「朗读原文句」与「未朗读译文句」
   */
  function analyzeScript(str) {
    let kana = 0;
    let hanzi = 0;
    let latin = 0;
    let digits = 0;
    const s = String(str || '').normalize('NFKC');
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x31f0 && c <= 0x31ff)) {
        kana++;
      } else if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf)) {
        hanzi++;
      } else if ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || (c >= 0xc0 && c <= 0x024f)) {
        latin++;
      } else if (c >= 0x30 && c <= 0x39) {
        digits++;
      }
    }
    const total = kana + hanzi + latin + digits;
    return { kana, hanzi, latin, digits, total };
  }

  /**
   * 根据字幕 cues 自动判定有声书实际朗读的主语种 ('ja' | 'latin' | 'zh' | 'mixed')
   */
  function detectAudioScriptMode(cues) {
    let kana = 0;
    let hanzi = 0;
    let latin = 0;
    const step = Math.max(1, Math.floor(cues.length / 200));
    for (let i = 0; i < cues.length; i += step) {
      const st = analyzeScript(cues[i].text);
      kana += st.kana;
      hanzi += st.hanzi;
      latin += st.latin;
    }
    const sum = kana + hanzi + latin;
    if (!sum) return 'mixed';
    if (latin / sum > 0.55) return 'latin';
    if (kana / Math.max(1, kana + hanzi) > 0.12) return 'ja';
    if (hanzi / sum > 0.5) return 'zh';
    return 'mixed';
  }

  /**
   * 判断 EPUB 中的某一句是否为双语书中「与音频语种不同的未朗读译文句」
   */
  function isUnspokenTranslationSentence(text, audioMode) {
    const st = analyzeScript(text);
    if (st.total === 0) return false;

    if (audioMode === 'latin') {
      // 音频为英语/西语等拉丁语系，而该句以中文/日文字符为主 -> 必为译文或中文注释
      return (st.hanzi + st.kana) > st.latin && (st.hanzi + st.kana) >= 2;
    }
    if (audioMode === 'ja') {
      // 音频为日语：若句子有一定长度（>= 5 个汉字）却完全不含任何平假名/片假名，极高概率是中文译文或纯中文版权信息
      // （保留 <= 4 字的短纯汉字台词如「本当？」「先生！」「東京駅」以免误杀）
      if (st.kana === 0 && st.hanzi >= 5 && st.latin === 0) {
        return true;
      }
      return false;
    }
    if (audioMode === 'zh') {
      // 音频为中文，而该句几乎全是拉丁字母或大量日文假名 -> 原文外语句
      if (st.latin > st.hanzi * 3 && st.latin >= 6) return true;
      if (st.kana >= 4 && st.kana > st.hanzi * 0.3) return true;
    }
    return false;
  }

  /**
   * 归一化文本用于模糊匹配：NFKC -> 转小写 -> 片假名转平假名 -> 剔除一切标点空白
   */
  function normalizeForMatch(str) {
    if (!str) return '';
    const nfkc = str.normalize('NFKC').toLowerCase();
    let out = '';
    for (let i = 0; i < nfkc.length; i++) {
      const code = nfkc.charCodeAt(i);
      if (code >= 0x30a1 && code <= 0x30f6) {
        out += String.fromCharCode(code - 0x60);
        continue;
      }
      if (
        (code >= 0x3040 && code <= 0x309f) ||
        code === 0x30fc ||
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0x61 && code <= 0x7a) ||
        (code >= 0xc0 && code <= 0x024f) ||
        (code >= 0x30 && code <= 0x39)
      ) {
        out += nfkc[i];
      }
    }
    return out;
  }

  function makeBigrams(s) {
    const set = new Set();
    if (s.length <= 1) {
      if (s.length === 1) set.add(s);
      return set;
    }
    for (let i = 0; i < s.length - 1; i++) {
      set.add(s.slice(i, i + 2));
    }
    return set;
  }

  function extractIndexGrams(s, n) {
    const out = [];
    if (s.length < n) return out;
    const seen = new Set();
    for (let i = 0; i <= s.length - n; i++) {
      const g = s.slice(i, i + n);
      if (!seen.has(g)) {
        seen.add(g);
        out.push(g);
      }
    }
    return out;
  }

  function similarity(normA, bigramsA, normB, bigramsB) {
    if (!normA || !normB) return 0;
    if (normA === normB) return 1.0;
    const minLen = Math.min(normA.length, normB.length);
    const maxLen = Math.max(normA.length, normB.length);
    if (minLen >= 4 && (normB.includes(normA) || normA.includes(normB))) {
      return 0.68 + 0.32 * (minLen / maxLen);
    }
    if (!bigramsA.size || !bigramsB.size) return 0;
    let inter = 0;
    const smaller = bigramsA.size <= bigramsB.size ? bigramsA : bigramsB;
    const larger = bigramsA.size <= bigramsB.size ? bigramsB : bigramsA;
    for (const bg of smaller) {
      if (larger.has(bg)) inter++;
    }
    return (2 * inter) / (bigramsA.size + bigramsB.size);
  }

  function clearExternalAlignment(chapter, preserveManual = true) {
    if (!chapter || !chapter.segments) return;
    for (const seg of chapter.segments) {
      seg.parts = null;
      seg.links = null;
      if (preserveManual && (seg.manualSkip || seg.manualJoin)) {
        seg.start = null;
        seg.end = null;
        seg.seekStart = null;
        seg.companionOf = null;
        continue;
      }
      if (preserveManual && seg.manualLock && seg.start !== null) {
        seg.seekStart = seg.start;
        seg.companionOf = null;
        continue;
      }
      if (!seg.smilAudioPath) {
        seg.start = null;
        seg.end = null;
      }
      seg.seekStart = null;
      seg.companionOf = null;
      seg.isTranslation = false;
    }
    chapter.alignedCount = chapter.segments.filter((s) => s.start !== null).length;
    chapter.companionCount = 0;
    chapter._rawClipStart = null;
    chapter._rawClipEnd = null;
    chapter.clipStart = null;
    chapter.clipEnd = null;
  }

  function trackKey(track) {
    return (track.relPath || track.id) + '@' + (track.clipStart || 0);
  }

  function clearPin(seg) {
    seg.manualLock = seg.manualJoin = seg.manualSkip = false;
    seg._pinnedCue = seg._pinSource = seg.pinnedCueIdx = seg.pinTrackKey = null;
    seg.start = seg.end = seg.seekStart = seg.companionOf = null;
  }

  function releaseGroup(segments, index) {
    while (index > 0 && segments[index].manualJoin) index--;
    clearPin(segments[index]);
    while (segments[++index]?.manualJoin) clearPin(segments[index]);
  }

  // 内存中用对象身份跟随插入、删除、平移和排序。重新导入后用轨道与起点恢复。
  function refreshPins(chapter, track) {
    const cues = track.cues;
    const key = trackKey(track);
    for (const s of chapter.segments) {
      if (!s.manualLock || (s.pinTrackKey && s.pinTrackKey !== key)) continue;
      if (s._pinnedCue && s._pinSource === cues) {
        const idx = cues.indexOf(s._pinnedCue);
        if (idx < 0) {
          releaseGroup(chapter.segments, s.idx);
          continue;
        }
        s.pinnedCueIdx = idx;
        s.start = s.seekStart = cues[idx].start;
        s.end = cues[idx].end;
      } else if (Number.isInteger(s.pinnedCueIdx)) {
        let idx = s.pinnedCueIdx;
        if (!cues[idx] || Math.abs(cues[idx].start - s.start) > 0.05) {
          idx = cues.findIndex((c) => Math.abs(c.start - s.start) <= 0.05);
        }
        if (idx < 0) {
          s.pinnedCueIdx = null; // 保留独立时间，不能误绑给另一句
          continue;
        }
        s.pinnedCueIdx = idx;
        s._pinnedCue = cues[idx];
        s._pinSource = cues;
        s.pinTrackKey = key;
      }
    }
  }

  function segmentRecord(chapter, s, audioMode, roles, offset = 0, cueCount = 0) {
    const skip = Boolean(s.manualSkip || s.manualJoin);
    const role = roles.get(s.idx);
    const reading = audioMode === 'ja' && !s._textRevised && s.reading ? normalizeForMatch(s.reading) : '';
    const isTrans = !skip && !s.manualLock && (role ?? isUnspokenTranslationSentence(reading || s.text, audioMode));
    const norm = isTrans || skip ? '' : normalizeForMatch(s.text);
    const stops = [];
    if (norm && audioMode === 'ja') {
      let from = 0, pos = 0;
      for (const cut of s.text.matchAll(/[、，,；：]/g)) {
        pos += normalizeForMatch(s.text.slice(from, cut.index)).length;
        stops.push(pos);
        from = cut.index + 1;
      }
    }
    return {
      chIdx: chapter.index, segIdx: s.idx, norm, stops, reading, bg: makeBigrams(norm), isTrans, role,
      manualLock: Boolean(s.manualLock), manualSkip: skip,
      lockedStart: s.start, lockedEnd: s.end,
      pinnedCueIdx: Number.isInteger(s.pinnedCueIdx) ? offset + s.pinnedCueIdx : null,
      offset, cueCount,
    };
  }

  // 先按手动绑定分区，再在每个区间内独立匹配。再长的章节也不会挤掉手动锚点。
  function alignSegmentListToCueList(segments, cues, mode) {
    const result = new Array(segments.length).fill(null);
    let i0 = 0, j0 = 0;
    function fill(i1, j1) {
      if (i1 <= i0 || j1 <= j0) return;
      const matches = alignUnlocked(segments.slice(i0, i1), cues.slice(j0, j1), mode);
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        if (m) result[i0 + i] = { ...m, firstJ: m.firstJ + j0, lastJ: m.lastJ + j0 };
      }
    }
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      if (!s.manualLock || !Number.isFinite(s.lockedStart) || !s.cueCount) continue;
      const limit = s.offset + s.cueCount;
      let first = s.pinnedCueIdx, last = first;
      if (first === null || first < s.offset || first >= limit) {
        // 手工拆分的两个时间段可以共用一个字幕，合并的时间段也可以覆盖多条。
        first = s.offset;
        while (first < limit && cues[first].end <= s.lockedStart) first++;
        last = first - 1;
        while (last + 1 < limit && cues[last + 1].start < s.lockedEnd) last++;
      }
      fill(i, first);
      result[i] = {
        trackId: cues[s.offset].trackId, firstJ: first, lastJ: last,
        start: s.lockedStart, end: s.lockedEnd, manual: true,
      };
      i0 = i + 1;
      j0 = Math.max(j0, last + 1);
    }
    fill(segments.length, cues.length);
    return result;
  }

  /**
   * 序列对序列核心对齐器：将一组目标句子 segRecords 对齐到一组字幕 cueRecords
   * 采用「3-gram 倒排种子检索 + 稀疏单调动态规划骨架 + 锚点间局部精细补全 + 双语译文伴随绑定」
   */
  function alignUnlocked(segRecords, cueRecords, audioMode) {
    const N = segRecords.length;
    const M = cueRecords.length;
    if (!N || !M) return [];

    // 1. 建立字幕 3-gram 倒排索引（对英文使用 4-gram 降低高频词碰撞）
    const gramSize = audioMode === 'latin' ? 4 : 3;
    const maxPostingLen = Math.max(45, Math.floor(M * 0.025));
    const inverted = new Map();

    for (let j = 0; j < M; j++) {
      const grams = extractIndexGrams(cueRecords[j].norm, gramSize);
      for (const g of grams) {
        let arr = inverted.get(g);
        if (!arr) {
          arr = [];
          inverted.set(g, arr);
        }
        arr.push(j);
      }
    }
    // 剔除过于泛滥的停用 n-gram（如「ている」「ました」「ofthe」）提升检索速度与区分度
    for (const [g, arr] of inverted.entries()) {
      if (arr.length > maxPostingLen) {
        inverted.delete(g);
      }
    }

    // 2. 为每个非译文原文句搜集高置信度候选锚点对 (segIdx i, cueIdx j, weight)
    const candidatePairs = [];
    const hitCounter = new Map();

    for (let i = 0; i < N; i++) {
      const sr = segRecords[i];
      if (sr.manualSkip || sr.manualLock || sr.isTrans) continue;
      if (sr.reading.length >= 4 && sr.reading !== sr.norm) {
        const key = sr.reading.slice(0, gramSize);
        for (const j of inverted.get(key) || []) {
          if (cueRecords[j].norm === sr.reading) candidatePairs.push({ i, j, sim: 1, weight: 1.6 });
        }
      }
      if (sr.norm.length < gramSize) continue;

      hitCounter.clear();
      const grams = extractIndexGrams(sr.norm, gramSize);
      if (!grams.length) continue;

      for (const g of grams) {
        const postings = inverted.get(g);
        if (!postings) continue;
        for (let k = 0; k < postings.length; k++) {
          const j = postings[k];
          hitCounter.set(j, (hitCounter.get(j) || 0) + 1);
        }
      }

      if (!hitCounter.size) continue;

      // 取命中 gram 数最多的前 6 个候选 cue 计算精确相似度
      const topJ = Array.from(hitCounter.entries())
        .filter((e) => e[1] >= (sr.norm.length >= gramSize + 2 ? 2 : 1))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6);

      for (const [j] of topJ) {
        const cr = cueRecords[j];
        const sim = similarity(sr.norm, sr.bg, cr.norm, cr.bg);
        if (sim >= 0.46) {
          // 权重兼顾相似度与句子有效长度，避免极短口头禅主导全局锚点链
          const lenFactor = Math.min(2.2, 0.6 + Math.log2(1 + sr.norm.length) * 0.35);
          candidatePairs.push({
            i,
            j,
            sim,
            weight: sim * lenFactor,
          });
        }
      }
    }

    // 3. 加权最长严格递增子序列（Sparse Monotonic Chaining DP）求全局最优不交叉骨架
    // candidatePairs 已天然按 i 升序；同一 i 内按 j 降序排列以便树状数组/二分维护严格递增 j
    candidatePairs.sort((a, b) => (a.i !== b.i ? a.i - b.i : b.j - a.j));

    const anchors = solveWeightedMonotonicChain(candidatePairs, M);

    // 4. 在相邻骨架锚点之间做局部精细对齐（找回短对话如「はい」「えっ？」并合并跨多条字幕的长句）
    // matches[i] = { firstJ, lastJ, start, end }
    const matches = new Array(N).fill(null);

    let leftBound = 0;
    for (let k = 0; k < anchors.length; k++) {
      const anc = anchors[k];
      const rightBound = (anchors[k + 1]?.j ?? M) - 1;
      const cue = cueRecords[anc.j];
      matches[anc.i] = segRecords[anc.i].reading === cue.norm
        ? { firstJ: anc.j, lastJ: anc.j, trackId: cue.trackId, start: cue.start, end: cue.end }
        : expandMultiCueSpan(segRecords[anc.i], cueRecords, anc.j, rightBound, leftBound);
      leftBound = matches[anc.i].lastJ + 1;
    }

    // 构造区间端点哨兵（包含头尾合理外推窗口，不超过 45 句/60 条字幕，防止把版权页强行拉入）
    const intervals = [];
    if (anchors.length > 0) {
      const first = anchors[0];
      if (first.i > 0 && first.j > 0) {
        intervals.push({
          iStart: Math.max(0, first.i - 30),
          iEnd: first.i - 1,
          jStart: Math.max(0, first.j - 40),
          jEnd: matches[first.i].firstJ - 1,
        });
      }
      for (let k = 0; k < anchors.length - 1; k++) {
        const cur = anchors[k];
        const nxt = anchors[k + 1];
        const curEndJ = matches[cur.i] ? matches[cur.i].lastJ : cur.j;
        if (nxt.i - cur.i > 1 && nxt.j - curEndJ > 1) {
          intervals.push({
            iStart: cur.i + 1,
            iEnd: nxt.i - 1,
            jStart: curEndJ + 1,
            jEnd: matches[nxt.i].firstJ - 1,
          });
        }
      }
      const last = anchors[anchors.length - 1];
      const lastEndJ = matches[last.i] ? matches[last.i].lastJ : last.j;
      if (last.i < N - 1 && lastEndJ < M - 1) {
        intervals.push({
          iStart: last.i + 1,
          iEnd: Math.min(N - 1, last.i + 35),
          jStart: lastEndJ + 1,
          jEnd: Math.min(M - 1, lastEndJ + 45),
        });
      }
    } else if (N <= 260 && M <= 320) {
      // 小章节且无长句命中 3-gram 时，允许做一次轻量单调扫描
      intervals.push({ iStart: 0, iEnd: N - 1, jStart: 0, jEnd: M - 1 });
    }

    for (const iv of intervals) {
      // 若两个锚点跨了不同音轨或极大空白，仅在合理窗口内做局部匹配
      if (iv.iEnd - iv.iStart > 160 && iv.jEnd - iv.jStart > 220) continue;
      fillLocalInterval(segRecords, cueRecords, iv, matches);
    }

    // 5. 处理同一条 Whisper 字幕包含了原文连续 2 句短台词的情况，以及同章内紧邻单句微小漏配插值
    splitSharedCues(segRecords, cueRecords, matches);
    refineAndInterpolateMatches(segRecords, cueRecords, matches);
    if (audioMode === 'ja') ns.ParallelAlign.refineTimings(segRecords, cueRecords, matches);

    return matches;
  }

  /**
   * 使用树状数组（Fenwick Tree）在 O(P log M) 时间内求全局最大权严格单调锚点链
   */
  function solveWeightedMonotonicChain(pairs, maxJ) {
    const P = pairs.length;
    if (!P) return [];

    const bitVal = new Float64Array(maxJ + 2);
    const bitIdx = new Int32Array(maxJ + 2).fill(-1);
    const prevPair = new Int32Array(P).fill(-1);
    const dpScore = new Float64Array(P);

    function query(pos1Based) {
      let bestV = 0;
      let bestK = -1;
      for (let x = pos1Based; x > 0; x -= x & -x) {
        if (bitVal[x] > bestV) {
          bestV = bitVal[x];
          bestK = bitIdx[x];
        }
      }
      return { val: bestV, idx: bestK };
    }

    function update(pos1Based, val, pairIdx) {
      for (let x = pos1Based; x <= maxJ + 1; x += x & -x) {
        if (val > bitVal[x]) {
          bitVal[x] = val;
          bitIdx[x] = pairIdx;
        }
      }
    }

    let bestEndIdx = -1;
    let bestTotal = 0;

    for (let p = 0; p < P; p++) {
      const j1 = pairs[p].j + 1; // 1-based
      const q = query(j1 - 1);   // 严格小于 j
      const total = q.val + pairs[p].weight;
      dpScore[p] = total;
      prevPair[p] = q.idx;
      update(j1, total, p);
      if (total > bestTotal) {
        bestTotal = total;
        bestEndIdx = p;
      }
    }

    const chain = [];
    let cur = bestEndIdx;
    while (cur !== -1) {
      chain.push(pairs[cur]);
      cur = prevPair[cur];
    }
    chain.reverse();
    return chain;
  }

  /**
   * 当 EPUB 的一句长句被 Whisper 切成了连续 2~5 条短字幕时，自动向后/向前吸附完整起止时间
   */
  function expandMultiCueSpan(sr, cueRecords, seedJ, maxJBound, minJBound) {
    const baseTrackId = cueRecords[seedJ].trackId;
    let firstJ = seedJ;
    let lastJ = seedJ;

    // 向前检查 1~2 条短字幕是否属于本句开头
    for (let step = 0; step < 2 && firstJ - 1 >= minJBound; step++) {
      const prevCr = cueRecords[firstJ - 1];
      if (prevCr.trackId !== baseTrackId) break;
      if (cueRecords[firstJ].start - prevCr.end > 2.2) break;
      if (prevCr.norm.length >= 2 && sr.norm.includes(prevCr.norm)) {
        // 确保主要是本句的前缀部分
        const pos = sr.norm.indexOf(prevCr.norm);
        const seedPos = sr.norm.indexOf(cueRecords[seedJ].norm.slice(0, 4));
        if (pos !== -1 && (seedPos === -1 || pos < seedPos)) {
          firstJ--;
          continue;
        }
      }
      break;
    }

    // 向后检查 1~4 条短字幕是否属于本句后半截
    let coveredLen = 0;
    for (let j = firstJ; j <= seedJ; j++) coveredLen += cueRecords[j].norm.length;
    while (
      lastJ + 1 <= maxJBound &&
      lastJ - firstJ < 5 &&
      coveredLen < sr.norm.length * 0.94
    ) {
      const nextCr = cueRecords[lastJ + 1];
      if (nextCr.trackId !== baseTrackId) break;
      if (nextCr.start - cueRecords[lastJ].end > 2.5) break;
      if (nextCr.norm.length >= 2 && sr.norm.includes(nextCr.norm)) {
        lastJ++;
        coveredLen += nextCr.norm.length;
      } else {
        break;
      }
    }

    return {
      trackId: baseTrackId,
      firstJ,
      lastJ,
      start: cueRecords[firstJ].start,
      end: cueRecords[lastJ].end,
    };
  }

  /**
   * 在两个高置信度骨架锚点之间做局部精细匹配（阈值放宽至 0.30，但严格跳过译文句）
   */
  function fillLocalInterval(segRecords, cueRecords, iv, matches) {
    let cursorJ = iv.jStart;
    for (let i = iv.iStart; i <= iv.iEnd && cursorJ <= iv.jEnd; i++) {
      if (matches[i]) continue;
      const sr = segRecords[i];
      if (sr.manualSkip || sr.manualLock || sr.isTrans || !sr.norm) continue;

      const lookAhead = Math.min(iv.jEnd, cursorJ + 28);
      // 连续几个短字幕拼起来恰好是一句，即使每条都不足三个字也能对齐。
      let exact = false;
      for (let j = cursorJ; j <= lookAhead && !exact; j++) {
        let combined = '';
        for (let k = j; k <= Math.min(j + 5, iv.jEnd); k++) {
          const cr = cueRecords[k];
          if (!cr.norm || cr.trackId !== cueRecords[j].trackId ||
              (k > j && cr.start - cueRecords[k - 1].end > 2.5)) break;
          combined += cr.norm;
          if (!sr.norm.startsWith(combined)) break;
          if (combined === sr.norm) {
            matches[i] = { trackId: cr.trackId, firstJ: j, lastJ: k, start: cueRecords[j].start, end: cr.end };
            cursorJ = k + 1;
            exact = true;
            break;
          }
        }
      }
      if (exact) continue;
      let bestJ = -1;
      let bestSim = 0;

      for (let j = cursorJ; j <= lookAhead; j++) {
        const cr = cueRecords[j];
        if (!cr.norm) continue;
        const sim = similarity(sr.norm, sr.bg, cr.norm, cr.bg);
        if (sim > bestSim) {
          bestSim = sim;
          bestJ = j;
        }
        if (sim >= 0.9) break;
      }

      const minThresh = sr.norm.length <= 3 ? 0.5 : 0.31;
      if (bestJ !== -1 && bestSim >= minThresh) {
        const span = expandMultiCueSpan(sr, cueRecords, bestJ, iv.jEnd, cursorJ);
        matches[i] = span;
        cursorJ = span.lastJ + 1;
      }
    }
  }

  // 同一条字幕连续朗读多句时，仅在归一化全文完全一致时按字数分配时间。
  function splitSharedCues(segments, cues, matches) {
    const right = new Int32Array(segments.length + 1);
    right[segments.length] = cues.length;
    for (let i = segments.length - 1; i >= 0; i--) right[i] = matches[i]?.firstJ ?? right[i + 1];
    let cursor = 0;
    for (let i = 0; i < segments.length; i++) {
      let text = '', seed = null;
      for (let k = i; k < Math.min(i + 5, segments.length); k++) {
        const s = segments[k];
        if (!s.norm || s.manualLock || s.chIdx !== segments[i].chIdx) break;
        if (matches[k]) {
          if (seed !== null || matches[k].firstJ !== matches[k].lastJ) break;
          seed = matches[k].firstJ;
        }
        text += s.norm;
        if (k === i) continue;
        const limit = Math.min(right[k + 1], cursor + 28);
        let j = seed ?? cursor;
        if (seed === null) while (j < limit && cues[j].norm !== text) j++;
        if (j >= right[k + 1] || (seed === null && j >= limit) || cues[j].norm !== text) continue;
        const cue = cues[j];
        const dur = cue.end - cue.start;
        if (dur < (k - i + 1) * 0.12) continue;
        let count = 0, start = cue.start;
        for (let p = i; p <= k; p++) {
          count += segments[p].norm.length;
          const end = p === k ? cue.end : cue.start + dur * count / text.length;
          matches[p] = { trackId: cue.trackId, firstJ: j, lastJ: j, start, end };
          start = end;
        }
        i = k;
        break;
      }
      if (matches[i]) cursor = matches[i].lastJ + 1;
    }
  }

  /**
   * 同章内紧邻的单个未匹配原文句插值（仅当上下两句在同一音轨且时间间隔合理，且自身不是译文句时）
   */
  function refineAndInterpolateMatches(segRecords, cueRecords, matches) {
    const N = segRecords.length;
    for (let i = 1; i < N - 1; i++) {
      if (
        matches[i] ||
        segRecords[i].manualSkip ||
        segRecords[i].manualLock ||
        segRecords[i].isTrans ||
        !segRecords[i].norm
      ) {
        continue;
      }

      // 寻找上方最近一个匹配句（跳过夹在中间的译文句）
      let prevI = i - 1;
      while (prevI >= 0 && segRecords[prevI].isTrans && !matches[prevI]) prevI--;
      let nextI = i + 1;
      while (nextI < N && segRecords[nextI].isTrans && !matches[nextI]) nextI++;

      if (prevI < 0 || nextI >= N) continue;
      const pm = matches[prevI];
      const nm = matches[nextI];
      if (!pm || !nm) continue;
      if (pm.trackId !== nm.trackId) continue;
      if (segRecords[prevI].chIdx !== segRecords[i].chIdx || segRecords[nextI].chIdx !== segRecords[i].chIdx) {
        continue;
      }

      const gap = nm.start - pm.end;
      if (nm.firstJ > pm.lastJ + 1 && gap >= 0.12 && gap <= 14.0) {
        const start = Math.max(pm.end, cueRecords[pm.lastJ + 1].start);
        const end = Math.min(nm.start, cueRecords[nm.firstJ - 1].end);
        if (end <= start) continue;
        matches[i] = {
          trackId: pm.trackId,
          firstJ: pm.lastJ + 1,
          lastJ: nm.firstJ - 1,
          start, end,
        };
      }
    }
  }

  /**
   * 将对齐结果写回某个 EPUB 章节，并为双语电子书的译文句建立伴随时间联动
   */
  function applyChapterMatchesAndBilingualLinks(chapter, segRecordsSlice, matchesSlice) {
    let aligned = 0;
    let companion = 0;
    let minStart = Infinity;
    let maxEnd = -Infinity;

    const segs = chapter.segments;
    for (let idx = 0; idx < segs.length; idx++) {
      const seg = segs[idx];
      const rec = segRecordsSlice[idx];
      const m = matchesSlice[idx];
      seg.isTranslation = Boolean(rec && rec.isTrans);

      if (seg.manualJoin) {
        const prev = segs[idx - 1];
        const anchor = prev?.manualJoin ? segs[prev.companionOf] : prev;
        seg.start = seg.end = null;
        seg.seekStart = anchor?.start ?? null;
        seg.companionOf = anchor?.idx ?? null;
        continue;
      }
      if (seg.manualSkip) {
        seg.start = null;
        seg.end = null;
        seg.seekStart = null;
        seg.companionOf = null;
        continue;
      }

      if (seg.manualLock && seg.start !== null && seg.end !== null) {
        seg.seekStart = seg.start;
        seg.companionOf = null;
        aligned++;
        if (seg.start < minStart) minStart = seg.start;
        if (seg.end > maxEnd) maxEnd = seg.end;
        continue;
      }

      if (m) {
        seg.parts = m.parts || null;
        seg.start = m.start;
        seg.end = m.end;
        seg.seekStart = m.start;
        seg.companionOf = null;
        aligned++;
        if (m.start < minStart) minStart = m.start;
        if (m.end > maxEnd) maxEnd = m.end;
      }
    }

    if (aligned > 0) companion = ns.ParallelAlign.linkTranslations(segs, segRecordsSlice);

    chapter.alignedCount = aligned;
    chapter.companionCount = companion;
    if (aligned > 0 && Number.isFinite(minStart) && Number.isFinite(maxEnd)) {
      chapter._rawClipStart = Math.max(0, minStart - 0.3);
      chapter._rawClipEnd = maxEnd + 0.5;
      chapter.clipStart = chapter._rawClipStart;
      chapter.clipEnd = chapter._rawClipEnd;
    } else {
      chapter._rawClipStart = null;
      chapter._rawClipEnd = null;
      chapter.clipStart = null;
      chapter.clipEnd = null;
    }

    return aligned;
  }

  /**
   * 单章手动绑定某条音轨时的对齐入口（同样享受全局种子检索、跳页与双语联动能力）
   */
  function alignChapterWithCues(chapter, cues, trackId = 'manual', chapters = []) {
    // 多章共用一条长音轨时，重新对齐不得跨到相邻章节里的重复台词。
    let from = 0, to = cues?.length || 0;
    if (chapter && to && chapters.length > 1) {
      let low = -Infinity, high = Infinity;
      for (const ch of chapters) {
        if (ch === chapter || ch.audioTrackId !== trackId) continue;
        if (ch.index < chapter.index && Number.isFinite(ch.clipEnd)) low = Math.max(low, ch.clipEnd);
        if (ch.index > chapter.index && Number.isFinite(ch.clipStart)) high = Math.min(high, ch.clipStart);
      }
      for (const seg of chapter.segments) {
        if (seg.manualLock) {
          low = Math.min(low, seg.start);
          high = Math.max(high, seg.end);
        }
      }
      if (low < high) {
        while (from < to && cues[from].start < low) from++;
        while (to > from && cues[to - 1].start >= high) to--;
      }
    }
    clearExternalAlignment(chapter);
    if (!chapter || !chapter.segments || !chapter.segments.length || !cues || !cues.length) {
      return chapter ? chapter.alignedCount : 0;
    }

    cues = cues.slice(from, to);
    const audioMode = detectAudioScriptMode(cues);
    const roles = ns.ParallelAlign.detectParagraphPairs(chapter.segments, audioMode);
    const segRecords = chapter.segments.map((s) => {
      const rec = segmentRecord(chapter, s, audioMode, roles, 0, cues.length);
      if (rec.pinnedCueIdx !== null) rec.pinnedCueIdx -= from;
      return rec;
    });

    const cueRecords = cues.map((c, j) => {
      const norm = normalizeForMatch(c.text);
      return {
        trackId,
        cueIdx: j,
        start: c.start,
        end: c.end,
        norm,
        bg: makeBigrams(norm),
      };
    });

    const matches = alignSegmentListToCueList(segRecords, cueRecords, audioMode);
    return applyChapterMatchesAndBilingualLinks(chapter, segRecords, matches);
  }

  function extractLeadNumber(title) {
    const m = /(?:^|[#第\s_-])0*(\d+)(?:[^\d]|$)/.exec(title || '');
    return m ? Number(m[1]) : null;
  }

  /**
   * 全书级自动绑定与跨章对齐：
   * - 若音轨带有 .srt / .lrc 字幕：直接将整本书所有章节与所有音轨字幕做一次全局跨章种子对齐！
   *   自动跳过封面、插图页、目录、版权页、后记；即使只有 1 个 10 小时的无章节大 .m4b，
   *   也能自动将其绑定到所有被朗读的 EPUB 正文页，并计算出每章在 .m4b 中的精确起止区间。
   * - 若部分音轨完全没有字幕：回退使用章节号/标题智能配对做纯伴读绑定。
   */
  function autoBindTracksToEpubChapters(chapters, audioTracks) {
    if (!chapters.length || !audioTracks.length) return;

    const tracksWithCues = audioTracks.filter((t) => t.cues && t.cues.length > 0);

    if (tracksWithCues.length > 0) {
      const allSampleCues = [];
      for (const tr of tracksWithCues) {
        for (let i = 0; i < tr.cues.length; i += Math.max(1, Math.floor(tr.cues.length / 80))) {
          allSampleCues.push(tr.cues[i]);
        }
      }
      const audioMode = detectAudioScriptMode(allSampleCues);

      // 构造全书扁平句段流（记录每章在全局数组中的切片区间）
      const globalSegRecords = [];
      const chapterRanges = [];

      const offsets = new Map();
      let offset = 0;
      for (const tr of tracksWithCues) {
        offsets.set(tr, offset);
        offset += tr.cues.length;
      }
      for (const ch of chapters) {
        if (ch.audioTrackId) continue;
        const savedKey = ch.segments.find((s) => s.manualLock && s.pinTrackKey)?.pinTrackKey;
        const pinnedTrack = tracksWithCues.find((tr) => trackKey(tr) === savedKey) ||
          (tracksWithCues.length === 1 && !savedKey ? tracksWithCues[0] : null);
        if (pinnedTrack) refreshPins(ch, pinnedTrack);
        clearExternalAlignment(ch);
        const roles = ns.ParallelAlign.detectParagraphPairs(ch.segments, audioMode);
        const startOffset = globalSegRecords.length;
        for (const seg of ch.segments) {
          globalSegRecords.push(segmentRecord(ch, seg, audioMode, roles,
            offsets.get(pinnedTrack) || 0, pinnedTrack?.cues.length || 0));
        }
        chapterRanges.push({
          chapter: ch,
          startOffset,
          endOffset: globalSegRecords.length,
        });
      }

      // 构造全音轨扁平字幕流
      const globalCueRecords = [];
      for (const tr of tracksWithCues) {
        for (let j = 0; j < tr.cues.length; j++) {
          const c = tr.cues[j];
          const norm = normalizeForMatch(c.text);
          globalCueRecords.push({
            trackId: tr.id,
            cueIdx: j,
            start: c.start,
            end: c.end,
            norm,
            bg: makeBigrams(norm),
          });
        }
      }

      const globalMatches = alignSegmentListToCueList(
        globalSegRecords,
        globalCueRecords,
        audioMode
      );

      // 按章节汇总主音轨并写回时间戳（若某章仅有 1 条极偶然的孤立短词碰撞且占比极低，判定为版权页/目录噪声直接丢弃！）
      for (const range of chapterRanges) {
        const ch = range.chapter;
        if (ch.audioTrackId) continue;

        const segSlice = globalSegRecords.slice(range.startOffset, range.endOffset);
        const matchSlice = globalMatches.slice(range.startOffset, range.endOffset);

        // 统计本章命中最多的 trackId
        const votesByTrack = new Map();
        for (const m of matchSlice) {
          if (m) {
            votesByTrack.set(m.trackId, (votesByTrack.get(m.trackId) || 0) + 1);
          }
        }

        if (!votesByTrack.size) continue;

        let dominantTrackId = null;
        let dominantHits = 0;
        for (const [tid, count] of votesByTrack.entries()) {
          if (count > dominantHits) {
            dominantHits = count;
            dominantTrackId = tid;
          }
        }

        const spokenCandidates = segSlice.filter((r) => !r.isTrans && r.norm.length >= 2).length;
        // 防误触门槛：至少命中 2 句，或者短章节（如章首引言仅 1~2 句）命中率 >= 50%
        const pinned = matchSlice.find((m) => m?.manual);
        if (pinned) dominantTrackId = pinned.trackId;
        if (!pinned && dominantHits < 2 && !(dominantHits === 1 && spokenCandidates <= 2)) {
          continue;
        }

        // 只保留属于主音轨的匹配，剔除跨轨杂散点
        const cleanedMatches = matchSlice.map((m) =>
          m && m.trackId === dominantTrackId ? m : null
        );

        ch.audioTrackId = dominantTrackId;
        applyChapterMatchesAndBilingualLinks(ch, segSlice, cleanedMatches);
      }

      refineSharedTrackChapterBounds(chapters);
    }

    // 对无字幕音轨（纯音频伴读）做标题/编号补充配对（自动避开明显的封面/版权/目录等前置页）
    const tracksWithoutCues = audioTracks.filter((t) => !t.cues || t.cues.length === 0);
    if (!tracksWithoutCues.length) return;

    const frontBackSkipRe = /^(cover|toc|contents|copyright|colophon|title\s*page|カバー|表紙|目次|奥付|クレジット|版权|版權|封面|目录|目錄|插图|插畫)$/i;
    const usedTracks = new Set(chapters.map((c) => c.audioTrackId).filter(Boolean));

    for (const ch of chapters) {
      if (ch.audioTrackId || frontBackSkipRe.test(ch.title.trim())) continue;
      if (ch.segments.length === 0) continue;

      const chNorm = normalizeForMatch(ch.title);
      const chNum = extractLeadNumber(ch.title);
      let bestTrack = null;
      let bestScore = 0;

      for (const tr of tracksWithoutCues) {
        if (usedTracks.has(tr.id)) continue;
        const trNorm = normalizeForMatch(tr.title);
        const trNum = extractLeadNumber(tr.title);
        let score = 0;
        if (chNorm && trNorm) {
          score = similarity(chNorm, makeBigrams(chNorm), trNorm, makeBigrams(trNorm));
        }
        if (chNum !== null && trNum !== null && chNum === trNum) {
          score += 0.48;
        }
        if (score > bestScore) {
          bestScore = score;
          bestTrack = tr;
        }
      }

      if (bestTrack && bestScore >= 0.42) {
        ch.audioTrackId = bestTrack.id;
        usedTracks.add(bestTrack.id);
      }
    }

    // 若标题也完全不同（例如 Track01..Track10 对应 第一章..第十章），跳过开头无正文的封面/版权页后按序绑定
    if (usedTracks.size === 0) {
      const contentChapters = chapters.filter(
        (c) =>
          !c.audioTrackId &&
          c.segments.length >= 3 &&
          !frontBackSkipRe.test(c.title.trim())
      );
      const limit = Math.min(contentChapters.length, tracksWithoutCues.length);
      for (let i = 0; i < limit; i++) {
        contentChapters[i].audioTrackId = tracksWithoutCues[i].id;
      }
    }
  }

  /**
   * 当多个 EPUB 章节共享同一条长音轨（如无内嵌章节表的单文件 .m4b）时，
   * 校准相邻章节的 clipStart / clipEnd 边界：消除首尾缓冲微重叠，并将章节间短暂停顿或章末未命中尾句平滑衔接至下一章开头。
   */
  function refineSharedTrackChapterBounds(chapters, filterTrackId = null) {
    if (!Array.isArray(chapters) || chapters.length < 2) return;
    const byTrack = new Map();
    for (const ch of chapters) {
      if (!ch.audioTrackId) continue;
      if (filterTrackId && ch.audioTrackId !== filterTrackId) continue;
      const rs = Number.isFinite(ch._rawClipStart) ? ch._rawClipStart : ch.clipStart;
      const re = Number.isFinite(ch._rawClipEnd) ? ch._rawClipEnd : ch.clipEnd;
      if (!Number.isFinite(rs) || !Number.isFinite(re)) continue;
      ch._rawClipStart = rs;
      ch._rawClipEnd = re;
      if (!byTrack.has(ch.audioTrackId)) byTrack.set(ch.audioTrackId, []);
      byTrack.get(ch.audioTrackId).push(ch);
    }

    for (const group of byTrack.values()) {
      for (const ch of group) {
        ch.clipStart = ch._rawClipStart;
        ch.clipEnd = ch._rawClipEnd;
      }
      if (group.length < 2) continue;

      group.sort((a, b) => a.clipStart - b.clipStart || a.index - b.index);

      if (group[0].clipStart > 0 && group[0].clipStart <= 25) {
        group[0].clipStart = 0;
      }

      for (let i = 0; i < group.length - 1; i++) {
        const cur = group[i];
        const next = group[i + 1];
        if (next.clipStart <= cur.clipStart + 0.5) continue;

        if (cur.clipEnd > next.clipStart) {
          cur.clipEnd = Math.max(cur.clipStart + 0.5, next.clipStart);
        } else if (next.clipStart - cur.clipEnd <= 90) {
          cur.clipEnd = next.clipStart;
        }
      }
    }
  }

  ns.Aligner = {
    trackKey,
    refreshPins,
    releaseGroup,
    analyzeScript,
    detectAudioScriptMode,
    normalizeForMatch,
    clearExternalAlignment,
    alignChapterWithCues,
    autoBindTracksToEpubChapters,
    refineSharedTrackChapterBounds,
  };
})(window.ABPlayer);
