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
