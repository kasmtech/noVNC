/*
 * KasmVNC: HTML5 VNC client
 * Copyright (C) 2026 Kasm Technologies
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * See README.md for usage and integration instructions.
 */

import { encodings } from "../encodings.js";

export const MAX_NATIVE_ALIGNMENT_PAD = 2;

/**
 * Normalize window.devicePixelRatio to a positive finite number (defaulting to 1).
 * @param {number} pixelRatio
 * @returns {number}
 */
export function normalizePixelRatio(pixelRatio) {
    return (Number.isFinite(pixelRatio) && pixelRatio > 0) ? pixelRatio : 1;
}

/**
 * Normalize a boolean setting (accepting booleans, numbers, and case-insensitive
 * strings like "true"/"false"/"1"/"0"/"yes"/"no").
 * @param {*} value
 * @param {boolean} [fallback=false]
 * @returns {boolean}
 */
export function normalizeBooleanSetting(value, fallback = false) {
    if (typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value !== 0 : Boolean(fallback);
    }
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
            return true;
        }
        if (normalized === 'false' || normalized === '0' || normalized === 'no') {
            return false;
        }
        return Boolean(fallback);
    }
    return Boolean(fallback);
}

/**
 * Normalize an anti-aliasing mode (0 = auto, 1 = smooth, 2 = crisp) from
 * numeric or string inputs, falling back safely to 0 on invalid/null values.
 * @param {*} value
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function normalizeAntiAliasing(value, fallback = 0) {
    const safeFallback = (fallback === 1 || fallback === 2) ? fallback : 0;
    if (typeof value === 'number') {
        return (value === 0 || value === 1 || value === 2) ? value : safeFallback;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed === '0' || trimmed === '1' || trimmed === '2') {
            return Number(trimmed);
        }
    }
    return safeFallback;
}

/**
 * Build a tolerance-bounded resolution media query around the given DPR so
 * fractional DPRs (e.g. ChromeOS 2560/2327) reliably match despite CSS dppx/dpi
 * float rounding.
 * @param {number} devicePixelRatio
 * @returns {string}
 */
export function buildDprMediaQuery(devicePixelRatio) {
    const dpr = normalizePixelRatio(devicePixelRatio);
    const minDpr = Math.max(0.01, Number((dpr - 0.001).toFixed(6)));
    const maxDpr = Number((dpr + 0.001).toFixed(6));
    return `(min-resolution: ${minDpr}dppx) and (max-resolution: ${maxDpr}dppx)`;
}

/**
 * Floor a dimension to an even integer, returning 0 for values under 2px.
 * @param {number} value
 * @returns {number}
 */
export function floorEvenDimension(value) {
    if (!Number.isFinite(value) || value < 2) {
        return 0;
    }
    return Math.floor(value / 2) * 2;
}

/**
 * Round a positive dimension down to the nearest even integer (minimum 2).
 * @param {number} value
 * @returns {number}
 */
export function toEvenDimension(value) {
    if (!Number.isFinite(value) || value <= 0) {
        return 0;
    }
    return Math.max(2, Math.floor(value / 2) * 2);
}

/**
 * Parse an explicit dimension override (number or non-empty numeric string).
 * @param {*} value
 * @returns {number|null}
 */
export function parsePositiveDimension(value) {
    if (typeof value !== "number" && typeof value !== "string") {
        return null;
    }
    if (typeof value === "string" && value.trim() === "") {
        return null;
    }
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue) || numericValue <= 0) {
        return null;
    }
    return numericValue;
}

/**
 * Extract integer physical pixel dimensions from a ResizeObserverEntry,
 * preferring devicePixelContentBoxSize when supported by the browser.
 * @param {ResizeObserverEntry} entry
 * @param {number} devicePixelRatio
 * @returns {{ width: number, height: number }}
 */
export function extractDevicePixelSize(entry, devicePixelRatio) {
    if (entry && entry.devicePixelContentBoxSize && entry.devicePixelContentBoxSize.length > 0) {
        const box = entry.devicePixelContentBoxSize[0];
        const w = box ? box.inlineSize : 0;
        const h = box ? box.blockSize : 0;
        return {
            width: (Number.isFinite(w) && w > 0) ? Math.round(w) : 0,
            height: (Number.isFinite(h) && h > 0) ? Math.round(h) : 0
        };
    }

    if (entry && entry.contentRect) {
        const dpr = normalizePixelRatio(devicePixelRatio);
        const w = entry.contentRect.width;
        const h = entry.contentRect.height;
        return {
            width: (Number.isFinite(w) && w > 0) ? Math.round(w * dpr) : 0,
            height: (Number.isFinite(h) && h > 0) ? Math.round(h * dpr) : 0
        };
    }

    return { width: 0, height: 0 };
}

