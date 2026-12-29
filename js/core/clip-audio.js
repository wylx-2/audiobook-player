/* 只处理当前文件的声音，不访问系统录音或麦克风。 */
window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  // 用独立播放头试听，保留正文的进度、倍速和单句循环位置。
  async function playWindow(url, start, end, signal, connect, progress) {
    const audio = new Audio();
    audio.preload = 'auto';
    let timer;
    try {
      await new Promise((resolve, reject) => {
        const cancel = () => reject(new DOMException('已取消', 'AbortError'));
        if (signal.aborted) return cancel();
        signal.addEventListener('abort', cancel, { once: true });
        audio.onerror = () => reject(new Error('无法读取这段音频，请检查源文件。'));
        audio.onended = resolve;
        audio.onloadedmetadata = () => {
          audio.currentTime = start;
          if (start === 0 && !audio.seeking) begin();
        };
        let started = false;
        function begin() {
          if (started || signal.aborted) return;
          started = true;
          try {
            connect?.(audio);
            audio.play().catch(reject);
            timer = setInterval(() => {
              const now = audio.currentTime;
              progress?.(Math.min(1, (now - start) / (end - start)));
              if (now >= end) resolve();
            }, 15);
          } catch (e) { reject(e); }
        }
        audio.onseeked = begin;
        audio.src = url;
      });
    } finally {
      clearInterval(timer);
      audio.onloadedmetadata = audio.onseeked = audio.onerror = audio.onended = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
  }

  // 小文件离线解码后按样本裁剪，兼容浏览器可解码的 WAV、MP3、FLAC 等。
  function wavClip(buffer, start, end) {
    const rate = buffer.sampleRate;
    const from = Math.round(start * rate), to = Math.min(buffer.length, Math.round(end * rate));
    const frames = to - from;
    if (frames <= 0) throw new Error('选区超出音频长度');
    const channels = Math.min(buffer.numberOfChannels, 2);
    const length = frames * channels * 2;
    const bytes = new Uint8Array(44 + length);
    const view = new DataView(bytes.buffer);
    const tag = (at, value) => bytes.set(new TextEncoder().encode(value), at);
    const u32 = (at, value) => view.setUint32(at, value, true);
    const u16 = (at, value) => view.setUint16(at, value, true);
    tag(0, 'RIFF'); u32(4, 36 + length); tag(8, 'WAVEfmt '); u32(16, 16);
    u16(20, 1); u16(22, channels); u32(24, rate); u32(28, rate * channels * 2);
    u16(32, channels * 2); u16(34, 16); tag(36, 'data'); u32(40, length);
    for (let ch = 0; ch < channels; ch++) {
      const pcm = buffer.getChannelData(ch);
      for (let i = 0; i < frames; i++) {
        const value = Math.max(-1, Math.min(1, pcm[from + i]));
        view.setInt16(44 + 2 * (i * channels + ch), Math.round(value * 32767), true);
      }
    }
    return new Blob([bytes], { type: 'audio/wav' });
  }

  // 其他长音轨只在本地实时转录选区。线路直连编码器，避免外放和整本解码。
  async function recordWindow(url, start, end, signal, progress) {
    if (!window.MediaRecorder || !window.AudioContext) throw new Error('此浏览器不支持截取该音频，请使用新版 Edge 或 Chrome。');
    const ctx = new AudioContext();
    const destination = ctx.createMediaStreamDestination();
    let recorder;
    try {
      await ctx.resume();
      recorder = new MediaRecorder(destination.stream, { audioBitsPerSecond: 96000 });
      const chunks = [];
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      const finished = new Promise(resolve => { recorder.onstop = resolve; });
      await playWindow(url, start, end, signal, audio => {
        ctx.createMediaElementSource(audio).connect(destination);
        recorder.start();
      }, progress);
      if (recorder.state !== 'recording') throw new Error('片段编码失败');
      recorder.stop();
      await finished;
      const audio = new Blob(chunks, { type: recorder.mimeType.split(';')[0] });
      if (!audio.size || !ns.VoiceStore.extension(audio)) throw new Error('未生成可保存的语音。');
      return audio;
    } finally {
      if (recorder?.state === 'recording') recorder.stop();
      destination.stream.getTracks().forEach(t => t.stop());
      await ctx.close();
    }
  }

  async function extract(track, duration, start, end, signal, progress) {
    const file = track.file;
    if (file && /\.(m4b|m4a|mp4)$/i.test(file.name)) {
      try {
        const clip = await ns.cutM4a(file, start, end, signal);
        if (clip) return clip;
      } catch (err) {
        signal.throwIfAborted();
        console.warn('无法直接剪切此容器，尝试浏览器解码', err);
      }
    }
    signal.throwIfAborted();
    if (file && duration > 0 && duration <= 360 && file.size < 48 * 1024 * 1024) {
      try {
        const offline = new OfflineAudioContext(2, 1, 32000);
        const pcm = await offline.decodeAudioData(await file.arrayBuffer());
        signal.throwIfAborted();
        return wavClip(pcm, start, end);
      } catch (err) {
        signal.throwIfAborted();
        console.warn('转为实时截取', err);
      }
    }
    progress(0);
    return recordWindow(track.objectUrl, start, end, signal, progress);
  }

  ns.ClipAudio = { playWindow, extract };
})(window.ABPlayer);
