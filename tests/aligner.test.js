// node --test tests/aligner.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
global.window = {};
require('../js/parsers/parallel-align.js');
require('../js/parsers/aligner.js');
require('../js/core/player.js');
const { Aligner, Player } = window.ABPlayer;

function chapter(texts, index = 0) {
  return { index, title: '章节', segments: texts.map((text, idx) => ({ idx, text, start: null, end: null })) };
}
function track(texts, id = 'a') {
  return { id, cues: texts.map((text, i) => ({ text, start: 2 * i, end: 2 * i + 2 })) };
}
function pin(seg, tr, idx) {
  Object.assign(seg, { start: tr.cues[idx].start, end: tr.cues[idx].end, manualLock: true,
    pinnedCueIdx: idx, pinTrackKey: Aligner.trackKey(tr) });
}

test('长句不能抢走下一句已绑定的时间', () => {
  const ch = chapter(['春天到了花儿开了。', '旁白。', '夏日的傍晚。']);
  const tr = track(['春天到了', '花儿开了', '夏日的傍晚']);
  pin(ch.segments[1], tr, 1);
  Aligner.alignChapterWithCues(ch, tr.cues);
  assert.deepEqual(ch.segments.map(s => [s.start, s.end]), [[0, 2], [2, 4], [4, 6]]);
});

test('短对白共用一条字幕时按文本长度切换，标点不计入时长', () => {
  const ch = chapter(['走！', '去哪儿？', '去图书馆。']);
  Aligner.alignChapterWithCues(ch, track(['走去哪儿', '去图书馆']).cues);
  assert.deepEqual(ch.segments.map(s => [s.start, s.end]), [[0, 0.5], [0.5, 2], [2, 4]]);
  assert.equal(Player.findTimedIndex(ch.segments, 0.499), 0);
  assert.equal(Player.findTimedIndex(ch.segments, 0.5), 1);
  assert.equal(Player.findTimedIndex(ch.segments, 4), -1);
});

test('一句可匹配多条短字幕，跳过的句子不参与插值', () => {
  const ch = chapter(['这是一个测试。', '注释', '前方到站了！']);
  ch.segments[1].manualSkip = true;
  Aligner.alignChapterWithCues(ch, track(['这是', '一个', '测试', '注释', '前方到站了']).cues);
  assert.deepEqual(ch.segments.map(s => [s.start, s.end]), [[0, 6], [null, null], [8, 10]]);
});

test('音轨时间相同时用音轨标识恢复绑定和跨段选区', () => {
  const a = track(['松鼠跑进森林', '窗外下起了雨'], 'a');
  const b = track(['松鼠跑进森林', '窗外下起了雨'], 'b');
  const ch = chapter(['原文很长。', '横跨两段。', '窗外下起了雨。'], 1);
  pin(ch.segments[0], b, 0);
  ch.segments[1].manualJoin = true;
  Aligner.autoBindTracksToEpubChapters([ch], [a, b]);
  assert.equal(ch.audioTrackId, 'b');
  assert.equal(ch.segments[1].companionOf, 0);
  assert.equal(ch.segments[1].seekStart, 0);
  assert.equal(ch.segments[2].start, 2);
  Aligner.releaseGroup(ch.segments, 1);
  assert.equal(ch.segments[0].manualLock, false);
  assert.equal(ch.segments[1].manualJoin, false);
});

test('字幕增删和批量平移后跟随同一条字幕，删除目标时解除绑定', () => {
  const ch = chapter(['第一句', '需要校对']);
  const tr = track(['第一句', '第二句']);
  const target = ch.segments[1];
  pin(target, tr, 1);
  Aligner.refreshPins(ch, tr);
  tr.cues.unshift({ text: '开头', start: 0, end: 0.5 });
  tr.cues[2].start += 0.7;
  Aligner.refreshPins(ch, tr);
  assert.equal(target.pinnedCueIdx, 2);
  assert.equal(target.start, 2.7);
  tr.cues.pop();
  Aligner.refreshPins(ch, tr);
  assert.equal(target.manualLock, false);
});

test('同一长音轨的两章有重复台词时，重新对齐限于本章', () => {
  const tr = track(['走过石桥', '回家吧', '走过石桥', '回家吧']);
  const a = chapter(['走过石桥。', '回家吧。']);
  const b = chapter(['走过石桥。', '回家吧。'], 1);
  Aligner.autoBindTracksToEpubChapters([a, b], [tr]);
  pin(b.segments[1], tr, 3);
  Aligner.alignChapterWithCues(b, tr.cues, tr.id, [a, b]);
  assert.deepEqual(b.segments.map(s => s.start), [4, 6]);
});

function parallel(blocks) {
  const ch = chapter(blocks.flat());
  let idx = 0;
  blocks.forEach((lines, blockIdx) => {
    for (const _ of lines) ch.segments[idx++].blockIdx = blockIdx;
  });
  return ch;
}

test('交替段落内原文和译文按顺序配对，短译文不占用音频', () => {
  const ch = parallel([['今日は晴れです。', '一緒に歩きましょう。'], ['今天晴天。', '走吧。']]);
  const tr = track(['今日は晴れです', '一緒に歩きましょう']);
  Aligner.alignChapterWithCues(ch, tr.cues);
  const [a, b, c, d] = ch.segments;
  assert.deepEqual([a.links, b.links], [[2], [3]]);
  assert.deepEqual([c.start, d.start, c.seekStart, d.seekStart], [null, null, 0, 2]);
  assert.deepEqual([c.companionOf, d.companionOf], [0, 1]);
});