/**
 * Resolve current physical pixel dimensions, ignoring cached ResizeObserver values
 * if window.devicePixelRatio has changed since the last observation.
 * @param {number} observedWidth
 * @param {number} observedHeight
 * @param {number|null} observedDpr
 * @param {number} currentDpr
 * @param {number} cssWidth
 * @param {number} cssHeight
 * @returns {{ width: number, height: number }}
 */
export function resolveObservedDevicePixelSize(
    observedWidth,
    observedHeight,
    observedDpr,
    currentDpr,
    cssWidth,
    cssHeight
) {
    const dpr = normalizePixelRatio(currentDpr);
    const safeCssW = (Number.isFinite(cssWidth) && cssWidth > 0) ? cssWidth : 0;
    const safeCssH = (Number.isFinite(cssHeight) && cssHeight > 0) ? cssHeight : 0;
    const dprMatches = observedDpr === null ||
        (Number.isFinite(observedDpr) && observedDpr > 0 && Math.abs(observedDpr - dpr) < 1e-6);
    const hasObservedW = dprMatches && Number.isFinite(observedWidth) && observedWidth > 0;
    const hasObservedH = dprMatches && Number.isFinite(observedHeight) && observedHeight > 0;
    return {
        width: hasObservedW ? Math.round(observedWidth) : Math.round(safeCssW * dpr),
        height: hasObservedH ? Math.round(observedHeight) : Math.round(safeCssH * dpr)
    };
}

/**
 * Return true when CSS scale factor * devicePixelRatio is 1:1 physical pixels.
 * @param {number} factor
 * @param {number} devicePixelRatio
 * @returns {boolean}
 */
export function isOneToOneScale(factor, devicePixelRatio) {
    const dpr = normalizePixelRatio(devicePixelRatio);
    return Number.isFinite(factor) && Math.abs(factor * dpr - 1) < 1e-4;
}

/**
 * Return true when framebuffer pixels map cleanly without fractional physical-pixel
 * resampling: either 1:1 physical pixels (factor * dpr ≈ 1) or unscaled CSS factor 1
 * on an integer DPR (e.g. 2x or 3x physical-pixel blocks).
 * @param {number} factor
 * @param {number} devicePixelRatio
 * @returns {boolean}
 */
export function isCrispScale(factor, devicePixelRatio) {
    const dpr = normalizePixelRatio(devicePixelRatio);
    return isOneToOneScale(factor, dpr) || (factor === 1 && Number.isInteger(dpr));
}

/**
 * Resolve CSS image-rendering mode for Canvas2D/WebGL canvases.
 * Returns null if no change is warranted (e.g. zero viewport width in auto mode).
 * @param {number} antiAliasing - 0 = auto, 1 = smooth, 2 = crisp
 * @param {number} factor
 * @param {number} devicePixelRatio
 * @param {number} viewPortWidth
 * @param {boolean} isFirefox
 * @returns {string|null}
 */
export function resolveImageRendering(antiAliasing, factor, devicePixelRatio, viewPortWidth, isFirefox) {
    const mode = normalizeAntiAliasing(antiAliasing, 0);
    const isCrisp = isCrispScale(factor, devicePixelRatio);
    const crispValue = isFirefox ? 'crisp-edges' : 'pixelated';

    if (mode === 2 || (mode === 0 && isCrisp && viewPortWidth > 0)) {
        return crispValue;
    }
    if (mode === 1 || (mode === 0 && !isCrisp)) {
        return 'auto';
    }
    return null;
}

/**
 * Resolve WebGL texture min/mag filter ('NEAREST' or 'LINEAR') for a VideoFrame blit.
 * @param {number} antiAliasing
 * @param {boolean} isCrisp
 * @param {number|undefined|null} frameDisplayWidth
 * @param {number|undefined|null} frameDisplayHeight
 * @param {number} targetWidth
 * @param {number} targetHeight
 * @returns {'NEAREST'|'LINEAR'}
 */
export function resolveWebGLTextureFilter(
    antiAliasing,
    isCrisp,
    frameDisplayWidth,
    frameDisplayHeight,
    targetWidth,
    targetHeight
) {
    const mode = normalizeAntiAliasing(antiAliasing, 0);
    if (mode === 2) {
        return 'NEAREST';
    }
    if (mode === 1) {
        return 'LINEAR';
    }
    const matchesTarget = frameDisplayWidth == null ||
        (frameDisplayWidth === targetWidth && frameDisplayHeight === targetHeight);
    return (isCrisp && matchesTarget) ? 'NEAREST' : 'LINEAR';
}

