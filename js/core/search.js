/* ==========================================================================
   js/core/search.js — 跨全书 / 跨全合集全文检索引擎
   支持：NFKC 大小写不敏感匹配、上下文摘要截取、安全高亮渲染
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildSnippetHtml(text, query) {
    const lowerText = text.toLowerCase();
    const lowerQuery = query.toLowerCase();
    const hitIdx = lowerText.indexOf(lowerQuery);
    if (hitIdx === -1) {
      return escapeHtml(text.slice(0, 90));
    }

    const contextRadius = 32;
    const start = Math.max(0, hitIdx - contextRadius);
    const end = Math.min(text.length, hitIdx + query.length + contextRadius);

    const prefix = (start > 0 ? '…' : '') + escapeHtml(text.slice(start, hitIdx));
    const matched = escapeHtml(text.slice(hitIdx, hitIdx + query.length));
    const suffix =
      escapeHtml(text.slice(hitIdx + query.length, end)) + (end < text.length ? '…' : '');

    return `${prefix}<mark>${matched}</mark>${suffix}`;
  }

  function searchBook(book, rawQuery, maxResults = 250) {
    const query = String(rawQuery || '').trim();
    if (!book || !book.chapters || !query) {
      return { totalMatches: 0, truncated: false, items: [] };
    }

    const qLower = query.toLowerCase();
    const qNorm = query.normalize('NFKC').toLowerCase();

    const items = [];
    let totalMatches = 0;

    for (const ch of book.chapters) {
      if (!ch.segments) continue;
      for (const seg of ch.segments) {
        const fullText = seg.subText ? `${seg.text} ${seg.subText}` : seg.text;
        if (!fullText) continue;

        const matchedDirect = fullText.toLowerCase().includes(qLower);
        const matchedNorm =
          !matchedDirect && fullText.normalize('NFKC').toLowerCase().includes(qNorm);

        if (matchedDirect || matchedNorm) {
          totalMatches++;
          if (items.length < maxResults) {
            items.push({
              chapterIndex: ch.index,
              chapterTitle: ch.title,
              segIdx: seg.idx,
              time: seg.start !== null && seg.start !== undefined ? seg.start : (seg.seekStart ?? null),
              snippetHtml: buildSnippetHtml(fullText, query),
            });
          }
        }
      }
    }

    return {
      totalMatches,
      truncated: totalMatches > maxResults,
      items,
    };
  }

  ns.Search = {
    escapeHtml,
    searchBook,
  };
})(window.ABPlayer);