test('译文多一句、少一句都能联动，重复对齐不会积累旧链接', () => {
  const ch = parallel([['大雨が降ったので靴まで濡れました。', '帰ります。'],
    ['下大雨了。', '连鞋也湿了。', '回去吧。'], ['駅に着いた。', '急ぎましょう。'], ['到车站了，快走吧。']]);
  const tr = track(['大雨が降ったので靴まで濡れました', '帰ります', '駅に着いた', '急ぎましょう']);
  for (let i = 0; i < 2; i++) Aligner.alignChapterWithCues(ch, tr.cues);
  assert.deepEqual([0, 1, 5, 6].map(i => ch.segments[i].links), [[2, 3], [4], [7], [7]]);
  assert.equal(ch.companionCount, 4);
});

test('一条字幕跨两句，后一句再跨字幕。停顿不填满，译文按逗号跟读', () => {
  const ch = parallel([['春が来ました。', '風が吹いて、花が咲きました。'], ['春天来了。', '风吹过，花儿开了。']]);
  const tr = track(['春が来ました風が吹いて', '花が咲きました']);
  tr.cues[0].end = 1.4;
  Aligner.alignChapterWithCues(ch, tr.cues);
  const list = Player.timelineFor(ch.segments);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0].pieces.map(p => p.idx), [0, 1]);
  assert.equal(list[0].pieces[1].hi, list[1].pieces[0].lo);
  assert.equal(list[0].pieces[1].translation.hi, 3);
  assert.equal(list[1].pieces[0].translation.lo, 3);
  assert.equal(Player.findTimedIndex(list, 1.41), -1);
  assert.equal(Player.findTimedIndex(list, 2), 1);
  pin(ch.segments[1], tr, 1);
  Aligner.alignChapterWithCues(ch, tr.cues);
  assert.equal(ch.segments[1].start, 2);
  assert.equal(ch.segments[1].parts, null);
  assert.ok(!ch.segments[0].parts?.some(p => p.pieces.some(pc => pc.idx === 1)));
});

test('长日文跨三条字幕，汉字与假名不同也逐段切换，不硬切无标点的翻译', () => {
  const ch = parallel([['雨が降っていたから、傘を差して歩きながら、本屋へ行きました。'], ['下雨时我撑伞走到了书店。']]);
  const tr = track(['雨が降っていたから', 'かさを差して歩きながら', '本屋へ行きました']);
  Aligner.alignChapterWithCues(ch, tr.cues);
  const list = Player.timelineFor(ch.segments);
  assert.deepEqual(list.map(p => [p.idx, p.start, p.end]), [[0, 0, 2], [0, 2, 4], [0, 4, 6]]);
  assert.ok(list.every(p => !p.pieces[0].translation));
  const pieces = list.map(p => p.pieces[0]);
  assert.deepEqual(pieces.map(p => p.lo), [0, pieces[0].hi, pieces[1].hi]);
  assert.equal(pieces[2].hi, pieces[2].total);
});

test('假名读音能匹配汉字署名，手改文字不再使用旧注音', () => {
  const ch = chapter(['また会いましょう。', '青木花子']);
  ch.segments[1].reading = 'あおきはなこ';
  const tr = track(['また会いましょう', 'アオキハナコ']);
  Aligner.alignChapterWithCues(ch, tr.cues);
  assert.equal(ch.segments[1].start, 2);
  Object.assign(ch.segments[1], { text: '後日', _textRevised: true });
  Aligner.alignChapterWithCues(ch, tr.cues);
  assert.equal(ch.segments[1].start, null);
});

test('章内反复出现的名字异写可用于短台词，字幕原件保持不变', () => {
  const lines = ['今日はあおいと出かけます', '明日はあおいが来るでしょう', 'いつもあおいは笑っています'];
  const ch = chapter([...lines, 'もうすぐ到着です。', 'あの、あおい。', 'はい！', 'さようなら。']);
  const tr = track([...lines.map(s => s.replace('あおい', '葵')), 'もうすぐ到着です', 'あの、葵、はい！', 'さようなら']);
  const original = JSON.stringify(tr);
  Aligner.alignChapterWithCues(ch, tr.cues);
  const list = Player.timelineFor(ch.segments);
  assert.deepEqual(list[Player.findTimedIndex(list, 9)].pieces.map(p => p.idx), [4, 5]);
  assert.equal(JSON.stringify(tr), original);
});

test('日文单语书里的短汉字称呼不误判成译文', () => {
  const ch = parallel([['いらっしゃいませ。'], ['先生！'], ['どうぞこちらへ。']]);
  const tr = track(['いらっしゃいませ', '先生', 'どうぞこちらへ']);
  Aligner.alignChapterWithCues(ch, tr.cues);
  assert.equal(ch.segments[1].isTranslation, false);
  assert.equal(ch.segments[1].start, 2);
});

test('相同问答在假名和汉字间转换时保留独立时间，非复述不强配', () => {
  const ch = chapter(['おはようございます。', 'お、おちゃ？', 'おちゃ！', 'ありがとうございます。']);
  const tr = track(['おはようございます', 'お、お茶', 'お茶', 'ありがとうございます']);
  Aligner.alignChapterWithCues(ch, tr.cues);
  assert.deepEqual(ch.segments.map(s => s.start), [0, 2, 4, 6]);
  tr.cues[1].text = 'くるま';
  tr.cues[2].text = '電車';
  Aligner.alignChapterWithCues(ch, tr.cues);
  assert.ok(ch.segments.slice(1, 3).some(s => s.start == null));
});
