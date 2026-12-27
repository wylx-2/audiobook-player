/* ==========================================================================
   js/parsers/epub-parser.js — EPUB 2 / EPUB 3 电子书解析器
   支持：元数据、封面、TOC 目录、XHTML 正文净化、内嵌插图、日语 Ruby 振假名保留、
         句子级交互锚点拆分，以及 EPUB 3 Media Overlays (.smil) 有声同步
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const BLOCK_TAGS = new Set([
    'P', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'FIGCAPTION', 'DT', 'DD', 'PRE'
  ]);
  const FORBIDDEN_TAGS = ['script', 'style', 'iframe', 'object', 'embed', 'form', 'link', 'meta'];
  const EN_ABBREV_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|No|Vol|Ch|Fig|vs|etc|e\.g|i\.e)\.$/i;

  /**
   * 将一段纯文本按中日文句末标点（。！？）以及西文句号（. ? ! 后接空白或引号结尾，避开常见缩写与小数）切分为句子片段
   */
  function splitTextIntoSentencePieces(text) {
    if (!text) return [];
    const pieces = [];
    let start = 0;
    const len = text.length;

    for (let i = 0; i < len; i++) {
      const ch = text[i];
      const isCjkTerm = ch === '。' || ch === '！' || ch === '？';
      const isAsciiTerm = ch === '.' || ch === '!' || ch === '?';

      if (!isCjkTerm && !isAsciiTerm) continue;

      if (ch === '.') {
        // 跳过小数点或连续省略号中间点 (3.14, ...)
        const prevCh = i > 0 ? text[i - 1] : '';
        const nextCh = i + 1 < len ? text[i + 1] : '';
        if (/\d/.test(prevCh) && /\d/.test(nextCh)) continue;
        if (nextCh === '.') continue;
        // 西文句号后面需跟空白、引号或已是文本末尾
        if (nextCh && !/[\s"”'’)\]}」』]/.test(nextCh)) continue;
        // 避开 Mr. / Dr. / 单字母缩写 A.
        const candidateSoFar = text.slice(start, i + 1).trim();
        if (EN_ABBREV_RE.test(candidateSoFar) || /(?:^|\s)[A-Z]\.$/.test(candidateSoFar)) {
          continue;
        }
      }

      // 吸收紧随其后的连续感叹问号及右引号/右括号
      let end = i + 1;
      while (end < len && /[。！？!?.」』）”"'’)\]}]/.test(text[end])) {
        if (text[end] === '.' && end + 1 < len && /\w/.test(text[end + 1])) break;
        end++;
      }
      // 西文句子把句末紧跟的一个空格一并收入当前片，保持排版自然间距
      if (isAsciiTerm && end < len && text[end] === ' ') {
        end++;
      }

      pieces.push(text.slice(start, end));
      start = end;
      i = end - 1;
    }

    if (start < len) {
      pieces.push(text.slice(start));
    }
    return pieces;
  }

  function resolveRelativePath(baseFilePath, relativeHref) {
    if (!relativeHref) return '';
    const rawHref = relativeHref.split('#')[0].split('?')[0];
    if (!rawHref) return baseFilePath;
    if (/^[a-z]+:/i.test(rawHref)) return rawHref;

    const baseParts = ns.Zip.normalizeZipPath(baseFilePath).split('/');
    baseParts.pop(); // 去掉文件名保留目录

    const relParts = rawHref.replace(/\\/g, '/').split('/');
    for (const seg of relParts) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        baseParts.pop();
      } else {
        baseParts.push(seg);
      }
    }
    return baseParts.join('/');
  }

  function parseXml(xmlText) {
    const parser = new DOMParser();
    let doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) {
      doc = parser.parseFromString(xmlText, 'text/html');
    }
    return doc;
  }

  function parseXhtml(xhtmlText) {
    const parser = new DOMParser();
    let doc = parser.parseFromString(xhtmlText, 'application/xhtml+xml');
    if (doc.querySelector('parsererror') || !doc.body) {
      doc = parser.parseFromString(xhtmlText, 'text/html');
    }
    return doc;
  }

  /**
   * 提取节点纯文本（自动跳过日语 <rt> 与 <rp> 注音，避免「私(わたし)」变成「私わたし」影响搜索与对齐）
   */
  function extractBaseText(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue || '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return '';
    }
    const tag = node.tagName.toUpperCase();
    if (tag === 'RT' || tag === 'RP' || tag === 'SCRIPT' || tag === 'STYLE') {
      return '';
    }
    let out = '';
    for (const child of node.childNodes) {
      out += extractBaseText(child);
    }
    return out;
  }

  function parseSmilClock(val) {
    if (!val) return 0;
    const s = String(val).trim();
    if (s.endsWith('ms')) return parseFloat(s) / 1000 || 0;
    if (s.endsWith('s')) return parseFloat(s) || 0;
    if (s.endsWith('min')) return (parseFloat(s) || 0) * 60;
    if (s.endsWith('h')) return (parseFloat(s) || 0) * 3600;
    const parts = s.split(':').map(Number);
    if (parts.some(isNaN)) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
  }

  async function parseSmilOverlay(zip, smilPath) {
    // 返回 Map<fragmentId, { audioPath, start, end }>
    const map = new Map();
    if (!smilPath || !zip.has(smilPath)) return map;
    try {
      const xml = await zip.readText(smilPath);
      const doc = parseXml(xml);
      const pars = doc.getElementsByTagName('par');
      for (let i = 0; i < pars.length; i++) {
        const par = pars[i];
        const textEl = par.getElementsByTagName('text')[0];
        const audioEl = par.getElementsByTagName('audio')[0];
        if (!textEl || !audioEl) continue;
        const textSrc = textEl.getAttribute('src') || '';
        const hashIdx = textSrc.indexOf('#');
        if (hashIdx === -1) continue;
        const fragId = textSrc.slice(hashIdx + 1).trim();
        const audioSrc = resolveRelativePath(smilPath, audioEl.getAttribute('src') || '');
        const start = parseSmilClock(audioEl.getAttribute('clipBegin'));
        const end = parseSmilClock(audioEl.getAttribute('clipEnd'));
        if (fragId && audioSrc) {
          map.set(fragId, { audioPath: audioSrc, start, end });
        }
      }
    } catch (err) {
      console.warn('SMIL 解析跳过:', smilPath, err);
    }
    return map;
  }

  /**
   * 在不破坏 <ruby> 等内联标签的前提下，将块级元素拆分为可高亮/可点击的句子 <span class="ab-seg">
   */
  function wrapBlockIntoSegments(blockEl, doc, segments, smilMap) {
    // 若块元素本身带 SMIL id
    const blockId = blockEl.getAttribute('id');
    if (blockId && smilMap.has(blockId)) {
      const txt = extractBaseText(blockEl).replace(/\s+/g, ' ').trim();
      if (txt) {
        const info = smilMap.get(blockId);
        const idx = segments.length;
        const span = doc.createElement('span');
        span.className = 'ab-seg has-time';
        span.setAttribute('data-seg-idx', String(idx));
        while (blockEl.firstChild) {
          span.appendChild(blockEl.firstChild);
        }
        blockEl.appendChild(span);
        segments.push({
          idx,
          id: blockId,
          text: txt,
          start: info.start,
          end: info.end,
          smilAudioPath: info.audioPath,
        });
        return;
      }
    }

    // 检查内部是否已经有精细的 SMIL id 子元素
    if (smilMap.size > 0 && blockEl.querySelector('[id]')) {
      const idEls = Array.from(blockEl.querySelectorAll('[id]'));
      let matchedAny = false;
      for (const el of idEls) {
        const eid = el.getAttribute('id');
        if (eid && smilMap.has(eid)) {
          const txt = extractBaseText(el).replace(/\s+/g, ' ').trim();
          if (!txt) continue;
          const info = smilMap.get(eid);
          const idx = segments.length;
          el.classList.add('ab-seg', 'has-time');
          el.setAttribute('data-seg-idx', String(idx));
          segments.push({
            idx,
            id: eid,
            text: txt,
            start: info.start,
            end: info.end,
            smilAudioPath: info.audioPath,
          });
          matchedAny = true;
        }
      }
      if (matchedAny) return;
    }

    // 常规句子级切分（保持 <ruby> 等内联元素原子性）
    const origChildren = Array.from(blockEl.childNodes);
    if (!origChildren.length) return;

    const newChildren = [];
    let bufferNodes = [];
    let bufferText = '';

    function flushBuffer() {
      const clean = bufferText.replace(/\s+/g, ' ').trim();
      if (!clean) {
        for (const n of bufferNodes) newChildren.push(n);
      } else {
        const idx = segments.length;
        const span = doc.createElement('span');
        span.className = 'ab-seg';
        span.setAttribute('data-seg-idx', String(idx));
        for (const n of bufferNodes) {
          span.appendChild(n);
        }
        newChildren.push(span);
        // 短句或署名若带有振假名，保留另一种读法，供纯假名字幕整句核对。
        let reading;
        if (clean.length <= 64 && span.querySelector('ruby rt')) {
          const copy = span.cloneNode(true);
          for (const ruby of copy.querySelectorAll('ruby')) {
            const kana = Array.from(ruby.querySelectorAll('rt'), e => e.textContent).join('').trim();
            if (kana) ruby.replaceWith(kana);
          }
          reading = copy.textContent.replace(/\s+/g, '');
        }
        segments.push({
          idx,
          id: 'seg-' + idx,
          text: clean,
          reading,
          start: null,
          end: null,
        });
      }
      bufferNodes = [];
      bufferText = '';
    }

    for (const node of origChildren) {
      if (node.nodeType === Node.TEXT_NODE) {
        const val = node.nodeValue || '';
        if (!val) continue;
        const pieces = splitTextIntoSentencePieces(val);
        for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
          const piece = pieces[pIdx];
          bufferNodes.push(doc.createTextNode(piece));
          bufferText += piece;
          const trimmed = piece.trim();
          if (
            pIdx < pieces.length - 1 ||
            /[。！？!?][」』）”"'’)\]}]*$/.test(trimmed) ||
            (/\.[”"'’)\]}]*$/.test(trimmed) && !EN_ABBREV_RE.test(trimmed))
          ) {
            flushBuffer();
          }
        }
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = node.tagName.toUpperCase();
        if (tag === 'BR') {
          flushBuffer();
          newChildren.push(node.cloneNode(true));
        } else if (tag === 'IMG' || tag === 'SVG' || BLOCK_TAGS.has(tag) || tag === 'DIV') {
          flushBuffer();
          newChildren.push(node.cloneNode(true));
        } else {
          // <ruby>, <span>, <em>, <strong>, <a> 等内联元素保持完整不拆散
          const cloned = node.cloneNode(true);
          const baseTxt = extractBaseText(cloned);
          bufferNodes.push(cloned);
          bufferText += baseTxt;
          if (/[。！？!?][」』）”"')\]]*$/.test(baseTxt.trim())) {
            flushBuffer();
          }
        }
      }
    }
    flushBuffer();

    blockEl.textContent = '';
    for (const c of newChildren) {
      blockEl.appendChild(c);
    }
  }

  async function processChapterXhtml(zip, chapterPath, xhtmlText, smilMap) {
    const doc = parseXhtml(xhtmlText);
    const body = doc.body || doc.documentElement;

    // 1. 移除脚本与干扰样式表
    for (const sel of FORBIDDEN_TAGS) {
      const els = Array.from(body.querySelectorAll(sel));
      for (const el of els) el.remove();
    }

    // 清除内联事件、危险样式及会导致页面跳走的包内相对链接
    const allEls = Array.from(body.querySelectorAll('*'));
    for (const el of allEls) {
      for (const attr of Array.from(el.attributes)) {
        const aname = attr.name.toLowerCase();
        if (aname.startsWith('on') || aname === 'style') {
          el.removeAttribute(attr.name);
        }
      }
      if (el.tagName.toUpperCase() === 'A') {
        const href = el.getAttribute('href') || '';
        if (/^https?:\/\//i.test(href)) {
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        } else {
          el.removeAttribute('href');
        }
      }
    }

    // 2. 提取包内图片转为本地 Blob URL
    const imgs = Array.from(body.querySelectorAll('img'));
    for (const img of imgs) {
      const src = img.getAttribute('src');
      if (src && !src.startsWith('data:') && !src.startsWith('blob:')) {
        const resolved = resolveRelativePath(chapterPath, src);
        const blobUrl = await zip.readBlobUrl(resolved);
        if (blobUrl) {
          img.setAttribute('src', blobUrl);
        } else {
          img.removeAttribute('src');
        }
      }
    }

    // 支持日版轻小说常见的 SVG 包裹插图 (<svg><image xlink:href="..."/></svg>)
    const svgImages = Array.from(body.querySelectorAll('image'));
    for (const simg of svgImages) {
      const href = simg.getAttribute('href') || simg.getAttribute('xlink:href');
      if (href && !href.startsWith('data:') && !href.startsWith('blob:')) {
        const resolved = resolveRelativePath(chapterPath, href);
        const blobUrl = await zip.readBlobUrl(resolved);
        if (blobUrl) {
          // 替换为自适应 <img> 避免固定尺寸 SVG 在窄屏溢出
          const parentSvg = simg.closest('svg');
          if (parentSvg && parentSvg.parentNode) {
            const cleanImg = doc.createElement('img');
            cleanImg.setAttribute('src', blobUrl);
            parentSvg.parentNode.replaceChild(cleanImg, parentSvg);
          } else {
            simg.setAttribute('href', blobUrl);
          }
        }
      }
    }

    // 3. 注入句子级交互锚点
    const segments = [];
    const candidates = Array.from(
      body.querySelectorAll('p, li, blockquote, h1, h2, h3, h4, h5, h6, figcaption, div')
    );
    for (const el of candidates) {
      if (el.tagName.toUpperCase() === 'DIV') {
        // 仅处理不含子块级元素的叶子文本 div（某些 EPUB 用 div 代替 p）
        const hasBlockChild = Array.from(el.children).some(
          (c) => BLOCK_TAGS.has(c.tagName.toUpperCase()) || c.tagName.toUpperCase() === 'DIV'
        );
        if (hasBlockChild) continue;
      }
      if (el.closest('.ab-seg')) continue;
      const plain = extractBaseText(el).trim();
      if (!plain) continue;
      const first = segments.length;
      wrapBlockIntoSegments(el, doc, segments, smilMap);
      // 使用原始段落首句的编号作为稳定标识，供双语段落配对使用。
      for (let i = first; i < segments.length; i++) segments[i].blockIdx = first;
    }

    // 若整章直接由裸文本写在 body 下（极端简陋的 EPUB）
    if (segments.length === 0) {
      const fallbackTxt = extractBaseText(body).trim();
      if (fallbackTxt) {
        wrapBlockIntoSegments(body, doc, segments, smilMap);
      }
    }

    return {
      html: body.innerHTML,
      segments,
      firstHeading: (body.querySelector('h1, h2, h3')?.textContent || '').trim(),
    };
  }

  async function parseTocMap(zip, opfPath, manifest) {
    const titleByPath = new Map();

    // 1. 优先尝试 EPUB 3 Nav Document
    const navItem = Object.values(manifest).find((it) =>
      /\bnav\b/.test(it.properties || '')
    );
    if (navItem && zip.has(navItem.fullPath)) {
      try {
        const navHtml = await zip.readText(navItem.fullPath);
        const navDoc = parseXhtml(navHtml);
        const tocNav =
          navDoc.querySelector('nav[*|type="toc"], nav[role="doc-toc"]') ||
          navDoc.querySelector('nav');
        if (tocNav) {
          const links = Array.from(tocNav.querySelectorAll('a[href]'));
          for (const a of links) {
            const p = resolveRelativePath(navItem.fullPath, a.getAttribute('href'));
            const label = (a.textContent || '').replace(/\s+/g, ' ').trim();
            if (p && label && !titleByPath.has(p)) {
              titleByPath.set(p, label);
            }
          }
        }
      } catch (e) {
        console.warn('EPUB3 Nav 解析跳过:', e);
      }
    }

    // 2. 回退或补充 EPUB 2 NCX
    const ncxItem = Object.values(manifest).find(
      (it) => it.mediaType === 'application/x-dtbncx+xml' || it.fullPath.toLowerCase().endsWith('.ncx')
    );
    if (ncxItem && zip.has(ncxItem.fullPath)) {
      try {
        const ncxXml = await zip.readText(ncxItem.fullPath);
        const ncxDoc = parseXml(ncxXml);
        const navPoints = Array.from(ncxDoc.getElementsByTagName('navPoint'));
        for (const np of navPoints) {
          const textEl = np.getElementsByTagName('text')[0];
          const contentEl = np.getElementsByTagName('content')[0];
          if (!textEl || !contentEl) continue;
          const p = resolveRelativePath(ncxItem.fullPath, contentEl.getAttribute('src') || '');
          const label = (textEl.textContent || '').replace(/\s+/g, ' ').trim();
          if (p && label && !titleByPath.has(p)) {
            titleByPath.set(p, label);
          }
        }
      } catch (e) {
        console.warn('EPUB2 NCX 解析跳过:', e);
      }
    }

    return titleByPath;
  }

  async function parseEpubFile(epubFile) {
    const ab = await epubFile.arrayBuffer();
    const zip = await ns.Zip.openZip(ab);

    if (!zip.has('META-INF/container.xml')) {
      throw new Error('不是有效的 EPUB 文件（缺少 META-INF/container.xml）');
    }

    const containerXml = await zip.readText('META-INF/container.xml');
    const containerDoc = parseXml(containerXml);
    const rootfileEl = containerDoc.getElementsByTagName('rootfile')[0];
    const opfPath = ns.Zip.normalizeZipPath(rootfileEl?.getAttribute('full-path') || '');
    if (!opfPath || !zip.has(opfPath)) {
      throw new Error('无法定位 EPUB 包描述文件 (.opf)');
    }

    const opfXml = await zip.readText(opfPath);
    const opfDoc = parseXml(opfXml);

    const title =
      (opfDoc.getElementsByTagName('dc:title')[0]?.textContent ||
        opfDoc.querySelector('title')?.textContent ||
        epubFile.name.replace(/\.epub$/i, '')).trim();

    const author =
      (opfDoc.getElementsByTagName('dc:creator')[0]?.textContent ||
        opfDoc.querySelector('creator')?.textContent ||
        '').trim();

    // 解析 Manifest
    const manifest = {};
    const itemEls = Array.from(opfDoc.getElementsByTagName('item'));
    for (const el of itemEls) {
      const id = el.getAttribute('id');
      const href = el.getAttribute('href');
      if (!id || !href) continue;
      manifest[id] = {
        id,
        href,
        fullPath: resolveRelativePath(opfPath, href),
        mediaType: el.getAttribute('media-type') || '',
        properties: el.getAttribute('properties') || '',
        mediaOverlay: el.getAttribute('media-overlay') || '',
      };
    }

    // 提取封面
    let coverItem = Object.values(manifest).find((it) => /\bcover-image\b/.test(it.properties));
    if (!coverItem) {
      const coverMeta = Array.from(opfDoc.getElementsByTagName('meta')).find(
        (m) => (m.getAttribute('name') || '').toLowerCase() === 'cover'
      );
      const coverId = coverMeta?.getAttribute('content');
      if (coverId && manifest[coverId]) {
        coverItem = manifest[coverId];
      }
    }
    const coverUrl =
      coverItem && coverItem.mediaType.startsWith('image/')
        ? await zip.readBlobUrl(coverItem.fullPath, coverItem.mediaType)
        : null;

    // 解析目录映射
    const tocMap = await parseTocMap(zip, opfPath, manifest);

    // 解析 Spine 章节与可选 SMIL 内嵌音频
    const spineRefs = Array.from(opfDoc.getElementsByTagName('itemref'));
    const chapters = [];
    const smilTracksByPath = new Map();

    for (let i = 0; i < spineRefs.length; i++) {
      const idref = spineRefs[i].getAttribute('idref');
      const item = idref ? manifest[idref] : null;
      if (!item || !zip.has(item.fullPath)) continue;
      if (!/html|xml/i.test(item.mediaType) && !/\.(xhtml|html|htm)$/i.test(item.fullPath)) {
        continue;
      }

      let smilMap = new Map();
      if (item.mediaOverlay && manifest[item.mediaOverlay]) {
        smilMap = await parseSmilOverlay(zip, manifest[item.mediaOverlay].fullPath);
      }

      const rawXhtml = await zip.readText(item.fullPath);
      const parsed = await processChapterXhtml(zip, item.fullPath, rawXhtml, smilMap);

      // 跳过完全无文字也无插图的空白过渡页
      const hasImage = /<img\b/i.test(parsed.html);
      if (parsed.segments.length === 0 && !hasImage) {
        continue;
      }

      // 若章节包含 SMIL 内嵌音频，注册为虚拟 AudioTrack
      let boundTrackId = null;
      let alignedCount = 0;
      const firstSmilSeg = parsed.segments.find((s) => s.smilAudioPath);
      if (firstSmilSeg && zip.has(firstSmilSeg.smilAudioPath)) {
        const ap = firstSmilSeg.smilAudioPath;
        if (!smilTracksByPath.has(ap)) {
          const blobUrl = await zip.readBlobUrl(ap);
          const tid = 'smil-track-' + smilTracksByPath.size;
          smilTracksByPath.set(ap, {
            id: tid,
            title: ap.split('/').pop(),
            relPath: ap,
            file: null,
            objectUrl: blobUrl,
            cues: [],
            rawTxt: null,
          });
        }
        boundTrackId = smilTracksByPath.get(ap).id;
        alignedCount = parsed.segments.filter((s) => s.start !== null).length;
      }

      const chapIdx = chapters.length;
      const chapTitle =
        tocMap.get(item.fullPath) ||
        parsed.firstHeading ||
        `第 ${chapIdx + 1} 節`;

      chapters.push({
        id: 'epub-ch-' + chapIdx,
        index: chapIdx,
        title: chapTitle,
        group: '',
        type: 'epub-html',
        html: parsed.html,
        paragraphs: [],
        segments: parsed.segments,
        audioTrackId: boundTrackId,
        alignedCount,
      });
    }

    const smilTracks = Array.from(smilTracksByPath.values());

    return {
      title,
      author,
      coverUrl,
      chapters,
      smilTracks,
      dispose: () => zip.dispose(),
    };
  }

  ns.EpubParser = {
    parseEpubFile,
  };
})(window.ABPlayer);
