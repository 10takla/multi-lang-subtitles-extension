#!/usr/bin/env node
// Start Nightly with the extension on explicitly allowed Android devices.
// Requires Node.js 22+, Android Platform Tools and an already paired/unlocked device.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { downloadApk } = require('./download-apk');
const { compatibleNightly, cancelRequests } = require('./android-apk');
const { enableDebugging, allowDebugConnection } = require('./android-ui');

const exec = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');
const CONFIG = path.join(ROOT, '.android-tools', 'devices.json');
const CACHE = path.join(ROOT, '.android-tools', 'cache');
const PACKAGE = 'org.mozilla.fenix';
const ADB = 'adb';
const windows = process.platform === 'win32';
const sessions = new Set();
const downloads = new Map();
let stopping = false;
const work = new AbortController();

function executable(name) {
  const extensions = windows ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const extension of extensions) {
      const candidate = path.join(dir.replace(/^"|"$/g, ''), name + extension);
      try { fs.accessSync(candidate, fs.constants.X_OK); if (fs.statSync(candidate).isFile()) return candidate; } catch (_) {}
    }
  }
  return null;
}

// Run npm through Node on Windows rather than interpolating device IDs into cmd.exe.
function npxCommand() {
  if (!windows) {
    const npx = executable('npx');
    if (npx) return { command: npx, args: [] };
  }
  const npx = executable('npx');
  const dirs = [path.dirname(process.execPath), npx && path.dirname(npx),
    process.env.APPDATA && path.join(process.env.APPDATA, 'npm')].filter(Boolean);
  for (const dir of dirs) {
    const cli = path.join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js');
    if (fs.existsSync(cli)) return { command: process.execPath, args: [cli] };
  }
  throw new Error('Не найден npx. Установите Node.js вместе с npm.');
}

async function command(file, args, options = {}) {
  const result = await exec(file, args, {
    cwd: ROOT, windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024, signal: work.signal, ...options
  });
  return result.stdout.trim();
}

function parseConnections(text) {
  return text.split(/\r?\n/).map(line => {
    const match = /^(\S+)\s+device(?:\s|$)(.*)/.exec(line);
    if (!match) return null;
    const id = match[1], details = match[2];
    return { id, usb: /(?:^|\s)usb:/.test(details) ||
      (!id.includes(':') && !id.includes('._tcp') && !id.startsWith('emulator-')) };
  }).filter(Boolean);
}

async function discover(adb, allowed) {
  await adb(['start-server']);
  let connections = parseConnections(await adb(['devices', '-l']));
  const initial = new Set(connections.map(device => device.id));
  const mdns = await adb(['mdns', 'services']).catch(error => {
    console.warn(`mDNS недоступен; использую текущие подключения: ${error.message}`);
    return '';
  });
  const wifi = mdns.split(/\r?\n/).map(line => {
    const parts = line.trim().split(/\s+/);
    const type = parts.findIndex(part => /^_adb-tls-connect\._tcp\.?$/.test(part));
    return type >= 0 ? parts[type + 1] : null;
  }).filter(address => address && /:\d+$/.test(address) && !initial.has(address));
  await Promise.all([...new Set(wifi)].map(async address => {
    // Only establish an ADB transport here. No application/UI operations before serial validation.
    const result = await adb(['connect', address]).catch(error => error.message);
    if (!/connected to|already connected/i.test(result)) console.warn(`Wi-Fi ${address}: ${result}`);
  }));
  connections = parseConnections(await adb(['devices', '-l']));
  const identified = await Promise.all(connections.map(async connection => {
    try {
      const serial = await adb(['-s', connection.id, 'shell', 'getprop', 'ro.serialno']);
      if (!serial || !allowed.has(serial)) return null;
      return { ...connection, serial };
    } catch (error) {
      console.warn(`[${connection.id}] Не удалось прочитать ro.serialno: ${error.message}`);
      return null;
    }
  }));
  const unique = new Map();
  for (const device of identified.filter(Boolean)) {
    const current = unique.get(device.serial);
    if (!current || (!current.usb && device.usb)) unique.set(device.serial, device);
  }
  return [...unique.values()];
}

async function download(url, log) {
  if (downloads.has(url)) {
    log('Ожидаю общий APK для устройств');
    return downloads.get(url);
  }
  const pending = downloadApk(url, { cacheDir: CACHE, signal: work.signal, log });
  downloads.set(url, pending);
  return pending;
}

