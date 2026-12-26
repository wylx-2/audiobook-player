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
      if (preserveManual && seg.manualSkip) {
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

  /**
   * 序列对序列核心对齐器：将一组目标句子 segRecords 对齐到一组字幕 cueRecords
   * 采用「3-gram 倒排种子检索 + 稀疏单调动态规划骨架 + 锚点间局部精细补全 + 双语译文伴随绑定」
   */
  function alignSegmentListToCueList(segRecords, cueRecords, audioMode) {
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
      if (sr.manualSkip) continue;

      // 若该句已被用户人工锁定（硬锚点），赋予超高权重直接钉死在最优单调链上，带动前后相邻句自动对齐！
      if (sr.manualLock && sr.lockedStart !== null && sr.lockedStart !== undefined) {
        let bestPinJ = -1;
        if (Number.isInteger(sr.pinnedCueIdx) && sr.pinnedCueIdx >= 0 && sr.pinnedCueIdx < M) {
          bestPinJ = sr.pinnedCueIdx;
        } else {
          let minDiff = Infinity;
          for (let j = 0; j < M; j++) {
            const d = Math.abs(cueRecords[j].start - sr.lockedStart);
            if (d < minDiff) {
              minDiff = d;
              bestPinJ = j;
            }
          }
        }
        if (bestPinJ !== -1) {
          candidatePairs.push({
            i,
            j: bestPinJ,
            sim: 1.0,
            weight: 500.0,
            isHardPin: true,
          });
        }
        continue;
      }

      if (sr.isTrans || sr.norm.length < gramSize) continue;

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

    for (const anc of anchors) {
      const sr = segRecords[anc.i];
      if (sr.manualLock && sr.lockedStart !== null && sr.lockedEnd !== null) {
        matches[anc.i] = {
          trackId: cueRecords[anc.j].trackId,
          firstJ: anc.j,
          lastJ: anc.j,
          start: sr.lockedStart,
          end: sr.lockedEnd,
        };
      } else {
        const span = expandMultiCueSpan(sr, cueRecords, anc.j, M - 1);
        matches[anc.i] = span;
      }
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
          jEnd: first.j - 1,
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
            jEnd: nxt.j - 1,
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
    refineAndInterpolateMatches(segRecords, cueRecords, matches);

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
  function expandMultiCueSpan(sr, cueRecords, seedJ, maxJBound) {
    const baseTrackId = cueRecords[seedJ].trackId;
    let firstJ = seedJ;
    let lastJ = seedJ;

    // 向前检查 1~2 条短字幕是否属于本句开头
    for (let step = 0; step < 2 && firstJ - 1 >= 0; step++) {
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
    let coveredLen = cueRecords[seedJ].norm.length;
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
        const span = expandMultiCueSpan(sr, cueRecords, bestJ, iv.jEnd);
        matches[i] = span;
        cursorJ = span.lastJ + 1;
      }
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
      if (gap >= 0.12 && gap <= 14.0) {
        matches[i] = {
          trackId: pm.trackId,
          firstJ: pm.lastJ,
          lastJ: nm.firstJ,
          start: pm.end,
          end: nm.start,
        };
      }
    }
  }

  /**
   * 将对齐结果写回某个 EPUB 章节，并为双语电子书的译文句建立伴随时间联动
   */
  function applyChapterMatchesAndBilingualLinks(chapter, segRecordsSlice, matchesSlice, audioMode) {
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
        seg.start = m.start;
        seg.end = m.end;
        seg.seekStart = m.start;
        seg.companionOf = null;
        aligned++;
        if (m.start < minStart) minStart = m.start;
        if (m.end > maxEnd) maxEnd = m.end;
      }
    }

    // 双语伴随绑定：在已成功对齐的正文章节中，若已对齐的原文句后面紧跟着 1~2 句未朗读的译文句，
    // 将译文句的点击跳转目标 (seekStart) 与伴随高亮索引 (companionOf) 关联到该原文句！
    if (aligned > 0) {
      for (let idx = 0; idx < segs.length; idx++) {
        const seg = segs[idx];
        if (seg.start !== null || seg.manualSkip) continue;

        // 检查前一句是否为已对齐原文（常见「原文在上、译文在下」双语排版）
        const prev = idx > 0 ? segs[idx - 1] : null;
        if (prev && prev.start !== null && (seg.isTranslation || isLikelyBilingualPair(prev.text, seg.text, audioMode))) {
          seg.seekStart = prev.start;
          seg.companionOf = prev.idx;
          companion++;
          continue;
        }

        // 兼容「原文一段（含 2~3 句）+ 紧随译文一段（1~3 句）」的段落级双语对照排版
        if (seg.isTranslation && prev && prev.companionOf !== null) {
          const anchorSeg = segs[prev.companionOf];
          if (anchorSeg && anchorSeg.start !== null && idx - anchorSeg.idx <= 4) {
            seg.seekStart = anchorSeg.start;
            seg.companionOf = anchorSeg.idx;
            companion++;
          }
        }
      }
    }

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

  function isLikelyBilingualPair(origText, candidateTransText, audioMode) {
    if (isUnspokenTranslationSentence(candidateTransText, audioMode)) return true;
    const stOrig = analyzeScript(origText);
    const stCand = analyzeScript(candidateTransText);
    // 原文含假名而紧邻下一句完全无假名且包含多个汉字
    if (stOrig.kana >= 2 && stCand.kana === 0 && stCand.hanzi >= 3) return true;
    // 原文为拉丁字母而紧邻下一句为中日韩字符
    if (stOrig.latin >= 4 && stCand.latin === 0 && (stCand.hanzi + stCand.kana) >= 2) return true;
    return false;
  }

  /**
   * 单章手动绑定某条音轨时的对齐入口（同样享受全局种子检索、跳页与双语联动能力）
   */
  function alignChapterWithCues(chapter, cues, trackId = 'manual') {
    clearExternalAlignment(chapter);
    if (!chapter || !chapter.segments || !chapter.segments.length || !cues || !cues.length) {
      return chapter ? chapter.alignedCount : 0;
    }

    const audioMode = detectAudioScriptMode(cues);
    const segRecords = chapter.segments.map((s, idx) => {
      const isTrans = !s.manualLock && isUnspokenTranslationSentence(s.text, audioMode);
      const norm = isTrans || s.manualSkip ? '' : normalizeForMatch(s.text);
      return {
        chIdx: chapter.index,
        segIdx: idx,
        norm,
        bg: makeBigrams(norm),
        isTrans,
        manualLock: Boolean(s.manualLock),
        manualSkip: Boolean(s.manualSkip),
        lockedStart: s.manualLock ? s.start : null,
        lockedEnd: s.manualLock ? s.end : null,
        pinnedCueIdx: Number.isInteger(s.pinnedCueIdx) ? s.pinnedCueIdx : null,
      };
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
    return applyChapterMatchesAndBilingualLinks(chapter, segRecords, matches, audioMode);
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

      for (const ch of chapters) {
        clearExternalAlignment(ch);
        const startOffset = globalSegRecords.length;
        for (let idx = 0; idx < ch.segments.length; idx++) {
          const s = ch.segments[idx];
          const isTrans = !s.manualLock && isUnspokenTranslationSentence(s.text, audioMode);
          const norm = isTrans || s.manualSkip ? '' : normalizeForMatch(s.text);
          globalSegRecords.push({
            chIdx: ch.index,
            segIdx: idx,
            norm,
            bg: makeBigrams(norm),
            isTrans,
            manualLock: Boolean(s.manualLock),
            manualSkip: Boolean(s.manualSkip),
            lockedStart: s.manualLock ? s.start : null,
            lockedEnd: s.manualLock ? s.end : null,
            pinnedCueIdx: null,
          });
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
        if (dominantHits < 2 && !(dominantHits === 1 && spokenCandidates <= 2)) {
          continue;
        }

        // 只保留属于主音轨的匹配，剔除跨轨杂散点
        const cleanedMatches = matchSlice.map((m) =>
          m && m.trackId === dominantTrackId ? m : null
        );

        ch.audioTrackId = dominantTrackId;
        applyChapterMatchesAndBilingualLinks(ch, segSlice, cleanedMatches, audioMode);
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
    analyzeScript,
    detectAudioScriptMode,
    normalizeForMatch,
    clearExternalAlignment,
    alignChapterWithCues,
    autoBindTracksToEpubChapters,
    refineSharedTrackChapterBounds,
  };
})(window.ABPlayer);
