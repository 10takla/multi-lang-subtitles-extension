const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: pause } = require('node:timers/promises');

async function readState(file) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch (_) { return null; }
}

async function fileSize(file) {
  try { return (await fsp.stat(file)).size; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

async function lockDownload(file) {
  const token = `${process.pid}:${crypto.randomUUID()}`;
  try {
    await fsp.writeFile(file, token, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = await fsp.readFile(file, 'utf8');
    const pid = Number(owner.split(':')[0]);
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('APK занят другой загрузкой: некорректный файл блокировки');
    let alive = true;
    try { process.kill(pid, 0); }
    catch (failure) { if (failure.code === 'ESRCH') alive = false; }
    if (alive) throw new Error(`APK уже скачивается другим процессом (${pid})`);
    await fsp.unlink(file);
    await fsp.writeFile(file, token, { flag: 'wx' });
  }
  return async () => {
    if (await fsp.readFile(file, 'utf8').catch(() => '') === token) await fsp.unlink(file);
  };
}

async function downloadApk(url, { cacheDir, signal, log, attempts = 4 }) {
  await fsp.mkdir(cacheDir, { recursive: true });
  const key = crypto.createHash('sha256').update(url).digest('hex').slice(0, 16);
  const destination = path.join(cacheDir, `nightly-${key}.apk`);
  const stamp = `${destination}.complete`;
  const partial = `${destination}.part`;
  const stateFile = `${partial}.json`;
  const mib = bytes => (bytes / 1024 / 1024).toFixed(1);
  const release = await lockDownload(`${destination}.lock`);

  async function finish(total) {
    if (total && await fileSize(partial) !== total) throw new Error('APK скачан не полностью');
    await fsp.rename(partial, destination);
    await fsp.writeFile(stamp, url);
    await fsp.rm(stateFile, { force: true });
    log(`APK скачан: ${mib(await fileSize(destination))} МиБ (100%)`);
    return destination;
  }

  try {
    if (await fileSize(destination) && await fsp.readFile(stamp, 'utf8').catch(() => '') === url) {
      log('Использую ранее скачанный APK');
      return destination;
    }
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let progress;
      let result;
      let retryable = true;
      try {
        signal.throwIfAborted();
        const state = await readState(stateFile);
        let offset = await fileSize(partial);
        if (state?.url !== url || !Number.isSafeInteger(state.total) || state.total <= 0 || offset > state.total) offset = 0;
        if (offset && offset === state.total) return await finish(state.total);

        const headers = {};
        if (offset) {
          headers.Range = `bytes=${offset}-${state.total - 1}`;
          if (state.validator) headers['If-Range'] = state.validator;
        }
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15 * 60000)]);
        result = await fetch(url, { headers, signal: requestSignal });
        if (offset && [400, 405, 416, 501].includes(result.status)) {
          await result.body?.cancel();
          log('Сервер не поддержал докачку; загружаю APK заново');
          offset = 0;
          result = await fetch(url, { signal: requestSignal });
        }
        if (!result.ok || !result.body) {
          retryable = [408, 425, 429].includes(result.status) || result.status >= 500;
          await result.body?.cancel();
          throw new Error(`Не удалось скачать APK: HTTP ${result.status}`);
        }

        let total;
        if (result.status === 206) {
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(result.headers.get('content-range') || '');
          if (!range || Number(range[1]) !== offset || Number(range[2]) !== Number(range[3]) - 1 ||
              (offset && Number(range[3]) !== state.total)) {
            await result.body.cancel();
            retryable = false;
            throw new Error('Сервер вернул неверный диапазон APK; докачка отменена');
          }
          total = Number(range[3]);
        } else if (result.status === 200) {
          if (offset) log('Сервер вернул полный APK вместо остатка; начинаю заново');
          offset = 0;
          total = Number(result.headers.get('content-length')) || 0;
        } else {
          await result.body.cancel();
          retryable = false;
          throw new Error(`Неожиданный ответ загрузки APK: HTTP ${result.status}`);
        }
        const etag = result.headers.get('etag');
        const validator = etag && !etag.startsWith('W/') ? etag : result.headers.get('last-modified');
        if (offset && state.validator && validator && state.validator !== validator) {
          await result.body.cancel();
          await fsp.truncate(partial, 0);
          throw new Error('APK на сервере изменился; загрузка будет начата заново');
        }
        if (!offset) await fsp.writeFile(partial, '');
        // Record the resource identity before appending any bytes.
        await fsp.writeFile(`${stateFile}.tmp`, JSON.stringify({ url, total, validator }));
        await fsp.rename(`${stateFile}.tmp`, stateFile);
        log(offset ? `Продолжаю скачивание с ${mib(offset)} МиБ` : 'Скачиваю APK с archive.mozilla.org');
        let received = offset, previous = offset, previousTime = Date.now();
        const meter = new Transform({ transform(chunk, encoding, callback) {
          received += chunk.length;
          callback(null, chunk);
        } });
        progress = setInterval(() => {
          const now = Date.now(), speed = (received - previous) * 1000 / Math.max(1, now - previousTime);
          const amount = total ? `${(received / total * 100).toFixed(1)}% — ${mib(received)} / ${mib(total)} МиБ` : `${mib(received)} МиБ`;
          log(`Скачивание: ${amount}, ${mib(speed)} МиБ/с`);
          previous = received; previousTime = now;
        }, 1000);
        await pipeline(Readable.fromWeb(result.body), meter,
          fs.createWriteStream(partial, { flags: offset ? 'a' : 'w' }), { signal: requestSignal });
        return await finish(total);
      } catch (error) {
        if (signal.aborted) throw error;
        if (['EACCES', 'EPERM', 'ENOSPC', 'EROFS'].includes(error.code)) retryable = false;
        if (!retryable || attempt === attempts) {
          log(`Загрузка остановлена; сохранено ${mib(await fileSize(partial))} МиБ для следующего запуска`);
          throw error;
        }
        clearInterval(progress);
        log(`Ошибка загрузки: ${error.message}. Повтор ${attempt}/${attempts - 1}, сохранено ${mib(await fileSize(partial))} МиБ`);
        await pause(Math.min(attempt * 1500, 5000), undefined, { signal });
      } finally {
        clearInterval(progress);
        if (result?.body && !result.bodyUsed) await result.body.cancel().catch(() => {});
      }
    }
  } finally {
    await release();
  }
}

module.exports = { downloadApk };
