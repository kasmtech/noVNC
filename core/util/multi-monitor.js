/*
 * KasmVNC: HTML5 VNC client
 * Copyright (C) 2024 Kasm Technologies
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * Pure helpers for multi-monitor connection IDs, Wayland local-to-global
 * window bounds normalization, 2D monitor arrangement compaction,
 * video-encoder screen ID validation, and SetDesktopSize layout validation.
 */

// KasmVNC Xvnc's ScreenEncoderManager<8> only accepts screen IDs in 0..7;
// larger RandR IDs trigger "Wrong layout id" and collapse streams onto slot 0.
export const MAX_VIDEO_SCREEN_ID = 7;

export function isValidVideoScreenId(id) {
    return typeof id === 'number' && Number.isInteger(id) &&
        id >= 0 && id <= MAX_VIDEO_SCREEN_ID;
}

export function normalizeServerScreenId(id) {
    return isValidVideoScreenId(id) ? (id >>> 0) : null;
}

export function sanitizeServerScreenIds(ids) {
    if (!Array.isArray(ids)) {
        return [];
    }
    const out = [];
    for (let i = 0; i < ids.length; i++) {
        const id = normalizeServerScreenId(ids[i]);
        if (id !== null && !out.includes(id)) {
            out.push(id);
        }
    }
    return out;
}

export function deriveConnectionID(href) {
    try {
        const str = typeof href === 'string' ? href : '';
        const base = str.split('#')[0].split('?')[0];
        const match = base.match(/^(.+)(\/)/);
        return match ? match[0] : base;
    } catch (e) {
        return '';
    }
}

export function normalizeWaylandRect(left, top, width, height, fallbackScreen = null) {
    if (!Number.isFinite(left) || !Number.isFinite(top) ||
        !Number.isFinite(width) || !Number.isFinite(height) ||
        width <= 0 || height <= 0) {
        return null;
    }
    let outLeft = left;
    let outTop = top;
    if (fallbackScreen) {
        const fLeft = fallbackScreen.left ?? fallbackScreen.availLeft ?? 0;
        const fTop = fallbackScreen.top ?? fallbackScreen.availTop ?? 0;
        const fWidth = fallbackScreen.width || fallbackScreen.availWidth || 0;
        const fHeight = fallbackScreen.height || fallbackScreen.availHeight || 0;
        if ((fLeft !== 0 || fTop !== 0) &&
            fWidth > 0 && fHeight > 0 &&
            outLeft >= 0 && outTop >= 0 &&
            outLeft < fWidth && outTop < fHeight) {
            const cx = outLeft + width / 2;
            const cy = outTop + height / 2;
            const inGlobalScreen =
                cx >= fLeft && cx < fLeft + fWidth &&
                cy >= fTop && cy < fTop + fHeight;
            const shiftLeft = fallbackScreen.availLeft ?? fLeft;
            const shiftTop = fallbackScreen.availTop ?? fTop;
            const shiftedCx = shiftLeft + cx;
            const shiftedCy = shiftTop + cy;
            const shiftedInScreen =
                shiftedCx >= fLeft && shiftedCx < fLeft + fWidth &&
                shiftedCy >= fTop && shiftedCy < fTop + fHeight;
            if (!inGlobalScreen && shiftedInScreen) {
                outLeft = shiftLeft + outLeft;
                outTop = shiftTop + outTop;
            }
        }
    }
    return { left: outLeft, top: outTop, width, height };
}

function rectsOverlap(a, b, eps = 1e-4) {
    return a.x < (b.x + b.w - eps) &&
        (a.x + a.w) > (b.x + eps) &&
        a.y < (b.y + b.h - eps) &&
        (a.y + a.h) > (b.y + eps);
}

function rectsTouch(a, b, tol = 0.05) {
    const hGap = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
    const vGap = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
    const vOverlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    const hOverlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const minV = Math.min(1, a.h / 2, b.h / 2);
    const minH = Math.min(1, a.w / 2, b.w / 2);
    return (hGap <= tol && vOverlap >= minV) || (vGap <= tol && hOverlap >= minH);
}

