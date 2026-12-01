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
