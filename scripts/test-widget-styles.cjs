const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { chromium } = require('playwright');

test('panel waits for imported CSS and respects closing during loading', async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  try {
    for (const closeDuringLoad of [false, true]) {
      const page = await browser.newPage();
      let releaseImport, importRequested;
      const blocked = new Promise(resolve => { releaseImport = resolve; });
      const requested = new Promise(resolve => { importRequested = resolve; });
      await page.route('https://subtitles.test/**', async route => {
        if (route.request().url().endsWith('content.css')) {
          await route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'text/css', body: '@import url("widget.css");' });
        } else {
          importRequested();
          await blocked;
          await route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'text/css', body: fs.readFileSync('extension/modules/styles/widget.css', 'utf8') });
        }
      });
      await page.setContent('<video style="width:800px;height:450px"></video>');
      await page.addScriptTag({ content: fs.readFileSync('extension/modules/widget.js', 'utf8') });
      await page.evaluate(() => {
        const SC = window.__SC;
        SC.extensionBaseUrl = 'https://subtitles.test/';
        SC.state = {};
        SC.getLocalVideo = () => document.querySelector('video');
        SC.setupWidgetEvents = SC.setupDraggable = SC.syncVideoLayer = () => {};
        SC.setVideoElementPosition = (el, x, y) => Object.assign(el.style, { left: `${x}px`, top: `${y}px` });
        SC.initInPageWidget();
        SC.openWidget();
      });
      await requested;
      assert.deepEqual(await page.evaluate(() => ({
        ready: window.__SC.widgetStylesReady,
        visibility: getComputedStyle(window.__SC.widgetEl).visibility
      })), { ready: false, visibility: 'hidden' });
      if (closeDuringLoad) await page.evaluate(() => window.__SC.closeWidget());
      releaseImport();
      await page.waitForFunction(() => window.__SC.widgetStylesReady);
      const result = await page.evaluate(() => {
        const SC = window.__SC, style = getComputedStyle(SC.widgetEl);
        return { visible: SC.state.widgetVisible, display: style.display,
          visibility: style.visibility, position: style.position, left: SC.widgetEl.style.left };
      });
      assert.equal(result.visible, !closeDuringLoad);
      if (closeDuringLoad) assert.equal(result.display, 'none');
      else {
        assert.equal(result.display, 'flex');
        assert.equal(result.visibility, 'visible');
        assert.equal(result.position, 'fixed');
        assert.ok(result.left.endsWith('px'));
      }
      // Opening a fully loaded panel moves its host into the player.
      // Check every frame after the move, when linked styles could disappear.
      const frames = await page.evaluate(async () => {
        const SC = window.__SC;
        SC.openWidget();
        const player = document.createElement('div');
        document.body.appendChild(player);
        player.appendChild(SC.hostEl);
        const frames = [];
        for (let i = 0; i < 5; i++) {
          await new Promise(requestAnimationFrame);
          frames.push(getComputedStyle(SC.widgetEl).display);
        }
        return frames;
      });
      assert.deepEqual(frames, Array(5).fill('flex'));
      await page.close();
    }
  } finally { await browser.close(); }
});