export function compactMonitorRects(monitors) {
    if (!Array.isArray(monitors) || monitors.length <= 1) {
        return;
    }

    const placed = [monitors[0]];
    for (let i = 1; i < monitors.length; i++) {
        const m = monitors[i];
        let guard = 0;
        const maxIter = placed.length * 8 + 4;
        while (guard++ < maxIter) {
            const blocker = placed.find(p => rectsOverlap(m, p));
            if (!blocker) {
                break;
            }
            const mCx = m.x + m.w / 2;
            const mCy = m.y + m.h / 2;
            const bCx = blocker.x + blocker.w / 2;
            const bCy = blocker.y + blocker.h / 2;
            const pushes = [
                { axis: 'x', val: blocker.x + blocker.w, dist: Math.abs((blocker.x + blocker.w) - m.x), aligned: mCx >= bCx },
                { axis: 'x', val: blocker.x - m.w, dist: Math.abs(m.x - (blocker.x - m.w)), aligned: mCx < bCx },
                { axis: 'y', val: blocker.y + blocker.h, dist: Math.abs((blocker.y + blocker.h) - m.y), aligned: mCy >= bCy },
                { axis: 'y', val: blocker.y - m.h, dist: Math.abs(m.y - (blocker.y - m.h)), aligned: mCy < bCy },
            ];
            pushes.sort((a, b) => {
                if (a.dist !== b.dist) {
                    return a.dist - b.dist;
                }
                return (b.aligned ? 1 : 0) - (a.aligned ? 1 : 0);
            });
            const best = pushes[0];
            if (best.axis === 'x') {
                m.x = best.val;
            } else {
                m.y = best.val;
            }
        }
        if (placed.some(p => rectsOverlap(m, p))) {
            let maxRight = placed[0].x + placed[0].w;
            for (let k = 1; k < placed.length; k++) {
                maxRight = Math.max(maxRight, placed[k].x + placed[k].w);
            }
            m.x = maxRight;
        }

        if (!placed.some(p => rectsTouch(m, p))) {
            let bestSnap = null;
            let bestCost = Infinity;
            const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
            const tryCandidates = (candidates) => {
                for (const c of candidates) {
                    const testRect = { x: c.x, y: c.y, w: m.w, h: m.h };
                    if (placed.some(q => rectsOverlap(testRect, q))) {
                        continue;
                    }
                    if (!placed.some(q => rectsTouch(testRect, q))) {
                        continue;
                    }
                    const cost = Math.abs(c.x - m.x) + Math.abs(c.y - m.y);
                    if (cost < bestCost) {
                        bestCost = cost;
                        bestSnap = c;
                    }
                }
            };
            const primaryCandidates = [];
            const fallbackCandidates = [];
            for (const p of placed) {
                const snapX = m.x >= p.x + p.w ? (p.x + p.w) : (m.x + m.w <= p.x ? (p.x - m.w) : m.x);
                const snapY = m.y >= p.y + p.h ? (p.y + p.h) : (m.y + m.h <= p.y ? (p.y - m.h) : m.y);
                primaryCandidates.push(
                    { x: snapX, y: m.y },
                    { x: m.x, y: snapY },
                    { x: snapX, y: snapY },
                );
                const edgeMinV = Math.min(1, m.h / 2, p.h / 2);
                const edgeMinH = Math.min(1, m.w / 2, p.w / 2);
                const clampedY = clamp(m.y, p.y - m.h + edgeMinV, p.y + p.h - edgeMinV);
                const clampedX = clamp(m.x, p.x - m.w + edgeMinH, p.x + p.w - edgeMinH);
                fallbackCandidates.push(
                    { x: p.x + p.w, y: clampedY },
                    { x: p.x - m.w, y: clampedY },
                    { x: clampedX, y: p.y + p.h },
                    { x: clampedX, y: p.y - m.h },
                );
            }
            tryCandidates(primaryCandidates);
            if (!bestSnap) {
                tryCandidates(fallbackCandidates);
            }
            if (bestSnap) {
                m.x = bestSnap.x;
                m.y = bestSnap.y;
            }
        }
        placed.push(m);
    }
}

export function computeMonitorBounds(monitors, canvasWidth, canvasHeight) {
    if (!Array.isArray(monitors) || monitors.length === 0) {
        return { top: 0, left: 0, width: 0, height: 0, startLeft: 0, startTop: 0 };
    }
    let top = monitors[0].y;
    let left = monitors[0].x;
    let maxRight = monitors[0].x + monitors[0].w;
    let maxBottom = monitors[0].y + monitors[0].h;
    for (let i = 1; i < monitors.length; i++) {
        const m = monitors[i];
        if (m.x < left) {
            left = m.x;
        }
        if (m.y < top) {
            top = m.y;
        }
        if (m.x + m.w > maxRight) {
            maxRight = m.x + m.w;
        }
        if (m.y + m.h > maxBottom) {
            maxBottom = m.y + m.h;
        }
    }
    const width = maxRight - left;
    const height = maxBottom - top;
    const startLeft = ((canvasWidth - width) / 2) - left;
    const startTop = ((canvasHeight - height) / 2) - top;
    return { top, left, width, height, startLeft, startTop };
}

