const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const source = fs.readFileSync('extension/modules/settings_storage.js', 'utf8');

function storageHub() {
  const data = {}, listeners = [];
  const copy = value => JSON.parse(JSON.stringify(value));
  return { data, listeners,
    local: {
      get(keys, callback) { callback(copy(data)); },
      set(values, callback) {
        Object.assign(data, copy(values));
        callback?.();
        const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }]));
        for (const listener of listeners) listener(changes, 'local');
      }
    }
  };
}

function createPage(hub, origin = 'https://video.test', { fallback = false, frameOrigin } = {}) {
  const SC = {}, timers = new Map(), calls = { activity: [], controls: [] };
  const window = { __SC: SC, location: new URL(frameOrigin || origin) };
  window.self = window;
  window.top = frameOrigin ? { location: new URL(origin) } : window;
  let timerId = 0;
  vm.runInNewContext(source, {
    window, document: {}, URL,
    chrome: fallback ? undefined : { storage: {
      local: hub.local, onChanged: { addListener: listener => hub.listeners.push(listener) }
    } },
    localStorage: {
      getItem: key => hub.data[key] ? JSON.stringify(hub.data[key]) : null,
      setItem: (key, value) => { hub.data[key] = JSON.parse(value); }
    },
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  });
  SC.state = { ...SC.getBuiltInDefaultSettings(), subtitlesEnabled: false, lines: [] };
  SC.syncTranslationActivity = () => calls.activity.push(SC.state.subtitlesEnabled);
  SC.syncSettingsControls = () => calls.controls.push(SC.state.subtitlesEnabled);
  SC.initSettings();
  return { SC, calls, save(enabled) {
    SC.state.subtitlesEnabled = enabled;
    SC.autoSaveSiteSettings();
    for (const [id, callback] of timers) { timers.delete(id); callback(); }
  } };
}

test('both enabled and disabled subtitles survive reloading the same site', () => {
  const hub = storageHub(), page = createPage(hub);
  page.save(true);
  assert.equal(hub.data.sc_sites_settings['https://video.test'].subtitlesEnabled, true);
  const reloaded = createPage(hub);
  assert.equal(reloaded.SC.state.subtitlesEnabled, true);
  assert.deepEqual(reloaded.calls.activity, [true]);
  reloaded.save(false);
  assert.equal(createPage(hub).SC.state.subtitlesEnabled, false);
});

test('site origins keep independent switches, including different ports', () => {
  const hub = storageHub();
  createPage(hub).save(true);
  assert.equal(createPage(hub, 'https://other.test').SC.state.subtitlesEnabled, false);
  assert.equal(createPage(hub, 'https://video.test:8443').SC.state.subtitlesEnabled, false);
  assert.equal(createPage(hub).SC.state.subtitlesEnabled, true);
});

test('tabs and embedded players follow the main site switch and refresh translation activity', () => {
  const hub = storageHub(), main = createPage(hub), tab = createPage(hub);
  const frame = createPage(hub, 'https://video.test', { frameOrigin: 'https://embed.test' });
  main.save(true);
  for (const page of [tab, frame]) {
    assert.equal(page.SC.state.subtitlesEnabled, true);
    assert.deepEqual(page.calls.activity, [true]);
    assert.equal(page.calls.controls.at(-1), true);
  }
  frame.save(false);
  assert.equal(main.SC.state.subtitlesEnabled, false);
  assert.equal(tab.SC.state.subtitlesEnabled, false);
  assert.deepEqual(tab.calls.activity, [true, false]);
  assert.deepEqual(Object.keys(hub.data.sc_sites_settings), ['https://video.test']);
});

test('presets omit the switch and applying a preset preserves the local value', async () => {
  const hub = storageHub(), { SC, save } = createPage(hub);
  save(true);
  assert.equal(Object.hasOwn(SC.exportConfigurableSettings(true), 'subtitlesEnabled'), false);
  await SC.savePreset('style', 'Style');
  assert.equal(Object.hasOwn(hub.data.sc_presets.style.settings, 'subtitlesEnabled'), false);
  await SC.applyPresetToCurrentSite('style');
  assert.equal(SC.state.subtitlesEnabled, true);
  save(false);
  hub.data.sc_presets.style.settings.subtitlesEnabled = true;
  await SC.applyPresetToCurrentSite('style');
  assert.equal(SC.state.subtitlesEnabled, false, 'legacy preset data cannot enable another site');
});

test('sites without a saved switch default to off even if a legacy default preset contains it', () => {
  const hub = storageHub();
  hub.data.sc_presets = { default: { settings: { subtitlesEnabled: true } } };
  hub.data.sc_sites_settings = { 'https://video.test': { fontSize: 22 } };
  const { SC } = createPage(hub);
  assert.equal(SC.state.subtitlesEnabled, false);
  assert.equal(SC.state.fontSize, 22);
});

test('localStorage fallback also restores the site switch', () => {
  const hub = storageHub();
  createPage(hub, 'https://video.test', { fallback: true }).save(true);
  assert.equal(createPage(hub, 'https://video.test', { fallback: true }).SC.state.subtitlesEnabled, true);
});

test('own autosaves do not restart translation activity or save temporary UI state', () => {
  const hub = storageHub(), { SC, save, calls } = createPage(hub);
  SC.subtitleTestMode = true;
  SC.state.widgetVisible = true;
  save(true);
  assert.deepEqual(calls.activity, []);
  const saved = hub.data.sc_sites_settings['https://video.test'];
  assert.equal(Object.hasOwn(saved, 'subtitleTestMode'), false);
  assert.equal(Object.hasOwn(saved, 'widgetVisible'), false);
});
