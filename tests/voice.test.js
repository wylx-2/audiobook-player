// node --test tests/voice.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
global.window = {};
require('../js/parsers/aligner.js');
require('../js/core/clip-time.js');
const { resolve, seconds, clock } = window.ABPlayer.ClipTime;
const part = (idx, text, from = 0, to = text.length) => ({ idx, text, from, to });
const pick = (...parts) => ({ text: parts.map(p => p.text.slice(p.from, p.to)).join(' '), parts });

const lines = [{ idx: 0, text: '風が吹いて、雨が降った。', links: [1] }, { idx: 1, text: '起风了，下雨了。' }];
const times = [
  { idx: 0, start: 35, end: 37, pieces: [{ idx: 0, lo: 0, hi: 5, total: 10, translation: { idx: 1, lo: 0, hi: 3 } }] },
  { idx: 0, start: 38, end: 40, pieces: [{ idx: 0, lo: 5, hi: 10, total: 10, translation: { idx: 1, lo: 3, hi: 6 } }] },
];

test('选译文时仅截取对应的原音，叠加字幕偏移', () => {
  const clip = resolve(lines, times, pick(part(1, lines[1].text, 4)), null, -0.25);
  assert.deepEqual([clip.start, clip.end, clip.text, clip.estimated], [37.75, 39.75, '下雨了。', false]);
});

test('当前朗读片段保留原文标点，跨字幕选区保留中间停顿', () => {
  const clip = resolve(lines, times, null, times[1], 0);
  assert.deepEqual(clip, { text: '雨が降った。', start: 38, end: 40, estimated: false });
  const full = resolve(lines, times, pick(part(0, lines[0].text)), null, 0.5);
  assert.deepEqual([full.start, full.end], [35.5, 40.5]);
});

test('跨句选取半句，保留完整字幕范围供试听选择', () => {
  const seg = [{ idx: 0, text: '天气真好。' }, { idx: 1, text: '出去玩吧。' }];
  const timeline = [{ start: 10, end: 14, pieces: [{ idx: 0, lo: 0, hi: 4, total: 4 },
    { idx: 1, lo: 0, hi: 4, total: 4 }] }];
  const range = pick(part(0, seg[0].text, 2), part(1, seg[1].text, 0, 2));
  const clip = resolve(seg, timeline, range, null, 0);
  assert.deepEqual([clip.start, clip.end, clip.fullStart, clip.fullEnd, clip.estimated], [11, 13, 10, 14, true]);
});

test('未对齐文字保持待确认，手动跨句绑定使用同一时段', () => {
  const seg = [{ idx: 0, text: '今天', start: 3, end: 4 }, { idx: 1, text: '下雨', manualJoin: true, companionOf: 0 },
    { idx: 2, text: '明天' }];
  const joined = resolve(seg, [seg[0]], pick(part(1, '下雨')), null, 0);
  assert.deepEqual([joined.start, joined.end], [3, 4]);
  assert.deepEqual(resolve(seg, [seg[0]], pick(part(2, '明天')), seg[0], 0), { text: '明天' });
});

test('全书时间、秒数和非法输入', () => {
  assert.equal(seconds(clock(25601.178)), 25601.178);
  assert.equal(seconds('123.25'), 123.25);
  assert.equal(seconds('02:03,25'), 123.25);
  for (const bad of ['', '-1', '2:60', '01:61:02', '0:02:03.2222']) assert.ok(Number.isNaN(seconds(bad)));
});