export function validateDesktopLayout(size, maxDimension = 8192) {
    if (!size || !Array.isArray(size.screens) ||
        size.screens.length === 0 || size.screens.length > 255) {
        return false;
    }
    if (!Number.isInteger(size.serverWidth) || !Number.isInteger(size.serverHeight) ||
        size.serverWidth <= 0 || size.serverWidth > maxDimension ||
        size.serverHeight <= 0 || size.serverHeight > maxDimension) {
        return false;
    }
    for (let i = 0; i < size.screens.length; i++) {
        const s = size.screens[i];
        if (!s ||
            !Number.isInteger(s.x) || !Number.isInteger(s.y) ||
            !Number.isInteger(s.serverWidth) || !Number.isInteger(s.serverHeight) ||
            s.x < 0 || s.x > 65535 || s.y < 0 || s.y > 65535 ||
            s.serverWidth <= 0 || s.serverWidth > maxDimension ||
            s.serverHeight <= 0 || s.serverHeight > maxDimension ||
            s.x + s.serverWidth > size.serverWidth ||
            s.y + s.serverHeight > size.serverHeight) {
            return false;
        }
        for (let j = i + 1; j < size.screens.length; j++) {
            const other = size.screens[j];
            if (!other ||
                !Number.isInteger(other.x) || !Number.isInteger(other.y) ||
                !Number.isInteger(other.serverWidth) || !Number.isInteger(other.serverHeight)) {
                return false;
            }
            if (s.x < other.x + other.serverWidth && s.x + s.serverWidth > other.x &&
                s.y < other.y + other.serverHeight && s.y + s.serverHeight > other.y) {
                return false;
            }
        }
    }
    return true;
}

/**
 * Coerce a boolean setting value (including "true"/"false"/"1"/"0"/"yes"/"no" strings)
 * without treating non-empty falsy strings like "false" as truthy.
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
 * Normalize an anti-aliasing mode (0 = auto, 1 = smooth, 2 = crisp).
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
 * Parse and validate an integer setting, returning fallback when missing, NaN, or out of range.
 * @param {*} value
 * @param {number|null} fallback
 * @param {number} [min=-Infinity]
 * @param {number} [max=Infinity]
 * @returns {number|null}
 */
export function normalizeIntSetting(value, fallback, min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY) {
    if (value === null || typeof value === 'undefined' || typeof value === 'boolean') {
        return fallback;
    }
    if (typeof value === 'string' && value.trim() === '') {
        return fallback;
    }
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        return fallback;
    }
    return parsed;
}

/**
 * Normalize resize mode setting ('off' | 'scale' | 'remote').
 * @param {*} value
 * @param {string} [fallback='remote']
 * @returns {string}
 */
export function normalizeResizeMode(value, fallback = 'remote') {
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'off' || normalized === 'scale' || normalized === 'remote') {
            return normalized;
        }
    }
    return (fallback === 'off' || fallback === 'scale' || fallback === 'remote') ? fallback : 'remote';
}

export function sanitizeSavedWindowBounds(raw) {
    if (!raw || typeof raw !== 'object' ||
        !Number.isFinite(raw.left) || !Number.isFinite(raw.top) ||
        !Number.isFinite(raw.width) || raw.width <= 0 ||
        !Number.isFinite(raw.height) || raw.height <= 0) {
        return null;
    }
    const width = Math.min(8192, Math.max(320, Math.round(raw.width)));
    const height = Math.min(8192, Math.max(240, Math.round(raw.height)));
    const innerWidth = (Number.isFinite(raw.innerWidth) && raw.innerWidth > 0)
        ? Math.min(width, Math.max(100, Math.round(raw.innerWidth)))
        : width;
    const innerHeight = (Number.isFinite(raw.innerHeight) && raw.innerHeight > 0)
        ? Math.min(height, Math.max(100, Math.round(raw.innerHeight)))
        : height;
    const pixelRatio = (Number.isFinite(raw.pixelRatio) && raw.pixelRatio > 0)
        ? Number(raw.pixelRatio)
        : 1;
    const screenWidth = (Number.isFinite(raw.screenWidth) && raw.screenWidth > 0)
        ? Math.round(raw.screenWidth)
        : 0;
    const screenHeight = (Number.isFinite(raw.screenHeight) && raw.screenHeight > 0)
        ? Math.round(raw.screenHeight)
        : 0;
    return {
        left: Math.round(raw.left),
        top: Math.round(raw.top),
        width,
        height,
        innerWidth,
        innerHeight,
        pixelRatio,
        isMaximized: Boolean(raw.isMaximized),
        screenLabel: typeof raw.screenLabel === 'string' ? raw.screenLabel.trim() : '',
        screenLeft: Number.isFinite(raw.screenLeft) ? Math.round(raw.screenLeft) : 0,
        screenTop: Number.isFinite(raw.screenTop) ? Math.round(raw.screenTop) : 0,
        screenWidth,
        screenHeight,
        relLeft: Number.isFinite(raw.relLeft) ? raw.relLeft : 0,
        relTop: Number.isFinite(raw.relTop) ? raw.relTop : 0,
        relWidth: (Number.isFinite(raw.relWidth) && raw.relWidth > 0) ? raw.relWidth : 1,
        relHeight: (Number.isFinite(raw.relHeight) && raw.relHeight > 0) ? raw.relHeight : 1,
    };
}

