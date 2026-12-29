/* ==========================================================================
   js/parsers/m4b-parser.js — 零依赖 M4B / M4A 有声书元数据、封面与内嵌章节解析器
   仅按需切片读取 MP4 的 moov 头部盒子（即使面对 2GB 的单文件 .m4b 也只读几百 KB 内存），
   完整支持：书名/作者/内嵌封面 (ilst)、Nero 章节 (chpl) 与 QuickTime 章节轨 (text/chap)
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const utf8Decoder = new TextDecoder('utf-8');

  function readFourCC(view, offset) {
    return String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
  }

  function readUint64(view, offset) {
    const hi = view.getUint32(offset, false);
    const lo = view.getUint32(offset + 4, false);
    return hi * 4294967296 + lo;
  }

  /**
   * 在缓冲区 [start, end) 范围内枚举子 Box
   */
  function listBoxes(view, start, end) {
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = view.getUint32(pos, false);
      const type = readFourCC(view, pos + 4);
      let headerSize = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readUint64(view, pos + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) break;
      boxes.push({
        type,
        offset: pos,
        dataStart: pos + headerSize,
        end: pos + size,
        size,
      });
      pos += size;
    }
    return boxes;
  }

  function findBox(view, start, end, path) {
    let curStart = start;
    let curEnd = end;
    let found = null;
    for (let i = 0; i < path.length; i++) {
      const target = path[i];
      const children = listBoxes(view, curStart, curEnd);
      found = children.find((b) => b.type === target);
      if (!found) return null;
      // meta 盒子有 4 字节 version/flags 前缀
      curStart = found.type === 'meta' ? found.dataStart + 4 : found.dataStart;
      curEnd = found.end;
    }
    return found;
  }

  /**
   * 解析 iTunes 元数据 (moov -> udta -> meta -> ilst)：标题、作者、内嵌封面
   */
  function parseIlstMetadata(view, bytes, moovBox) {
    const result = { title: '', author: '', coverBlobUrl: null };
    const ilst = findBox(view, moovBox.dataStart, moovBox.end, ['udta', 'meta', 'ilst']);
    if (!ilst) return result;

    const items = listBoxes(view, ilst.dataStart, ilst.end);
    for (const item of items) {
      const dataBox = listBoxes(view, item.dataStart, item.end).find((b) => b.type === 'data');
      if (!dataBox || dataBox.dataStart + 8 > dataBox.end) continue;

      const dataType = view.getUint32(dataBox.dataStart, false);
      const payload = bytes.subarray(dataBox.dataStart + 8, dataBox.end);

      // ©nam (0xA9 'n' 'a' 'm') 或 ©alb
      if (item.type === '\xa9nam' || (item.type === '\xa9alb' && !result.title)) {
        result.title = utf8Decoder.decode(payload).replace(/\0/g, '').trim();
      } else if (item.type === '\xa9ART' || (item.type === 'aART' && !result.author)) {
        result.author = utf8Decoder.decode(payload).replace(/\0/g, '').trim();
      } else if (item.type === 'covr' && !result.coverBlobUrl && payload.byteLength > 16) {
        const mime = dataType === 14 ? 'image/png' : 'image/jpeg';
        result.coverBlobUrl = URL.createObjectURL(new Blob([payload], { type: mime }));
      }
    }
    return result;
  }

  /**
   * 解析总时长 (moov -> mvhd)
   */
  function parseMvhdDuration(view, moovBox) {
    const mvhd = findBox(view, moovBox.dataStart, moovBox.end, ['mvhd']);
    if (!mvhd) return 0;
    const version = view.getUint8(mvhd.dataStart);
    if (version === 1 && mvhd.dataStart + 28 <= mvhd.end) {
      const timescale = view.getUint32(mvhd.dataStart + 20, false);
      const duration = readUint64(view, mvhd.dataStart + 24);
      return timescale > 0 ? duration / timescale : 0;
    }
    if (mvhd.dataStart + 20 <= mvhd.end) {
      const timescale = view.getUint32(mvhd.dataStart + 12, false);
      const duration = view.getUint32(mvhd.dataStart + 16, false);
      return timescale > 0 ? duration / timescale : 0;
    }
    return 0;
  }

  /**
   * 解析 Nero 章节表 (moov -> udta -> chpl)
   */
  function parseNeroChpl(view, bytes, moovBox, totalDuration) {
    const chpl = findBox(view, moovBox.dataStart, moovBox.end, ['udta', 'chpl']);
    if (!chpl || chpl.dataStart + 8 > chpl.end) return [];

    const version = view.getUint8(chpl.dataStart);
    // chpl v1: 1B version + 3B flags + 1B reserved + 4B count (共9字节)
    // chpl v0: 1B version + 3B flags + 1B reserved + 1B count (部分编码器写 4B count)
    let ptr = chpl.dataStart + 5;
    let count = 0;
    if (version === 1 && ptr + 4 <= chpl.end) {
      count = view.getUint32(ptr, false);
      ptr += 4;
    } else if (ptr + 1 <= chpl.end) {
      count = view.getUint8(ptr);
      ptr += 1;
    }

    const rawChapters = [];
    for (let i = 0; i < count; i++) {
      if (ptr + 9 > chpl.end) break;
      const startTicks = readUint64(view, ptr); // 100ns 单位 (1/10,000,000 秒)
      const titleLen = view.getUint8(ptr + 8);
      ptr += 9;
      if (ptr + titleLen > chpl.end) break;
      const title =
        utf8Decoder.decode(bytes.subarray(ptr, ptr + titleLen)).replace(/\0/g, '').trim() ||
        `Chapter ${i + 1}`;
      ptr += titleLen;
      rawChapters.push({
        title,
        start: startTicks / 10000000,
      });
    }

    return finalizeChapterBounds(rawChapters, totalDuration);
  }

  /**
   * 解析 QuickTime 文本章节轨 (moov -> trak [hdlr=text/sbtl])
   */
  async function parseQuickTimeTextChapters(file, view, moovBox, totalDuration) {
    const traks = listBoxes(view, moovBox.dataStart, moovBox.end).filter(
      (b) => b.type === 'trak'
    );

    for (const trak of traks) {
      const hdlr = findBox(view, trak.dataStart, trak.end, ['mdia', 'hdlr']);
      if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
      const handlerType = readFourCC(view, hdlr.dataStart + 8);
      if (handlerType !== 'text' && handlerType !== 'sbtl') continue;

      const mdhd = findBox(view, trak.dataStart, trak.end, ['mdia', 'mdhd']);
      const stbl = findBox(view, trak.dataStart, trak.end, ['mdia', 'minf', 'stbl']);
      if (!mdhd || !stbl) continue;

      const mdhdVer = view.getUint8(mdhd.dataStart);
      const timescale =
        mdhdVer === 1
          ? view.getUint32(mdhd.dataStart + 20, false)
          : view.getUint32(mdhd.dataStart + 12, false);
      if (!timescale) continue;

      const stts = findBox(view, stbl.dataStart, stbl.end, ['stts']);
      const stsc = findBox(view, stbl.dataStart, stbl.end, ['stsc']);
      const stsz = findBox(view, stbl.dataStart, stbl.end, ['stsz']);
      const stco = findBox(view, stbl.dataStart, stbl.end, ['stco']);
      const co64 = findBox(view, stbl.dataStart, stbl.end, ['co64']);
      if (!stts || !stsc || !stsz || (!stco && !co64)) continue;

      // 1. Sample 大小表 (stsz)
      const defaultSampleSize = view.getUint32(stsz.dataStart + 4, false);
      const sampleCount = view.getUint32(stsz.dataStart + 8, false);
      if (sampleCount <= 0 || sampleCount > 2000) continue;

      const sampleSizes = [];
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes.push(
          defaultSampleSize || view.getUint32(stsz.dataStart + 12 + i * 4, false)
        );
      }

      // 2. Sample 时间表 (stts)
      const sttsCount = view.getUint32(stts.dataStart + 4, false);
      const sampleStarts = [];
      let accDts = 0;
      let p = stts.dataStart + 8;
      for (let i = 0; i < sttsCount && p + 8 <= stts.end; i++) {
        const cnt = view.getUint32(p, false);
        const delta = view.getUint32(p + 4, false);
        p += 8;
        for (let k = 0; k < cnt && sampleStarts.length < sampleCount; k++) {
          sampleStarts.push(accDts / timescale);
          accDts += delta;
        }
      }

      // 3. Chunk 偏移表 (stco / co64)
      const chunkOffsets = [];
      if (stco) {
        const cnt = view.getUint32(stco.dataStart + 4, false);
        for (let i = 0; i < cnt; i++) {
          chunkOffsets.push(view.getUint32(stco.dataStart + 8 + i * 4, false));
        }
      } else if (co64) {
        const cnt = view.getUint32(co64.dataStart + 4, false);
        for (let i = 0; i < cnt; i++) {
          chunkOffsets.push(readUint64(view, co64.dataStart + 8 + i * 8));
        }
      }

      // 4. Sample-to-Chunk 映射 (stsc)
      const stscCount = view.getUint32(stsc.dataStart + 4, false);
      const stscEntries = [];
      for (let i = 0; i < stscCount; i++) {
        const base = stsc.dataStart + 8 + i * 12;
        stscEntries.push({
          firstChunk: view.getUint32(base, false), // 1-based
          samplesPerChunk: view.getUint32(base + 4, false),
        });
      }

      const sampleFileOffsets = [];
      for (let chunkIdx = 0; chunkIdx < chunkOffsets.length; chunkIdx++) {
        const chunkNum = chunkIdx + 1;
        let spc = 1;
        for (const e of stscEntries) {
          if (chunkNum >= e.firstChunk) spc = e.samplesPerChunk;
          else break;
        }
        let curOff = chunkOffsets[chunkIdx];
        for (let s = 0; s < spc && sampleFileOffsets.length < sampleCount; s++) {
          const sIdx = sampleFileOffsets.length;
          sampleFileOffsets.push(curOff);
          curOff += sampleSizes[sIdx] || 0;
        }
      }

      // 5. 按偏移读取每个章节标题短字符串
      const rawChapters = [];
      for (let i = 0; i < Math.min(sampleCount, sampleFileOffsets.length, sampleStarts.length); i++) {
        const off = sampleFileOffsets[i];
        const sz = Math.min(sampleSizes[i], 1024);
        if (sz < 2 || off + sz > file.size) continue;
        const buf = await file.slice(off, off + sz).arrayBuffer();
        const dv = new DataView(buf);
        const u8 = new Uint8Array(buf);
        const strLen = Math.min(dv.getUint16(0, false), sz - 2);
        let title = '';
        if (strLen > 0) {
          const slice = u8.subarray(2, 2 + strLen);
          // 兼容 UTF-16 BOM
          if (slice.length >= 2 && slice[0] === 0xfe && slice[1] === 0xff) {
            title = new TextDecoder('utf-16be').decode(slice.subarray(2));
          } else if (slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe) {
            title = new TextDecoder('utf-16le').decode(slice.subarray(2));
          } else {
            title = utf8Decoder.decode(slice);
          }
        }
        title = title.replace(/\0/g, '').trim() || `Chapter ${i + 1}`;
        rawChapters.push({ title, start: sampleStarts[i] });
      }

      if (rawChapters.length > 0) {
        return finalizeChapterBounds(rawChapters, totalDuration);
      }
    }
    return [];
  }

  function finalizeChapterBounds(rawChapters, totalDuration) {
    if (!rawChapters.length) return [];
    const sorted = rawChapters
      .filter((c) => Number.isFinite(c.start) && c.start >= 0)
      .sort((a, b) => a.start - b.start);

    const chapters = [];
    for (let i = 0; i < sorted.length; i++) {
      const start = sorted[i].start;
      const nextStart = i + 1 < sorted.length ? sorted[i + 1].start : totalDuration || start + 36000;
      if (nextStart - start < 0.05 && i + 1 < sorted.length) continue;
      chapters.push({
        title: sorted[i].title,
        start,
        end: Math.max(start + 0.1, nextStart),
      });
    }
    return chapters;
  }

  /**
   * 仅切片扫描文件顶层 Box 找到 moov，避免把几百 MB 的 mdat 音频读入内存
   */
  async function readMoov(file) {
    let pos = 0;
    let moovOffset = -1;
    let moovSize = 0;

    while (pos + 8 <= file.size) {
      const hdrBuf = await file.slice(pos, Math.min(file.size, pos + 16)).arrayBuffer();
      const hdrView = new DataView(hdrBuf);
      let size = hdrView.getUint32(0, false);
      const type = readFourCC(hdrView, 4);
      if (size === 1 && hdrBuf.byteLength >= 16) {
        size = readUint64(hdrView, 8);
      } else if (size === 0) {
        size = file.size - pos;
      }
      if (size < 8) break;

      if (type === 'moov') {
        moovOffset = pos;
        moovSize = size;
        break;
      }
      pos += size;
    }

    // 安全上限：若 moov 超过 64MB 则放弃内存解析，直接当作普通音频播放
    if (moovOffset === -1 || moovSize > 64 * 1024 * 1024) {
      return null;
    }

    const moovBuf = await file.slice(moovOffset, moovOffset + moovSize).arrayBuffer();
    const view = new DataView(moovBuf);
    const bytes = new Uint8Array(moovBuf);
    const headerSize = view.getUint32(0, false) === 1 ? 16 : 8;
    const moovBox = {
      type: 'moov',
      offset: 0,
      dataStart: headerSize,
      end: moovBuf.byteLength,
      size: moovBuf.byteLength,
    };

    return { bytes, view, moovBox };
  }

  async function parseM4bFile(file) {
    const out = {
      title: '',
      author: '',
      coverUrl: null,
      duration: 0,
      chapters: [],
    };
    if (!file || file.size < 16) return out;

    try {
      const data = await readMoov(file);
      if (!data) return out;
      const { bytes, view, moovBox } = data;
      const meta = parseIlstMetadata(view, bytes, moovBox);
      out.title = meta.title;
      out.author = meta.author;
      out.coverUrl = meta.coverBlobUrl;
      out.duration = parseMvhdDuration(view, moovBox);

      let chapters = parseNeroChpl(view, bytes, moovBox, out.duration);
      if (!chapters.length) {
        chapters = await parseQuickTimeTextChapters(file, view, moovBox, out.duration);
      }
      out.chapters = chapters;
    } catch (err) {
      console.warn('M4B 元数据/章节解析跳过（不影响音频播放）:', err);
    }

    return out;
  }

  ns.M4bParser = {
    parseM4bFile,
    readMoov, listBoxes, findBox, readFourCC, readUint64,
  };
})(window.ABPlayer);
