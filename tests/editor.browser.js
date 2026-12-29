// 浏览器回归测试。仅测试需要 playwright 和 jszip，阅读器本身不依赖它们。
// node tests/editor.browser.js [index.html 或便携版路径]。可用 TEST_BROWSER 指定 Edge。
const { chromium } = require('playwright');
const JSZip = require('jszip');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');

async function samples(japanese = false) {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>');
  zip.file('book.opf', '<package><metadata><title>' + (japanese ? '双语跟读' : '校对测试') + '</title></metadata><manifest><item id="one" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/></spine></package>');
  zip.file('one.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>校对测试</title></head><body>' +
    (japanese
      ? '<p>雨が降った。すぐに<ruby>傘<rt>かさ</rt></ruby>を開いて、駅まで歩きました。</p><p>下雨了。我马上打开伞，步行去了车站。</p>'
      : '<p>窗外下起了雨。她拿出<ruby>雨伞<rt>あまがさ</rt></ruby>。</p><p>走过石桥。草地上都是露水。回家吧。</p>') +
    '</body></html>');
  const epub = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const audio = Buffer.alloc(44 + 8000 * 2 * 12);
  audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8); audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24); audio.writeUInt32LE(16000, 28);
  audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(audio.length - 44, 40);
  const lines = japanese ? ['雨が降ったすぐに傘を開いて', '駅まで歩きました'] : ['窗外下起了雨', '她拿出雨伞', '走过石桥', '草地上都是露水', '回家吧'];
  const srt = lines.map((s, i) => (i + 1) + '\n00:00:0' + (2*i) + ',000 --> 00:00:0' + (2*i+1) + ',000\n' + s + '\n').join('\n');
  return [
    { name: japanese ? 'parallel.epub' : 'book.epub', buffer: epub, mimeType: 'application/epub+zip' },
    { name: 'book.wav', buffer: audio, mimeType: 'audio/wav' },
    { name: 'book.srt', buffer: Buffer.from(srt), mimeType: 'text/plain' },
  ];
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => { errors.push(e.message); console.error(e); });
    page.on('dialog', async d => {
      if (d.type() === 'beforeunload') return d.accept();
      errors.push(d.message());
      await d.dismiss();
    });
    const files = await samples();
    const load = async (inputs = files) => {
      await page.goto(pathToFileURL(process.argv[2] || 'index.html').href);
      await page.setInputFiles('#inputEpub', inputs);
      await page.waitForFunction(() => window.ABPlayer.app.player.audio.readyState >= 1);
      await page.keyboard.press('e');
      await page.waitForSelector('#subtitleEditorDock.open');
    };
    const click = id => page.locator('#' + id).click();
    const cue = i => page.locator('[data-cue-idx="' + i + '"]');
    const seg = i => page.locator('.epub-body [data-seg-idx="' + i + '"]');
    const text = id => page.locator('#' + id).inputValue();
    const seek = time => page.evaluate(t => window.ABPlayer.app.player.seek(t), time);
    const active = () => page.locator('.epub-body .ab-seg.active').allTextContents();
    const select = async (a, x, b, y) => {
      await page.evaluate(([a, x, b, y]) => {
        const spans = document.querySelectorAll('.epub-body .ab-seg');
        window.getSelection().setBaseAndExtent(spans[a].firstChild, x, spans[b].firstChild, y);
      }, [a, x, b, y]);
      await page.waitForFunction(() => document.getElementById('edBtnBindCueToSeg').textContent.includes('选区'));
    };
    await load();
    if (process.env.TEST_SCREENSHOT) await page.screenshot({ path: process.env.TEST_SCREENSHOT });
    const original = await page.locator('.epub-body').textContent();
    await cue(1).click();
    await seg(3).click();
    assert.equal(await text('edCueText'), '她拿出雨伞');
    assert.equal(await text('edBookSegText'), '草地上都是露水。');
    assert.equal(await page.evaluate(() => window.ABPlayer.app.player.audio.currentTime), 0);
    await seek(4.2);
    assert.equal(await text('edCueText'), '她拿出雨伞');
    assert.equal(await text('edBookSegText'), '草地上都是露水。');
    await click('edBtnBindCueToSeg');
    await seek(2.2);
    assert.deepEqual(await active(), ['草地上都是露水。']);
    await click('edBtnUndo');
    assert.deepEqual(await active(), ['她拿出雨伞あまがさ。']);
    console.log('OK independent selection, playback, rebind, undo');
    // 在同一句中反向拖选，模拟实际鼠标输入。
    await seg(3).hover();
    const box = await seg(3).boundingBox();
    const midY = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 6 / 8, midY);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 2 / 8, midY, { steps: 8 });
    await page.mouse.up();
    assert.equal(await page.locator('#edAlignHint').textContent(), '选区 · 上都是露');
    await click('edBtnBindCueToSeg');
    assert.deepEqual(await active(), ['上都是露']);
    await seg(0).click();
    await click('edBtnBindCueToSeg');
    assert.deepEqual(await active(), ['窗外下起了雨。']);
    assert.equal(await page.locator('.manual-locked').count(), 1);
    await click('edBtnUndo');
    assert.deepEqual(await active(), ['上都是露']);
    await click('edBtnUndo');
    assert.equal(await page.locator('.epub-body .ab-seg').count(), 5);
    await seg(1).click();
    await page.locator('#edBookSegText').evaluate(el => el.setSelectionRange(2, 2));
    await click('edBtnSplitBookSeg');
    assert.equal(await page.locator('.epub-body .ab-seg').count(), 6);
    assert.equal(await page.locator('.epub-body ruby').count(), 1);
    await click('edBtnMergeBookSeg');
    assert.equal(await page.locator('.epub-body').textContent(), original);
    await click('edBtnUndo');
    await click('edBtnUndo');
    console.log('OK backward mouse drag, partial range, move, split, merge');
    await select(1, 1, 2, 2);
    await click('edBtnBindNext');
    assert.equal(await text('edCueText'), '走过石桥');
    assert.equal(await page.locator('.epub-body').textContent(), original);
    assert.deepEqual(await active(), ['拿出雨伞あまがさ。', '走过']);
    assert.equal(await page.locator('.epub-body ruby').count(), 1);
    await click('edBtnRealign');
    assert.deepEqual(await active(), ['拿出雨伞あまがさ。', '走过']);
    await page.reload();
    await load();
    await seek(2.1);
    assert.deepEqual(await active(), ['拿出雨伞あまがさ。', '走过']);
    console.log('OK multi-paragraph range, ruby, next, realign, reopen');
    await seg(3).click();
    await click('edBtnUnlock');
    assert.equal(await page.locator('.manual-locked').count(), 0);
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('.manual-locked').count(), 2);
    await cue(1).click();
    await page.click('[data-nudge-target="start"][data-nudge-delta="0.1"]');
    await seek(2.02);
    assert.deepEqual(await active(), []);
    await seek(2.15);
    assert.deepEqual(await active(), ['拿出雨伞あまがさ。', '走过']);
    await click('edBtnAudition');
    await page.waitForFunction(() => {
      const audio = window.ABPlayer.app.player.audio;
      return audio.paused && audio.currentTime >= 3;
    });
    await click('edFollow');
    await seek(6.2);
    assert.equal(await text('edCueText'), '草地上都是露水');
    assert.equal(await text('edBookSegText'), '草地上都是露水。');
    console.log('OK release, shortcut, nudge, audition, follow');
    for (let i = 0; i < 5; i++) await click('edBtnDelete');
    assert.equal(await page.locator('.epub-body .has-time').count(), 0);
    assert.equal(await page.locator('.epub-body .manual-locked').count(), 0);
    assert.equal(await page.locator('#edBtnBindCueToSeg').isDisabled(), true);
    await click('edBtnCreateCueFromSeg');
    assert.equal(await page.locator('.epub-body .manual-locked').count(), 1);
    assert.equal(await page.locator('#edBtnRealign').isEnabled(), true);
    console.log('OK delete all, add and bind');
    await page.goto('about:blank');
    await load(files.slice(1));
    await cue(2).click();
    assert.equal(await text('edCueText'), '走过石桥');
    assert.equal(await page.evaluate(() => window.ABPlayer.app.player.audio.currentTime), 4);
    assert.equal(await page.locator('#edBtnAudition').isVisible(), true);
    console.log('OK audio with SRT, no EPUB');

    await page.goto('about:blank');
    await load(await samples(true));
    const portions = () => page.evaluate(() => ['ab-spoken', 'ab-translation'].map(name =>
      [...(CSS.highlights.get(name) || [])].map(r => r.cloneContents().textContent).join('')));
    await seek(0.5);
    assert.equal(await page.locator('.epub-body .ab-seg.active').count(), 2);
    assert.equal(await page.locator('.epub-body .companion-active').count(), 2);
    assert.deepEqual(await portions(), ['すぐに傘かさを開いて、', '我马上打开伞，']);
    await seek(1.5);
    assert.deepEqual(await portions(), ['', '']);
    assert.deepEqual(await active(), []);
    await seek(2.5);
    assert.deepEqual(await portions(), ['駅まで歩きました。', '步行去了车站。']);
    await click('edBtnRealign');
    assert.deepEqual(await portions(), ['駅まで歩きました。', '步行去了车站。']);
    assert.equal(await page.locator('.epub-body ruby rt').textContent(), 'かさ');
    assert.deepEqual(errors, []);
    console.log('OK bilingual cue ranges, ruby, pause, realign');

    await click('btnToggleEditor');
    await page.evaluate(() => {
      const last = document.querySelector('.epub-body [data-seg-idx="3"]').firstChild;
      const at = last.data.indexOf('步行');
      window.getSelection().setBaseAndExtent(last, last.length, last, at);
    });
    await click('btnVoiceSelection');
    assert.equal(await text('voiceStart'), '00:00:02.000');
    assert.equal(await text('voiceEnd'), '00:00:03.000');
    assert.equal(await page.locator('#voiceText').textContent(), '步行去了车站。');
    await page.locator('[data-input="voiceStart"][data-shift="-0.1"]').click();
    assert.equal(await text('voiceStart'), '00:00:01.900');
    await click('voiceSave');
    await page.waitForSelector('#voiceList article');
    await page.reload();
    await click('tabVoice');
    await page.locator('#voiceList article .btn').click();
    await page.waitForFunction(() => document.querySelector('#voiceList audio')?.currentTime > 0.05);
    assert.equal(await page.evaluate(() => window.ABPlayer.app.book), null);
    const result = await page.evaluate(async () => {
      const store = window.ABPlayer.VoiceStore;
      const [clip] = await store.list();
      const backup = await store.backup([clip]);
      await store.remove(clip.id);
      const first = await store.restore(backup);
      const second = await store.restore(backup);
      const [restored] = await store.list();
      return [first, second, restored.text, restored.audio.type, restored.audio.size === clip.audio.size,
        document.querySelector('#voiceList audio').duration];
    });
    assert.deepEqual(result, [1, 0, '步行去了车站。', 'audio/wav', true, 1.1]);
    assert.deepEqual(errors, []);
    console.log('OK reversed selection, voice export, reload without book, playback and deduplicated restore');
  } finally {
    await browser.close();
  }
}
run().catch(err => { console.error(err); process.exitCode = 1; });