function getScreenWorkArea(scr) {
    if (!scr || typeof scr !== 'object') {
        return null;
    }
    const width = scr.availWidth || scr.width || 0;
    const height = scr.availHeight || scr.height || 0;
    if (width <= 0 || height <= 0) {
        return null;
    }
    return {
        left: scr.availLeft ?? scr.left ?? 0,
        top: scr.availTop ?? scr.top ?? 0,
        width,
        height,
        label: typeof scr.label === 'string' ? scr.label.trim() : '',
        rawScreen: scr,
    };
}

function rectContainsPoint(rect, cx, cy) {
    return cx >= rect.left && cx <= rect.left + rect.width &&
        cy >= rect.top && cy <= rect.top + rect.height;
}

function rectOverlapArea(a, b) {
    const xOverlap = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
    const yOverlap = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
    return xOverlap * yOverlap;
}

export function captureClientWindowState(win, screenDetails = null, fallbackScreen = null) {
    try {
        if (!win || win.closed) {
            return null;
        }
        const rawLeft = typeof win.screenLeft === 'number' ? win.screenLeft : win.screenX;
        const rawTop = typeof win.screenTop === 'number' ? win.screenTop : win.screenY;
        const outerW = win.outerWidth || win.innerWidth || 0;
        const outerH = win.outerHeight || win.innerHeight || 0;
        const innerW = win.innerWidth || outerW;
        const innerH = win.innerHeight || outerH;
        const dpr = (Number.isFinite(win.devicePixelRatio) && win.devicePixelRatio > 0)
            ? win.devicePixelRatio
            : 1;
        let winScreen = null;
        try {
            winScreen = win.screen || null;
        } catch (e) { /* ignore cross-origin window */ }
        const waylandFallback = fallbackScreen ||
            (screenDetails && screenDetails.currentScreen) ||
            winScreen;
        const norm = normalizeWaylandRect(rawLeft, rawTop, outerW, outerH, waylandFallback);
        if (!norm) {
            return null;
        }

        const rawCandidates = (screenDetails && Array.isArray(screenDetails.screens) && screenDetails.screens.length > 0)
            ? screenDetails.screens
            : (fallbackScreen ? [fallbackScreen] : (winScreen ? [winScreen] : []));
        const candidates = rawCandidates.map(getScreenWorkArea).filter(Boolean);

        let matched = null;
        if (candidates.length > 0) {
            const cx = norm.left + norm.width / 2;
            const cy = norm.top + norm.height / 2;
            matched = candidates.find(c => rectContainsPoint(c, cx, cy)) || null;
            if (!matched) {
                let bestArea = 0;
                for (const c of candidates) {
                    const area = rectOverlapArea(norm, c);
                    if (area > bestArea) {
                        bestArea = area;
                        matched = c;
                    }
                }
            }
            if (!matched && screenDetails && screenDetails.currentScreen) {
                matched = getScreenWorkArea(screenDetails.currentScreen);
            }
            if (!matched) {
                matched = candidates[0];
            }
        }

        const sLeft = matched ? matched.left : 0;
        const sTop = matched ? matched.top : 0;
        const sWidth = matched ? matched.width : 0;
        const sHeight = matched ? matched.height : 0;
        const screenLabel = matched ? matched.label : '';
        const isMaximized = Boolean(
            sWidth > 0 && sHeight > 0 &&
            Math.abs(norm.left - sLeft) <= 24 &&
            Math.abs(norm.top - sTop) <= 32 &&
            norm.width >= sWidth - 24 &&
            norm.height >= sHeight - 32
        );
        const relLeft = sWidth > 0 ? (norm.left - sLeft) / sWidth : 0;
        const relTop = sHeight > 0 ? (norm.top - sTop) / sHeight : 0;
        const relWidth = sWidth > 0 ? norm.width / sWidth : 1;
        const relHeight = sHeight > 0 ? norm.height / sHeight : 1;

        return sanitizeSavedWindowBounds({
            left: norm.left,
            top: norm.top,
            width: norm.width,
            height: norm.height,
            innerWidth: innerW,
            innerHeight: innerH,
            pixelRatio: dpr,
            isMaximized,
            screenLabel,
            screenLeft: sLeft,
            screenTop: sTop,
            screenWidth: sWidth,
            screenHeight: sHeight,
            relLeft,
            relTop,
            relWidth,
            relHeight,
        });
    } catch (e) {
        return null;
    }
}

