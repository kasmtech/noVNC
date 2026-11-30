/*
 * KasmVNC: HTML5 VNC client
 * Copyright (C) 2024 Kasm Technologies
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * Pure helpers for multi-monitor connection IDs, Wayland local-to-global
 * window bounds normalization, 2D monitor arrangement compaction, and
 * SetDesktopSize layout validation.
 */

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
            outLeft < fWidth && outTop < fHeight &&
            (outLeft < fLeft || outTop < fTop)) {
            outLeft = (fallbackScreen.availLeft ?? fLeft) + outLeft;
            outTop = (fallbackScreen.availTop ?? fTop) + outTop;
        }
    }
    return { left: outLeft, top: outTop, width, height };
}

function rectsOverlap(a, b, eps = 0.01) {
    return a.x < (b.x + b.w - eps) &&
        (a.x + a.w) > (b.x + eps) &&
        a.y < (b.y + b.h - eps) &&
        (a.y + a.h) > (b.y + eps);
}

function rectsTouch(a, b, tol = 0.5) {
    const hGap = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
    const vGap = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
    const vOverlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    const hOverlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    return (hGap <= tol && vOverlap >= 1) || (vGap <= tol && hOverlap >= 1);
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
            for (const p of placed) {
                const snapX = m.x >= p.x + p.w ? (p.x + p.w) : (m.x + m.w <= p.x ? (p.x - m.w) : m.x);
                const snapY = m.y >= p.y + p.h ? (p.y + p.h) : (m.y + m.h <= p.y ? (p.y - m.h) : m.y);
                const candidates = [
                    { x: snapX, y: m.y },
                    { x: m.x, y: snapY },
                    { x: snapX, y: snapY },
                ];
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
    }
    return true;
}