/**
 * Compute server framebuffer dimensions, client display dimensions, scale, and
 * native 1:1 eligibility for the primary screen.
 * @param {object} params
 * @returns {object}
 */
export function computeScreenLayout({
    parentWidth,
    parentHeight,
    devicePixelWidth = 0,
    devicePixelHeight = 0,
    devicePixelObserverDpr = null,
    devicePixelRatio,
    resolutionQuality,
    maxWidth,
    maxHeight,
    hiDpi,
    disableLimit,
    disableScaling,
    clipViewport = false,
    streamMode,
    ignoreServerReported = false,
    serverReportedWidth = 0,
    serverReportedHeight = 0,
    currentServerWidth = 0,
    currentServerHeight = 0,
    screenCount = 1,
    antiAliasing
}) {
    const pixelRatio = normalizePixelRatio(devicePixelRatio);
    const isHiDpi = normalizeBooleanSetting(hiDpi, false);
    const isDisableLimit = normalizeBooleanSetting(disableLimit, false);
    const isDisableScaling = normalizeBooleanSetting(disableScaling, false);
    const isClipViewport = normalizeBooleanSetting(clipViewport, false);
    const isIgnoreServerReported = normalizeBooleanSetting(ignoreServerReported, false);
    const aaMode = normalizeAntiAliasing(antiAliasing, 0);
    const repServerW = (Number.isFinite(serverReportedWidth) && serverReportedWidth > 0) ? Math.floor(serverReportedWidth) : 0;
    const repServerH = (Number.isFinite(serverReportedHeight) && serverReportedHeight > 0) ? Math.floor(serverReportedHeight) : 0;
    const curServerW = (Number.isFinite(currentServerWidth) && currentServerWidth > 0) ? Math.floor(currentServerWidth) : 0;
    const curServerH = (Number.isFinite(currentServerHeight) && currentServerHeight > 0) ? Math.floor(currentServerHeight) : 0;
    const cssWidth = (Number.isFinite(parentWidth) && parentWidth > 0) ? parentWidth : 0;
    const cssHeight = (Number.isFinite(parentHeight) && parentHeight > 0) ? parentHeight : 0;
    const containerWidth = floorEvenDimension(cssWidth);
    const containerHeight = floorEvenDimension(cssHeight);
    const physicalSize = resolveObservedDevicePixelSize(
        devicePixelWidth,
        devicePixelHeight,
        devicePixelObserverDpr,
        pixelRatio,
        cssWidth,
        cssHeight
    );
    const physicalWidth = physicalSize.width;
    const physicalHeight = physicalSize.height;

    const parsedMaxWidth = parsePositiveDimension(maxWidth);
    const parsedMaxHeight = parsePositiveDimension(maxHeight);
    const hasForcedResolution = parsedMaxWidth !== null || parsedMaxHeight !== null;

    const baseWidth = parsedMaxWidth !== null ? parsedMaxWidth : containerWidth;
    const baseHeight = parsedMaxHeight !== null ? parsedMaxHeight : containerHeight;
    let naturalWidth = baseWidth;
    let naturalHeight = baseHeight;
    let naturalQualityCap = false;
    let naturalSmallDeviceAutoScale = null;

    if (
        naturalWidth > 1280 &&
        !isDisableLimit &&
        resolutionQuality == 1 &&
        streamMode == encodings.pseudoEncodingStreamingModeJpegWebp
    ) {
        naturalHeight = toEvenDimension(1280 * (naturalHeight / naturalWidth));
        naturalWidth = 1280;
        naturalQualityCap = true;
    } else if (
        resolutionQuality == 0 &&
        !isDisableLimit &&
        streamMode == encodings.pseudoEncodingStreamingModeJpegWebp
    ) {
        naturalWidth = 1280;
        naturalHeight = 720;
        naturalQualityCap = true;
    } else if (isHiDpi) {
        if (!hasForcedResolution && physicalWidth > 0 && physicalHeight > 0) {
            naturalWidth = toEvenDimension(physicalWidth);
            naturalHeight = toEvenDimension(physicalHeight);
        } else {
            naturalWidth = toEvenDimension(naturalWidth * pixelRatio);
            naturalHeight = toEvenDimension(naturalHeight * pixelRatio);
        }
    } else if (aaMode === 0 && pixelRatio > 1 && naturalWidth < 1000 && naturalWidth > 0) {
        const reportedWidth = naturalWidth;
        const reportedHeight = naturalHeight;
        const targetDevicePixelRatio = pixelRatio > 2 ? 2 : 1.5;
        const scaleRatio = pixelRatio / targetDevicePixelRatio;
        naturalWidth = toEvenDimension(naturalWidth * scaleRatio);
        naturalHeight = toEvenDimension(naturalHeight * scaleRatio);
        naturalSmallDeviceAutoScale = {
            reportedWidth,
            reportedHeight,
            scaleRatio
        };
    } else if (!hasForcedResolution && !isDisableScaling && Math.abs(pixelRatio - 1) < 1e-4 && physicalWidth > 0 && physicalHeight > 0) {
        naturalWidth = toEvenDimension(physicalWidth);
        naturalHeight = toEvenDimension(physicalHeight);
    } else {
        naturalWidth = toEvenDimension(naturalWidth);
        naturalHeight = toEvenDimension(naturalHeight);
    }

    let width = naturalWidth;
    let height = naturalHeight;
    let usedServerReported = false;
    let usedQualityCap = naturalQualityCap;
    let smallDeviceAutoScale = naturalSmallDeviceAutoScale;

    if (
        !isIgnoreServerReported &&
        (repServerW > 0 && repServerH > 0) &&
        !hasForcedResolution &&
        (
            isDisableScaling ||
            (
                (repServerW !== curServerW || repServerH !== curServerH) &&
                (repServerW !== naturalWidth || repServerH !== naturalHeight)
            )
        )
    ) {
        height = repServerH;
        width = repServerW;
        usedServerReported = true;
        usedQualityCap = false;
        smallDeviceAutoScale = null;
    }

    const nativeEligible = Boolean(
        !isDisableScaling &&
        !isClipViewport &&
        !hasForcedResolution &&
        !usedQualityCap &&
        !usedServerReported &&
        (isHiDpi || Math.abs(pixelRatio - 1) < 1e-4)
    );

    let scale;
    if (nativeEligible && width > 0 && height > 0 && physicalWidth >= width && physicalHeight >= height) {
        scale = 1 / pixelRatio;
    } else {
        const useExactCssFit = ((isHiDpi && Math.abs(pixelRatio - 1) >= 1e-4) || usedServerReported) &&
            cssWidth > 0 && cssHeight > 0;
        const fitWidth = useExactCssFit ? cssWidth : containerWidth;
        const fitHeight = useExactCssFit ? cssHeight : containerHeight;
        const clientServerRatioH = height > 0 ? fitHeight / height : 0;
        const clientServerRatioW = width > 0 ? fitWidth / width : 0;
        scale = Math.min(clientServerRatioH, clientServerRatioW);
    }

    return {
        containerWidth,
        containerHeight,
        pixelRatio,
        width: width > 0 ? containerWidth : 0,
        height: height > 0 ? containerHeight : 0,
        serverWidth: width,
        serverHeight: height,
        scale,
        nativeEligible,
        smallDeviceAutoScale
    };
}

