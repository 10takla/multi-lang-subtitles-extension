// Read APK compatibility before downloading the full file. No Android SDK build tools required.
const zlib = require('node:zlib');
const ARCHIVE = 'https://archive.mozilla.org/pub/fenix/nightly/';
const metadata = new Map();
const requests = new AbortController();

async function response(url, headers = {}) {
  const result = await fetch(url, { headers, signal: AbortSignal.any([requests.signal, AbortSignal.timeout(45000)]) });
  if (!result.ok) throw new Error(`Mozilla: HTTP ${result.status} (${url})`);
  return result;
}

async function listing(url) {
  const body = await (await response(url)).text();
  return [...body.matchAll(/href="([^"]+)"/g)].map(m => {
    const next = new URL(m[1], url);
    return next.href.startsWith(url) && next.origin === new URL(ARCHIVE).origin ? next.href : null;
  }).filter(Boolean);
}

async function range(url, bytes) {
  const result = await response(url, { Range: `bytes=${bytes}` });
  if (result.status !== 206) {
    await result.body?.cancel();
    throw new Error('Сервер Mozilla не поддержал проверку APK по частям. Установка отменена.');
  }
  return Buffer.from(await result.arrayBuffer());
}

async function apkTail(url) {
  // Mozilla's CDN may reject suffix ranges (bytes=-N) while accepting explicit ranges.
  const probe = await response(url, { Range: 'bytes=0-0' });
  const size = /^bytes 0-0\/(\d+)$/.exec(probe.headers.get('content-range') || '')?.[1];
  await probe.body?.cancel();
  if (probe.status !== 206 || !size || Number(size) < 22) {
    throw new Error('Не удалось определить размер APK для проверки совместимости');
  }
  return range(url, `${Math.max(0, Number(size) - 65557)}-${Number(size) - 1}`);
}

function manifestInfo(xml) {
  let strings = [], packageName, minSdk;
  for (let pos = xml.readUInt16LE(2); pos + 8 <= xml.length;) {
    const type = xml.readUInt16LE(pos), header = xml.readUInt16LE(pos + 2), size = xml.readUInt32LE(pos + 4);
    if (size < header || pos + size > xml.length) throw new Error('Повреждён AndroidManifest.xml');
    if (type === 1) {
      const count = xml.readUInt32LE(pos + 8), utf8 = xml.readUInt32LE(pos + 16) & 0x100;
      const start = pos + xml.readUInt32LE(pos + 20);
      strings = Array.from({ length: count }, (_, i) => {
        let offset = start + xml.readUInt32LE(pos + header + i * 4);
        function length8() {
          const n = xml[offset++];
          return n & 0x80 ? ((n & 0x7f) << 8) | xml[offset++] : n;
        }
        if (utf8) {
          length8();
          const length = length8();
          return xml.toString('utf8', offset, offset + length);
        }
        let length = xml.readUInt16LE(offset); offset += 2;
        if (length & 0x8000) { length = (length & 0x7fff) * 65536 + xml.readUInt16LE(offset); offset += 2; }
        return xml.toString('utf16le', offset, offset + length * 2);
      });
    } else if (type === 0x102) {
      const extension = pos + header, element = strings[xml.readUInt32LE(extension + 4)];
      const start = extension + xml.readUInt16LE(extension + 8);
      const stride = xml.readUInt16LE(extension + 10), count = xml.readUInt16LE(extension + 12);
      for (let i = 0; i < count; i++) {
        const attr = start + i * stride, name = strings[xml.readUInt32LE(attr + 4)];
        const raw = xml.readUInt32LE(attr + 8), value = xml.readUInt32LE(attr + 16);
        const decoded = raw !== 0xffffffff ? strings[raw] : xml[attr + 15] === 3 ? strings[value] : value;
        if (element === 'manifest' && name === 'package') packageName = decoded;
        if (element === 'uses-sdk' && name === 'minSdkVersion') minSdk = Number(decoded);
      }
    }
    pos += size;
  }
  if (packageName !== 'org.mozilla.fenix' || !Number.isInteger(minSdk)) {
    throw new Error('APK не является Firefox Nightly или не содержит Android minSdkVersion');
  }
  return { packageName, minSdk };
}

async function inspect(url) {
  const tail = await apkTail(url);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { end = i; break; }
  }
  if (end < 0) throw new Error('APK: не найден ZIP-каталог');
  const size = tail.readUInt32LE(end + 12), offset = tail.readUInt32LE(end + 16);
  if (size > 16 * 1024 * 1024) throw new Error('APK: ZIP-каталог слишком велик');
  const directory = await range(url, `${offset}-${offset + size - 1}`);
  const abis = new Set();
  let manifest;
  for (let p = 0; p + 46 <= directory.length && directory.readUInt32LE(p) === 0x02014b50;) {
    const length = directory.readUInt16LE(p + 28);
    const name = directory.toString('utf8', p + 46, p + 46 + length);
    const abi = /^lib\/([^/]+)\//.exec(name)?.[1];
    if (abi) abis.add(abi);
    if (name === 'AndroidManifest.xml') manifest = {
      offset: directory.readUInt32LE(p + 42), size: directory.readUInt32LE(p + 20), method: directory.readUInt16LE(p + 10)
    };
    p += 46 + length + directory.readUInt16LE(p + 30) + directory.readUInt16LE(p + 32);
  }
  if (!manifest || manifest.size > 4 * 1024 * 1024) throw new Error('APK: неверный манифест');
  const local = await range(url, `${manifest.offset}-${manifest.offset + 29}`);
  const dataStart = manifest.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  const compressed = await range(url, `${dataStart}-${dataStart + manifest.size - 1}`);
  const xml = manifest.method === 8 ? zlib.inflateRawSync(compressed, { maxOutputLength: 16 * 1024 * 1024 }) : compressed;
  return { ...manifestInfo(xml), abis: [...abis] };
}

async function compatibleNightly(abis, sdk, log) {
  log(`Ищу APK Nightly: ABI ${abis.join(', ')}, Android API ${sdk}`);
  const dirs = urls => urls.filter(url => url.endsWith('/')).sort().reverse();
  const years = dirs(await listing(ARCHIVE)).filter(url => /\/\d{4}\/$/.test(url));
  for (const year of years) {
    const months = dirs(await listing(year)).filter(url => /\/\d{2}\/$/.test(url));
    for (const month of months) {
      const builds = dirs(await listing(month)).filter(url => /-fenix-.*android[^/]*\/$/.test(url));
      for (const build of builds) {
        const apks = (await listing(build)).filter(url => url.endsWith('.apk')).sort((a, b) => {
          const score = url => Math.min(...abis.map((abi, index) => url.includes(abi) ? index : 100), url.includes('universal') ? 90 : 99);
          return score(a) - score(b);
        });
        for (const url of apks) {
          if (!metadata.has(url)) metadata.set(url, inspect(url).catch(error => { metadata.delete(url); throw error; }));
          const info = await metadata.get(url);
          if (!info.abis.some(abi => abis.includes(abi))) continue;
          if (info.minSdk > sdk) {
            throw new Error(`Актуальный Nightly требует Android API ${info.minSdk}; устройство: API ${sdk}. Обновите Android эмулятора/устройства.`);
          }
          log(`APK: ${decodeURIComponent(url.split('/').pop())}, Android API ${info.minSdk}+`);
          return url;
        }
      }
    }
  }
  throw new Error(`В архиве Mozilla не найден Nightly для ABI: ${abis.join(', ')}`);
}

module.exports = { compatibleNightly, cancelRequests: () => requests.abort() };