async function installNightly(adb, log) {
  let installed = '';
  try {
    installed = await adb(['shell', 'pm', 'path', PACKAGE]);
  } catch (error) {
    // pm returns 1 for an unknown package on some Android versions.
    if (error.code !== 1 || `${error.stdout || ''}${error.stderr || ''}`.trim()) throw error;
  }
  if (installed.split(/\r?\n/).some(line => line.startsWith('package:'))) {
    log('Firefox Nightly установлен');
    return;
  }
  const [abiList, sdkText] = await Promise.all([
    adb(['shell', 'getprop', 'ro.product.cpu.abilist']),
    adb(['shell', 'getprop', 'ro.build.version.sdk'])
  ]);
  let abis = abiList.split(',').map(abi => abi.trim()).filter(Boolean);
  if (!abis.length) abis = [(await adb(['shell', 'getprop', 'ro.product.cpu.abi'])).trim()].filter(Boolean);
  const sdk = Number(sdkText);
  if (!abis.length || !Number.isInteger(sdk) || sdk < 1) throw new Error('Не удалось определить ABI и Android API устройства');
  const url = await compatibleNightly(abis, sdk, log);
  const apk = await download(url, log);
  log('Устанавливаю Firefox Nightly');
  const result = await adb(['install', '-r', apk], { timeout: 5 * 60000 });
  if (!/\bSuccess\b/.test(result)) throw new Error(`Установка Nightly не подтверждена: ${result}`);
  if (!(await adb(['shell', 'pm', 'path', PACKAGE])).startsWith('package:')) throw new Error('Пакет Nightly не появился после установки');
}

function stop() {
  if (stopping) return;
  stopping = true;
  work.abort();
  cancelRequests();
  console.log('\nЗавершаю сеансы web-ext…');
  for (const child of sessions) {
    if (windows) {
      spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch (_) { child.kill('SIGTERM'); }
    }
  }
}

function startSession(npx, device, log) {
  return new Promise((resolve, reject) => {
    const args = [...npx.args, '--yes', 'web-ext', 'run', '--target=firefox-android',
      '--adb-device', device.id, '--firefox-apk', PACKAGE, '--source-dir', 'extension', '--no-input'];
    const child = spawn(npx.command, args, {
      cwd: ROOT, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe']
    });
    sessions.add(child);
    let installed = false;
    for (const stream of [child.stdout, child.stderr]) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        pending += chunk;
        const lines = pending.split(/\r?\n/); pending = lines.pop();
        for (const line of lines) {
          if (/installed.*(?:extension|addon)|(?:extension|addon).*installed/i.test(line)) installed = true;
          log(line);
        }
      });
      stream.on('end', () => { if (pending) log(pending); });
    }
    const adb = (args, options) => command(ADB, ['-s', device.id, ...args], options);
    allowDebugConnection(adb, log, () => sessions.has(child) && !stopping && !installed).catch(error => log(error.message));
    child.once('error', error => { sessions.delete(child); reject(error); });
    child.once('exit', (code, signal) => {
      sessions.delete(child);
      if (stopping || (code === 0 && installed)) resolve();
      else reject(new Error(`web-ext завершился (${signal || code}); ${installed ? 'сеанс закрыт' : 'проверьте вывод установки выше'}`));
    });
  });
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Требуется Node.js 22 или новее');
  let config;
  try { config = JSON.parse(await fsp.readFile(CONFIG, 'utf8')); }
  catch (error) { throw new Error(`Не удалось прочитать .android-tools/devices.json: ${error.message}`); }
  if (!Array.isArray(config) || config.some(item => !item || typeof item.serial !== 'string' || !item.serial.trim())) {
    throw new Error('Формат devices.json: [{"serial":"серийный номер ro.serialno"}]');
  }
  const allowed = new Set(config.map(item => item.serial));
  if (!allowed.size) {
    throw new Error('Список разрешённых устройств пуст. Добавьте ro.serialno нужного устройства в .android-tools/devices.json. Список не заполняется автоматически.');
  }
  const npx = npxCommand();
  const adb = (args, options) => command(ADB, args, options);
  await adb(['version']).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Не найден adb в PATH. Добавьте Android Platform Tools в PATH.');
    throw error;
  });
  console.log('ADB доступен через PATH');
  const devices = await discover(adb, allowed);
  for (const serial of allowed) {
    if (!devices.some(device => device.serial === serial)) console.warn(`[${serial}] Разрешённое устройство не подключено или не авторизовано`);
  }
  if (!devices.length) throw new Error('Не найдено подключённых разрешённых устройств. Проверьте ADB и сопряжение.');
  const results = await Promise.allSettled(devices.map(async device => {
    const log = text => console.log(`[${device.serial}] ${text}`);
    try {
      log(`Подключение: ${device.id}${device.usb ? ' (USB)' : ''}`);
      const scopedAdb = (args, options) => command(ADB, ['-s', device.id, ...args], options);
      await installNightly(scopedAdb, log);
      if (stopping) return;
      await enableDebugging(scopedAdb, log);
      if (stopping) return;
      log('Запускаю web-ext; оставьте задачу работающей. Остановка: Ctrl+C.');
      await startSession(npx, device, log);
    } catch (error) {
      log(`Ошибка: ${error.message}`);
      throw error;
    }
  }));
  if (results.some(result => result.status === 'rejected')) process.exitCode = 1;
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
main().catch(error => { if (!stopping) console.error(error.message); process.exitCode = stopping ? 130 : 1; });