export function matchPhysicalScreen(savedBounds, screenDetails = null, fallbackScreen = null, occupiedRects = []) {
    const clean = sanitizeSavedWindowBounds(savedBounds);
    if (!clean) {
        return null;
    }
    const rawScreens = (screenDetails && Array.isArray(screenDetails.screens) && screenDetails.screens.length > 0)
        ? screenDetails.screens
        : (fallbackScreen ? [fallbackScreen] : []);
    const occ = Array.isArray(occupiedRects) ? occupiedRects : [];
    const screens = rawScreens
        .map(getScreenWorkArea)
        .filter(Boolean)
        .map(scr => ({
            ...scr,
            isOccupied: occ.some(r => r && Number.isFinite(r.left) && Number.isFinite(r.top) &&
                r.width > 0 && r.height > 0 &&
                rectContainsPoint(scr, r.left + r.width / 2, r.top + r.height / 2)),
        }));
    if (screens.length === 0) {
        return null;
    }

    const manhattan = scr => Math.abs(scr.left - clean.screenLeft) + Math.abs(scr.top - clean.screenTop);
    const pickBest = (list) => {
        if (list.length === 0) {
            return null;
        }
        const sorted = list.slice().sort((a, b) => {
            if (a.isOccupied !== b.isOccupied) {
                return a.isOccupied ? 1 : -1;
            }
            return manhattan(a) - manhattan(b);
        });
        return sorted[0];
    };

    if (clean.screenLabel) {
        const labelMatches = screens.filter(s => s.label === clean.screenLabel);
        const bestLabel = pickBest(labelMatches);
        if (bestLabel) {
            return bestLabel;
        }
    }

    if (clean.screenWidth > 0 && clean.screenHeight > 0) {
        const geomMatches = screens.filter(s =>
            Math.abs(s.left - clean.screenLeft) <= 24 &&
            Math.abs(s.top - clean.screenTop) <= 24 &&
            Math.abs(s.width - clean.screenWidth) <= 24 &&
            Math.abs(s.height - clean.screenHeight) <= 24
        );
        const bestGeom = pickBest(geomMatches);
        if (bestGeom) {
            return bestGeom;
        }
    }

    const cx = clean.left + clean.width / 2;
    const cy = clean.top + clean.height / 2;
    const centerMatches = screens.filter(s => rectContainsPoint(s, cx, cy));
    const bestCenter = pickBest(centerMatches);
    if (bestCenter) {
        return bestCenter;
    }

    let bestOverlap = null;
    let bestArea = 0;
    for (const s of screens) {
        const area = rectOverlapArea(clean, s);
        if (area > bestArea || (area > 0 && area === bestArea && !s.isOccupied && bestOverlap && bestOverlap.isOccupied)) {
            bestArea = area;
            bestOverlap = s;
        }
    }
    return bestOverlap;
}

export function resolveRestoredWindowBounds(savedBounds, screenDetails = null, fallbackScreen = null, occupiedRects = [], options = {}) {
    const clean = sanitizeSavedWindowBounds(savedBounds);
    if (!clean) {
        return null;
    }
    const { isSecondary = false, isExtended = undefined } = options;
    const chromeW = Math.max(0, clean.width - clean.innerWidth);
    const chromeH = Math.max(0, clean.height - clean.innerHeight);
    const hasDetailedScreens = Boolean(
        screenDetails && Array.isArray(screenDetails.screens) && screenDetails.screens.length > 0
    );
    const occ = Array.isArray(occupiedRects) ? occupiedRects : [];
    const matched = matchPhysicalScreen(
        clean,
        screenDetails,
        hasDetailedScreens ? null : fallbackScreen,
        isSecondary ? occ : []
    );

    if (hasDetailedScreens && !matched) {
        return null;
    }
    if (!hasDetailedScreens && !isSecondary && isExtended === false && fallbackScreen) {
        const fbArea = getScreenWorkArea(fallbackScreen);
        if (fbArea) {
            const cx = clean.left + clean.width / 2;
            const cy = clean.top + clean.height / 2;
            if (!rectContainsPoint(fbArea, cx, cy)) {
                return null;
            }
        }
    }

    let left = clean.left;
    let top = clean.top;
    let width = clean.width;
    let height = clean.height;
    let innerWidth = clean.innerWidth;
    let innerHeight = clean.innerHeight;

    if (matched && clean.isMaximized) {
        left = matched.left;
        top = matched.top;
        width = Math.max(320, matched.width);
        height = Math.max(240, matched.height);
        innerWidth = Math.max(100, width - chromeW);
        innerHeight = Math.max(100, height - chromeH);
    } else if (matched && hasDetailedScreens && clean.screenWidth > 0 && clean.screenHeight > 0 &&
        (Math.abs(matched.left - clean.screenLeft) > 8 ||
         Math.abs(matched.top - clean.screenTop) > 8 ||
         Math.abs(matched.width - clean.screenWidth) > 16 ||
         Math.abs(matched.height - clean.screenHeight) > 16)) {
        width = Math.min(matched.width, Math.max(320, Math.round(clean.relWidth * matched.width)));
        height = Math.min(matched.height, Math.max(240, Math.round(clean.relHeight * matched.height)));
        left = Math.min(
            matched.left + matched.width - width,
            Math.max(matched.left, matched.left + Math.round(clean.relLeft * matched.width))
        );
        top = Math.min(
            matched.top + matched.height - height,
            Math.max(matched.top, matched.top + Math.round(clean.relTop * matched.height))
        );
        innerWidth = Math.max(100, width - chromeW);
        innerHeight = Math.max(100, height - chromeH);
    }

    if (isSecondary) {
        const cx = left + width / 2;
        const cy = top + height / 2;
        for (const r of occ) {
            if (r && Number.isFinite(r.left) && Number.isFinite(r.top) &&
                r.width > 0 && r.height > 0 && rectContainsPoint(r, cx, cy)) {
                return null;
            }
        }
        if (hasDetailedScreens) {
            const onAnyScreen = screenDetails.screens.some((scr) => {
                const area = getScreenWorkArea(scr);
                return area ? rectContainsPoint(area, cx, cy) : false;
            });
            if (!onAnyScreen) {
                return null;
            }
        }
    }

    return sanitizeSavedWindowBounds({
        ...clean,
        left,
        top,
        width,
        height,
        innerWidth,
        innerHeight,
    });
}

