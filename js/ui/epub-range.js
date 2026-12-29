/* 书页选区以原文的 UTF-16 偏移表示。浏览器焦点移到校对台后仍可精确定位同一段文字。 */
window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const selector = '.ab-seg[data-seg-idx]';
  const clean = (s) => s.replace(/\s+/g, ' ').trim();

  function baseText(node) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll('rt,rp').forEach((el) => el.remove());
    return copy.textContent;
  }

  // Ruby 作为整体切分，不把振假名算入正文，也不让它和对应汉字分离。
  function boundary(span, offset, atEnd) {
    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    let pos = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement.closest('rt,rp')) continue;
      const next = pos + node.length;
      if (offset < next || (atEnd && offset === next)) {
        const ruby = node.parentElement.closest('ruby');
        if (ruby && span.contains(ruby)) {
          const before = document.createRange();
          before.selectNodeContents(span);
          before.setEndBefore(ruby);
          const start = baseText(before.cloneContents()).length;
          const after = atEnd && offset > start;
          return {
            node: ruby.parentNode,
            offset: Array.prototype.indexOf.call(ruby.parentNode.childNodes, ruby) + Number(after),
            pos: start + (after ? baseText(ruby).length : 0),
          };
        }
        if (/[\uDC00-\uDFFF]/.test(node.data[offset - pos] || '')) offset += atEnd ? 1 : -1;
        return { node, offset: offset - pos, pos: offset };
      }
      pos = next;
    }
    return { node: span, offset: span.childNodes.length, pos };
  }

  function selectedRange(body, range) {
    if (!body || range.collapsed || !body.contains(range.commonAncestorContainer)) return null;
    const parts = [];
    for (const span of body.querySelectorAll(selector)) {
      if (!range.intersectsNode(span)) continue;
      const whole = document.createRange();
      whole.selectNodeContents(span);
      const text = baseText(span);
      let from = 0, to = text.length;
      if (span.contains(range.startContainer)) {
        whole.setEnd(range.startContainer, range.startOffset);
        from = baseText(whole.cloneContents()).length;
      }
      if (span.contains(range.endContainer)) {
        whole.setEnd(range.endContainer, range.endOffset);
        to = baseText(whole.cloneContents()).length;
      }
      if (!text.slice(from, to).trim()) continue;
      from = text.slice(0, from).trim() ? boundary(span, from, false).pos : 0;
      to = text.slice(to).trim() ? boundary(span, to, true).pos : text.length;
      parts.push({ idx: Number(span.dataset.segIdx), from, to, text, value: clean(text.slice(from, to)) });
    }
    if (!parts.length) return null;
    return { parts, first: parts[0], last: parts[parts.length - 1], text: parts.map((p) => p.value).join(' ') };
  }

  function splitAt(span, pos) {
    const point = boundary(span, pos, false);
    const range = document.createRange();
    range.selectNodeContents(span);
    range.setStart(point.node, point.offset);
    const tail = span.cloneNode(false);
    tail.removeAttribute('id');
    tail.appendChild(range.extractContents());
    span.after(tail);
    return tail;
  }

  // 从后往前拆，只切两个端点。中间的段落、插图和内联标签留在原位。
  function isolate(body, chapter, selection) {
    const { first, last } = selection;
    const spans = body.querySelectorAll(selector);
    if (spans.length !== chapter.segments.length || !spans[first.idx] || !spans[last.idx] ||
        baseText(spans[first.idx]) !== first.text || baseText(spans[last.idx]) !== last.text) return null;
    let start = first.idx, end = last.idx;
    function split(idx, pos) {
      const span = spans[idx];
      const tail = splitAt(span, pos);
      const seg = chapter.segments[idx];
      const pieces = [span, tail].map((el, n) => ({
        id: seg.id + (n ? 'b' : 'a'), blockIdx: seg.blockIdx,
        text: clean(baseText(el)), start: null, end: null, seekStart: null,
      }));
      chapter.segments.splice(idx, 1, ...pieces);
    }
    if (last.to < last.text.length) split(end, last.to);
    if (first.from > 0) {
      split(start, first.from);
      start++;
      end++;
    }
    return { start, end, changed: spans.length !== chapter.segments.length };
  }

  // 输入框使用归一化空格，DOM 可能含换行、缩进和全角空格。
  function splitAtCaret(span, left, right) {
    const text = baseText(span);
    const prefix = left.trim();
    for (let pos = 1; pos < text.length; pos++) {
      if (clean(text.slice(0, pos)) !== clean(prefix) || clean(text.slice(pos)) !== clean(right)) continue;
      if (boundary(span, pos, false).pos !== pos) return false;
      splitAt(span, pos);
      return true;
    }
    return false;
  }

  // 将匹配时忽略了标点、空白和注音的区间映射回书页。相邻两段共用同一个切口。
  function rangeForPiece(span, piece) {
    const raw = baseText(span);
    const offsets = [0];
    let count = 0, pos = 0;
    for (const ch of raw) {
      const size = ns.Aligner.normalizeForMatch(ch).length;
      if (size && count) offsets[count] = pos;
      count += size;
      pos += ch.length;
    }
    offsets[count] = raw.length;
    if (count !== piece.total || offsets[piece.lo] == null || offsets[piece.hi] == null) return null;
    const lo = boundary(span, offsets[piece.lo], false);
    const hi = boundary(span, offsets[piece.hi], false);
    if (lo.pos >= hi.pos) return null;
    const range = document.createRange();
    range.setStart(lo.node, lo.offset);
    range.setEnd(hi.node, hi.offset);
    return range;
  }

  ns.EpubRange = { selectedRange, isolate, splitAtCaret, rangeForPiece };
})(window.ABPlayer);
