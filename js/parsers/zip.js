/* ==========================================================================
   js/parsers/zip.js — 零第三方依赖的浏览器原生 ZIP 解压器（用于解析 .epub）
   利用浏览器内置 DecompressionStream('deflate-raw')，无需任何外部库即可离线解压
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  const SIG_EOCD = 0x06054b50;
  const SIG_CENTRAL = 0x02014b50;
  const SIG_LOCAL = 0x04034b50;

  function findEOCD(view) {
    const minOffset = Math.max(0, view.byteLength - 65557);
    for (let i = view.byteLength - 22; i >= minOffset; i--) {
      if (view.getUint32(i, true) === SIG_EOCD) {
        return i;
      }
    }
    throw new Error('无效的 ZIP / EPUB 文件（未找到目录结束标记 EOCD）');
  }

  async function inflateRaw(compressedBytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('当前浏览器版本过旧，不支持原生 DecompressionStream，请使用最新版 Edge / Chrome / Firefox');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(compressedBytes);
    writer.close();
    const response = new Response(ds.readable);
    const ab = await response.arrayBuffer();
    return new Uint8Array(ab);
  }

  function normalizeZipPath(p) {
    return String(p || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/\/+/g, '/');
  }

  async function openZip(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    const decoder = new TextDecoder('utf-8');

    const eocdOffset = findEOCD(view);
    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const centralDirOffset = view.getUint32(eocdOffset + 16, true);

    const entries = new Map();
    const lowerMap = new Map();

    let ptr = centralDirOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (ptr + 46 > view.byteLength || view.getUint32(ptr, true) !== SIG_CENTRAL) {
        break;
      }
      const method = view.getUint16(ptr + 10, true);
      const compressedSize = view.getUint32(ptr + 20, true);
      const uncompressedSize = view.getUint32(ptr + 24, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localHeaderOffset = view.getUint32(ptr + 42, true);

      const rawNameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
      const name = normalizeZipPath(decoder.decode(rawNameBytes));

      if (!name.endsWith('/')) {
        const entry = {
          name,
          method,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        };
        entries.set(name, entry);
        lowerMap.set(name.toLowerCase(), entry);
      }

      ptr += 46 + nameLen + extraLen + commentLen;
    }

    const blobUrls = new Map();

    function resolveEntry(path) {
      const clean = normalizeZipPath(path);
      if (entries.has(clean)) return entries.get(clean);
      try {
        const decoded = normalizeZipPath(decodeURIComponent(clean));
        if (entries.has(decoded)) return entries.get(decoded);
        if (lowerMap.has(decoded.toLowerCase())) return lowerMap.get(decoded.toLowerCase());
      } catch (_) {
        // ignore malformed URI encoding
      }
      return lowerMap.get(clean.toLowerCase()) || null;
    }

    async function readBytes(path) {
      const entry = resolveEntry(path);
      if (!entry) {
        throw new Error('EPUB 内找不到文件: ' + path);
      }
      const lh = entry.localHeaderOffset;
      if (view.getUint32(lh, true) !== SIG_LOCAL) {
        throw new Error('ZIP 本地文件头损坏: ' + entry.name);
      }
      const localNameLen = view.getUint16(lh + 26, true);
      const localExtraLen = view.getUint16(lh + 28, true);
      const dataStart = lh + 30 + localNameLen + localExtraLen;
      const slice = bytes.subarray(dataStart, dataStart + entry.compressedSize);

      if (entry.uncompressedSize === 0 || slice.byteLength === 0) {
        return new Uint8Array(0);
      }
      if (entry.method === 0) {
        return slice;
      }
      if (entry.method === 8) {
        return await inflateRaw(slice);
      }
      throw new Error('不支持的 ZIP 压缩算法 (' + entry.method + '): ' + entry.name);
    }

    async function readText(path) {
      const data = await readBytes(path);
      let txt = decoder.decode(data);
      if (txt.charCodeAt(0) === 0xfeff) {
        txt = txt.slice(1);
      }
      return txt;
    }

    async function readBlobUrl(path, mimeType) {
      const entry = resolveEntry(path);
      if (!entry) return null;
      if (blobUrls.has(entry.name)) {
        return blobUrls.get(entry.name);
      }
      const data = await readBytes(entry.name);
      const blob = new Blob([data], { type: mimeType || guessMime(entry.name) });
      const url = URL.createObjectURL(blob);
      blobUrls.set(entry.name, url);
      return url;
    }

    function dispose() {
      for (const url of blobUrls.values()) {
        URL.revokeObjectURL(url);
      }
      blobUrls.clear();
    }

    return {
      has: (p) => Boolean(resolveEntry(p)),
      listFiles: () => Array.from(entries.keys()),
      readBytes,
      readText,
      readBlobUrl,
      dispose,
    };
  }

  function guessMime(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    const map = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      gif: 'image/gif',
      webp: 'image/webp',
      svg: 'image/svg+xml',
      mp3: 'audio/mpeg',
      m4a: 'audio/mp4',
      m4b: 'audio/mp4',
      mp4: 'audio/mp4',
      ogg: 'audio/ogg',
      opus: 'audio/opus',
      wav: 'audio/wav',
      flac: 'audio/flac',
    };
    return map[ext] || 'application/octet-stream';
  }

  ns.Zip = {
    openZip,
    normalizeZipPath,
  };
})(window.ABPlayer);
