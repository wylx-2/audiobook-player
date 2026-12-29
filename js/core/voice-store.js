/* 跨书的独立收藏库。记录中只存文字、来源信息与可播放的音频副本。 */
window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  async function transaction(mode, work) {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('abplayer-voice-clips', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('clips', { keyPath: 'id' });
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('clips', mode);
        tx.onabort = () => reject(tx.error || new Error('语音收藏未能保存'));
        const result = work(tx.objectStore('clips'));
        tx.oncomplete = () => resolve(result?.result);
      });
    } finally { db.close(); }
  }

  async function list() {
    const clips = await transaction('readonly', store => store.getAll());
    return clips.sort((a, b) => b.created - a.created);
  }

  function save(clip) {
    return transaction('readwrite', store => store.add(clip));
  }

  function remove(id) {
    return transaction('readwrite', store => store.delete(id));
  }

  const formats = { 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/webm': 'webm', 'audio/ogg': 'ogg' };
  const extension = audio => formats[audio.type.split(';')[0]];
  const dataUrl = audio => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(audio.slice(0, audio.size, audio.type.split(';')[0]));
  });

  // 导出的 HTML 不依赖阅读器、脚本、外部资源或原书，双击即可听，也可重新导入。
  async function backup(clips) {
    const parts = [`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; media-src data:">
      <title>我的语音收藏</title><style>body{max-width:720px;margin:36px auto;padding:0 20px;background:#faf6eb;color:#36281e;font:16px/1.8 system-ui}
      h1{font-size:24px}article{padding:20px 0;border-top:1px solid #d6cfbd}small{color:#78532c}p{white-space:pre-wrap;overflow-wrap:anywhere}audio{width:100%}</style>
      <h1>我的语音收藏</h1><main data-voice-library="1">`];
    for (const { audio, ...meta } of clips) {
      const card = document.createElement('article');
      card.dataset.clip = JSON.stringify(meta);
      const label = document.createElement('small');
      label.textContent = [meta.book, meta.chapter, ns.ClipTime.clock(meta.start)].join(' · ');
      const text = document.createElement('p');
      text.textContent = meta.text;
      const player = document.createElement('audio');
      player.controls = true;
      player.preload = 'none';
      player.setAttribute('src', await dataUrl(audio));
      card.append(label, text, player);
      parts.push(card.outerHTML, '\n');
    }
    parts.push('</main></html>');
    return new Blob(parts, { type: 'text/html;charset=utf-8' });
  }

  async function restore(file) {
    const template = document.createElement('template');
    template.innerHTML = await file.text();
    const cards = template.content.querySelectorAll('main[data-voice-library="1"] > article[data-clip]');
    const invalid = () => new Error('请选用阅读器导出的完整语音收藏 HTML。');
    if (!cards.length) throw invalid();
    const records = new Map();
    for (const node of cards) {
      let m;
      try { m = JSON.parse(node.dataset.clip); } catch { throw invalid(); }
      const src = node.querySelector('audio')?.getAttribute('src') || '';
      const match = /^data:(audio\/(?:mp4|wav|webm|ogg));base64,([a-zA-Z0-9+/]+=*)$/.exec(src);
      if (!match || !m || typeof m.id !== 'string' || !m.id || m.id.length > 128 ||
          ![m.book, m.chapter, m.text].every(v => typeof v === 'string') || !m.text.trim() ||
          ![m.start, m.end, m.created].every(Number.isFinite) || m.start < 0 || m.end <= m.start) throw invalid();
      const audio = new Blob([Uint8Array.from(atob(match[2]), c => c.charCodeAt(0))], { type: match[1] });
      const { id, book, chapter, text, start, end, created } = m;
      records.set(id, { id, book, chapter, text, start, end, created, audio });
    }
    let added = 0;
    await transaction('readwrite', store => {
      for (const record of records.values()) {
        const req = store.getKey(record.id);
        req.onsuccess = () => {
          if (req.result === undefined) { store.add(record); added++; }
        };
      }
    });
    return added;
  }

  ns.VoiceStore = { list, save, remove, backup, restore, extension };
})(window.ABPlayer);
