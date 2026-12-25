/* ==========================================================================
   js/parsers/subtitle-writer.js — SRT / LRC 标准序列化与本地文件直写保存器
   支持：
   1. 将编辑后的 cues 重新生成标准 UTF-8 .srt 与 .lrc（含双语次行与静音清屏时间戳）
   2. File System Access API 原地覆盖直写硬盘（无需每次另存为），以及浏览器回退下载
   ========================================================================== */

window.ABPlayer = window.ABPlayer || {};

(function (ns) {
  'use strict';

  function formatSrtTimestamp(seconds) {
    const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const totalMs = Math.round(clamped * 1000);
    const hrs = Math.floor(totalMs / 3600000);
    const rem1 = totalMs % 3600000;
    const mins = Math.floor(rem1 / 60000);
    const rem2 = rem1 % 60000;
    const secs = Math.floor(rem2 / 1000);
    const ms = rem2 % 1000;
    return (
      String(hrs).padStart(2, '0') +
      ':' +
      String(mins).padStart(2, '0') +
      ':' +
      String(secs).padStart(2, '0') +
      ',' +
      String(ms).padStart(3, '0')
    );
  }

  function formatLrcTimestamp(seconds) {
    const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const totalCs = Math.round(clamped * 100);
    const mins = Math.floor(totalCs / 6000);
    const rem = totalCs % 6000;
    const secs = Math.floor(rem / 100);
    const cs = rem % 100;
    return (
      '[' +
      String(mins).padStart(2, '0') +
      ':' +
      String(secs).padStart(2, '0') +
      '.' +
      String(cs).padStart(2, '0') +
      ']'
    );
  }

  /**
   * 规范化并按起始时间排序 cues（拷贝并确保 end > start）
   */
  function normalizeCuesForSave(cues, bakeOffsetSec = 0) {
    const offset = Number(bakeOffsetSec) || 0;
    const cleaned = [];
    for (const c of cues || []) {
      const text = String(c.text || '').trim();
      const subText = String(c.subText || '').trim();
      if (!text && !subText) continue;
      const start = Math.max(0, Math.round(((Number(c.start) || 0) + offset) * 1000) / 1000);
      let end = Math.max(0, Math.round(((Number(c.end) || start + 2) + offset) * 1000) / 1000);
      if (end <= start) {
        end = Math.round((start + 0.3) * 1000) / 1000;
      }
      cleaned.push({
        start,
        end,
        text: text || subText,
        subText: text ? subText : '',
      });
    }
    cleaned.sort((a, b) => a.start - b.start);
    return cleaned;
  }

  function serializeSrt(cues, bakeOffsetSec = 0) {
    const list = normalizeCuesForSave(cues, bakeOffsetSec);
    const blocks = [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const lines = [
        String(i + 1),
        `${formatSrtTimestamp(c.start)} --> ${formatSrtTimestamp(c.end)}`,
        c.text,
      ];
      if (c.subText) {
        lines.push(c.subText);
      }
      blocks.push(lines.join('\r\n'));
    }
    return blocks.length ? blocks.join('\r\n\r\n') + '\r\n' : '';
  }

  function serializeLrc(cues, title = '', silenceClearSec = 1.5, bakeOffsetSec = 0) {
    const list = normalizeCuesForSave(cues, bakeOffsetSec);
    const lines = [];
    if (title) {
      lines.push(`[ti:${title}]`, '');
    }
    if (!list.length) {
      lines.push('[00:00.00]');
      return lines.join('\r\n') + '\r\n';
    }

    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const ts = formatLrcTimestamp(c.start);
      lines.push(`${ts}${c.text}`);
      if (c.subText) {
        lines.push(`${ts}${c.subText}`);
      }
      const nextStart = i + 1 < list.length ? list[i + 1].start : null;
      if (nextStart === null || nextStart - c.end > silenceClearSec) {
        lines.push(formatLrcTimestamp(c.end));
      }
    }
    return lines.join('\r\n') + '\r\n';
  }

  async function ensureReadWritePermission(handle) {
    if (!handle || typeof handle.queryPermission !== 'function') return false;
    const opts = { mode: 'readwrite' };
    if ((await handle.queryPermission(opts)) === 'granted') return true;
    if ((await handle.requestPermission(opts)) === 'granted') return true;
    return false;
  }

  async function writeTextToHandle(fileHandle, content) {
    const ok = await ensureReadWritePermission(fileHandle);
    if (!ok) {
      throw new Error('未获得文件写入权限');
    }
    const writable = await fileHandle.createWritable();
    await writable.write(content);
    await writable.close();
  }

  function triggerBrowserDownload(filename, content) {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  /**
   * 保存音轨字幕到磁盘：
   * 1. 若已有该字幕的 FileSystemFileHandle（或所在文件夹的 dirHandle），直接原地无感覆写硬盘原文件！
   * 2. 若支持 showSaveFilePicker（首次绑定），弹出一次保存框定位原文件，绑定句柄后后续即可一键原地直写！
   * 3. 兜底触发浏览器文件下载。
   */
  async function saveTrackSubtitles(track, options = {}) {
    if (!track) throw new Error('当前无活动音轨');

    const format = (options.format || track.subFormat || 'srt').toLowerCase();
    const syncBoth = Boolean(options.syncBoth);
    const bakeOffset = Number(options.bakeOffsetSec) || 0;
    const baseStem = track.fileStem || track.title || 'subtitle';

    // 若是单文件多章节 .m4b 拆分出的虚拟章节音轨，汇总同一底层文件的全部章节字幕一并保存，防止只写出单章覆盖整本书！
    const cuesToSave =
      track.sharedMedia && Array.isArray(track.sharedMedia.tracks)
        ? track.sharedMedia.tracks.flatMap((t) => t.cues || [])
        : track.cues || [];

    const dirHandle = (track.sharedMedia && track.sharedMedia.dirHandle) || track.dirHandle || null;
    const subHandles =
      (track.sharedMedia && track.sharedMedia.subHandles) ||
      track.subHandles ||
      {};

    const primaryExt = format === 'lrc' ? 'lrc' : 'srt';
    const primaryName = `${baseStem}.${primaryExt}`;
    const primaryContent =
      primaryExt === 'lrc'
        ? serializeLrc(cuesToSave, baseStem, 1.5, bakeOffset)
        : serializeSrt(cuesToSave, bakeOffset);

    let savedMethod = 'download';
    let savedFiles = [];

    function rememberHandle(ext, h) {
      subHandles[ext] = h;
      if (track.sharedMedia) {
        track.sharedMedia.subHandles = subHandles;
      } else {
        track.subHandles = subHandles;
      }
    }

    // 尝试通过目录句柄自动获取/创建同名文件句柄（支持同时写 .srt 与 .lrc！）
    if (dirHandle && typeof dirHandle.getFileHandle === 'function') {
      const dirOk = await ensureReadWritePermission(dirHandle);
      if (dirOk) {
        const primaryHandle = await dirHandle.getFileHandle(primaryName, { create: true });
        await writeTextToHandle(primaryHandle, primaryContent);
        rememberHandle(primaryExt, primaryHandle);
        track.subFormat = primaryExt;
        savedMethod = 'direct';
        savedFiles.push(primaryName);

        if (syncBoth) {
          const otherExt = primaryExt === 'srt' ? 'lrc' : 'srt';
          const otherName = `${baseStem}.${otherExt}`;
          const otherContent =
            otherExt === 'lrc'
              ? serializeLrc(cuesToSave, baseStem, 1.5, bakeOffset)
              : serializeSrt(cuesToSave, bakeOffset);
          const otherHandle = await dirHandle.getFileHandle(otherName, { create: true });
          await writeTextToHandle(otherHandle, otherContent);
          rememberHandle(otherExt, otherHandle);
          savedFiles.push(otherName);
        }
        return { method: savedMethod, files: savedFiles };
      }
    }

    // 尝试已绑定的单文件句柄直接写入
    const existingHandle = subHandles[primaryExt];
    if (existingHandle) {
      await writeTextToHandle(existingHandle, primaryContent);
      savedMethod = 'direct';
      savedFiles.push(existingHandle.name || primaryName);

      if (syncBoth) {
        const otherExt = primaryExt === 'srt' ? 'lrc' : 'srt';
        const otherHandle = subHandles[otherExt];
        if (otherHandle) {
          const otherContent =
            otherExt === 'lrc'
              ? serializeLrc(cuesToSave, baseStem, 1.5, bakeOffset)
              : serializeSrt(cuesToSave, bakeOffset);
          await writeTextToHandle(otherHandle, otherContent);
          savedFiles.push(otherHandle.name || `${baseStem}.${otherExt}`);
        }
      }
      return { method: savedMethod, files: savedFiles };
    }

    // 尝试调用系统原生保存对话框绑定句柄（绑定一次后以后 Ctrl+S 直接覆写）
    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const pickedHandle = await window.showSaveFilePicker({
          suggestedName: primaryName,
          types: [
            {
              description: primaryExt === 'lrc' ? 'LRC 歌词文件' : 'SRT 字幕文件',
              accept: { 'text/plain': ['.' + primaryExt] },
            },
          ],
        });
        await writeTextToHandle(pickedHandle, primaryContent);
        rememberHandle(primaryExt, pickedHandle);
        track.subFormat = primaryExt;
        return { method: 'direct', files: [pickedHandle.name || primaryName] };
      } catch (err) {
        if (err && err.name === 'AbortError') {
          return { method: 'cancelled', files: [] };
        }
        console.warn('showSaveFilePicker 不可用，回退至浏览器下载:', err);
      }
    }

    // 兜底：浏览器下载（适用于 file:// 严格限制或 Firefox）
    triggerBrowserDownload(primaryName, primaryContent);
    savedFiles.push(primaryName);
    if (syncBoth) {
      const otherExt = primaryExt === 'srt' ? 'lrc' : 'srt';
      const otherName = `${baseStem}.${otherExt}`;
      const otherContent =
        otherExt === 'lrc'
          ? serializeLrc(cuesToSave, baseStem, 1.5, bakeOffset)
          : serializeSrt(cuesToSave, bakeOffset);
      triggerBrowserDownload(otherName, otherContent);
      savedFiles.push(otherName);
    }
    return { method: 'download', files: savedFiles };
  }

  ns.SubtitleWriter = {
    formatSrtTimestamp,
    formatLrcTimestamp,
    normalizeCuesForSave,
    serializeSrt,
    serializeLrc,
    saveTrackSubtitles,
  };
})(window.ABPlayer);