/**
 * Resolve the server-confirmed width/height for the primary viewport.
 * In single-screen mode that is `_fbWidth x _fbHeight`; in multi-monitor mode
 * `_fbWidth x _fbHeight` holds the combined virtual desktop, so we match
 * primary's rect in `_serverScreenRects` instead.
 * @param {object} params
 * @returns {{ width: number, height: number }}
 */
export function resolveConfirmedPrimaryScreenSize({
    screens,
    fbWidth = 0,
    fbHeight = 0,
    serverScreenRects = null,
    primaryServerScreenId = null
}) {
    const vp = Array.isArray(screens) ? screens[0] : null;
    if (!vp) {
        return { width: 0, height: 0 };
    }
    if (screens.length <= 1 && (!Array.isArray(serverScreenRects) || serverScreenRects.length <= 1)) {
        return { width: fbWidth, height: fbHeight };
    }
    if (vp.serverScreenRect && vp.serverScreenRect.width > 0 && vp.serverScreenRect.height > 0) {
        return { width: vp.serverScreenRect.width, height: vp.serverScreenRect.height };
    }
    if (Array.isArray(serverScreenRects) && serverScreenRects.length > 0) {
        let layoutAligned = serverScreenRects.length === screens.length;
        if (layoutAligned) {
            const usedOrigins = new Set();
            for (let z = 0; z < screens.length; z++) {
                const s = screens[z];
                const idx = serverScreenRects.findIndex(
                    (r, i) => !usedOrigins.has(i) && r && s && r.x === s.x && r.y === s.y
                );
                if (idx < 0) {
                    layoutAligned = false;
                    break;
                }
                usedOrigins.add(idx);
            }
        }
        const hasOwnPrimaryId = typeof vp.serverScreenId === 'number';
        const primaryId = hasOwnPrimaryId ? vp.serverScreenId : primaryServerScreenId;
        let primaryRect = null;
        if (!layoutAligned && hasOwnPrimaryId && typeof primaryId === 'number') {
            const targetId = primaryId >>> 0;
            const idMatches = serverScreenRects.filter(
                r => r && typeof r.id === 'number' && (r.id >>> 0) === targetId
            );
            if (idMatches.length === 1) {
                primaryRect = idMatches[0];
            }
        }
        if (!primaryRect) {
            primaryRect = serverScreenRects.find(
                r => r && r.x === vp.x && r.y === vp.y
            ) || null;
        }
        if (!primaryRect && typeof primaryId === 'number') {
            const targetId = primaryId >>> 0;
            const idMatches = serverScreenRects.filter(
                r => r && typeof r.id === 'number' && (r.id >>> 0) === targetId
            );
            if (idMatches.length === 1) {
                primaryRect = idMatches[0];
            }
        }
        if (!primaryRect && serverScreenRects.length === 1 && serverScreenRects[0]) {
            primaryRect = serverScreenRects[0];
        }
        if (primaryRect && primaryRect.width > 0 && primaryRect.height > 0) {
            return { width: primaryRect.width, height: primaryRect.height };
        }
    }
    if (vp.serverReportedWidth > 0 && vp.serverReportedHeight > 0) {
        return { width: vp.serverReportedWidth, height: vp.serverReportedHeight };
    }
    return { width: 0, height: 0 };
}

