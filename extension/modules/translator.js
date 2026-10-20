/**
 * Video Subtitles Capturer - Translation Module
 * Handles translation via Google Translate (client=gtx) and background service worker.
 */

(() => {
  window.__SC = window.__SC || {};
  const SC = window.__SC;

  const inFlightRequests = new Map();
  const prefetchDurations = new Map();
  const lineRequests = new WeakMap();
  let activityGeneration = 0;
  const translationsEnabled = () => SC.state?.subtitlesEnabled === true;

  function translationContext(line, item) {
    const sourceTrack = (item.sourceTrack && item.sourceTrack !== 'auto') ? item.sourceTrack
      : ((item.sourceFrom && item.sourceFrom !== 'auto') ? item.sourceFrom : getSublistDefaultTrack());
    const sourceText = SC.cleanText(line.trackTexts && Object.hasOwn(line.trackTexts, sourceTrack)
      ? line.trackTexts[sourceTrack] : line.text);
    const sourceLang = SC.resolveTrackLang ? SC.resolveTrackLang(sourceTrack) : 'auto';
    const targetLang = item.targetLang || item.lang;
    const normalize = lang => SC.normalizeLangCode ? SC.normalizeLangCode(lang) : lang;
    const source = normalize(sourceLang);
    const target = normalize(targetLang);
    const engine = item.engine || 'google';
    return { sourceText, source, target, engine,
      key: JSON.stringify([sourceTrack, sourceText, source, target, engine]) };
  }

  function translateItemLine(line, item, force = false) {
    const context = translationContext(line, item);
    let requests = lineRequests.get(line);
    if (!requests) lineRequests.set(line, requests = new Map());
    const previous = requests.get(item.id);
    if (!force && previous?.key === context.key && previous.generation === activityGeneration &&
        (previous.pending || Object.hasOwn(line.translations, item.id))) return;

    const request = { key: context.key, generation: activityGeneration, pending: true };
    requests.set(item.id, request);
    delete line.translations[item.id];
    const isCurrent = () => translationsEnabled() && request.generation === activityGeneration &&
      requests.get(item.id) === request && SC.state.languages.includes(item) &&
      item.mode !== 'track' && translationContext(line, item).key === request.key;
    const commit = text => {
      if (!isCurrent()) return;
      request.pending = false;
      line.translations[item.id] = text || '';
      if (SC.updateTranslationInDOM) SC.updateTranslationInDOM(line.id, item.id, text || '');
      else if (SC.state.currentActiveLine === line && SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
    };
    if (!context.sourceText || !context.target) { commit(''); return; }
    if (context.source !== 'auto' && context.source === context.target) { commit(context.sourceText); return; }
    const cacheKey = `${context.engine}_${context.source}_${context.target}_${context.sourceText}`;
    if (SC.state.translationCache.has(cacheKey)) {
      commit(SC.state.translationCache.get(cacheKey));
    } else {
      SC.fetchTranslation(context.sourceText, context.target, context.source, context.engine)
        .then(text => commit(text !== context.sourceText ? text : ''), () => commit(''));
    }
  }

  // Translate text via background script or client APIs with engine support (Google, Yandex, Chrome)
  SC.fetchTranslation = async function(text, targetLang, sourceLang = 'auto', engine = 'google') {
    if (!translationsEnabled()) return null;
    if (!text || !targetLang) return null;
    const cleanSourceText = SC.cleanText(text);
    if (!cleanSourceText) return null;

    const normSourceLang = SC.normalizeLangCode ? SC.normalizeLangCode(sourceLang) : sourceLang;
    const normTargetLang = SC.normalizeLangCode ? SC.normalizeLangCode(targetLang) : targetLang;

    if (normSourceLang !== 'auto' && normTargetLang !== 'auto' && normSourceLang === normTargetLang) {
      return cleanSourceText;
    }

    const currentEngine = engine || 'google';
    const cacheKey = `${currentEngine}_${normSourceLang}_${normTargetLang}_${cleanSourceText}`;
    if (SC.state.translationCache.has(cacheKey)) {
      return SC.state.translationCache.get(cacheKey);
    }
    if (inFlightRequests.has(cacheKey)) {
      return inFlightRequests.get(cacheKey);
    }

    // Chrome Built-in Translator (Local on-device API)
    if (currentEngine === 'chrome') {
      const promise = (async () => {
        try {
          if (typeof window.translation !== 'undefined' && window.translation.createTranslator) {
            const translator = await window.translation.createTranslator({
              sourceLanguage: normSourceLang === 'auto' ? 'en' : normSourceLang,
              targetLanguage: normTargetLang
            });
            if (!translationsEnabled()) return null;
            const res = await translator.translate(cleanSourceText);
            if (res && (res !== cleanSourceText || normSourceLang === normTargetLang)) {
              SC.state.translationCache.set(cacheKey, res.trim());
              return res.trim();
            }
          } else if (typeof window.ai !== 'undefined' && window.ai.translator?.create) {
            const translator = await window.ai.translator.create({
              sourceLanguage: normSourceLang === 'auto' ? 'en' : normSourceLang,
              targetLanguage: normTargetLang
            });
            if (!translationsEnabled()) return null;
            const res = await translator.translate(cleanSourceText);
            if (res && (res !== cleanSourceText || normSourceLang === normTargetLang)) {
              SC.state.translationCache.set(cacheKey, res.trim());
              return res.trim();
            }
          }
        } catch (err) {
          console.warn('[Subtitles] Chrome Built-in Translator failed, falling back to Google:', err);
        }
        // Fallback to Google if Chrome AI not available or fails
        return SC.fetchTranslation(cleanSourceText, normTargetLang, normSourceLang, 'google');
      })().finally(() => {
        inFlightRequests.delete(cacheKey);
      });

      inFlightRequests.set(cacheKey, promise);
      return promise;
    }

    const promise = new Promise((resolve) => {
      const doDirectFetch = () => {
        if (!translationsEnabled()) { resolve(null); return; }
        const fetchGoogle = (clientName = 'dict-chrome-ex') => {
          if (!translationsEnabled()) { resolve(null); return Promise.resolve(true); }
          const gUrl = `https://translate.googleapis.com/translate_a/single?client=${encodeURIComponent(clientName)}&sl=${encodeURIComponent(normSourceLang)}&tl=${encodeURIComponent(normTargetLang)}&dt=t&q=${encodeURIComponent(cleanSourceText)}`;
          return fetch(gUrl)
            .then(r => {
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.json();
            })
            .then(d => {
              let res = '';
              if (d && Array.isArray(d[0])) {
                res = d[0].map(c => (c && c[0]) ? c[0] : '').join('').trim();
              }
              if (res) {
                SC.state.translationCache.set(cacheKey, res);
                resolve(res);
                return true;
              }
              return false;
            });
        };

        if (currentEngine === 'yandex') {
          const langParam = (normSourceLang && normSourceLang !== 'auto') ? `${normSourceLang}-${normTargetLang}` : normTargetLang;
          const yUrl = `https://translate.yandex.net/api/v1/tr.json/translate?srv=android&lang=${encodeURIComponent(langParam)}&text=${encodeURIComponent(cleanSourceText)}`;
          fetch(yUrl)
            .then(r => {
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return r.json();
            })
            .then(d => {
              let res = '';
              if (d && Array.isArray(d.text)) {
                res = d.text.join(' ').trim();
              }
              if (res) {
                SC.state.translationCache.set(cacheKey, res);
                resolve(res);
              } else {
                fetchGoogle('dict-chrome-ex').catch(() => fetchGoogle('gtx')).catch(() => resolve(null));
              }
            })
            .catch(() => {
              fetchGoogle('dict-chrome-ex').catch(() => fetchGoogle('gtx')).catch(() => resolve(null));
            });
          return;
        }

        // Google Translate: use dict-chrome-ex (CORS enabled & rate-limit safe), fallback to gtx
        fetchGoogle('dict-chrome-ex')
          .then(ok => {
            if (!ok) return fetchGoogle('gtx');
          })
          .catch(() => {
            return fetchGoogle('gtx');
          })
          .catch(() => resolve(null));
      };

      const hasExtensionRuntime = typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id) && typeof chrome.runtime?.sendMessage === 'function';

      if (hasExtensionRuntime) {
        let responded = false;
        const timer = setTimeout(() => {
          if (!responded) {
            responded = true;
            doDirectFetch();
          }
        }, 3500);

        try {
          chrome.runtime.sendMessage(
            { type: 'TRANSLATE_TEXT', text: cleanSourceText, targetLang: normTargetLang, sourceLang: normSourceLang, engine: currentEngine },
            (response) => {
              if (responded) return;
              responded = true;
              clearTimeout(timer);
              if (chrome.runtime.lastError || !response || !response.success || !response.translated) {
                doDirectFetch();
              } else {
                const res = String(response.translated).trim();
                if (res) {
                  SC.state.translationCache.set(cacheKey, res);
                  resolve(res);
                } else {
                  doDirectFetch();
                }
              }
            }
          );
        } catch (_) {
          if (!responded) {
            responded = true;
            clearTimeout(timer);
            doDirectFetch();
          }
        }
      } else {
        doDirectFetch();
      }
    }).finally(() => {
      inFlightRequests.delete(cacheKey);
    });

    inFlightRequests.set(cacheKey, promise);
    return promise;
  };

  // Helper: get first element of sub-list as default source track
  const getSublistDefaultTrack = function() {
    const availTracks = SC.getAvailableVideoTracks ? SC.getAvailableVideoTracks() : [];
    if (availTracks.length > 0) return availTracks[0].value;
    const firstTrack = SC.state.languages.find(l => (l.mode === 'track' || l.type === 'source') && (l.trackId || l.lang));
    return (firstTrack && (firstTrack.trackId || firstTrack.lang)) || 'auto';
  };

  // Prefetch translations for upcoming subtitle cues ahead of time (packing whole cues up to engine maxChars)
  SC.prefetchUpcomingTranslations = function(currentTime = null, bufferChars = null) {
    if (!translationsEnabled()) return;
    if (!SC.getUpcomingCues) return;

    const translationItems = SC.state.languages.filter(l => (l.mode === 'trans' || l.type === 'translation') && l.mode !== 'track');
    if (translationItems.length === 0) return;

    const activeVideo = SC.getActiveVideo();
    const t = (currentTime !== null && currentTime !== undefined)
      ? currentTime
      : (activeVideo ? activeVideo.currentTime : 0);

    const defaultSourceTrack = getSublistDefaultTrack();

    translationItems.forEach(item => {
      const targetLang = item.targetLang || item.lang;
      if (!targetLang) return;

      const sourceTrack = (item.sourceTrack && item.sourceTrack !== 'auto')
        ? item.sourceTrack
        : ((item.sourceFrom && item.sourceFrom !== 'auto') ? item.sourceFrom : defaultSourceTrack);
      const sourceLang = SC.resolveTrackLang ? SC.resolveTrackLang(sourceTrack) : 'auto';

      if (sourceLang !== 'auto' && targetLang !== 'auto' && sourceLang === targetLang) {
        return;
      }

      const engine = item.engine || 'google';
      const engineMax = SC.getEngineMaxChars
        ? SC.getEngineMaxChars(engine)
        : (engine === 'yandex' ? 10000 : (engine === 'chrome' ? 4000 : 1800));

      const configuredLimit = (bufferChars !== null && bufferChars !== undefined)
        ? Number(bufferChars)
        : ((item.bufferChars !== undefined && item.bufferChars !== null) ? Number(item.bufferChars) : Math.min(1000, engineMax));

      // Strictly bounded by engine maximum
      const maxChars = Number.isFinite(configuredLimit)
        ? Math.max(1, Math.min(configuredLimit, engineMax))
        : Math.min(1000, engineMax);

      // Lookahead candidates (up to 30 minutes from current playback time)
      const upcomingCues = SC.getUpcomingCues(t, 1800, sourceTrack);
      if (!upcomingCues || upcomingCues.length === 0) return;

      const normSourceLang = SC.normalizeLangCode ? SC.normalizeLangCode(sourceLang) : sourceLang;
      const normTargetLang = SC.normalizeLangCode ? SC.normalizeLangCode(targetLang) : targetLang;
      const timingKey = `${engine}_${normSourceLang}_${normTargetLang}`;
      const playbackRate = Math.max(0.1, Math.abs(activeVideo?.playbackRate || 1));
      // Keep at least ten wall-clock seconds in reserve, and adapt to slow requests.
      const leadSeconds = Math.max(10, (prefetchDurations.get(timingKey) || 0) * 1.5 + 1);

      // Sort candidate cues by start time ascending
      const sortedCues = [...upcomingCues]
        .filter(c => c.end >= t - 1)
        .sort((a, b) => a.start - b.start);

      // Pack whole cues into buffer up to maxChars
      const batch = [];
      const batchKeys = new Set();
      let totalChars = 0;

      for (let i = 0; i < sortedCues.length; i++) {
        const cue = sortedCues[i];
        const sourceText = SC.cleanText(cue.text);
        if (!sourceText) continue;

        const cacheKey = `${engine}_${normSourceLang}_${normTargetLang}_${sourceText}`;
        if (SC.state.translationCache.has(cacheKey) || inFlightRequests.has(cacheKey) || batchKeys.has(cacheKey)) {
          continue; // Already translated or currently fetching, look ahead for more
        }

        // Refill before the first unprepared cue is due, without translating the
        // entire remaining video on each periodic check. Pending work is not ready.
        if (batch.length === 0 && (cue.start - t) / playbackRate > leadSeconds) return;

        const textLen = sourceText.length;
        // Stop if adding the next whole cue would exceed character limit
        if (totalChars + textLen > maxChars && batch.length > 0) {
          break;
        }

        batch.push({ cue, text: sourceText, key: cacheKey });
        batchKeys.add(cacheKey);
        totalChars += textLen;
        if (totalChars >= maxChars) break;
      }

      if (batch.length === 0) return;

      // Dispatch translation for the packed batch
      for (let i = 0; i < batch.length; i++) {
        const startedAt = Date.now();
        SC.fetchTranslation(batch[i].text, normTargetLang, normSourceLang, engine).then(() => {
          const duration = (Date.now() - startedAt) / 1000;
          // Retain slow-request history so one fast response cannot shrink the reserve.
          prefetchDurations.set(timingKey, Math.max(prefetchDurations.get(timingKey) || 0, duration));
        });
      }
    });
  };

  // Each selector owns its result; late requests cannot overwrite a newer cue or configuration.
  SC.retranslateItem = function(item) {
    if (!translationsEnabled() || !item || item.mode === 'track') return;
    SC.state.lines.forEach(line => {
      if (!line.translations) line.translations = {};
      translateItemLine(line, item, true);
    });
    if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
  };

  SC.translateLine = function(line) {
    if (!translationsEnabled() || !line || !line.text) return;
    if (!line.translations) line.translations = {};
    SC.state.languages.forEach(item => {
      if ((item.mode === 'trans' || item.type === 'translation') && item.mode !== 'track') {
        translateItemLine(line, item);
      }
    });
  };

  // Resume the visible line immediately, including while the video is paused.
  SC.syncTranslationActivity = function() {
    activityGeneration++;
    if (!translationsEnabled()) return;
    const line = SC.state.currentActiveLine;
    if (line) {
      line.translations = {};
      SC.translateLine(line);
    }
    SC.prefetchUpcomingTranslations();
  };
})();
