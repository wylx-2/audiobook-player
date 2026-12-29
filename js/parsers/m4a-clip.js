/* 从非分片 M4A/M4B 中只取选中的 AAC 帧，独立封装成单轨 M4A。 */
window.ABPlayer = window.ABPlayer || {};
(function (ns) {
  'use strict';

  function words(...values) {
    const buf = new Uint8Array(values.length * 4);
    const view = new DataView(buf.buffer);
    values.forEach((v, i) => view.setUint32(i * 4, v));
    return buf;
  }
  function box(type, ...parts) {
    const size = parts.reduce((n, p) => n + (p.size ?? p.byteLength), 8);
    return new Blob([words(size), new TextEncoder().encode(type), ...parts]);
  }

  async function cutM4a(file, start, end, signal) {
    const { readMoov, listBoxes, findBox, readFourCC, readUint64 } = ns.M4bParser;
    const data = await readMoov(file);
    if (!data) return null;
    const { bytes, view, moovBox } = data;
    const get = (b, ...path) => findBox(view, b.dataStart, b.end, path);
    const u32 = (b, pos) => {
      if (!b || pos + 4 > b.end - b.dataStart) throw new Error('音频索引不完整');
      return view.getUint32(b.dataStart + pos);
    };
    const raw = b => bytes.subarray(b.offset, b.end);
    const trak = listBoxes(view, moovBox.dataStart, moovBox.end).find(t => {
      if (t.type !== 'trak') return false;
      const h = get(t, 'mdia', 'hdlr');
      return h && readFourCC(view, h.dataStart + 8) === 'soun';
    });
    if (!trak || get(moovBox, 'mvex')) return null;
    const mvhd = get(moovBox, 'mvhd'), tkhd = get(trak, 'tkhd');
    const mdia = get(trak, 'mdia'), mdhd = get(mdia, 'mdhd');
    const minf = get(mdia, 'minf'), stbl = get(minf, 'stbl');
    const sd = get(stbl, 'stsd'), ts = get(stbl, 'stts'), sc = get(stbl, 'stsc');
    const sz = get(stbl, 'stsz'), co = get(stbl, 'stco') || get(stbl, 'co64');
    if (!co || !sz || !ts || !sc || u32(sd, 4) !== 1 || readFourCC(view, sd.dataStart + 12) !== 'mp4a') return null;

    const wide = b => view.getUint8(b.dataStart) === 1;
    const scale = b => u32(b, wide(b) ? 20 : 12);
    const hz = scale(mdhd);
    if (!hz || !scale(mvhd)) return null;
    const edit = get(trak, 'edts', 'elst');
    let delay = 0;
    if (edit) {
      if (u32(edit, 4) !== 1) return null;
      delay = wide(edit) ? readUint64(view, edit.dataStart + 16) : view.getInt32(edit.dataStart + 12);
      if (delay < 0 || delay > hz * 10) return null;
    }

    // stts 是按相同帧时长分组的时间表。首尾向外取整到音频帧边界。
    let ticks = 0, sample = 0, first = -1, count = 0, duration = 0;
    const runs = [];
    for (let i = 0; i < u32(ts, 4); i++) {
      const n = u32(ts, 8 + i * 8), step = u32(ts, 12 + i * 8);
      if (!step) return null;
      const lo = Math.max(0, Math.floor((start * hz + delay - ticks) / step));
      const hi = Math.min(n, Math.ceil((end * hz + delay - ticks) / step));
      if (hi > lo) {
        if (first < 0) first = sample + lo;
        count += hi - lo;
        duration += (hi - lo) * step;
        runs.push(words(hi - lo, step));
      }
      ticks += n * step;
      sample += n;
      if (ticks >= end * hz + delay) break;
    }
    if (!count || count > 200000 || first + count > u32(sz, 8) || duration / hz < end - start - 0.1) return null;
    const fixed = u32(sz, 4);
    const sizeAt = i => fixed || u32(sz, 12 + 4 * i);
    const payload = [];
    let total = 0, row = 0, copied = 0;
    sample = 0;
    for (let chunk = 1; chunk <= u32(co, 4) && copied < count; chunk++) {
      while (row + 1 < u32(sc, 4) && u32(sc, 8 + (row + 1) * 12) <= chunk) row++;
      const next = sample + u32(sc, 12 + row * 12);
      if (next > first) {
        const lo = Math.max(first, sample), hi = Math.min(first + count, next);
        let offset = co.type === 'co64' ? readUint64(view, co.dataStart + 8 * chunk) : u32(co, 4 + chunk * 4);
        if (fixed) offset += (lo - sample) * fixed;
        else for (let j = sample; j < lo; j++) offset += sizeAt(j);
        let length = 0;
        for (let j = lo; j < hi; j++) length += sizeAt(j);
        if (!length || offset + length > file.size || total + length > 64 * 1024 * 1024) return null;
        signal?.throwIfAborted();
        // 实际复制字节，不能让 IndexedDB 留下依赖原文件的切片。
        payload.push(await file.slice(offset, offset + length).arrayBuffer());
        total += length;
        copied += hi - lo;
      }
      sample = next;
    }
    if (copied !== count) return null;

    const header = (b, time) => {
      const result = raw(b).slice();
      const out = new DataView(result.buffer);
      const pos = b.dataStart - b.offset + (b === tkhd ? 20 : 16) + (wide(b) ? 8 : 0);
      if (wide(b)) out.setBigUint64(pos, BigInt(time));
      else out.setUint32(pos, time);
      return result;
    };
    const ftyp = box('ftyp', new TextEncoder().encode('M4A '), words(0), new TextEncoder().encode('M4A isommp42'));
    const sizes = sz.dataStart + 12 + first * 4;
    function makeMovie(offset) {
      const table = box('stbl', raw(sd), box('stts', words(0, runs.length), ...runs),
        box('stsc', words(0, 1, 1, count, 1)),
        box('stsz', words(0, fixed, count), fixed ? new Uint8Array() : bytes.subarray(sizes, sizes + count * 4)),
        box('stco', words(0, 1, offset)));
      const info = box('minf', raw(get(minf, 'smhd')), raw(get(minf, 'dinf')), table);
      const media = box('mdia', header(mdhd, duration), raw(get(mdia, 'hdlr')), info);
      const movieTime = Math.round(duration * scale(mvhd) / hz);
      return box('moov', header(mvhd, movieTime), box('trak', header(tkhd, movieTime), media));
    }
    const movie = makeMovie(ftyp.size + makeMovie(0).size + 8);
    return new Blob([ftyp, movie, box('mdat', ...payload)], { type: 'audio/mp4' });
  }

  ns.cutM4a = cutM4a;
})(window.ABPlayer);
