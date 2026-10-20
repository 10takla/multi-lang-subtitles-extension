/**
 * Video Subtitles Capturer - Capturers Module (Orchestrator)
 * Coordinates specialized subtitle extractors (HTML5, Custom/Playerjs, YouTube)
 * and provides video detection, playback synchronization, deduplication, and DOM fallback.
 */

(() => {
  window.__SC = window.__SC || {};
  const SC = window.__SC;

  SC.hookedVideos = new WeakSet();

  // Merge discovery events from the same DOM update into one scan.
  let scanScheduled = false;
  SC.scheduleVideoScan = function () {
    if (scanScheduled) return;
    scanScheduled = true;
    queueMicrotask(() => {
      scanScheduled = false;
      SC.scanForVideos();
      if (SC.scheduleUpdatePositions) SC.scheduleUpdatePositions();
    });
  };

  /**
   * Retrieves all available video tracks across HTML5, Custom players, and YouTube.
   */
  SC.getAvailableVideoTracks = function () {
    const activeVideo = SC.getActiveVideo();
    const tracks = [];

    // 1. HTML5 tracks
    if (SC.getHTML5AvailableTracks) {
      tracks.push(...SC.getHTML5AvailableTracks(activeVideo));
    }

    // 2. Custom player tracks
    if (SC.getCustomAvailableTracks) {
      tracks.push(...SC.getCustomAvailableTracks());
    }

    // 3. YouTube caption tracks
    const ytTracks = SC.ytCaptionTracks;
    if (ytTracks && ytTracks.length > 0) {
      ytTracks.forEach((ytTr, idx) => {
        const trName = (ytTr.name && (ytTr.name.simpleText || (ytTr.name.runs && ytTr.name.runs[0] && ytTr.name.runs[0].text)))
          || ytTr.languageCode || `Трек ${idx + 1}`;
        tracks.push({
          value: `yt:${ytTr.languageCode || idx}`,
          label: `[YouTube] ${trName}`
        });
      });
    }

    // 4. Tracks from child iframe if any
    if (SC.state && Array.isArray(SC.state.childTracks) && SC.state.childTracks.length > 0) {
      SC.state.childTracks.forEach(ct => {
        if (!tracks.some(t => t.value === ct.value)) {
          tracks.push(ct);
        }
      });
    }

    return tracks;
  };

  /**
   * Retrieves text for a specific track at a given playback timestamp.
   */
  SC.getTrackTextAtTime = function (trackId, time) {
    if (!trackId || trackId === 'auto') return null;

    if (trackId.startsWith('yt:') && SC.getYouTubeTrackTextAtTime) {
      return SC.getYouTubeTrackTextAtTime(trackId, time);
    }
    if (trackId.startsWith('custom:') && SC.getCustomTrackTextAtTime) {
      return SC.getCustomTrackTextAtTime(trackId, time);
    }
    if (trackId.startsWith('track:') && SC.getHTML5TrackTextAtTime) {
      const activeVideo = SC.getActiveVideo();
      return SC.getHTML5TrackTextAtTime(trackId, time, activeVideo);
    }

    return null;
  };

  /**
   * Collects upcoming cues across all capturer sources for timeline translation prefetching.
   */
  SC.getUpcomingCues = function (currentTime = null, bufferSeconds = 60, targetTrackId = null) {
    const activeVideo = SC.getActiveVideo();
    const t = (currentTime !== null && currentTime !== undefined)
      ? currentTime
      : (activeVideo ? activeVideo.currentTime : 0);
    const maxTime = t + bufferSeconds;
    const list = [];
    const seen = new Set();

    // 1. YouTube cues
    if (SC.getUpcomingYouTubeCues) {
      const ytCues = SC.getUpcomingYouTubeCues(t, bufferSeconds, targetTrackId);
      if (ytCues && ytCues.length > 0) {
        ytCues.forEach(c => {
          if (!seen.has(c.text)) {
            seen.add(c.text);
            list.push(c);
          }
        });
      }
    }

    // 2. Custom & Playerjs cues
    if (SC.getUpcomingCustomCues) {
      const customCues = SC.getUpcomingCustomCues(t, maxTime, targetTrackId);
      if (customCues && customCues.length > 0) {
        customCues.forEach(c => {
          if (!seen.has(c.text)) {
            seen.add(c.text);
            list.push(c);
          }
        });
      }
    }

    // 3. HTML5 textTracks cues
    if (SC.getUpcomingHTML5Cues) {
      const html5Cues = SC.getUpcomingHTML5Cues(activeVideo, t, maxTime, targetTrackId);
      if (html5Cues && html5Cues.length > 0) {
        html5Cues.forEach(c => {
          if (!seen.has(c.text)) {
            seen.add(c.text);
            list.push(c);
          }
        });
      }
    }

    return list;
  };

  /**
   * Universal DOM subtitle extractor for all players including YouTube, Playerjs, Video.js, JW, etc.
   */
  SC.getDOMSubtitleText = function () {
    const selectors = [
      '.ytp-caption-segment',
      '.caption-window',
      '[id*="_subtitle"]',
      'pjsdiv[id*="subtitle"]',
      '[class*="playerjs_subtitle"]',
      '.playerjs_subtitle_word',
      '.vjs-text-track-cue',
      '.jw-text-track-cue',
      '.shaka-text-container',
      '.player-timedtext-text-container',
      '.plyr__caption',
      '.dplayer-subtitle',
      '.art-subtitle',
      '.mejs__captions-text',
      '[class*="subtitle-cue"]',
      '[class*="subtitle-line"]',
      '[class*="subtitle-text"]',
      '[class*="caption-text"]',
      '[class*="caption-window"]'
    ];

    for (let i = 0; i < selectors.length; i++) {
      const sel = selectors[i];
      const els = document.querySelectorAll(sel);
      for (let j = 0; j < els.length; j++) {
        const el = els[j];
        if (el.offsetParent === null && el.offsetWidth === 0 && el.offsetHeight === 0) continue;
        const text = (el.innerText || el.textContent || '').trim();
        if (!text || text.length < 2) continue;
        if (text.includes('Скорость') || text.includes('Качество') || text.startsWith('Субтитры\n') || text === 'Вкл.' || text === 'Выкл.') {
          continue;
        }
        return text.replace(/\s+/g, ' ');
      }
    }
    return null;
  };

  /**
   * Checks whether the video is stopped or its timeline is not moving.
   * Requirement: ai_instrs/Описание расширения.md:44: "если видео остановлено, таймлайн не движется, то субтитры не пропадают"
   */
  SC.isVideoStoppedOrTimelineStill = function (video) {
    const v = video || (SC.getActiveVideo ? SC.getActiveVideo() : null);
    if (!v) return false;

    // Explicit video states indicating stopped / paused
    if (v.paused || v.ended || v.playbackRate === 0) {
      return true;
    }

    // Timeline buffering / stalled / seeking
    if (v.seeking) {
      return true;
    }
    if (typeof v.readyState === 'number' && v.readyState < 2) {
      return true;
    }

    // Track timeline movement between consecutive checks
    const now = Date.now();
    if (v._scLastCheckTime && (now - v._scLastCheckTime) >= 300) {
      if (typeof v._scLastCurrentTime === 'number' && Math.abs(v.currentTime - v._scLastCurrentTime) < 0.01) {
        return true;
      }
    }
    v._scLastCurrentTime = v.currentTime;
    v._scLastCheckTime = now;

    return false;
  };

  /**
   * Schedules or refreshes the auto-fade timeout for the on-video overlay.
   * If the video is stopped or the timeline is not moving, subtitles do not disappear.
   * (ai_instrs/Описание расширения.md:44: "если видео остановлено, таймлайн не движется, то субтитры не пропадают")
   */
  SC.scheduleOverlayFade = function (line) {
    if (SC.state.overlayFadeTimeout) {
      clearTimeout(SC.state.overlayFadeTimeout);
      SC.state.overlayFadeTimeout = null;
    }

    const targetLine = line || SC.state.currentActiveLine;
    if (!targetLine) return;

    const video = SC.getActiveVideo();
    // Do not set fade timer if video is stopped or timeline is not moving
    if (SC.isVideoStoppedOrTimelineStill(video)) {
      return;
    }
    // Timed tracks are cleared by their cue boundaries, not an unrelated five-second timer.
    if (SC.getUpcomingCues(video?.currentTime || 0, 0).some(cue => cue.text === targetLine.text)) return;

    SC.state.overlayFadeTimeout = setTimeout(() => {
      const v = SC.getActiveVideo();
      if (SC.isVideoStoppedOrTimelineStill(v)) {
        // Video is paused or timeline stopped; preserve active subtitle on video
        return;
      }
      if (SC.state.currentActiveLine === targetLine) {
        SC.state.currentActiveLine = null;
        if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
      }
    }, 5000);
  };

  // Refresh every requested track at the playback position, including empty gaps.
  SC.refreshLineTrackTexts = function(line, time) {
    const tracks = new Set();
    for (const item of SC.state.languages) {
      const track = (item.mode === 'track' || item.type === 'source')
        ? (item.trackId || item.lang) : (item.sourceTrack || item.sourceFrom);
      if (track && track !== 'auto') tracks.add(track);
    }
    const defaultTrack = SC.getAvailableVideoTracks()[0]?.value;
    if (defaultTrack) tracks.add(defaultTrack);
    const next = {};
    for (const track of tracks) next[track] = SC.getTrackTextAtTime(track, time) || '';
    const previous = line.trackTexts || {};
    const changed = Object.keys(previous).length !== tracks.size ||
      [...tracks].some(track => previous[track] !== next[track]);
    line.trackTexts = next;
    return changed;
  };

  // Other selected tracks may still have a cue while the primary track is silent.
  SC.getOtherSelectedActiveCue = function(time) {
    for (const item of SC.state.languages) {
      if (item.visible === false) continue;
      const track = (item.mode === 'track' || item.type === 'source')
        ? (item.trackId || item.lang) : (item.sourceTrack || item.sourceFrom || 'auto');
      const cue = SC.getUpcomingCues(time, 0, track).filter(c => c.start <= time && time < c.end)
        .sort((a, b) => b.start - a.start)[0];
      if (cue) return cue;
    }
    return null;
  };

  /**
   * Processes a newly captured subtitle line, performs streaming and deduplication checks,
   * updates state, and dispatches to overlay and background scripts.
   */
  SC.addSubtitleLine = function (rawText, videoTimestamp = null) {
    const text = SC.cleanText(rawText);
    if (!text) return;

    const activeVideo = SC.getActiveVideo();
    if (activeVideo && SC.registerVideoWithSubtitles) {
      SC.registerVideoWithSubtitles(activeVideo);
    }
    const currentVideoTime = videoTimestamp !== null
      ? videoTimestamp
      : (activeVideo ? activeVideo.currentTime : 0);

    const formattedTime = SC.formatTime(currentVideoTime);
    const now = Date.now();

    const lastLine = SC.state.lines.length > 0 ? SC.state.lines[SC.state.lines.length - 1] : null;
    const sameCue = lastLine && (videoTimestamp === null || Math.abs(currentVideoTime - lastLine.rawTime) < 0.05);
    const trackTime = activeVideo ? activeVideo.currentTime : currentVideoTime;

    // Check if identical to the last line
    if (sameCue && lastLine.text === text) {
      if ((now - lastLine.timestamp) < 6000 || Math.abs(currentVideoTime - lastLine.rawTime) < 8) {
        lastLine.timestamp = now;
        if (SC.refreshLineTrackTexts(lastLine, trackTime) && SC.translateLine) SC.translateLine(lastLine);
        SC.state.currentActiveLine = lastLine;
        if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
        SC.scheduleOverlayFade(lastLine);
        return;
      }
    }

    // Handle streaming / incremental captions
    if (
      sameCue &&
      text.startsWith(lastLine.text) &&
      (now - lastLine.timestamp) < 3000
    ) {
      lastLine.text = text;
      lastLine.translations = {};
      SC.refreshLineTrackTexts(lastLine, trackTime);

      SC.state.lastAddedText = text;
      SC.state.lastAddedTime = now;

      if (SC.translateLine) SC.translateLine(lastLine);
      SC.state.currentActiveLine = lastLine;
      if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
      SC.scheduleOverlayFade(lastLine);
      SC.broadcastLineUpdate(lastLine, false);
      return;
    }

    // Skip if incoming text is just a prefix of an already recorded full sentence
    if (
      sameCue &&
      lastLine.text.startsWith(text) &&
      (now - lastLine.timestamp) < 3000
    ) {
      return;
    }

    // Create new line entry with multi-language & track texts support
    const newLine = {
      id: `sub_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
      text: text,
      videoTime: formattedTime,
      rawTime: currentVideoTime,
      timestamp: now,
      trackTexts: {},
      translations: {}
    };

    SC.refreshLineTrackTexts(newLine, trackTime);

    SC.state.lines.push(newLine);

    // Cap lines list to MAX_LINES
    const maxLines = SC.MAX_LINES || 250;
    if (SC.state.lines.length > maxLines) {
      const removed = SC.state.lines.splice(0, SC.state.lines.length - maxLines);
      if (SC.removeLinesFromDOM) {
        SC.removeLinesFromDOM(removed);
      }
    }
    SC.state.lastAddedText = text;
    SC.state.lastAddedTime = now;
    SC.state.lastVideoTime = currentVideoTime;
    SC.state.activeStreamingLineId = newLine.id;
    SC.state.currentActiveLine = newLine;

    // Trigger translations
    if (SC.translateLine) SC.translateLine(newLine);

    // Render active subtitle on video overlay
    if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();

    // Auto-fade active on-video overlay (only when video is playing and timeline moving)
    SC.scheduleOverlayFade(newLine);

    // Notify background script
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: 'SUBTITLE_ADDED', line: newLine }).catch(() => { });
      }
    } catch (_) { }

    SC.broadcastLineUpdate(newLine, true);
  };

  /**
   * Native subtitles suppression no-op (preserves native video subtitle state)
   */
  SC.suppressNativeSubtitles = function () { };

  /**
   * Comprehensive checker to determine if subtitles are available for a given video.
   */
  SC.checkVideoHasSubtitles = function (video) {
    if (!video) return false;

    // 1. Native HTML5 textTracks or <track> elements
    if (video.textTracks && video.textTracks.length > 0) return true;
    if (video.querySelector?.('track')) return true;

    // 2. Custom player tracks already identified
    if (SC.customCaptionTracks && SC.customCaptionTracks.length > 0) return true;

    // 3. YouTube caption tracks or YouTube player CC indicator
    if (SC.isYouTubePage && SC.isYouTubePage()) {
      if (SC.ytCaptionTracks && SC.ytCaptionTracks.length > 0) return true;
      const ytSubBtn = document.querySelector('.ytp-subtitles-button');
      if (ytSubBtn && getComputedStyle(ytSubBtn).display !== 'none') return true;
      if (location.pathname.includes('/watch') || location.pathname.includes('/embed') || location.pathname.includes('/shorts')) {
        return true;
      }
    }

    // 4. Any captured lines or active cues already buffered
    if (SC.state && SC.state.lines && SC.state.lines.length > 0) return true;
    if (SC.customActiveCues && SC.customActiveCues.length > 0) return true;
    if (SC.ytActiveCues && SC.ytActiveCues.length > 0) return true;

    // 5. Player container subtitle clues
    const container = (video.closest && video.closest('.html5-video-player, .player, [id*="player"], [class*="player"]')) || video.parentElement;
    if (container && container.querySelector) {
      if (container.querySelector('.ytp-caption-segment, .ytp-subtitles-button, [class*="subtitle"], [class*="caption"], [id*="subtitle"], [id*="caption"], [class*="pjs_"], track')) {
        return true;
      }
    }

    return false;
  };

  /**
   * Hooks into an HTML5 video element, registers listeners, and connects capturers.
   */
  SC.hookVideo = function (video) {
    if (!video || video.ownerDocument !== document) return;
    const isFirstHook = !SC.hookedVideos.has(video);
    if (isFirstHook) {
      SC.hookedVideos.add(video);
    }

    // Check if video has detected subtitles from any provider and register immediately
    if (SC.checkVideoHasSubtitles && SC.checkVideoHasSubtitles(video)) {
      if (SC.registerVideoWithSubtitles) SC.registerVideoWithSubtitles(video);
    }

    // Connect native HTML5 textTracks hook
    if (SC.hookHTML5Tracks) {
      SC.hookHTML5Tracks(video);
    }

    if (!isFirstHook) return;

    // Listen to video state changes to re-check subtitles and preserve on pause / stop
    video.addEventListener('loadedmetadata', () => {
      if (SC.checkVideoHasSubtitles && SC.checkVideoHasSubtitles(video)) {
        if (SC.registerVideoWithSubtitles) SC.registerVideoWithSubtitles(video);
      }
      if (SC.scheduleUpdatePositions) SC.scheduleUpdatePositions();
    });

    video.addEventListener('pause', () => {
      // Subtitles must not disappear when video is paused (ai_instrs/Описание расширения.md:44)
      if (SC.state.overlayFadeTimeout) {
        clearTimeout(SC.state.overlayFadeTimeout);
        SC.state.overlayFadeTimeout = null;
      }
      if (SC.state.currentActiveLine && SC.updateVideoOverlayContent) {
        SC.updateVideoOverlayContent();
      }
    });

    video.addEventListener('ended', () => {
      // Subtitles must not disappear when video is ended/stopped (ai_instrs/Описание расширения.md:44)
      if (SC.state.overlayFadeTimeout) {
        clearTimeout(SC.state.overlayFadeTimeout);
        SC.state.overlayFadeTimeout = null;
      }
    });

    video.addEventListener('play', () => {
      if (SC.checkVideoHasSubtitles && SC.checkVideoHasSubtitles(video)) {
        if (SC.registerVideoWithSubtitles) SC.registerVideoWithSubtitles(video);
      }
      if (SC.scheduleUpdatePositions) SC.scheduleUpdatePositions();
      if (SC.prefetchUpcomingTranslations) SC.prefetchUpcomingTranslations(video.currentTime);
      // When playback resumes, start fade timer for active line if timeline is now moving
      if (SC.state.currentActiveLine && SC.scheduleOverlayFade) {
        SC.scheduleOverlayFade(SC.state.currentActiveLine);
      }
    });

    // Timeupdate listener for direct YouTube cues, Custom cues, HTML5 cues, and DOM fallback
    let lastPrefetchTime = -999;
    let lastMatchedCueText = null;
    let lastMatchedCueStart = -1;

    video.addEventListener('ratechange', () => {
      if (SC.prefetchUpcomingTranslations) SC.prefetchUpcomingTranslations(video.currentTime);
    });

    video.addEventListener('timeupdate', () => {
      const t = video.currentTime;
      // Check the reserve before displaying a new cue, at most twice per wall-clock second.
      const prefetchInterval = Math.max(0.25, Math.abs(video.playbackRate || 1) * 0.5);
      if (Math.abs(t - lastPrefetchTime) >= prefetchInterval) {
        lastPrefetchTime = t;
        if (SC.prefetchUpcomingTranslations) SC.prefetchUpcomingTranslations(t);
      }
      let matchedText = null;
      let matchedStart = null;

      // 1. YouTube direct timedtext cues
      if (SC.getYouTubeActiveCueAtTime) {
        const match = SC.getYouTubeActiveCueAtTime(t);
        if (match) {
          matchedText = match.text;
          matchedStart = match.start;
        }
      }

      // 2. Custom & Playerjs parsed cues
      if (!matchedText && SC.getCustomActiveCueAtTime) {
        const match = SC.getCustomActiveCueAtTime(t);
        if (match) {
          matchedText = match.text;
          matchedStart = match.start;
        }
      }

      // 3. HTML5 TextTrack cues
      if (!matchedText && SC.getHTML5ActiveCueAtTime) {
        const primarySelector = SC.state && SC.state.languages
          ? (SC.state.languages.find(l => l.visible && (l.mode === 'track' || l.type === 'source')) || SC.state.languages[0])
          : null;
        const primaryTrackVal = primarySelector ? (primarySelector.trackId || primarySelector.sourceTrack || primarySelector.lang || 'auto') : 'auto';
        const match = SC.getHTML5ActiveCueAtTime(video, t, primaryTrackVal);
        if (match) {
          matchedText = match.text;
          matchedStart = match.start;
        }
      }

      // 4. Live DOM subtitle text fallback (for non-YouTube players)
      const hasTimedCues = SC.ytActiveCues?.length || SC.customActiveCues?.length ||
        Array.from(video.textTracks || []).some(track => track.cues?.length);
      if (!matchedText && hasTimedCues) {
        const match = SC.getOtherSelectedActiveCue(t);
        if (match) { matchedText = match.text; matchedStart = match.start; }
      }
      if (!matchedText && !hasTimedCues && SC.getDOMSubtitleText) {
        const domText = SC.getDOMSubtitleText();
        if (domText) {
          matchedText = domText;
          matchedStart = t;
        }
      }

      // Only invoke addSubtitleLine when active cue text or start time changes
      if (matchedText) {
        if (matchedText !== lastMatchedCueText || Math.abs(matchedStart - lastMatchedCueStart) > 0.05) {
          lastMatchedCueText = matchedText;
          lastMatchedCueStart = matchedStart;
          SC.addSubtitleLine(matchedText, matchedStart);
        } else if (SC.state.currentActiveLine && SC.refreshLineTrackTexts(SC.state.currentActiveLine, t)) {
          if (SC.translateLine) SC.translateLine(SC.state.currentActiveLine);
          if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
        }
      } else {
        // If video is stopped or timeline is not moving, subtitles must not disappear (ai_instrs/Описание расширения.md:44)
        if (!SC.isVideoStoppedOrTimelineStill(video)) {
          lastMatchedCueText = null;
          lastMatchedCueStart = -1;
          if (SC.state.currentActiveLine !== null) {
            SC.state.currentActiveLine = null;
            if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
          }
        }
      }

    });

    if (SC.videoResizeObserver) {
      try { SC.videoResizeObserver.observe(video); } catch (_) { }
    }

    video.addEventListener('seeked', () => {
      lastMatchedCueText = null;
      lastMatchedCueStart = -1;
      const t = video.currentTime;
      let matchedText = null;
      let matchedStart = null;

      if (SC.getYouTubeActiveCueAtTime) {
        const match = SC.getYouTubeActiveCueAtTime(t);
        if (match) {
          matchedText = match.text;
          matchedStart = match.start;
        }
      }

      if (!matchedText && SC.getCustomActiveCueAtTime) {
        const match = SC.getCustomActiveCueAtTime(t);
        if (match) {
          matchedText = match.text;
          matchedStart = match.start;
        }
      }

      if (!matchedText && SC.getHTML5ActiveCueAtTime) {
        const primarySelector = SC.state && SC.state.languages
          ? (SC.state.languages.find(l => l.visible && (l.mode === 'track' || l.type === 'source')) || SC.state.languages[0])
          : null;
        const primaryTrackVal = primarySelector ? (primarySelector.trackId || primarySelector.sourceTrack || primarySelector.lang || 'auto') : 'auto';
        const match = SC.getHTML5ActiveCueAtTime(video, t, primaryTrackVal);
        if (match) {
          matchedText = match.text;
          matchedStart = match.start;
        }
      }

      if (!matchedText) {
        const match = SC.getOtherSelectedActiveCue(t);
        if (match) { matchedText = match.text; matchedStart = match.start; }
      }

      const hasTimedCues = SC.ytActiveCues?.length || SC.customActiveCues?.length ||
        Array.from(video.textTracks || []).some(track => track.cues?.length);
      if (!matchedText && !hasTimedCues && SC.getDOMSubtitleText) {
        const domText = SC.getDOMSubtitleText();
        if (domText) {
          matchedText = domText;
          matchedStart = t;
        }
      }

      if (matchedText) {
        lastMatchedCueText = matchedText;
        lastMatchedCueStart = matchedStart;
        SC.addSubtitleLine(matchedText, matchedStart);
      } else {
        if (SC.state.currentActiveLine !== null) {
          SC.state.currentActiveLine = null;
          if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
        }
      }

      if (SC.scheduleUpdatePositions) SC.scheduleUpdatePositions();
      if (SC.prefetchUpcomingTranslations) SC.prefetchUpcomingTranslations(video.currentTime);
    });
  };

  /**
   * Scans page for all <video> elements and hooks them.
   */
  SC.scanForVideos = function () {
    const videos = document.querySelectorAll('video');
    if (SC.scanPageForSubtitleTracks) {
      SC.scanPageForSubtitleTracks({ registerVideos: false });
    }
    if (SC.isYouTubePage?.() && SC.fetchYouTubeCaptionTracks) {
      const tracks = SC.fetchYouTubeCaptionTracks();
      if (tracks?.length && SC.loadYouTubeTimedText) {
        SC.loadYouTubeTimedText(tracks[0], `yt:${tracks[0].languageCode || 0}`);
      }
    }
    videos.forEach(v => SC.hookVideo(v));
    if (SC.renderLanguageList) SC.renderLanguageList();
    if (SC.broadcastFrameUpdate) SC.broadcastFrameUpdate();
  };

  /**
   * Sets up a MutationObserver for dynamically added videos and DOM captions.
   */
  SC.setupDOMSubtitleObserver = function () {
    if (SC._hasInitializedDOMObserver) return;
    SC._hasInitializedDOMObserver = true;
    let observed = false;

    function observeDocument(doc) {
      if (!doc || doc !== document || observed) return;
      observed = true;

      const observer = new MutationObserver((mutations) => {
        let checkVideos = false;
        let checkGeneric = false;

        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          if (m.type === 'childList') {
            if (m.target.tagName === 'SCRIPT' || m.target.tagName === 'VIDEO') checkVideos = true;
            for (const node of [...m.addedNodes, ...m.removedNodes]) {
              if (node.nodeType === Node.ELEMENT_NODE) {
                if (node.matches('video, track, source, iframe, script') ||
                  (node.firstElementChild && node.querySelector('video, track, source, iframe, script'))) {
                  checkVideos = true;
                }
                const cls = typeof node.className === 'string' ? node.className : '';
                const id = typeof node.id === 'string' ? node.id : '';
                if (
                  (cls && (cls.includes('caption') || cls.includes('subtitle') || cls.includes('cue') || cls.includes('playerjs') || cls.includes('ytp-subtitles-button'))) ||
                  (id && (id.includes('caption') || id.includes('subtitle') || id.includes('cue') || id.includes('pjs_')))
                ) {
                  checkGeneric = true;
                }
              }
            }
          } else if (m.type === 'characterData') {
            const parent = m.target.parentElement;
            if (parent) {
              if (parent.tagName === 'SCRIPT') checkVideos = true;
              const cls = typeof parent.className === 'string' ? parent.className : '';
              const id = typeof parent.id === 'string' ? parent.id : '';
              if (
                (cls && (cls.includes('caption') || cls.includes('subtitle') || cls.includes('cue') || cls.includes('playerjs') || cls.includes('ytp-subtitles-button'))) ||
                (id && (id.includes('caption') || id.includes('subtitle') || id.includes('cue') || id.includes('pjs_')))
              ) {
                checkGeneric = true;
              }
            }
          } else if (m.type === 'attributes' && m.target.matches('video, track, source, iframe, script')) {
            checkVideos = true;
          }
        }

        if (checkVideos) {
          SC.scheduleVideoScan();
        }

        if (checkGeneric) {
          const video = SC.getLocalVideo ? SC.getLocalVideo() : document.querySelector('video');
          if (video && video.ownerDocument === document && SC.checkVideoHasSubtitles && SC.checkVideoHasSubtitles(video)) {
            if (SC.registerVideoWithSubtitles) SC.registerVideoWithSubtitles(video);
          }
          if (SC.getDOMSubtitleText) {
            const text = SC.getDOMSubtitleText();
            if (text && text.length > 1) {
              SC.addSubtitleLine(text, video ? video.currentTime : null);
            }
          }
        }
      });

      try {
        observer.observe(doc.body || doc.documentElement, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['src', 'srcdoc', 'label', 'srclang', 'kind']
        });
      } catch (_) { }
    }

    SC.observeDocument = observeDocument;
    observeDocument(document);
  };
})();
