const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
let chromium;
try { ({ chromium } = require('playwright')); } catch {}

test('overlay keeps selector slots when tracks and translations arrive in different orders', {
  skip: !chromium && 'Install Playwright to run browser layout checks'
}, async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    await page.setContent('<video style="width:800px;height:450px"></video>');
    await page.addScriptTag({ content: fs.readFileSync('extension/modules/overlay.js', 'utf8') });
    await page.evaluate(async css => {
      const SC = window.__SC, video = document.querySelector('video');
      SC.state = {
        subtitlesEnabled: true, fontSize: 20, globalStyles: {},
        languages: [
          { id: 'english', mode: 'track', trackId: 'track:en', visible: true },
          { id: 'russian', mode: 'trans', targetLang: 'ru', visible: true }
        ],
        currentActiveLine: {
          text: 'Wrong fallback text', trackTexts: { 'track:en': '' },
          translations: { russian: 'Русский текст', ru: 'Wrong language fallback' }
        }
      };
      SC.getLocalVideo = SC.getActiveVideo = () => video;
      SC.getAvailableVideoTracks = () => [{ value: 'track:en', label: 'English' }];
      SC.escapeHtml = text => String(text || '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
      SC.getLangName = code => code;
      SC.setVideoElementPosition = (el, x, y) => { el.style.left = x + 'px'; el.style.top = y + 'px'; };
      const panel = document.createElement('div'), style = document.createElement('style');
      style.textContent = css;
      panel.append(style);
      SC.initOverlay(panel);
      await Promise.resolve();
    }, fs.readFileSync('extension/modules/styles/overlay.css', 'utf8'));

    for (const tags of [false, true]) for (const alignment of ['left', 'center', 'right']) {
      const layout = await page.evaluate(({ alignment, tags }) => {
        const SC = window.__SC, root = SC.overlayShadowRoot;
        SC.state.showLanguageTags = tags;
        SC.state.globalStyles.textAlign = alignment;
        SC.state.globalStyles.selectorBg = { enabled: true, padding: 4 };
        SC.state.currentActiveLine.trackTexts['track:en'] = 'A longer English subtitle';
        SC.state.currentActiveLine.translations.russian = 'Короткий';
        SC.updateVideoOverlayContent();
        return Array.from(root.querySelectorAll('.sc-vol-text'), text => {
          const box = text.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(text);
          const ink = range.getBoundingClientRect();
          const tag = text.parentNode.querySelector('.sc-vol-tag')?.getBoundingClientRect();
          return { left: box.left, right: box.right, inkLeft: ink.left, inkRight: ink.right,
            tagRight: tag?.right,
            alignment: getComputedStyle(text).textAlign };
        });
      }, { alignment, tags });
      const anchor = row => alignment === 'left' ? row.left : alignment === 'right' ? row.right : (row.left + row.right) / 2;
      assert.ok(Math.abs(anchor(layout[0]) - anchor(layout[1])) < 0.5, JSON.stringify(layout));
      assert.ok(layout[0].right - layout[0].left > layout[1].right - layout[1].left + 30,
        'Short subtitle background must retain its own width');
      for (const row of layout) {
        assert.equal(row.alignment, alignment);
        if (tags) assert.ok(Math.abs(row.left - row.tagRight - 8) < 0.5);
        const delta = alignment === 'left' ? row.inkLeft - row.left
          : alignment === 'right' ? row.right - row.inkRight
          : (row.inkLeft + row.inkRight - row.left - row.right) / 2;
        assert.ok(Math.abs(delta - (alignment === 'center' ? 0 : 4)) < 1, `Incorrect ${alignment} alignment: ${JSON.stringify(row)}`);
      }
      for (const x of [0, 100]) {
        const bounds = await page.evaluate(x => {
          const SC = window.__SC;
          SC.state.overlayPosX = x;
          SC.state.currentActiveLine.trackTexts['track:en'] = 'Long subtitle that must wrap within the video. '.repeat(8);
          SC.updateVideoOverlayContent();
          const video = document.querySelector('video').getBoundingClientRect();
          const overlay = SC.overlayEl.getBoundingClientRect();
          return { videoLeft: video.left, videoRight: video.right, left: overlay.left, right: overlay.right,
            children: Array.from(SC.overlayShadowRoot.querySelectorAll('.sc-vol-tag, .sc-vol-text'), el => {
              const r = el.getBoundingClientRect(); return { left: r.left, right: r.right };
            }) };
        }, x);
        assert.ok(Math.abs(x === 0 ? bounds.left - bounds.videoLeft : bounds.right - bounds.videoRight) < 1);
        for (const child of bounds.children) {
          assert.ok(child.left >= bounds.left - 1 && child.right <= bounds.right + 1, JSON.stringify(bounds));
        }
      }
    }
    await page.evaluate(() => {
      const SC = window.__SC;
      SC.state.globalStyles = {};
      SC.state.currentActiveLine.translations.russian = 'Русский текст';
      SC.state.currentActiveLine.trackTexts['track:en'] = 'English text';
      SC.updateVideoOverlayContent();
    });
    for (const tags of [false, true]) {
      const stages = await page.evaluate(tags => {
        const SC = window.__SC, root = SC.overlayShadowRoot;
        SC.state.showLanguageTags = tags;
        const snapshot = () => Array.from(root.querySelectorAll('.sc-vol-line'), row => {
          const text = row.querySelector('.sc-vol-text');
          return { id: row.dataset.selectorId, text: text.textContent,
            y: text.getBoundingClientRect().y, visibility: getComputedStyle(text).visibility };
        });
        const stages = [];
        SC.state.currentActiveLine.trackTexts['track:en'] = '';
        SC.updateVideoOverlayContent(); stages.push(snapshot());
        SC.state.currentActiveLine.trackTexts['track:en'] = 'English text';
        SC.updateVideoOverlayContent(); stages.push(snapshot());
        delete SC.state.currentActiveLine.translations.russian;
        SC.updateVideoOverlayContent(); stages.push(snapshot());
        SC.state.currentActiveLine.translations.russian = '';
        SC.updateVideoOverlayContent(); stages.push(snapshot());
        SC.state.currentActiveLine.translations.russian = 'Русский текст';
        SC.updateVideoOverlayContent(); stages.push(snapshot());
        return stages;
      }, tags);
      for (const stage of stages) {
        assert.deepEqual(stage.map(row => row.id), ['english', 'russian']);
        assert.ok(stage[0].y < stage[1].y);
        assert.ok(!stage.some(row => row.text.includes('Wrong')));
        assert.ok(Math.abs(stage[1].y - stages[0][1].y) < 0.5,
          `Russian slot moved with tags=${tags}: ${JSON.stringify(stages)}`);
      }
      assert.equal(stages[0][0].visibility, 'hidden');
      assert.equal(stages[3][1].visibility, 'hidden');
      assert.equal(stages[4][1].text, 'Русский текст');
    }
    for (const tags of [false, true]) {
      const positions = await page.evaluate(tags => {
        const SC = window.__SC, root = SC.overlayShadowRoot;
        SC.state.showLanguageTags = tags;
        SC.state.currentActiveLine.trackTexts['track:en'] = 'A long English subtitle that wraps across multiple lines. '.repeat(5);
        SC.updateVideoOverlayContent();
        const russian = () => root.querySelector('[data-selector-id="russian"] .sc-vol-text').getBoundingClientRect().y;
        const before = russian();
        SC.state.currentActiveLine.trackTexts['track:en'] = '';
        SC.updateVideoOverlayContent();
        const after = russian();
        return { before, after };
      }, tags);
      assert.ok(Math.abs(positions.before - positions.after) < 0.5,
        `Wrapped English gap shifted Russian with tags=${tags}: ${JSON.stringify(positions)}`);
    }
  } finally { await browser.close(); }
});