function projectCrossAxis(sMStart, sMLen, sPStart, sPLen, cPStart, cPLen, cMLen) {
    let raw;
    if (Math.abs(sMStart - sPStart) <= 2) {
        raw = cPStart;
    } else if (Math.abs((sMStart + sMLen) - (sPStart + sPLen)) <= 2) {
        raw = cPStart + cPLen - cMLen;
    } else if (Math.abs((sMStart + sMLen / 2) - (sPStart + sPLen / 2)) <= 2) {
        raw = cPStart + Math.round((cPLen - cMLen) / 2);
    } else {
        raw = cPStart + Math.round(((sMStart - sPStart) / Math.max(1, sPLen)) * cPLen);
    }
    const minOverlap = Math.min(1, cPLen, cMLen);
    const minVal = cPStart - cMLen + minOverlap;
    const maxVal = cPStart + cPLen - minOverlap;
    return Math.round(Math.max(minVal, Math.min(maxVal, raw)));
}

export function reconstructSavedDesktopLayout(savedLayoutMap, items) {
    if (!savedLayoutMap || !Array.isArray(items) || items.length === 0) {
        return { matchedCount: 0, allMatched: false };
    }
    const getSaved = (key) => {
        if (savedLayoutMap instanceof Map) {
            return savedLayoutMap.get(key) || null;
        }
        if (Object.prototype.hasOwnProperty.call(savedLayoutMap, key)) {
            return savedLayoutMap[key] || null;
        }
        return null;
    };

    const matched = [];
    const unmatched = [];
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item || !item.screen) {
            continue;
        }
        const saved = item.windowKey ? getSaved(item.windowKey) : null;
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
            matched.push({ screen: item.screen, saved });
        } else {
            unmatched.push(item.screen);
        }
    }

    if (matched.length === 0) {
        return { matchedCount: 0, allMatched: false };
    }

    const hasAllDimensions = matched.every(m =>
        Number.isFinite(m.saved.serverWidth) && m.saved.serverWidth > 0 &&
        Number.isFinite(m.saved.serverHeight) && m.saved.serverHeight > 0
    );
    const allSameDimensions = hasAllDimensions && matched.every(m =>
        m.screen.serverWidth === m.saved.serverWidth &&
        m.screen.serverHeight === m.saved.serverHeight
    );

    if (!hasAllDimensions || allSameDimensions) {
        let minX = Number.MAX_SAFE_INTEGER;
        let minY = Number.MAX_SAFE_INTEGER;
        for (const { saved } of matched) {
            minX = Math.min(minX, saved.x);
            minY = Math.min(minY, saved.y);
        }
        const rects = [];
        for (const { screen, saved } of matched) {
            screen.x = Math.round(saved.x - minX);
            screen.y = Math.round(saved.y - minY);
            rects.push({
                screen,
                x: screen.x,
                y: screen.y,
                w: screen.serverWidth,
                h: screen.serverHeight,
            });
        }
        let hasOverlap = false;
        for (let i = 0; i < rects.length && !hasOverlap; i++) {
            for (let j = i + 1; j < rects.length; j++) {
                if (rectsOverlap(rects[i], rects[j])) {
                    hasOverlap = true;
                    break;
                }
            }
        }
        if (hasOverlap) {
            compactMonitorRects(rects);
            let cMinX = Number.MAX_SAFE_INTEGER;
            let cMinY = Number.MAX_SAFE_INTEGER;
            for (const r of rects) {
                r.screen.x = Math.round(r.x);
                r.screen.y = Math.round(r.y);
                cMinX = Math.min(cMinX, r.screen.x);
                cMinY = Math.min(cMinY, r.screen.y);
            }
            if (cMinX !== 0 || cMinY !== 0) {
                for (const r of rects) {
                    r.screen.x -= cMinX;
                    r.screen.y -= cMinY;
                }
            }
        }
    } else {
        const placed = [{
            screen: matched[0].screen,
            saved: matched[0].saved,
            x: 0,
            y: 0,
            w: matched[0].screen.serverWidth,
            h: matched[0].screen.serverHeight,
        }];
        const remaining = matched.slice(1);

        while (remaining.length > 0) {
            let bestChoice = null;
            for (let idx = 0; idx < remaining.length; idx++) {
                const candidate = remaining[idx];
                const sM = candidate.saved;
                const cW = candidate.screen.serverWidth;
                const cH = candidate.screen.serverHeight;
                for (const anchor of placed) {
                    const sP = anchor.saved;
                    const ySep = Math.max(0, sP.y - (sM.y + sM.serverHeight), sM.y - (sP.y + sP.serverHeight));
                    const xSep = Math.max(0, sP.x - (sM.x + sM.serverWidth), sM.x - (sP.x + sP.serverWidth));

                    const sides = [];
                    if (sM.x + sM.serverWidth <= sP.x + 2) {
                        const gap = Math.max(0, sP.x - (sM.x + sM.serverWidth));
                        sides.push({ side: 'left', gap, crossSep: ySep });
                    }
                    if (sM.x >= sP.x + sP.serverWidth - 2) {
                        const gap = Math.max(0, sM.x - (sP.x + sP.serverWidth));
                        sides.push({ side: 'right', gap, crossSep: ySep });
                    }
                    if (sM.y + sM.serverHeight <= sP.y + 2) {
                        const gap = Math.max(0, sP.y - (sM.y + sM.serverHeight));
                        sides.push({ side: 'above', gap, crossSep: xSep });
                    }
                    if (sM.y >= sP.y + sP.serverHeight - 2) {
                        const gap = Math.max(0, sM.y - (sP.y + sP.serverHeight));
                        sides.push({ side: 'below', gap, crossSep: xSep });
                    }
                    if (sides.length === 0) {
                        const dxCenter = (sM.x + sM.serverWidth / 2) - (sP.x + sP.serverWidth / 2);
                        const dyCenter = (sM.y + sM.serverHeight / 2) - (sP.y + sP.serverHeight / 2);
                        if (Math.abs(dxCenter) >= Math.abs(dyCenter)) {
                            sides.push({ side: dxCenter < 0 ? 'left' : 'right', gap: 1, crossSep: ySep });
                        } else {
                            sides.push({ side: dyCenter < 0 ? 'above' : 'below', gap: 1, crossSep: xSep });
                        }
                    }

                    for (const s of sides) {
                        const score = s.crossSep * 10000 + s.gap;
                        if (!bestChoice || score < bestChoice.score) {
                            bestChoice = { idx, anchor, side: s.side, score, cW, cH };
                        }
                    }
                }
            }

            const chosen = remaining.splice(bestChoice.idx, 1)[0];
            const sM = chosen.saved;
            const sP = bestChoice.anchor.saved;
            const cP = bestChoice.anchor;
            let newX;
            let newY;
            if (bestChoice.side === 'left') {
                newX = cP.x - bestChoice.cW;
                newY = projectCrossAxis(sM.y, sM.serverHeight, sP.y, sP.serverHeight, cP.y, cP.h, bestChoice.cH);
            } else if (bestChoice.side === 'right') {
                newX = cP.x + cP.w;
                newY = projectCrossAxis(sM.y, sM.serverHeight, sP.y, sP.serverHeight, cP.y, cP.h, bestChoice.cH);
            } else if (bestChoice.side === 'above') {
                newY = cP.y - bestChoice.cH;
                newX = projectCrossAxis(sM.x, sM.serverWidth, sP.x, sP.serverWidth, cP.x, cP.w, bestChoice.cW);
            } else {
                newY = cP.y + cP.h;
                newX = projectCrossAxis(sM.x, sM.serverWidth, sP.x, sP.serverWidth, cP.x, cP.w, bestChoice.cW);
            }
            placed.push({
                screen: chosen.screen,
                saved: sM,
                x: newX,
                y: newY,
                w: bestChoice.cW,
                h: bestChoice.cH,
            });
        }

        let hasOverlap = false;
        for (let i = 0; i < placed.length && !hasOverlap; i++) {
            for (let j = i + 1; j < placed.length; j++) {
                if (rectsOverlap(placed[i], placed[j])) {
                    hasOverlap = true;
                    break;
                }
            }
        }
        if (hasOverlap) {
            compactMonitorRects(placed);
        }

        let minX = Number.MAX_SAFE_INTEGER;
        let minY = Number.MAX_SAFE_INTEGER;
        for (const p of placed) {
            p.screen.x = Math.round(p.x);
            p.screen.y = Math.round(p.y);
            minX = Math.min(minX, p.screen.x);
            minY = Math.min(minY, p.screen.y);
        }
        if (minX !== 0 || minY !== 0) {
            for (const p of placed) {
                p.screen.x -= minX;
                p.screen.y -= minY;
            }
        }
    }

    let maxRight = 0;
    for (const { screen } of matched) {
        maxRight = Math.max(maxRight, screen.x + screen.serverWidth);
    }
    for (const screen of unmatched) {
        screen.x = maxRight;
        screen.y = 0;
        maxRight += screen.serverWidth;
    }

    return { matchedCount: matched.length, allMatched: unmatched.length === 0 };
}

