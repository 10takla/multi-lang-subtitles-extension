// ADB UI automation is scoped to Nightly on an explicitly allowed device.
const PACKAGE = 'org.mozilla.fenix';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const debugLabel = /(?:remote.*debug.*USB|удал[её]нн.*отлад.*USB|отлад.*через USB)/i;

function decode(value) {
  return value.replace(/&#(x[\da-f]+|\d+);|&(quot|amp|lt|gt|apos);/gi, (_, n, entity) =>
    n ? String.fromCodePoint(n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : Number(n)) :
      ({ quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" })[entity]);
}

function nodesFromXml(xml) {
  const nodes = [], stack = [];
  for (const match of xml.matchAll(/<\/?node\b[^>]*>/g)) {
    if (match[0].startsWith('</')) { stack.pop(); continue; }
    const node = { parent: stack.at(-1) };
    for (const attr of match[0].matchAll(/([\w:-]+)="([^"]*)"/g)) node[attr[1]] = decode(attr[2]);
    const bounds = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(node.bounds || '');
    if (bounds) node.box = bounds.slice(1).map(Number);
    nodes.push(node);
    if (!match[0].endsWith('/>')) stack.push(node);
  }
  return nodes;
}

function visible(node) {
  return node.box && node.box[2] > node.box[0] && node.box[3] > node.box[1] && node.enabled !== 'false';
}

function label(node) {
  const text = node.text || '', description = node['content-desc'] || '';
  return text === description ? text : `${text} ${description}`.trim();
}

function uiFor(adb, log = () => {}) {
  const remote = `/sdcard/subtitles-ui-${process.pid}.xml`;
  return {
    async read() {
      let failure;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await adb(['shell', 'rm', '-f', remote]);
          const dump = await adb(['shell', 'uiautomator', 'dump', '--compressed', remote], { timeout: 15000 });
          const xml = await adb(['exec-out', 'cat', remote]);
          const nodes = xml.includes('<hierarchy') ? nodesFromXml(xml) : [];
          if (!nodes.length) throw new Error(`ADB не вернул дерево интерфейса: ${dump || 'пустой ответ uiautomator'}`);
          return nodes;
        } catch (error) {
          if (error.name === 'AbortError') throw error;
          failure = error;
          if (attempt < 2) log(`Интерфейс пока недоступен; повтор чтения ${attempt + 1}/2`);
        } finally {
          await adb(['shell', 'rm', '-f', remote]).catch(() => {});
        }
        await delay(400);
      }
      throw failure;
    },
    async tap(node) {
      if (!visible(node)) throw new Error('Элемент Nightly не виден на экране');
      const [left, top, right, bottom] = node.box;
      await adb(['shell', 'input', 'tap', String(Math.round((left + right) / 2)), String(Math.round((top + bottom) / 2))]);
      await delay(250);
    },
    async scroll(nodes, down = true) {
      const list = nodes.find(n => n.scrollable === 'true' && visible(n)) ||
        nodes.filter(visible).sort((a, b) => b.box[3] - a.box[3])[0];
      if (!list) throw new Error('Не удалось определить область прокрутки Nightly');
      const [l, t, r, b] = list.box, x = Math.round((l + r) / 2);
      const high = Math.round(t + (b - t) * 0.25), low = Math.round(t + (b - t) * 0.75);
      await adb(['shell', 'input', 'swipe', String(x), String(down ? low : high), String(x), String(down ? high : low), '300']);
    }
  };
}

function rowSwitch(nodes, textNode) {
  for (let row = textNode.parent; row; row = row.parent) {
    const found = nodes.filter(n => {
      if (n.checkable !== 'true' || !visible(n)) return false;
      for (let parent = n.parent; parent; parent = parent.parent) if (parent === row) return true;
      return false;
    });
    if (found.length === 1) return found[0];
    if (found.length > 1) return null;
  }
  return null;
}

async function enableDebugging(adb, log) {
  log('Открываю Firefox Nightly');
  await adb(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
  const resolved = await adb(['shell', 'cmd', 'package', 'resolve-activity', '--brief', PACKAGE]);
  const component = resolved.split(/\r?\n/).find(line => line.startsWith(`${PACKAGE}/`) && !/\s/.test(line));
  if (!component) throw new Error(`Не найдена стартовая Activity Nightly: ${resolved}`);
  const launched = await adb(['shell', 'am', 'start', '-W', '-n', component]);
  if (/\bError:|Exception|unable to resolve/i.test(launched)) throw new Error(`Не удалось открыть Nightly: ${launched}`);
  const sockets = await adb(['shell', 'cat', '/proc/net/unix']).catch(() => '');
  if (sockets.includes(`${PACKAGE}/firefox-debugger-socket`)) {
    log('Удалённая отладка уже доступна');
    return;
  }
  log('Ищу настройку удалённой отладки');
  const ui = uiFor(adb, log);
  let settings = false, menuOpen = false, idleAttempts = 0;
  for (let attempt = 0; attempt < 28; attempt++) {
    const nodes = await ui.read();
    const firefox = nodes.filter(n => n.package === PACKAGE && visible(n));
    if (firefox.some(n => /(?:terms of (?:use|service)|услови[яй].*использования|пользовательское соглашение)/i.test(label(n))) &&
        firefox.some(n => /^(?:Continue|Agree and continue|Продолжить|Принять и продолжить)$/i.test(label(n)))) {
      throw new Error('Первый запуск Nightly требует принятия условий. Подтвердите их самостоятельно в браузере и повторите задачу.');
    }
    const remoteLabel = firefox.find(n => debugLabel.test(label(n)));
    if (remoteLabel) {
      const toggle = rowSwitch(nodes, remoteLabel);
      if (!toggle) throw new Error('Не найден переключатель удалённой отладки Nightly');
      if (toggle.checked !== 'true') {
        log('Включаю удалённую отладку');
        await ui.tap(toggle);
        const updated = await ui.read();
        const updatedLabel = updated.find(n => n.package === PACKAGE && debugLabel.test(label(n)));
        if (!updatedLabel || rowSwitch(updated, updatedLabel)?.checked !== 'true') {
          throw new Error('Nightly не подтвердил включение удалённой отладки');
        }
      }
      await adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']);
      log('Удалённая отладка включена');
      return;
    }
    if (settings) { log('Прокручиваю настройки до удалённой отладки'); await ui.scroll(nodes); continue; }
    // Skip optional onboarding without choosing an account, a default browser, or legal consent.
    const skip = firefox.find(n => /^(?:Skip|Skip intro|Not now|Start browsing|Пропустить|Не сейчас|Начать просмотр|Начать работу)$/i.test(label(n)));
    if (skip && /start|начать/i.test(label(skip)) && nodes.some(n => /terms of (?:use|service)|условия использования|пользовательское соглашение/i.test(label(n)))) {
      throw new Error('Первый запуск Nightly требует принятия условий. Завершите его вручную и повторите задачу.');
    }
    if (skip) { log('Пропускаю необязательный шаг первого запуска'); await ui.tap(skip); idleAttempts = 0; continue; }
    const entry = firefox.find(n => /^(?:Settings|Настройки)$/i.test(label(n)));
    if (entry) { log('Открываю настройки Nightly'); await ui.tap(entry); settings = true; idleAttempts = 0; continue; }
    if (menuOpen) { log('Ищу пункт настроек в меню'); await ui.scroll(nodes); continue; }
    const menu = firefox.find(n => /^(?:More options|More settings|More|Menu|Ещё|Еще|Меню|Другие параметры|Другие настройки)$/i.test(label(n)) ||
      /(?:menuButton|menu_button|browser_menu_button)$/.test(n['resource-id'] || ''));
    if (menu) { log('Открываю меню Nightly'); await ui.tap(menu); menuOpen = true; idleAttempts = 0; continue; }
    if (++idleAttempts >= 3) throw new Error('Не найдено меню Nightly. Убедитесь, что первый запуск завершён и браузер открыт на переднем плане.');
    log(`Ожидаю интерфейс Nightly (${idleAttempts}/3)`);
    await delay(500);
  }
  throw new Error('Не удалось настроить Nightly автоматически. Разблокируйте экран; поддерживаются русские и английские названия настроек. При изменённом интерфейсе включите «Удалённая отладка через USB» вручную и повторите запуск.');
}

async function allowDebugConnection(adb, log, isRunning) {
  const ui = uiFor(adb);
  const deadline = Date.now() + 5 * 60000;
  while (isRunning() && Date.now() < deadline) {
    try {
      const nodes = await ui.read();
      const prompt = nodes.some(n => n.package === PACKAGE &&
        /(?:incoming connection|входящее (?:соединение|подключение)|подключение.*отладчик)/i.test(label(n)));
      if (prompt) {
        const allow = nodes.find(n => n.package === PACKAGE && visible(n) &&
          /^(?:Allow|Allow connection|OK|Разрешить|Разрешить подключение|ОК)$/i.test(label(n)));
        if (allow) {
          await ui.tap(allow);
          log('Подключение отладчика разрешено');
          return;
        }
      }
    } catch (error) {
      if (!isRunning()) return;
      // A transient busy UI dump must not terminate web-ext or accept an unrelated dialog.
    }
    await delay(1000);
  }
}

module.exports = { enableDebugging, allowDebugConnection };
