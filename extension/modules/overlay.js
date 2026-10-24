/**
 * Video Subtitles Capturer - On-Video Overlay Module
 * Manages responsive on-video subtitle rendering, positioning, scaling, and dragging.
 */

(() => {
  window.__SC = window.__SC || {};
  const SC = window.__SC;
  const slotTexts = new Map();
  let slotVideo = null;

  SC.overlayEl = null;
  SC.videoResizeObserver = null;

  // Keep subtitles outside the control panel's maximum-z-index stacking context.
  SC.syncOverlayLayer = function (video) {
    const host = SC.overlayHostEl;
    if (!host || !video?.parentNode || video.ownerDocument !== document) return;
    if (host.parentNode !== video.parentNode || video.nextSibling !== host) {
      video.parentNode.insertBefore(host, video.nextSibling);
    }
    // Match the video's level; later player controls remain above the subtitles.
    const z = getComputedStyle(video).zIndex;
    host.style.setProperty('--sc-video-layer', z === 'auto' ? '0' : z);
  };

  // Initialize an independent Shadow DOM next to the active video.
  SC.initOverlay = function (panelShadow) {
    const host = document.createElement('div');
    host.id = 'subtitles-capturer-overlay-host';
    const shadowRoot = host.attachShadow({ mode: 'open' });
    const stylesheetLoads = [];
    if (SC.widgetStylesPromise) stylesheetLoads.push(SC.widgetStylesPromise);
    SC.overlayStylesReady = false;
    for (const style of panelShadow.querySelectorAll('link[rel="stylesheet"], style')) {
      const clone = style.cloneNode(true);
      if (clone.tagName === 'LINK') {
        stylesheetLoads.push(new Promise((resolve, reject) => {
          clone.addEventListener('load', resolve, { once: true });
          clone.addEventListener('error', () => reject(new Error('Subtitle stylesheet failed to load')), { once: true });
        }));
      }
      shadowRoot.appendChild(clone);
    }
    Promise.all(stylesheetLoads).then(() => {
      SC.overlayStylesReady = true;
      if (SC.updateVideoOverlayContent) SC.updateVideoOverlayContent();
    }).catch(error => console.error('[SC]', error));
    const layerStyle = document.createElement('style');
    layerStyle.textContent = ':host { display: contents !important; position: static !important; z-index: auto !important; pointer-events: none !important; } .sc-hidden { display: none !important; }';
    shadowRoot.appendChild(layerStyle);
    SC.overlayHostEl = host;
    SC.overlayShadowRoot = shadowRoot;
    (document.body || document.documentElement).appendChild(host);
    const overlay = document.createElement('div');
    overlay.className = 'sc-video-overlay sc-hidden';
    overlay.style.visibility = 'hidden';
    overlay.id = 'sc-video-overlay';
    overlay.title = 'Перетащите для перемещения субтитров на видео';
    overlay.innerHTML = '<div class="sc-video-overlay-lines" id="sc-video-overlay-lines"></div>';

    SC.setupVideoOverlayDraggable(overlay);
    shadowRoot.appendChild(overlay);
    SC.overlayEl = overlay;

    // Skeleton preview box for block resizing effects (ai_instrs/Описание расширения.md:15, 25-26)
    const skeleton = document.createElement('div');
    skeleton.className = 'sc-overlay-skeleton sc-hidden';
    skeleton.id = 'sc-overlay-skeleton';
    shadowRoot.appendChild(skeleton);
    SC.overlaySkeletonEl = skeleton;

    if (typeof ResizeObserver !== 'undefined') {
      SC.overlayResizeObserver?.disconnect();
      SC.overlayResizeObserver = new ResizeObserver(() => {
        if (SC.scheduleUpdatePositions) SC.scheduleUpdatePositions();
      });
      SC.overlayResizeObserver.observe(overlay);
      SC.videoResizeObserver = new ResizeObserver(() => {
        if (SC.scheduleUpdatePositions) SC.scheduleUpdatePositions();
        else SC.updateVideoOverlayPosition();
      });
    }

    return overlay;
  };

  // Show skeleton preview for block resizing (ai_instrs/Описание расширения.md:15, 25-26)
  SC.showOverlaySkeleton = function (percent) {
    if (!SC.overlaySkeletonEl) return;
    const video = SC.getLocalVideo ? SC.getLocalVideo() : document.querySelector('video');
    if (!video || !document.contains(video)) return;
    SC.syncOverlayLayer(video);
    const vRect = SC.getVideoBoundingClientRect ? SC.getVideoBoundingClientRect(video) : video.getBoundingClientRect();
    if (vRect.width < 50 || vRect.height < 50) return;

    const pct = typeof percent === 'number' ? percent : (SC.state.globalStyles?.maxWidthPercent ?? 68);
    const targetW = Math.round(vRect.width * (Math.max(10, Math.min(100, pct)) / 100));
    const targetH = Math.max(40, SC.overlayEl?.offsetHeight || 50);

    const posXPercent = typeof SC.state.overlayPosX === 'number' ? SC.state.overlayPosX : 50;
    const posYPercent = typeof SC.state.overlayPosY === 'number' ? SC.state.overlayPosY : 90;

    const availW = Math.max(0, vRect.width - targetW);
    const availH = Math.max(0, vRect.height - targetH);
    const posX = vRect.left + (availW * (posXPercent / 100));
    const posY = vRect.top + (availH * (posYPercent / 100));

    const el = SC.overlaySkeletonEl;
    el.style.width = `${targetW}px`;
    el.style.height = `${targetH}px`;
    SC.setVideoElementPosition(el, posX, posY);
    el.textContent = `Макс. ширина: ${pct}% (${targetW}px)`;
    el.classList.remove('sc-hidden');
    el.classList.add('sc-skeleton-active');
  };

  // Hide skeleton preview (ai_instrs/Описание расширения.md:25-26)
  SC.hideOverlaySkeleton = function () {
    if (!SC.overlaySkeletonEl) return;
    SC.overlaySkeletonEl.classList.remove('sc-skeleton-active');
    SC.overlaySkeletonEl.classList.add('sc-hidden');
  };

  // Adjust overlay position strictly within video boundaries ("в рамках окна видео")
  SC.updateVideoOverlayPosition = function () {
    if (!SC.overlayEl) return;
    if (SC.overlayStylesReady === false) { SC.overlayEl.style.visibility = 'hidden'; return; }
    const video = SC.getLocalVideo ? SC.getLocalVideo() : document.querySelector('video');
    if (!video || video.ownerDocument !== document || ((!SC.state.currentActiveLine || SC.state.subtitlesEnabled === false) && !(SC.subtitleTestMode || (SC.mobilePreview && SC.isMobilePanel?.())))) {
      SC.overlayEl.classList.add('sc-hidden');
      if (SC.updateVideoIconsPosition) SC.updateVideoIconsPosition();
      return;
    }

    SC.syncOverlayLayer(video);
    const vRect = SC.getVideoBoundingClientRect ? SC.getVideoBoundingClientRect(video) : video.getBoundingClientRect();
    if (vRect.width < 50 || vRect.height < 50 || vRect.bottom < 0 || vRect.top > window.innerHeight) {
      SC.overlayEl.classList.add('sc-hidden');
      return;
    }

    const content = SC.overlayShadowRoot?.getElementById('sc-video-overlay-lines');
    if (!content || !content.innerHTML.trim()) {
      SC.overlayEl.classList.add('sc-hidden');
      return;
    }

    // Measure populated content before making the overlay visible.
    const wasHidden = SC.overlayEl.classList.contains('sc-hidden');
    if (wasHidden) {
      SC.overlayEl.style.visibility = 'hidden';
      SC.overlayEl.classList.remove('sc-hidden');
    }

    // Scale font size dynamically with video size
    const gStyles = SC.state.globalStyles || {};
    const gFont = gStyles.font || {};
    const globalSizePct = typeof gFont.fontSizePercent === 'number' ? gFont.fontSizePercent : 100;
    const scaleFactor = Math.max(0.7, Math.min(1.6, vRect.width / 800));
    const dynamicFontSize = Math.round((SC.state.fontSize || 13) * scaleFactor);
    SC.overlayEl.style.fontSize = `${Math.round(dynamicFontSize * globalSizePct / 100)}px`;

    // Max width of subtitle list text: 0-100% of video detect window (ai_instrs/Описание расширения.md:15)
    const maxWPercent = typeof gStyles.maxWidthPercent === 'number' ? gStyles.maxWidthPercent : 68;
    SC.overlayEl.style.maxWidth = `${Math.round(vRect.width * (Math.max(10, Math.min(100, maxWPercent)) / 100))}px`;

    // Alignment of subtitle list text (ai_instrs/Описание расширения.md:16, default left)
    const textAlign = gStyles.textAlign || 'left';
    SC.overlayEl.style.setProperty('text-align', textAlign, 'important');

    // Apply global sub-list background and gap (ai_instrs/Описание расширения.md:12-14)
    const subListBg = gStyles.subListBg || {};
    const linesContainer = SC.overlayShadowRoot?.getElementById('sc-video-overlay-lines');
    if (linesContainer) {
      const lineGap = gStyles.lineGap !== undefined ? `${gStyles.lineGap}px` : '3px';
      linesContainer.style.setProperty('--sc-overlay-gap', lineGap);
      linesContainer.style.gap = lineGap;
      linesContainer.style.setProperty('text-align', textAlign, 'important');
      linesContainer.style.alignItems = textAlign === 'center' ? 'center' : (textAlign === 'right' ? 'flex-end' : 'flex-start');
      let tagSpace = 0;
      for (const tag of linesContainer.querySelectorAll('.sc-vol-tag')) {
        const width = tag.getBoundingClientRect().width;
        tag.style.setProperty('--sc-tag-width', `${width}px`);
        tagSpace = Math.max(tagSpace, width + 8);
      }
      linesContainer.style.setProperty('--sc-tag-space', `${tagSpace}px`);
    }

    if (subListBg.enabled) {
      const subPad = (subListBg.padding !== undefined) ? subListBg.padding : (subListBg.paddingY ?? 6);
      SC.overlayEl.style.background = subListBg.color || 'rgba(12, 15, 20, 0.86)';
      SC.overlayEl.style.border = subListBg.border || '1px solid rgba(255, 255, 255, 0.2)';
      SC.overlayEl.style.padding = `${subPad}px`;
      SC.overlayEl.style.borderRadius = `${subListBg.borderRadius ?? 8}px`;
      SC.overlayEl.style.boxShadow = '0 4px 20px rgba(0, 0, 0, 0.6)';
    } else {
      SC.overlayEl.style.background = 'transparent';
      SC.overlayEl.style.border = 'none';
      SC.overlayEl.style.boxShadow = 'none';
      SC.overlayEl.style.padding = '0';
    }

    const oW = SC.overlayEl.offsetWidth;
    const oH = SC.overlayEl.offsetHeight;

    // 0-100% positioning within video window boundaries (ai_instrs/Описание расширения.md:24)
    const posXPercent = typeof SC.state.overlayPosX === 'number' ? SC.state.overlayPosX : 50;
    const posYPercent = typeof SC.state.overlayPosY === 'number' ? SC.state.overlayPosY : 90;

    const availW = Math.max(0, vRect.width - oW);
    const availH = Math.max(0, vRect.height - oH);

    let posX = vRect.left + (availW * posXPercent) / 100;
    let posY = vRect.top + (availH * posYPercent) / 100;

    // Strict containment within the video boundaries ("в рамках окна видео")
    const minX = vRect.left;
    const maxX = Math.max(minX, vRect.right - oW);
    const minY = vRect.top;
    const maxY = Math.max(minY, vRect.bottom - oH);

    posX = Math.max(minX, Math.min(maxX, posX));
    posY = Math.max(minY, Math.min(maxY, posY));

    SC.setVideoElementPosition(SC.overlayEl, posX, posY);
    SC.overlayEl.style.visibility = '';
    if (SC.updateVideoIconsPosition) SC.updateVideoIconsPosition();
  };

  // Render content of active subtitle line on video overlay
  SC.updateVideoOverlayContent = function () {
    if (!SC.overlayEl || !SC.overlayShadowRoot) return;
    const linesContainer = SC.overlayShadowRoot.getElementById('sc-video-overlay-lines');
    if (!linesContainer) return;

    const video = SC.getLocalVideo ? SC.getLocalVideo() : document.querySelector('video');
    const preview = Boolean(SC.subtitleTestMode || (SC.mobilePreview && SC.isMobilePanel?.()));
    if (video !== slotVideo) { slotTexts.clear(); slotVideo = video; }
    for (const id of slotTexts.keys()) {
      if (!SC.state.languages.some(item => item.id === id)) slotTexts.delete(id);
    }
    const renderSlotText = (item, text, pending, spinner) => {
      if (text) {
        if (!preview) slotTexts.set(item.id, text);
        return SC.escapeHtml(text);
      }
      // Retain the previous wrapping while its slot is empty; never expose the old text.
      const reserve = SC.escapeHtml(slotTexts.get(item.id) || '\u00a0');
      return `<span class="sc-vol-reserve" aria-hidden="true">${reserve}</span>${pending ? spinner : ''}`;
    };
    const activeLine = (SC.subtitleTestMode ? null : SC.state.currentActiveLine) || (preview ? {
      text: 'Пример субтитров для настройки',
      translations: Object.fromEntries((SC.state.languages || []).map(item => [item.id, 'Subtitle preview / Пример перевода']))
    } : null);
    if (!video || video.ownerDocument !== document || !activeLine || (SC.state.subtitlesEnabled === false && !preview)) {
      linesContainer.innerHTML = '';
      SC.overlayEl.classList.add('sc-hidden');
      return;
    }

    const showTags = Boolean(SC.state.showLanguageTags);
    linesContainer.classList.toggle('sc-with-tags', showTags);

    const vRect = video ? video.getBoundingClientRect() : { width: 800 };
    const scaleFactor = Math.max(0.7, Math.min(1.6, (vRect.width || 800) / 800));
    const dynamicFontSize = Math.round((SC.state.fontSize || 13) * scaleFactor);

    const sampleText = item => {
      const track = item.trackId || item.lang || 'auto';
      const lang = item.mode === 'trans' || item.type === 'translation'
        ? (item.targetLang || item.lang)
        : (SC.resolveTrackLang ? SC.resolveTrackLang(track) : 'en');
      const samples = { ru: 'Так будут выглядеть ваши субтитры.', en: 'This is how your subtitles will look.', es: 'Así se verán tus subtítulos.', de: 'So sehen Ihre Untertitel aus.', fr: 'Voici à quoi ressembleront vos sous-titres.' };
      return samples[String(lang || '').split('-')[0]] || 'Subtitle preview / Пример субтитров';
    };
    const entries = [];
    const availTracks = SC.getAvailableVideoTracks ? SC.getAvailableVideoTracks() : [];

    SC.state.languages.forEach(item => {
      if (!item.visible) return;

      if (item.mode === 'track' || (!item.mode && item.type === 'source')) {
        const trackVal = item.trackId || item.lang || 'auto';
        let trackText = trackVal === 'auto' ? activeLine.text : (activeLine.trackTexts?.[trackVal] || '');
        if (preview) trackText = sampleText(item);
        trackText = (trackText || '').trim();

        const isTrackLoading = SC.isTrackLoading ? SC.isTrackLoading(trackVal) : false;
        const isEmpty = !trackText && !isTrackLoading;

        const found = availTracks.find(a => a.value === trackVal);
        let tag = 'ТРЕК';
        if (found) {
          tag = found.label.replace(/^\[.*?\]\s*/, '').slice(0, 4).toUpperCase();
        } else if (item.trackId && item.trackId.startsWith('track:')) {
          tag = item.trackId.replace('track:', '').slice(0, 4).toUpperCase();
        } else if (item.trackId && item.trackId.startsWith('yt:')) {
          tag = item.trackId.replace('yt:', '').slice(0, 4).toUpperCase();
        }
        // Resolve effective style: inherit from globalStyles or use individual override (ai_instrs/Описание расширения.md:22-42)
        const gStyles = SC.state.globalStyles || {};
        const gFont = gStyles.font || {};
        const gSelectorBg = gStyles.selectorBg || {};
        const itemSt = item.style || {};

        const effectivePreset = itemSt.preset && itemSt.preset !== 'inherit' ? itemSt.preset : (gFont.preset || 'base');
        const effectiveFont = itemSt.fontFamily && itemSt.fontFamily !== 'inherit' ? itemSt.fontFamily : (gFont.fontFamily || 'inherit');
        const effectiveWeight = itemSt.fontWeight && itemSt.fontWeight !== 'inherit' ? itemSt.fontWeight : (gFont.fontWeight || 'normal');
        const effectiveStyle = itemSt.fontStyle && itemSt.fontStyle !== 'inherit' ? itemSt.fontStyle : (gFont.fontStyle || 'normal');
        const effectiveSizePct = itemSt.fontSizePercent && itemSt.fontSizePercent !== 'inherit' ? itemSt.fontSizePercent : (gFont.fontSizePercent || 100);
        const effectiveColor = itemSt.textColor && itemSt.textColor !== 'inherit' ? itemSt.textColor : (gFont.textColor || '#ffffff');

        // Background resolution: selectorBg from global styles vs individual background override
        const isBgEnabled = itemSt.bgEnabled !== undefined && itemSt.bgEnabled !== 'inherit'
          ? (itemSt.bgEnabled === true || itemSt.bgEnabled === 'on')
          : Boolean(gSelectorBg.enabled);
        const effectiveBgColor = itemSt.bgColor && itemSt.bgColor !== 'inherit'
          ? itemSt.bgColor
          : (gSelectorBg.color || 'rgba(0, 0, 0, 0.75)');
        const effectiveBgPadding = (itemSt.padding !== undefined && itemSt.padding !== 'inherit')
          ? itemSt.padding
          : (itemSt.paddingY !== undefined && itemSt.paddingY !== 'inherit')
            ? itemSt.paddingY
            : ((gSelectorBg.padding !== undefined) ? gSelectorBg.padding : (gSelectorBg.paddingY ?? 4));
        const effectiveBgBorderRadius = gSelectorBg.borderRadius ?? 4;
        const effectiveBgBorder = (itemSt.border && itemSt.border !== 'inherit')
          ? (itemSt.border !== 'none' ? `border: ${itemSt.border} !important;` : '')
          : (gSelectorBg.border && gSelectorBg.border !== 'none' ? `border: ${gSelectorBg.border} !important;` : '');

        const styles = [];
        if (effectiveFont && effectiveFont !== 'inherit') styles.push(`font-family: ${effectiveFont} !important;`);
        if (effectiveWeight) styles.push(`font-weight: ${effectiveWeight} !important;`);
        if (effectiveStyle) styles.push(`font-style: ${effectiveStyle} !important;`);
        const lineFontSize = Math.round(dynamicFontSize * (effectiveSizePct / 100));
        styles.push(`font-size: ${lineFontSize}px !important;`);
        if (effectiveColor) styles.push(`color: ${effectiveColor} !important;`);
        if (effectivePreset === 'netflix') {
          styles.push(`text-shadow: 0 0 4px #000, 0 0 4px #000, 1px 1px 2px #000, -1px -1px 2px #000 !important;`);
        } else if (itemSt.textShadow) {
          styles.push(`text-shadow: ${itemSt.textShadow} !important;`);
        } else if (gFont.textShadow) {
          styles.push(`text-shadow: ${gFont.textShadow} !important;`);
        }
        const textAlign = gStyles.textAlign || 'left';
        styles.push(`text-align: ${textAlign} !important;`);
        if (isBgEnabled) {
          styles.push(`background-color: ${effectiveBgColor} !important;`);
          styles.push(`padding: ${effectiveBgPadding}px !important; border-radius: ${effectiveBgBorderRadius}px !important;`);
          if (effectiveBgBorder) styles.push(effectiveBgBorder);
        }
        const textStyleAttr = styles.length > 0 ? `style="${styles.join(' ')}"` : '';

        const lineAlignStyle = textAlign === 'center'
          ? 'justify-content: center !important;'
          : (textAlign === 'right' ? 'justify-content: flex-end !important;' : 'justify-content: flex-start !important;');

        const tagHTML = showTags ? `<span class="sc-vol-tag" style="font-size: ${Math.round(lineFontSize * 0.6)}px !important;">${SC.escapeHtml(tag)}</span>` : '';
        const spinnerHTML = SC.getLoadingSpinnerHtml ? SC.getLoadingSpinnerHtml() : '<span class="sc-vol-loading"><span class="sc-loading-spinner"></span></span>';
        entries.push(`
          <div class="sc-vol-line sc-vol-track${isEmpty ? ' sc-vol-empty' : ''}" data-selector-id="${SC.escapeHtml(item.id)}" style="${lineAlignStyle}">
            <div class="sc-vol-content">${tagHTML}
            <span class="sc-vol-text${!trackText && isTrackLoading ? ' sc-vol-pending' : ''}" ${textStyleAttr}>${renderSlotText(item, trackText, isTrackLoading, spinnerHTML)}</span></div>
          </div>
        `);
      } else {
        const targetLang = item.targetLang || item.lang || 'en';
        const transText = preview ? sampleText(item) : (activeLine.translations?.[item.id] ?? null);
        const isEmpty = transText !== null && !transText.trim();

        // Resolve effective style: inherit from globalStyles or use individual override (ai_instrs/Описание расширения.md:22-42)
        const gStyles = SC.state.globalStyles || {};
        const gFont = gStyles.font || {};
        const gSelectorBg = gStyles.selectorBg || {};
        const itemSt = item.style || {};

        const effectivePreset = itemSt.preset && itemSt.preset !== 'inherit' ? itemSt.preset : (gFont.preset || 'base');
        const effectiveFont = itemSt.fontFamily && itemSt.fontFamily !== 'inherit' ? itemSt.fontFamily : (gFont.fontFamily || 'inherit');
        const effectiveWeight = itemSt.fontWeight && itemSt.fontWeight !== 'inherit' ? itemSt.fontWeight : (gFont.fontWeight || 'normal');
        const effectiveStyle = itemSt.fontStyle && itemSt.fontStyle !== 'inherit' ? itemSt.fontStyle : (gFont.fontStyle || 'normal');
        const effectiveSizePct = itemSt.fontSizePercent && itemSt.fontSizePercent !== 'inherit' ? itemSt.fontSizePercent : (gFont.fontSizePercent || 100);
        const effectiveColor = itemSt.textColor && itemSt.textColor !== 'inherit' ? itemSt.textColor : (gFont.textColor || '#ffffff');

        // Background resolution: selectorBg from global styles vs individual background override
        const isBgEnabled = itemSt.bgEnabled !== undefined && itemSt.bgEnabled !== 'inherit'
          ? (itemSt.bgEnabled === true || itemSt.bgEnabled === 'on')
          : Boolean(gSelectorBg.enabled);
        const effectiveBgColor = itemSt.bgColor && itemSt.bgColor !== 'inherit'
          ? itemSt.bgColor
          : (gSelectorBg.color || 'rgba(0, 0, 0, 0.75)');
        const effectiveBgPadding = (itemSt.padding !== undefined && itemSt.padding !== 'inherit')
          ? itemSt.padding
          : (itemSt.paddingY !== undefined && itemSt.paddingY !== 'inherit')
            ? itemSt.paddingY
            : ((gSelectorBg.padding !== undefined) ? gSelectorBg.padding : (gSelectorBg.paddingY ?? 4));
        const effectiveBgBorderRadius = gSelectorBg.borderRadius ?? 4;
        const effectiveBgBorder = (itemSt.border && itemSt.border !== 'inherit')
          ? (itemSt.border !== 'none' ? `border: ${itemSt.border} !important;` : '')
          : (gSelectorBg.border && gSelectorBg.border !== 'none' ? `border: ${gSelectorBg.border} !important;` : '');

        const styles = [];
        if (effectiveFont && effectiveFont !== 'inherit') styles.push(`font-family: ${effectiveFont} !important;`);
        if (effectiveWeight) styles.push(`font-weight: ${effectiveWeight} !important;`);
        if (effectiveStyle) styles.push(`font-style: ${effectiveStyle} !important;`);
        const lineFontSize = Math.round(dynamicFontSize * (effectiveSizePct / 100));
        styles.push(`font-size: ${lineFontSize}px !important;`);
        if (effectiveColor) styles.push(`color: ${effectiveColor} !important;`);
        if (effectivePreset === 'netflix') {
          styles.push(`text-shadow: 0 0 4px #000, 0 0 4px #000, 1px 1px 2px #000, -1px -1px 2px #000 !important;`);
        } else if (itemSt.textShadow) {
          styles.push(`text-shadow: ${itemSt.textShadow} !important;`);
        } else if (gFont.textShadow) {
          styles.push(`text-shadow: ${gFont.textShadow} !important;`);
        }
        const textAlign = gStyles.textAlign || 'left';
        styles.push(`text-align: ${textAlign} !important;`);
        if (isBgEnabled) {
          styles.push(`background-color: ${effectiveBgColor} !important;`);
          styles.push(`padding: ${effectiveBgPadding}px !important; border-radius: ${effectiveBgBorderRadius}px !important;`);
          if (effectiveBgBorder) styles.push(effectiveBgBorder);
        }
        const textStyleAttr = styles.length > 0 ? `style="${styles.join(' ')}"` : '';

        const lineAlignStyle = textAlign === 'center'
          ? 'justify-content: center !important;'
          : (textAlign === 'right' ? 'justify-content: flex-end !important;' : 'justify-content: flex-start !important;');

        const tag = SC.getLangName(targetLang).slice(0, 3).toUpperCase();
        const tagHTML = showTags ? `<span class="sc-vol-tag" style="font-size: ${Math.round(lineFontSize * 0.6)}px !important;">${tag}</span>` : '';
        const spinnerHTML = SC.getLoadingSpinnerHtml ? SC.getLoadingSpinnerHtml() : '<span class="sc-vol-loading"><span class="sc-loading-spinner"></span></span>';
        entries.push(`
          <div class="sc-vol-line sc-vol-trans${isEmpty ? ' sc-vol-empty' : ''}" data-selector-id="${SC.escapeHtml(item.id)}" style="${lineAlignStyle}">
            <div class="sc-vol-content">${tagHTML}
            <span class="sc-vol-text${transText === null ? ' sc-vol-pending' : ''}" ${textStyleAttr}>${renderSlotText(item, transText, transText === null, spinnerHTML)}</span></div>
          </div>
        `);
      }
    });

    if (entries.length === 0) {
      linesContainer.innerHTML = '';
      SC.overlayEl.classList.add('sc-hidden');
      return;
    }

    linesContainer.innerHTML = entries.join('');
    SC.updateVideoOverlayPosition();
  };

  // Draggable logic for on-video overlay
  SC.setupVideoOverlayDraggable = function (element) {
    let isDragging = false;
    let startX = 0, startY = 0;
    let startLeft = 0, startTop = 0;

    element.addEventListener('mousedown', (e) => {
      if (SC.state.moveLocked) return;
      isDragging = true;
      startX = e.clientX;
      startY = e.clientY;
      const rect = element.getBoundingClientRect();
      startLeft = rect.left;
      startTop = rect.top;
      element.classList.add('sc-dragging');
      e.preventDefault();
      e.stopPropagation();

      const onMouseMove = (ev) => {
        if (!isDragging) return;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        const video = SC.getActiveVideo();
        if (!video) return;

        const vRect = video.getBoundingClientRect();
        const oW = element.offsetWidth || 200;
        const oH = element.offsetHeight || 40;

        let newLeft = startLeft + dx;
        let newTop = startTop + dy;

        // Clamp to video bounds
        newLeft = Math.max(vRect.left, Math.min(vRect.right - oW, newLeft));
        newTop = Math.max(vRect.top, Math.min(vRect.bottom - oH, newTop));

        SC.setVideoElementPosition(element, newLeft, newTop);

        const availW = Math.max(1, vRect.width - oW);
        const availH = Math.max(1, vRect.height - oH);
        SC.state.overlayPosX = Math.round(Math.max(0, Math.min(100, ((newLeft - vRect.left) / availW) * 100)));
        SC.state.overlayPosY = Math.round(Math.max(0, Math.min(100, ((newTop - vRect.top) / availH) * 100)));
        if (SC.syncPositionSliders) SC.syncPositionSliders();
      };

      const onMouseUp = () => {
        isDragging = false;
        element.classList.remove('sc-dragging');
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    });
  };
})();