/**
 * Build a compact comparison key for window position and inner/outer size.
 */
export function windowBoundsSignature(bounds) {
    if (!bounds) {
        return '';
    }
    return `${bounds.left},${bounds.top},${bounds.width},${bounds.height},${bounds.innerWidth},${bounds.innerHeight}`;
}

/**
 * Move and resize a browser window to match `target` bounds, compensating for
 * browser chrome when exact inner viewport dimensions are provided.
 * @returns {{ didMove: boolean, didResize: boolean }}
 */
export function applyWindowBoundsToWindow(win, target, { currentRect = null, skipInnerIfMaximized = false } = {}) {
    const result = { didMove: false, didResize: false };
    if (!win || !target) {
        return result;
    }
    try {
        let curL = currentRect ? currentRect.left : NaN;
        let curT = currentRect ? currentRect.top : NaN;
        let curW = currentRect ? currentRect.width : 0;
        let curH = currentRect ? currentRect.height : 0;
        if (!currentRect) {
            const rawL = (typeof win.screenLeft === 'number') ? win.screenLeft : win.screenX;
            const rawT = (typeof win.screenTop === 'number') ? win.screenTop : win.screenY;
            curW = win.outerWidth || win.innerWidth || 0;
            curH = win.outerHeight || win.innerHeight || 0;
            const normCur = normalizeWaylandRect(rawL, rawT, curW, curH, win.screen);
            curL = normCur ? normCur.left : rawL;
            curT = normCur ? normCur.top : rawT;
        }
        const needsMove = !Number.isFinite(curL) || !Number.isFinite(curT) ||
            Math.abs(curL - target.left) > 4 || Math.abs(curT - target.top) > 4;
        const hasTargetSize = target.width > 0 && target.height > 0;
        const needsResize = hasTargetSize &&
            (!(curW > 0 && curH > 0) || Math.abs(curW - target.width) > 4 || Math.abs(curH - target.height) > 4);
        if (needsMove && typeof win.moveTo === 'function') {
            win.moveTo(target.left, target.top);
            result.didMove = true;
        }
        if ((needsMove || needsResize) && hasTargetSize && typeof win.resizeTo === 'function') {
            win.resizeTo(target.width, target.height);
            result.didResize = true;
        }
        if (!(skipInnerIfMaximized && target.isMaximized) &&
            target.innerWidth > 0 && target.innerHeight > 0 &&
            typeof win.resizeTo === 'function' &&
            win.innerWidth > 0 && win.outerWidth >= win.innerWidth) {
            const chromeW = win.outerWidth - win.innerWidth;
            const chromeH = win.outerHeight - win.innerHeight;
            if (Math.abs(win.innerWidth - target.innerWidth) > 2 ||
                Math.abs(win.innerHeight - target.innerHeight) > 2) {
                win.resizeTo(target.innerWidth + chromeW, target.innerHeight + chromeH);
                result.didResize = true;
            }
        }
    } catch (e) { /* ignore browser window move/resize restrictions */ }
    return result;
}

/**
 * Safely read a value from `window.localStorage`, returning `fallback` when
 * storage is unavailable or blocked (e.g. `SecurityError`).
 */
export function readLocalStorageItem(key, fallback = null) {
    try {
        if (typeof window === 'undefined' || !window.localStorage) {
            return fallback;
        }
        return window.localStorage.getItem(key);
    } catch (e) {
        return fallback;
    }
}