/**
 * Determine whether native 1:1 backing-store pinning should be active for the
 * current render pass.
 * @param {object} params
 * @returns {boolean}
 */
export function isNativeSurfaceActive({
    nativeEligible,
    hasContainer,
    hasTarget,
    screenCount,
    clipViewport,
    scale = 1,
    devicePixelRatio = 1,
    serverWidth,
    serverHeight,
    fbWidth,
    fbHeight,
    devicePixelWidth,
    devicePixelHeight
}) {
    if (!nativeEligible || !hasContainer || !hasTarget || !(screenCount > 0) || clipViewport) {
        return false;
    }
    if (!isOneToOneScale(scale, devicePixelRatio)) {
        return false;
    }
    if (serverWidth <= 0 || serverHeight <= 0 || devicePixelWidth <= 0 || devicePixelHeight <= 0) {
        return false;
    }
    // Keep standard scaling during resize debounce until the server confirms the new framebuffer size.
    if (!(fbWidth > 0) || !(fbHeight > 0) || fbWidth !== serverWidth || fbHeight !== serverHeight) {
        return false;
    }
    const padX = devicePixelWidth - serverWidth;
    const padY = devicePixelHeight - serverHeight;
    return padX >= 0 && padX <= MAX_NATIVE_ALIGNMENT_PAD &&
        padY >= 0 && padY <= MAX_NATIVE_ALIGNMENT_PAD;
}

/**
 * Clamp a pointer coordinate to the valid server screen range [origin, origin + extent - 1]
 * when native backing-store padding is active.
 * @param {number} coord
 * @param {number} origin
 * @param {number} extent
 * @returns {number}
 */
export function clampNativeCoordinate(coord, origin, extent) {
    if (extent <= 0) {
        return coord;
    }
    return Math.max(origin, Math.min(origin + extent - 1, coord));
}

/**
 * Clamp a CSS-pixel canvas offset so that dividing by scale lands inside
 * [0, serverExtent - 1] when a display has native mod-2 alignment padding,
 * while leaving far out-of-canvas cross-monitor drags untouched.
 * @param {number} offset
 * @param {number} scale
 * @param {number} serverExtent
 * @returns {number}
 */
export function clampNativeClientOffset(offset, scale, serverExtent) {
    if (!Number.isFinite(offset) || !Number.isFinite(scale) || scale <= 0 || serverExtent <= 0) {
        return offset;
    }
    const scaledPos = offset / scale;
    if (scaledPos < 0) {
        return scaledPos >= -(MAX_NATIVE_ALIGNMENT_PAD + 1) ? 0 : offset;
    }
    if (scaledPos >= serverExtent - 1e-9 &&
        scaledPos <= serverExtent + MAX_NATIVE_ALIGNMENT_PAD + 1) {
        return (serverExtent - 0.5) * scale;
    }
    return offset;
}
