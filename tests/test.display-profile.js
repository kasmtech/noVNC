/* global globalThis */
const expect = chai.expect;

import {
    applyWindowBoundsToWindow,
    sanitizeSavedWindowBounds,
    captureClientWindowState,
    matchPhysicalScreen,
    readLocalStorageItem,
    resolveRestoredWindowBounds,
    reconstructSavedDesktopLayout,
    windowBoundsSignature,
} from '../core/util/multi-monitor.js';
import UI from '../app/ui.js';
import ScreenUI from '../app/ui_screen.js';
import FakeWebSocket from './fake.websocket.js';

describe('Client Display Profile, Window State, and Relative Placement Persistence', function () {
    "use strict";

    let clock;
    let raf;
    let container;
    let rfbs;
    let origSearch;
    const activeOverrides = [];
    const nativeHistory = (typeof window !== 'undefined' && window.history) ? window.history : null;
    const nativeReplaceState = (nativeHistory && typeof nativeHistory.replaceState === 'function' &&
        !nativeHistory.replaceState._isTestStub)
        ? nativeHistory.replaceState.bind(nativeHistory)
        : null;

    function overrideProp(obj, prop, value) {
        if (!obj) {
            return () => {};
        }
        const hasOwn = Object.prototype.hasOwnProperty.call(obj, prop);
        const origDesc = hasOwn ? Object.getOwnPropertyDescriptor(obj, prop) : null;
        Object.defineProperty(obj, prop, {
            value,
            writable: true,
            configurable: true,
            enumerable: origDesc ? origDesc.enumerable : true,
        });
        let restored = false;
        const restore = () => {
            if (restored) {
                return;
            }
            restored = true;
            if (hasOwn && origDesc) {
                Object.defineProperty(obj, prop, origDesc);
            } else {
                try {
                    delete obj[prop];
                } catch (err) {
                    if (origDesc && 'value' in origDesc) {
                        Object.defineProperty(obj, prop, origDesc);
                    }
                }
            }
        };
        activeOverrides.push(restore);
        return restore;
    }

    function ensureTestDomFixtures() {
        if (typeof document === 'undefined' || !document.getElementById) {
            return;
        }
        const ensureEl = (id, tag = 'div', parent = document.body) => {
            let el = document.getElementById(id);
            if (!el) {
                el = document.createElement(tag);
                el.id = id;
                if (parent && parent.appendChild) {
                    parent.appendChild(el);
                }
            }
            return el;
        };
        ensureEl('noVNC_multiMonitorWidget', 'canvas');
        ensureEl('noVNC_displays_button', 'button');
        ensureEl('noVNC_connect_dlg');
        ensureEl('noVNC_transition_text', 'span');
        ensureEl('noVNC_status');
        const nc = ensureEl('noVNC_container');
        nc.style.width = '1280px';
        nc.style.height = '720px';
        Object.defineProperty(nc, 'offsetWidth', { value: 1280, configurable: true });
        Object.defineProperty(nc, 'offsetHeight', { value: 720, configurable: true });
        nc.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 720 });
        ensureEl('noVNC_keyboardinput', 'textarea');
        ensureEl('screen');
        ensureEl('noVNC_connect_button', 'button');
        ensureEl('toggleMenu', 'button');
        ensureEl('closeMenu', 'button');
        ensureEl('fullscreenTrigger', 'button');
        ensureEl('menuTab');
        ensureEl('dragHandler');
        ensureEl('mySidenav');
        ensureEl('toggleMenuIcon');
        for (const key of [
            'host', 'port', 'path', 'encrypt', 'resize', 'reconnect',
            'forced_resolution_x', 'forced_resolution_y', 'enable_perf_stats',
            'enable_hidpi', 'anti_aliasing', 'video_quality', 'enable_webp',
            'video_rendering_mode', 'shared', 'compression', 'quality',
        ]) {
            ensureEl('noVNC_setting_' + key, key === 'resize' ? 'select' : 'input');
        }
        const resizeEl = document.getElementById('noVNC_setting_resize');
        if (resizeEl && resizeEl.options && resizeEl.options.length === 0) {
            for (const v of ['off', 'scale', 'remote']) {
                const opt = document.createElement('option');
                opt.value = v;
                resizeEl.appendChild(opt);
            }
        }
        ensureEl('noVNC_displays');
        ensureEl('noVNC_connection_stats');
        ensureEl('noVNC_fps_chart');
        ensureEl('noVNC_rtt_chart');
        ensureEl('noVNC_jitter_chart');
        ensureEl('noVNC_bandwidth_chart');
        const elemProto = Object.getPrototypeOf(document.documentElement);
        if (elemProto && !elemProto.closest) {
            overrideProp(elemProto, 'closest', function () { return null; });
        }
        for (const id of [
            'noVNC_connection_stats',
            'noVNC_fps_chart',
            'noVNC_rtt_chart',
            'noVNC_jitter_chart',
            'noVNC_bandwidth_chart',
        ]) {
            const el = document.getElementById(id);
            if (el && el.style && !el.style.setProperty) {
                el.style.setProperty = function (k, v) { this[k] = v; };
            }
        }
        const perfStatsEl = document.getElementById('noVNC_setting_enable_perf_stats');
        if (perfStatsEl && perfStatsEl.tagName !== 'SELECT') {
            perfStatsEl.type = 'checkbox';
            delete perfStatsEl.options;
        }
        UI.forceSetting('enable_perf_stats', false, false);
    }

    function setTestSearch(search) {
        if (nativeReplaceState) {
            const urlObj = new URL(window.location.href);
            urlObj.search = search;
            nativeReplaceState(null, '', urlObj.toString());
        } else if (window.history && typeof window.history.replaceState === 'function' &&
            !window.history.replaceState._isTestStub) {
            const urlObj = new URL(window.location.href);
            urlObj.search = search;
            window.history.replaceState(null, '', urlObj.toString());
        } else {
            window.location.search = search;
        }
    }

    function createBroadcastChannelBus() {
        const channelsByName = new Map();

        class MockBroadcastChannel {
            constructor(name) {
                this.name = name;
                this._listeners = new Set();
                this._closed = false;
                if (!channelsByName.has(name)) {
                    channelsByName.set(name, new Set());
                }
                channelsByName.get(name).add(this);
            }
            addEventListener(type, listener) {
                if (type === 'message' && typeof listener === 'function') {
                    this._listeners.add(listener);
                }
            }
            removeEventListener(type, listener) {
                if (type === 'message') {
                    this._listeners.delete(listener);
                }
            }
            postMessage(data) {
                if (this._closed) {
                    throw new Error('Channel is closed');
                }
                const peers = channelsByName.get(this.name);
                if (!peers) {
                    return;
                }
                const payload = JSON.parse(JSON.stringify(data));
                for (const peer of Array.from(peers)) {
                    if (peer !== this && !peer._closed) {
                        for (const fn of Array.from(peer._listeners)) {
                            fn({ data: JSON.parse(JSON.stringify(payload)) });
                        }
                    }
                }
            }
            close() {
                this._closed = true;
                this._listeners.clear();
                const peers = channelsByName.get(this.name);
                if (peers) {
                    peers.delete(this);
                }
            }
        }

        return { MockBroadcastChannel };
    }

    function setupConnectionSettings(overrides = {}) {
        const defaults = [
            ['host', '127.0.0.1'],
            ['port', '8444'],
            ['path', 'vnc/websockify'],
            ['encrypt', true],
            ['resize', 'remote'],
            ['reconnect', false],
            ['enable_hidpi', true],
            ['anti_aliasing', 0],
            ['video_quality', 2],
            ['enable_webp', true],
            ['video_rendering_mode', 'canvas2d'],
            ['shared', true],
            ['compression', 2],
            ['quality', 6],
        ];
        const map = new Map(defaults);
        for (const [k, v] of Object.entries(overrides)) {
            map.set(k, v);
        }
        for (const [key, val] of map.entries()) {
            const el = document.getElementById('noVNC_setting_' + key);
            if (el && el.tagName !== 'SELECT') {
                if (typeof val === 'boolean') {
                    el.type = 'checkbox';
                    delete el.options;
                } else if (key === 'resize') {
                    el.options = [{ value: 'off' }, { value: 'scale' }, { value: 'remote' }];
                } else {
                    delete el.options;
                }
            }
            UI.forceSetting(key, val, false);
        }
    }

    function stubConnectedRfbSocket(rfb) {
        const sent = [];
        rfb._sock._websocket._open();
        const ws = rfb._sock._websocket;
        const origWsSend = ws.send.bind(ws);
        ws.send = (arr) => {
            sent.push(Uint8Array.from(arr));
            return origWsSend(arr);
        };
        return sent;
    }

    function buildServerExtDesktop(screens, reason = 0, status = 0) {
        const totalW = screens.reduce((m, s) => Math.max(m, s.x + s.width), 0);
        const totalH = screens.reduce((m, s) => Math.max(m, s.y + s.height), 0);
        const bytes = [
            0x00, 0x00, 0x00, 0x01,
            (reason >> 8) & 0xff, reason & 0xff,
            (status >> 8) & 0xff, status & 0xff,
            (totalW >> 8) & 0xff, totalW & 0xff,
            (totalH >> 8) & 0xff, totalH & 0xff,
            0xff, 0xff, 0xfe, 0xcc,
            screens.length & 0xff, 0x00, 0x00, 0x00,
        ];
        for (const s of screens) {
            bytes.push(
                (s.id >>> 24) & 0xff, (s.id >>> 16) & 0xff, (s.id >>> 8) & 0xff, s.id & 0xff,
                (s.x >> 8) & 0xff, s.x & 0xff,
                (s.y >> 8) & 0xff, s.y & 0xff,
                (s.width >> 8) & 0xff, s.width & 0xff,
                (s.height >> 8) & 0xff, s.height & 0xff,
                0x00, 0x00, 0x00, 0x00
            );
        }
        return new Uint8Array(bytes);
    }

    beforeEach(function () {
        FakeWebSocket.replace();
        ensureTestDomFixtures();
        origSearch = window.location.search || '';
        clock = sinon.useFakeTimers(Date.now());
        raf = window.requestAnimationFrame;
        window.requestAnimationFrame = cb => setTimeout(cb, 0);
        container = document.createElement('div');
        document.body.appendChild(container);
        rfbs = [];
        const bus = createBroadcastChannelBus();
        overrideProp(window, 'BroadcastChannel', bus.MockBroadcastChannel);
        if (typeof globalThis !== 'undefined' && globalThis !== window) {
            overrideProp(globalThis, 'BroadcastChannel', bus.MockBroadcastChannel);
        }
        if (Object.getOwnPropertyDescriptor(window, 'parent')?.configurable) {
            overrideProp(window, 'parent', window);
        }
        if (Object.getOwnPropertyDescriptor(window, 'top')?.configurable) {
            overrideProp(window, 'top', window);
        }
    });

    afterEach(function () {
        for (const rfb of rfbs) {
            try {
                if (rfb._rfbConnectionState !== 'disconnected') {
                    rfb.disconnect(false);
                }
            } catch (e) { /* ignore already-disconnected test RFB */ }
        }
        clearTimeout(UI._pendingAutoconnectTimer);
        UI._pendingAutoconnectTimer = null;
        UI._stopPrimaryWindowTracking();
        UI._disarmFirstGestureSecondaryRestore();
        if (UI._presenceInstance) {
            UI._presenceInstance.dispose();
            UI._presenceInstance = null;
        }
        UI._saveBlockedDesiredSecondaries(null);
        UI._pendingManualRestoreHint = false;
        UI.screenDetails = null;
        UI._screenDetailsPromise = null;
        UI._screenDetailsInitPromise = null;
        ScreenUI._cachedSessionScope = null;
        UI.rfb = undefined;
        UI.connected = false;
        UI.monitors = [];
        UI.sortedMonitors = [];
        UI.registeredWindows = new Map([['primary', 'primary']]);
        UI.displayWindows = new Map([['primary', 'primary']]);
        UI.windowTargetBounds.clear();
        UI.savedMonitorLayout.clear();
        UI.savedMonitorDimensions.clear();
        UI.savedServerScreens = { primaryServerScreenId: null, knownServerScreenIds: [] };
        UI._restoringMonitorLayout = false;
        try { window.sessionStorage?.clear(); } catch (e) { /* ignore storage unavailable */ }
        try { window.localStorage?.clear(); } catch (e) { /* ignore storage unavailable */ }
        try { ScreenUI._cancelPrimaryUnloadClose(); } catch (e) { /* ignore cleanup error */ }
        try { ScreenUI.disconnect(false); } catch (e) { /* ignore cleanup error */ }
        ScreenUI.autoReattach = false;
        ScreenUI.lastPrimaryScreenID = null;
        ScreenUI._pendingPrimaryScreenID = null;
        ScreenUI._registrationConfirmed = false;
        ScreenUI.screen = {};
        ScreenUI.screenID = null;
        if (ScreenUI.controlChannel) {
            try { ScreenUI.controlChannel.close(); } catch (e) { /* ignore channel close */ }
            ScreenUI.controlChannel = null;
        }
        ScreenUI._controlChannelCtor = null;
        ScreenUI._cachedWindowId = null;
        ScreenUI._terminatingFromPrimary = false;
        if (container && container.parentNode) {
            container.parentNode.removeChild(container);
        }
        while (activeOverrides.length) {
            activeOverrides.pop()();
        }
        setTestSearch(origSearch);
        window.requestAnimationFrame = raf;
        clock.restore();
        FakeWebSocket.restore();
    });

    it('should sanitize, capture, match physical monitors, and resolve window geometry across configurations', function () {
        // 1. sanitizeSavedWindowBounds validation & clamping
        expect(sanitizeSavedWindowBounds(null)).to.equal(null);
        expect(sanitizeSavedWindowBounds({ left: 0, top: 0, width: 0, height: 600 })).to.equal(null);
        const sanitized = sanitizeSavedWindowBounds({
            left: 1920.4,
            top: -10.2,
            width: 200,
            height: 99999,
            innerWidth: 50,
            innerHeight: 9000,
            pixelRatio: 2,
            isMaximized: true,
            screenLabel: '  DELL U2723QE  ',
            screenLeft: 1920,
            screenTop: 0,
            screenWidth: 2560,
            screenHeight: 1440,
            relLeft: 0.1,
            relTop: 0.2,
            relWidth: 0.5,
            relHeight: 0.6,
        });
        expect(sanitized.left).to.equal(1920);
        expect(sanitized.top).to.equal(-10);
        expect(sanitized.width).to.equal(320);
        expect(sanitized.height).to.equal(8192);
        expect(sanitized.innerWidth).to.equal(100);
        expect(sanitized.innerHeight).to.equal(8192);
        expect(sanitized.pixelRatio).to.equal(2);
        expect(sanitized.isMaximized).to.equal(true);
        expect(sanitized.screenLabel).to.equal('DELL U2723QE');

        // 2. captureClientWindowState with Wayland relative coordinates + ScreenDetailed matching
        const mon1 = { availLeft: 0, availTop: 0, availWidth: 2560, availHeight: 1440, width: 2560, height: 1440, label: 'Built-in' };
        const mon2 = { availLeft: 2560, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'DELL U2723QE' };
        const fakeDetails = { currentScreen: mon2, screens: [mon1, mon2] };
        const waylandSecWin = {
            closed: false,
            screenLeft: 0,
            screenTop: 0,
            outerWidth: 1920,
            outerHeight: 1080,
            innerWidth: 1920,
            innerHeight: 1044,
            devicePixelRatio: 1.5,
            screen: mon2,
        };
        const captured = captureClientWindowState(waylandSecWin, fakeDetails, mon2);
        expect(captured.left).to.equal(2560);
        expect(captured.top).to.equal(0);
        expect(captured.width).to.equal(1920);
        expect(captured.height).to.equal(1080);
        expect(captured.innerWidth).to.equal(1920);
        expect(captured.innerHeight).to.equal(1044);
        expect(captured.pixelRatio).to.equal(1.5);
        expect(captured.isMaximized).to.equal(true);
        expect(captured.screenLabel).to.equal('DELL U2723QE');

        // 3. matchPhysicalScreen & resolveRestoredWindowBounds across rearranged monitors
        const rearrangedMon2 = { availLeft: -1920, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'DELL U2723QE' };
        const rearrangedDetails = { currentScreen: mon1, screens: [mon1, rearrangedMon2] };
        const matched = matchPhysicalScreen(captured, rearrangedDetails, null, [{ left: 0, top: 0, width: 2560, height: 1440 }]);
        expect(matched.label).to.equal('DELL U2723QE');
        expect(matched.left).to.equal(-1920);

        const restoredMax = resolveRestoredWindowBounds(
            captured,
            rearrangedDetails,
            null,
            [{ left: 0, top: 0, width: 2560, height: 1440 }],
            { isSecondary: true, isExtended: true }
        );
        expect(restoredMax.left).to.equal(-1920);
        expect(restoredMax.top).to.equal(0);
        expect(restoredMax.width).to.equal(1920);
        expect(restoredMax.height).to.equal(1080);
        expect(restoredMax.innerHeight).to.equal(1044);

        // 4. Non-maximized custom bounds translate proportionally when monitor moves/resizes
        const halfWin = captureClientWindowState({
            closed: false,
            screenLeft: 2560,
            screenTop: 0,
            outerWidth: 960,
            outerHeight: 1080,
            innerWidth: 960,
            innerHeight: 1044,
            devicePixelRatio: 1,
            screen: mon2,
        }, fakeDetails, mon2);
        expect(halfWin.isMaximized).to.equal(false);
        const biggerMon2 = { availLeft: 2560, availTop: 0, availWidth: 2560, availHeight: 1440, width: 2560, height: 1440, label: 'DELL U2723QE' };
        const restoredHalf = resolveRestoredWindowBounds(
            halfWin,
            { currentScreen: mon1, screens: [mon1, biggerMon2] },
            null,
            [{ left: 0, top: 0, width: 2560, height: 1440 }],
            { isSecondary: true, isExtended: true }
        );
        expect(restoredHalf.left).to.equal(2560);
        expect(restoredHalf.width).to.equal(1280);
        expect(restoredHalf.height).to.equal(1440);

        // 5. Same-monitor side-by-side tiled windows do NOT collide when centers are distinct
        const leftHalfOnMon1 = { left: 0, top: 0, width: 1280, height: 1440, innerWidth: 1280, innerHeight: 1404, screenLabel: 'Built-in', screenLeft: 0, screenTop: 0, screenWidth: 2560, screenHeight: 1440, relLeft: 0, relTop: 0, relWidth: 0.5, relHeight: 1 };
        const rightHalfOnMon1 = { left: 1280, top: 0, width: 1280, height: 1440, innerWidth: 1280, innerHeight: 1404, screenLabel: 'Built-in', screenLeft: 0, screenTop: 0, screenWidth: 2560, screenHeight: 1440, relLeft: 0.5, relTop: 0, relWidth: 0.5, relHeight: 1 };
        const singleScreenDetails = { currentScreen: mon1, screens: [mon1] };
        const nonColliding = resolveRestoredWindowBounds(rightHalfOnMon1, singleScreenDetails, null, [leftHalfOnMon1], { isSecondary: true, isExtended: false });
        expect(nonColliding).to.not.equal(null);
        expect(nonColliding.left).to.equal(1280);

        // Overlapping center returns null for secondary fallback
        const colliding = resolveRestoredWindowBounds(leftHalfOnMon1, singleScreenDetails, null, [leftHalfOnMon1], { isSecondary: true, isExtended: false });
        expect(colliding).to.equal(null);

        // 6. Undocked (isExtended=false) rejects off-screen Primary coordinates instead of moving Primary off-screen
        const offScreenPrimary = resolveRestoredWindowBounds(
            captured,
            null,
            mon1,
            [],
            { isSecondary: false, isExtended: false }
        );
        expect(offScreenPrimary).to.equal(null);
    });

    it('should reconstruct relative placement across transient resizes and L-shaped multi-monitor arrangements', function () {
        // 1. Secondary left-of Primary with transient 800x600 popup size before settling to 2504x1404
        const savedLeftOf = new Map([
            ['primary', { x: 2504, y: 0, serverWidth: 2560, serverHeight: 1440 }],
            ['sec-1', { x: 0, y: 0, serverWidth: 2504, serverHeight: 1404 }],
        ]);
        const transientPri = { x: 0, y: 0, serverWidth: 2560, serverHeight: 1440 };
        const transientSec = { x: 0, y: 0, serverWidth: 800, serverHeight: 600 };
        const res1 = reconstructSavedDesktopLayout(savedLeftOf, [
            { windowKey: 'primary', screen: transientPri },
            { windowKey: 'sec-1', screen: transientSec },
        ]);
        expect(res1.matchedCount).to.equal(2);
        expect(res1.allMatched).to.equal(true);
        expect(transientSec.x).to.equal(0);
        expect(transientSec.y).to.equal(0);
        expect(transientPri.x).to.equal(800);
        expect(transientPri.y).to.equal(0);

        // Settled dimensions hit exact saved coordinates
        const settledPri = { x: 0, y: 0, serverWidth: 2560, serverHeight: 1440 };
        const settledSec = { x: 0, y: 0, serverWidth: 2504, serverHeight: 1404 };
        reconstructSavedDesktopLayout(savedLeftOf, [
            { windowKey: 'primary', screen: settledPri },
            { windowKey: 'sec-1', screen: settledSec },
        ]);
        expect(settledSec.x).to.equal(0);
        expect(settledPri.x).to.equal(2504);

        // 2. Secondary above Primary, center-aligned, with different current sizes
        const savedAbove = new Map([
            ['primary', { x: 0, y: 1080, serverWidth: 2560, serverHeight: 1440 }],
            ['sec-top', { x: 320, y: 0, serverWidth: 1920, serverHeight: 1080 }],
        ]);
        const abovePri = { x: 0, y: 0, serverWidth: 2560, serverHeight: 1440 };
        const aboveSec = { x: 0, y: 0, serverWidth: 1600, serverHeight: 900 };
        reconstructSavedDesktopLayout(savedAbove, [
            { windowKey: 'primary', screen: abovePri },
            { windowKey: 'sec-top', screen: aboveSec },
        ]);
        expect(aboveSec.y).to.equal(0);
        expect(abovePri.y).to.equal(900);
        expect(aboveSec.x).to.equal(480);

        // 3. 3-monitor L-shaped arrangement (left-top + primary + below-right) with changed Primary height
        const savedL = new Map([
            ['sec-left', { x: 0, y: 0, serverWidth: 1280, serverHeight: 720 }],
            ['primary', { x: 1280, y: 0, serverWidth: 1920, serverHeight: 1080 }],
            ['sec-below', { x: 1280, y: 1080, serverWidth: 1920, serverHeight: 1080 }],
        ]);
        const lPri = { x: 0, y: 0, serverWidth: 1920, serverHeight: 900 };
        const lLeft = { x: 0, y: 0, serverWidth: 1280, serverHeight: 720 };
        const lBelow = { x: 0, y: 0, serverWidth: 1920, serverHeight: 1080 };
        reconstructSavedDesktopLayout(savedL, [
            { windowKey: 'primary', screen: lPri },
            { windowKey: 'sec-left', screen: lLeft },
            { windowKey: 'sec-below', screen: lBelow },
        ]);
        expect(lLeft.x).to.equal(0);
        expect(lLeft.y).to.equal(0);
        expect(lPri.x).to.equal(1280);
        expect(lPri.y).to.equal(0);
        expect(lBelow.x).to.equal(1280);
        expect(lBelow.y).to.equal(900);
    });

    it('should automatically restore primary window state, secondary monitors, resolutions, relative layout, and server screen IDs on cold autoconnect', function () {
        setupConnectionSettings();
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 700;
        mmCanvas.height = 230;

        const mon1 = { availLeft: 0, availTop: 0, availWidth: 2560, availHeight: 1440, width: 2560, height: 1440, label: 'Monitor-1' };
        const mon2 = { availLeft: -1920, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'Monitor-2' };
        const details = { currentScreen: mon1, screens: [mon1, mon2] };
        UI.screenDetails = details;
        overrideProp(window, 'screen', Object.assign({ isExtended: true }, mon1));

        // Seed saved display profile in localStorage as if a previous 2-monitor session (Secondary left of Primary) closed cleanly
        const profileKey = UI._getDisplayProfileKey();
        const desiredKey = UI._getDesiredSecondariesKey();
        const savedPrimaryBounds = {
            left: 0, top: 0, width: 2560, height: 1440, innerWidth: 2560, innerHeight: 1404,
            pixelRatio: 1, isMaximized: true, screenLabel: 'Monitor-1',
            screenLeft: 0, screenTop: 0, screenWidth: 2560, screenHeight: 1440,
            relLeft: 0, relTop: 0, relWidth: 1, relHeight: 1,
        };
        const savedSecondaryBounds = {
            left: -1920, top: 0, width: 1920, height: 1080, innerWidth: 1920, innerHeight: 1044,
            pixelRatio: 1, isMaximized: true, screenLabel: 'Monitor-2',
            screenLeft: -1920, screenTop: 0, screenWidth: 1920, screenHeight: 1080,
            relLeft: 0, relTop: 0, relWidth: 1, relHeight: 1,
        };
        window.localStorage.setItem(profileKey, JSON.stringify({
            version: 1,
            updatedAt: Date.now(),
            primaryServerScreenId: 2,
            knownServerScreenIds: [2, 3],
            primary: {
                windowBounds: savedPrimaryBounds,
                desktop: { x: 1920, y: 0, serverWidth: 2560, serverHeight: 1404, pixelRatio: 1 },
            },
            singleScreenPrimaryBounds: null,
            secondaries: [{
                windowId: 'old-sec-1',
                windowBounds: savedSecondaryBounds,
                desktop: { x: 0, y: 0, serverWidth: 1920, serverHeight: 1044, pixelRatio: 1 },
            }],
        }));
        window.localStorage.setItem(desiredKey, JSON.stringify({
            count: 1,
            windows: [{ windowId: 'old-sec-1', targetBounds: savedSecondaryBounds }],
            layout: {
                primary: { x: 1920, y: 0, serverWidth: 2560, serverHeight: 1404 },
                'old-sec-1': { x: 0, y: 0, serverWidth: 1920, serverHeight: 1044 },
            },
            updatedAt: Date.now(),
        }));

        // Clear sessionStorage completely (cold restart)
        window.sessionStorage.clear();

        // Start Primary unmaximized/misplaced on a wrong spot so restore must move & resize it
        let curPriLeft = 100;
        let curPriTop = 100;
        let curPriW = 1000;
        let curPriH = 700;
        overrideProp(window, 'screenLeft', curPriLeft);
        overrideProp(window, 'screenTop', curPriTop);
        overrideProp(window, 'outerWidth', curPriW);
        overrideProp(window, 'outerHeight', curPriH);
        overrideProp(window, 'innerWidth', curPriW);
        overrideProp(window, 'innerHeight', curPriH);

        const moveCalls = [];
        const resizeCalls = [];
        overrideProp(window, 'moveTo', (x, y) => {
            moveCalls.push([x, y]);
            curPriLeft = x;
            curPriTop = y;
            overrideProp(window, 'screenLeft', x);
            overrideProp(window, 'screenTop', y);
        });
        overrideProp(window, 'resizeTo', (w, h) => {
            resizeCalls.push([w, h]);
            curPriW = w;
            curPriH = h;
            overrideProp(window, 'outerWidth', w);
            overrideProp(window, 'outerHeight', h);
            overrideProp(window, 'innerWidth', w);
            overrideProp(window, 'innerHeight', h);
            const nc = document.getElementById('noVNC_container');
            nc.style.width = `${w}px`;
            nc.style.height = `${h}px`;
            Object.defineProperty(nc, 'offsetWidth', { value: w, configurable: true });
            Object.defineProperty(nc, 'offsetHeight', { value: h, configurable: true });
            nc.getBoundingClientRect = () => ({ left: 0, top: 0, width: w, height: h });
        });

        const openCalls = [];
        overrideProp(window, 'open', (url, target, features) => {
            const fakeWin = { closed: false, screenLeft: -1920, screenTop: 0, outerWidth: 1920, outerHeight: 1080, innerWidth: 1920, innerHeight: 1044, screen: mon2 };
            openCalls.push({ url, target, features, fakeWin });
            return fakeWin;
        });

        // Cold autoconnect (UI.connect() with NO click event)
        UI.connect();
        const rfb = UI.rfb;
        rfbs.push(rfb);
        rfb._display._target.parentNode.getBoundingClientRect = () => ({ left: 0, top: 0, width: 2560, height: 1404 });

        // Primary window restored to Monitor-1 maximized bounds
        expect(moveCalls).to.deep.equal([[0, 0]]);
        expect(resizeCalls).to.deep.equal([[2560, 1440]]);

        // Secondary window opened automatically on Monitor-2 with autoConnect=1 and inner/outer dims
        expect(openCalls.length).to.equal(1);
        expect(openCalls[0].url).to.include('autoConnect=1');
        expect(openCalls[0].url).to.include('targetLeft=-1920');
        expect(openCalls[0].url).to.include('targetInnerWidth=1920');
        expect(openCalls[0].url).to.include('targetInnerHeight=1044');
        expect(openCalls[0].features).to.equal('popup=yes,left=-1920,top=0,width=1920,height=1044');

        // Saved server RandR screen IDs in 0..7 restored from localStorage!
        expect(rfb._primaryServerScreenId).to.equal(2);
        expect(rfb._knownServerScreenIds).to.deep.equal([2, 3]);
        expect(rfb._expectedSecondaryScreens).to.equal(1);

        // Connect Primary socket & receive server ExtendedDesktopSize
        clock.tick();
        const sent = stubConnectedRfbSocket(rfb);
        rfb._updateConnectionState('connected');
        rfb._sock._websocket._receiveData(buildServerExtDesktop([
            { id: 2, x: 0, y: 0, width: 2560, height: 1440 },
        ], 0, 0));

        // Now simulate opened Secondary popup registering transiently at 800x600 before resize settles to 1920x1044
        const secWinId = Array.from(UI.displayWindows.keys()).find(k => k !== 'primary');
        const nc = document.getElementById('noVNC_container');
        nc.style.width = '800px';
        nc.style.height = '600px';
        Object.defineProperty(nc, 'offsetWidth', { value: 800, configurable: true });
        Object.defineProperty(nc, 'offsetHeight', { value: 600, configurable: true });
        nc.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });

        setTestSearch(`?windowId=${secWinId}`);
        ScreenUI.connect();
        rfbs.push(ScreenUI.rfb);
        setTestSearch('');

        // Even while transient 800x600, Secondary stays left of Primary (x=0, Primary x=800)!
        expect(rfb._display.screens.length).to.equal(2);
        expect(rfb._display.screens[1].x).to.equal(0);
        expect(rfb._display.screens[0].x).to.equal(800);

        // Secondary settles to 1920x1044 and reattaches -> exact 1920, 0 layout and SetDesktopSize sent with IDs [2, 3]
        nc.style.width = '1920px';
        nc.style.height = '1044px';
        Object.defineProperty(nc, 'offsetWidth', { value: 1920, configurable: true });
        Object.defineProperty(nc, 'offsetHeight', { value: 1044, configurable: true });
        nc.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1920, height: 1044 });
        setTestSearch(`?windowId=${secWinId}`);
        ScreenUI.rfb._registerSecondaryDisplay(ScreenUI.screen, null);
        setTestSearch('');
        clock.tick(600);

        expect(rfb._display.screens[1].x).to.equal(0);
        expect(rfb._display.screens[1].serverWidth).to.equal(1920);
        expect(rfb._display.screens[1].serverHeight).to.equal(1044);
        expect(rfb._display.screens[0].x).to.equal(1920);
        expect(sent.some(f => f[0] === 251)).to.equal(true);
    });

    it('should preserve saved layout when autoconnect popups are blocked and restore on first user gesture', function () {
        setupConnectionSettings();
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 700;
        mmCanvas.height = 230;
        const mon1 = { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'M1' };
        const mon2 = { availLeft: 1920, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'M2' };
        UI.screenDetails = { currentScreen: mon1, screens: [mon1, mon2] };
        overrideProp(window, 'screen', Object.assign({ isExtended: true }, mon1));

        const desiredKey = UI._getDesiredSecondariesKey();
        const secBounds = {
            left: 1920, top: 0, width: 1920, height: 1080, innerWidth: 1920, innerHeight: 1044,
            isMaximized: true, screenLabel: 'M2', screenLeft: 1920, screenTop: 0, screenWidth: 1920, screenHeight: 1080,
        };
        window.localStorage.setItem(desiredKey, JSON.stringify({
            count: 1,
            windows: [{ windowId: 'saved-sec', targetBounds: secBounds }],
            layout: {
                primary: { x: 1920, y: 0, serverWidth: 1920, serverHeight: 1080 },
                'saved-sec': { x: 0, y: 0, serverWidth: 1920, serverHeight: 1044 },
            },
            updatedAt: Date.now(),
        }));

        let allowPopup = false;
        const openCalls = [];
        overrideProp(window, 'open', (url, target, features) => {
            openCalls.push({ url, features });
            if (!allowPopup) {
                return null;
            }
            return { closed: false, screenLeft: 1920, screenTop: 0, outerWidth: 1920, outerHeight: 1080, innerWidth: 1920, innerHeight: 1044, screen: mon2 };
        });

        UI.connect();
        rfbs.push(UI.rfb);
        expect(openCalls.length).to.equal(1);
        expect(UI._blockedDesiredSecondaries.count).to.equal(1);
        expect(UI._loadDesiredSecondaries().count).to.equal(1);
        expect(UI._pendingManualRestoreHint).to.equal(true);

        clock.tick();
        stubConnectedRfbSocket(UI.rfb);
        UI.rfb._updateConnectionState('connected');

        // Modifier-only keydown must NOT consume the first-gesture restore handler
        allowPopup = true;
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
        expect(openCalls.length).to.equal(1);

        // First real pointer gesture restores the blocked Secondary window
        window.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        expect(openCalls.length).to.equal(2);
        expect(openCalls[1].url).to.include('autoConnect=1');
        expect(UI._blockedDesiredSecondaries).to.equal(null);
        expect(UI._firstGestureRestoreHandler).to.equal(null);

        const newSecWinId = Array.from(UI.displayWindows.keys()).find(k => k !== 'primary');
        expect(UI.savedMonitorLayout.get('primary')).to.deep.equal({ x: 1920, y: 0 });
        expect(UI.savedMonitorLayout.get(newSecWinId)).to.deep.equal({ x: 0, y: 0 });
    });

    it('should update localStorage display profile on live window move/resize and secondary_bounds_changed', function () {
        setupConnectionSettings();
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 700;
        mmCanvas.height = 230;
        const mon1 = { availLeft: 0, availTop: 0, availWidth: 2560, availHeight: 1440, width: 2560, height: 1440, label: 'M1' };
        const mon2 = { availLeft: 2560, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'M2' };
        UI.screenDetails = { currentScreen: mon1, screens: [mon1, mon2] };
        overrideProp(window, 'screen', Object.assign({ isExtended: true }, mon1));
        overrideProp(window, 'screenLeft', 0);
        overrideProp(window, 'screenTop', 0);
        overrideProp(window, 'outerWidth', 1280);
        overrideProp(window, 'outerHeight', 720);
        overrideProp(window, 'innerWidth', 1280);
        overrideProp(window, 'innerHeight', 700);

        UI.connect({ type: 'click' });
        rfbs.push(UI.rfb);
        clock.tick();
        stubConnectedRfbSocket(UI.rfb);
        UI.rfb._updateConnectionState('connected');
        UI.connectFinished({});

        // Attach a secondary display
        const secPopup = { closed: false, screenLeft: 2560, screenTop: 0, outerWidth: 1280, outerHeight: 720, innerWidth: 1280, innerHeight: 700, screen: mon2 };
        UI.displayWindows.set('sec-live-1', secPopup);
        setTestSearch('?windowId=sec-live-1');
        ScreenUI.connect();
        rfbs.push(ScreenUI.rfb);
        ScreenUI.connectFinished({});
        setTestSearch('');

        // Move & resize Primary window and dispatch resize
        overrideProp(window, 'screenLeft', 120);
        overrideProp(window, 'screenTop', 80);
        overrideProp(window, 'outerWidth', 1600);
        overrideProp(window, 'outerHeight', 900);
        overrideProp(window, 'innerWidth', 1600);
        overrideProp(window, 'innerHeight', 864);
        window.dispatchEvent(new Event('resize'));
        clock.tick(350);

        let profile = UI._loadDisplayProfile();
        expect(profile.primary.windowBounds.left).to.equal(120);
        expect(profile.primary.windowBounds.top).to.equal(80);
        expect(profile.primary.windowBounds.width).to.equal(1600);
        expect(profile.primary.windowBounds.innerHeight).to.equal(864);

        // Secondary moves/resizes and posts secondary_bounds_changed via BroadcastChannel
        const ch = new BroadcastChannel(UI.rfb.connectionID);
        secPopup.screenLeft = 2600;
        secPopup.screenTop = 40;
        secPopup.outerWidth = 1400;
        secPopup.outerHeight = 800;
        secPopup.innerWidth = 1400;
        secPopup.innerHeight = 764;
        ch.postMessage({
            eventType: 'secondary_bounds_changed',
            windowId: 'sec-live-1',
            screenID: ScreenUI.screenID,
            primaryScreenID: UI.rfb._display.screenID,
            targetBounds: {
                left: 2600, top: 40, width: 1400, height: 800,
                innerWidth: 1400, innerHeight: 764, isMaximized: false,
            },
        });
        ch.close();
        clock.tick(200);

        profile = UI._loadDisplayProfile();
        expect(profile.secondaries.length).to.equal(1);
        expect(profile.secondaries[0].windowBounds.left).to.equal(2600);
        expect(profile.secondaries[0].windowBounds.width).to.equal(1400);
        expect(profile.secondaries[0].windowBounds.innerHeight).to.equal(764);
    });

    it('should persist 1-display window bounds and keep docked multi-display profile intact when undocked', function () {
        setupConnectionSettings();
        const laptopMon = { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'Laptop' };
        const extMon = { availLeft: 1920, availTop: 0, availWidth: 2560, availHeight: 1440, width: 2560, height: 1440, label: 'External' };

        // Start with saved docked 2-monitor profile where Primary was on External (1920, 0)
        const profileKey = UI._getDisplayProfileKey();
        const desiredKey = UI._getDesiredSecondariesKey();
        const dockedPrimary = {
            left: 1920, top: 0, width: 2560, height: 1440, innerWidth: 2560, innerHeight: 1404,
            isMaximized: true, screenLabel: 'External', screenLeft: 1920, screenTop: 0, screenWidth: 2560, screenHeight: 1440,
        };
        const dockedSecondary = {
            left: 0, top: 0, width: 1920, height: 1080, innerWidth: 1920, innerHeight: 1044,
            isMaximized: true, screenLabel: 'Laptop', screenLeft: 0, screenTop: 0, screenWidth: 1920, screenHeight: 1080,
        };
        window.localStorage.setItem(profileKey, JSON.stringify({
            version: 1,
            updatedAt: Date.now(),
            primaryServerScreenId: 0,
            knownServerScreenIds: [0, 1],
            primary: { windowBounds: dockedPrimary, desktop: { x: 1920, y: 0, serverWidth: 2560, serverHeight: 1404, pixelRatio: 1 } },
            singleScreenPrimaryBounds: {
                left: 80, top: 60, width: 1200, height: 800, innerWidth: 1200, innerHeight: 764,
                isMaximized: false, screenLabel: 'Laptop', screenLeft: 0, screenTop: 0, screenWidth: 1920, screenHeight: 1080,
            },
            secondaries: [{ windowId: 'dock-sec-1', windowBounds: dockedSecondary, desktop: { x: 0, y: 0, serverWidth: 1920, serverHeight: 1044, pixelRatio: 1 } }],
        }));
        window.localStorage.setItem(desiredKey, JSON.stringify({
            count: 1,
            windows: [{ windowId: 'dock-sec-1', targetBounds: dockedSecondary }],
            layout: { primary: { x: 1920, y: 0, serverWidth: 2560, serverHeight: 1404 }, 'dock-sec-1': { x: 0, y: 0, serverWidth: 1920, serverHeight: 1044 } },
            updatedAt: Date.now(),
        }));

        // Undocked laptop connect (isExtended = false): restores singleScreenPrimaryBounds, does NOT open Secondary, preserves docked secondaries!
        UI.screenDetails = null;
        overrideProp(window, 'screen', Object.assign({ isExtended: false }, laptopMon));
        overrideProp(window, 'screenLeft', 0);
        overrideProp(window, 'screenTop', 0);
        overrideProp(window, 'outerWidth', 800);
        overrideProp(window, 'outerHeight', 600);
        overrideProp(window, 'innerWidth', 800);
        overrideProp(window, 'innerHeight', 564);

        const moves = [];
        const resizes = [];
        overrideProp(window, 'moveTo', (x, y) => {
            moves.push([x, y]);
            overrideProp(window, 'screenLeft', x);
            overrideProp(window, 'screenTop', y);
        });
        overrideProp(window, 'resizeTo', (w, h) => {
            resizes.push([w, h]);
            overrideProp(window, 'outerWidth', w);
            overrideProp(window, 'outerHeight', h);
            overrideProp(window, 'innerWidth', w);
            overrideProp(window, 'innerHeight', h);
        });
        const openCalls = [];
        overrideProp(window, 'open', (url, target, features) => {
            openCalls.push({ url, features });
            return { closed: false, screen: extMon };
        });

        UI.connect();
        rfbs.push(UI.rfb);
        expect(moves).to.deep.equal([[80, 60]]);
        expect(resizes[0]).to.deep.equal([1200, 800]);
        expect(openCalls.length).to.equal(0);

        clock.tick();
        stubConnectedRfbSocket(UI.rfb);
        UI.rfb._updateConnectionState('connected');
        UI.connectFinished({});

        // Docked profile & desired secondaries remain intact after undocked session!
        const afterUndocked = UI._loadDisplayProfile();
        expect(afterUndocked.secondaries.length).to.equal(1);
        expect(afterUndocked.primary.windowBounds.left).to.equal(1920);
        expect(UI._loadDesiredSecondaries().count).to.equal(1);
    });

    it('should auto-close secondary on primary unload while keeping profile, survive primary reload, and clear on secondary close', function () {
        setupConnectionSettings();
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 700;
        mmCanvas.height = 230;
        const mon1 = { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'M1' };
        const mon2 = { availLeft: 1920, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'M2' };
        UI.screenDetails = { currentScreen: mon1, screens: [mon1, mon2] };
        overrideProp(window, 'screen', Object.assign({ isExtended: true }, mon1));

        UI.connect({ type: 'click' });
        rfbs.push(UI.rfb);
        clock.tick();
        stubConnectedRfbSocket(UI.rfb);
        UI.rfb._updateConnectionState('connected');
        UI.connectFinished({});

        const secPopup = { closed: false, screenLeft: 1920, screenTop: 0, outerWidth: 1920, outerHeight: 1080, innerWidth: 1920, innerHeight: 1044, screen: mon2 };
        UI.displayWindows.set('sec-close-test', secPopup);
        setTestSearch('?windowId=sec-close-test');
        ScreenUI.connect();
        rfbs.push(ScreenUI.rfb);
        ScreenUI.connectFinished({});
        setTestSearch('');

        let secClosedCount = 0;
        overrideProp(window, 'close', () => {
            secClosedCount++;
            secPopup.closed = true;
        });
        const unregSpy = sinon.spy(ScreenUI.rfb, '_unregisterSecondaryDisplay');

        // 1. Primary F5 reload: primary_unloading followed within 500ms by probe_secondaries cancels close!
        UI._handlePrimaryUnload();
        clock.tick(200);
        expect(secClosedCount).to.equal(0);
        UI._presence.probe();
        clock.tick(400);
        expect(secClosedCount).to.equal(0);
        expect(unregSpy.calledOnce).to.equal(false);

        // Reconnect Primary and re-register Secondary cleanly
        unregSpy.restore();
        UI.connect({ type: 'click' });
        rfbs.push(UI.rfb);
        clock.tick();
        stubConnectedRfbSocket(UI.rfb);
        setTestSearch('?windowId=sec-close-test');
        UI.rfb._updateConnectionState('connected');
        setTestSearch('');
        UI.connectFinished({});
        expect(UI.rfb._display.screens.length).to.equal(2);
        expect(UI._loadDisplayProfile().secondaries.length).to.equal(1);

        // 2. Real Primary window close (pagehide without subsequent probe): closes Secondary after 500ms AND preserves profile!
        const secUnregSpy2 = sinon.spy(ScreenUI.rfb, '_unregisterSecondaryDisplay');
        UI._handlePrimaryUnload();
        clock.tick(499);
        expect(secClosedCount).to.equal(0);
        clock.tick(2);
        expect(secClosedCount).to.equal(1);
        expect(secPopup.closed).to.equal(true);
        expect(secUnregSpy2.calledOnce).to.equal(false);
        expect(UI._loadDisplayProfile().secondaries.length).to.equal(1);
        expect(UI._loadDesiredSecondaries().count).to.equal(1);
        secUnregSpy2.restore();

        // Simulate closed secondary window's JS context being gone before next Primary connect
        ScreenUI.screen = {};
        ScreenUI.screenID = null;
        ScreenUI.autoReattach = false;
        ScreenUI._cachedWindowId = null;

        // 3. Reconnect Primary restores Secondary, and closing Secondary while Primary stays open removes it from localStorage & Displays
        const reopenedPopups = [];
        overrideProp(window, 'open', () => {
            const win = { closed: false, screenLeft: 1920, screenTop: 0, outerWidth: 1920, outerHeight: 1080, innerWidth: 1920, innerHeight: 1044, screen: mon2 };
            reopenedPopups.push(win);
            return win;
        });
        UI.connect({ type: 'click' });
        rfbs.push(UI.rfb);
        clock.tick();
        stubConnectedRfbSocket(UI.rfb);
        UI.rfb._updateConnectionState('connected');
        UI.connectFinished({});
        expect(reopenedPopups.length).to.equal(1);

        const reopenedWinId = Array.from(UI.displayWindows.keys()).find(k => k !== 'primary');
        setTestSearch(`?windowId=${reopenedWinId}`);
        ScreenUI.connect();
        rfbs.push(ScreenUI.rfb);
        ScreenUI.connectFinished({});
        setTestSearch('');
        expect(UI.rfb._display.screens.length).to.equal(2);
        expect(UI._loadDisplayProfile().secondaries.length).to.equal(1);

        // Secondary closes while Primary is connected
        const ch = new BroadcastChannel(UI.rfb.connectionID);
        UI.displayWindows.get(reopenedWinId).closed = true;
        ScreenUI.disconnect(true);
        ch.postMessage({ eventType: 'secondaryclosed', windowId: reopenedWinId });
        ch.close();
        clock.tick(250);

        expect(UI.rfb._display.screens.length).to.equal(1);
        expect(UI._loadDesiredSecondaries().count).to.equal(0);
        expect(UI._loadDisplayProfile().secondaries.length).to.equal(0);
    });

    it('should persist enable_hidpi and resize settings across PWA reloads even when URL defaults are present', function () {
        setupConnectionSettings();
        setTestSearch('?path=vnc/websockify&resize=remote&enable_hidpi=true');
        UI.initSettings();
        expect(UI.getSetting('enable_hidpi')).to.equal(true);
        expect(UI.getSetting('resize')).to.equal('remote');

        UI.connect({ type: 'click' });
        rfbs.push(UI.rfb);
        clock.tick();
        stubConnectedRfbSocket(UI.rfb);
        UI.rfb._updateConnectionState('connected');
        UI.connectFinished({});

        // User toggles Native Resolution (enable_hidpi) off and Scaling Mode to 'scale'
        const hiDpiEl = document.getElementById('noVNC_setting_enable_hidpi');
        hiDpiEl.checked = false;
        UI.saveSetting('enable_hidpi');
        UI.enableHiDpi();

        UI.forceSetting('resize', 'scale', false);
        UI.applyResizeMode();

        const profile = UI._loadDisplayProfile();
        expect(profile).to.not.equal(null);
        expect(profile.settings).to.deep.equal({
            enableHiDpi: false,
            resize: 'scale',
        });

        // Disconnect and simulate reloading the PWA with the same manifest start_url query params
        UI.disconnect();
        UI.disconnectFinished({ detail: { clean: true } });
        setTestSearch('?path=vnc/websockify&resize=remote&enable_hidpi=true');
        UI.initSettings();

        expect(UI.getSetting('enable_hidpi')).to.equal(false);
        expect(UI.getSetting('resize')).to.equal('scale');
        expect(document.getElementById('noVNC_setting_enable_hidpi').checked).to.equal(false);

        // Changing Scaling Mode while disconnected must still persist across PWA reloads
        UI.forceSetting('resize', 'off', false);
        UI.applyResizeMode();
        expect(UI._loadDisplayProfile().settings.resize).to.equal('off');
        setTestSearch('?path=vnc/websockify&resize=remote&enable_hidpi=true');
        UI.initSettings();
        expect(UI.getSetting('resize')).to.equal('off');
        setTestSearch('');
    });

    it('should preserve non-overlapping primary and secondary desktop coordinates during partial popup blocks', function () {
        setupConnectionSettings();
        const profileKey = UI._getDisplayProfileKey();
        const desiredKey = UI._getDesiredSecondariesKey();
        const monLeft = { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'Left' };
        const monCenter = { availLeft: 1920, availTop: 0, availWidth: 2560, availHeight: 1440, width: 2560, height: 1440, label: 'Center' };
        const monRight = { availLeft: 4480, availTop: 0, availWidth: 1920, availHeight: 1080, width: 1920, height: 1080, label: 'Right' };
        overrideProp(window, 'screen', { ...monCenter, isExtended: true });
        UI.screenDetails = { screens: [monLeft, monCenter, monRight], currentScreen: monCenter };

        // Simulate saved 3-monitor layout: secLeft(0,0), primary(1920,0), secRight(4480,0)
        // where secLeft was popup-blocked and secRight is live at (2560, 0) in 2-screen server coords
        UI.savedServerScreens = { primaryServerScreenId: 0, knownServerScreenIds: [0, 1, 2] };
        UI._blockedDesiredSecondaries = {
            count: 1,
            windows: [{
                windowId: 'sec-left',
                targetBounds: { left: 0, top: 0, width: 1920, height: 1080, innerWidth: 1920, innerHeight: 1044, isMaximized: true },
            }],
            layout: {
                primary: { x: 1920, y: 0, serverWidth: 2560, serverHeight: 1404 },
                'sec-left': { x: 0, y: 0, serverWidth: 1920, serverHeight: 1044 },
                'sec-right': { x: 4480, y: 0, serverWidth: 1920, serverHeight: 1044 },
            },
            updatedAt: Date.now(),
        };
        UI.registeredWindows = new Map([['primary', 'primary'], ['srv-right', 'sec-right']]);
        UI.displayWindows = new Map([
            ['primary', 'primary'],
            ['sec-right', { closed: false, screenLeft: 4480, screenTop: 0, outerWidth: 1920, outerHeight: 1080, innerWidth: 1920, innerHeight: 1044, screen: monRight }],
        ]);
        const mockPlan = {
            screens: [
                { screenID: 'primary', x: 0, y: 0, serverWidth: 2560, serverHeight: 1404, pixelRatio: 1 },
                { screenID: 'srv-right', x: 2560, y: 0, serverWidth: 1920, serverHeight: 1044, pixelRatio: 1 },
            ],
        };
        UI._saveDisplayProfileFromPlan(mockPlan, new Map([['primary', { x: 0, y: 0 }], ['sec-right', { x: 2560, y: 0 }]]));

        const savedProfile = JSON.parse(window.localStorage.getItem(profileKey));
        const savedDesired = JSON.parse(window.localStorage.getItem(desiredKey));
        expect(savedProfile.primary.desktop.x).to.equal(1920);
        expect(savedDesired.layout.primary.x).to.equal(1920);
        expect(savedDesired.layout['sec-left'].x).to.equal(0);
        expect(savedDesired.layout['sec-right'].x).to.equal(4480);
    });

    it('should build secondary URL from restored display settings, guard SecurityError storage, ignore transient (0,0) alive bounds, and ignore foreign primary_active during unload', function () {
        setupConnectionSettings();
        setTestSearch('?path=vnc/websockify&resize=remote&enable_hidpi=true');
        const profileKey = UI._getDisplayProfileKey();
        window.localStorage.setItem(profileKey, JSON.stringify({
            version: 1,
            updatedAt: Date.now(),
            settings: { enableHiDpi: false, resize: 'scale' },
            primary: null,
            secondaries: [],
        }));
        UI.initSettings();
        UI.rfb = undefined;
        const secUrl = new URL(UI._buildSecondaryUrl('sec-test-1', { left: 1920, top: 0, width: 1920, height: 1080 }, true));
        expect(secUrl.searchParams.get('enable_hidpi')).to.equal('false');
        expect(secUrl.searchParams.get('resize')).to.equal('scale');
        setTestSearch('');

        // Guarded localStorage when SecurityError is thrown
        const origLS = Object.getOwnPropertyDescriptor(window, 'localStorage');
        overrideProp(window, 'localStorage', {
            getItem() { throw new Error('SecurityError'); },
            setItem() { throw new Error('SecurityError'); },
            removeItem() { throw new Error('SecurityError'); },
        });
        let storageThrew = false;
        try {
            UI._capturePrimaryWindowBounds();
            ScreenUI._readWindowBounds();
            UI._removeWindowFromDesiredSecondaries('sec-1');
            UI._onServerScreensChanged({ detail: { primaryServerScreenId: 0, knownServerScreenIds: [0] } });
        } catch (err) {
            storageThrew = true;
        }
        expect(storageThrew).to.equal(false);
        expect(UI._loadDisplayProfile()).to.equal(null);
        expect(UI._restorePrimaryWindowState(false)).to.equal(false);
        if (origLS) {
            Object.defineProperty(window, 'localStorage', origLS);
        }

        // Transient (0,0) secondary_alive must not clobber non-(0,0) target bounds for an open window
        UI.displayWindows = new Map([['primary', 'primary'], ['sec-open-1', { closed: false }]]);
        UI.windowTargetBounds = new Map([['sec-open-1', { left: -1920, top: 0, width: 1920, height: 1080 }]]);
        UI._presence._onSecondaryAlive({
            windowId: 'sec-open-1',
            targetBounds: { left: 0, top: 0, width: 800, height: 600 },
        });
        expect(UI.windowTargetBounds.get('sec-open-1').left).to.equal(-1920);

        // Multi-primary: foreign primary_active must NOT cancel Primary A's primary_unloading timer
        const origScreenRfb = ScreenUI.rfb;
        ScreenUI.rfb = { disconnect() {}, removeEventListener() {} };
        ScreenUI._registrationConfirmed = true;
        ScreenUI.lastPrimaryScreenID = 'primary-A';
        ScreenUI._terminatingFromPrimary = false;
        let closedWin = false;
        const origClose = window.close;
        overrideProp(window, 'close', () => { closedWin = true; });
        ScreenUI.handleControlMessage({
            data: { eventType: 'primary_unloading', primaryScreenID: 'primary-A', sessionScope: ScreenUI._getSessionScope() },
        });
        ScreenUI.handleControlMessage({
            data: { eventType: 'primary_active', primaryScreenID: 'primary-B', sessionScope: ScreenUI._getSessionScope() },
        });
        clock.tick(550);
        expect(closedWin).to.equal(true);
        ScreenUI.rfb = origScreenRfb;
        overrideProp(window, 'close', origClose);
    });

    it('should cover windowBoundsSignature, applyWindowBoundsToWindow, readLocalStorageItem fallback, _isTransientZeroOrigin, and mergeWithExisting layout alignment', function () {
        // windowBoundsSignature
        expect(windowBoundsSignature(null)).to.equal('');
        expect(windowBoundsSignature({
            left: 10, top: 20, width: 1280, height: 800, innerWidth: 1280, innerHeight: 740,
        })).to.equal('10,20,1280,800,1280,740');

        // applyWindowBoundsToWindow: chrome-compensated inner resize when not maximized
        const resizeCalls = [];
        const moveCalls = [];
        const mockWin = {
            screenLeft: 0, screenTop: 0, outerWidth: 1200, outerHeight: 800,
            innerWidth: 1200, innerHeight: 740, screen: { availLeft: 0, availTop: 0 },
            moveTo(x, y) { moveCalls.push([x, y]); this.screenLeft = x; this.screenTop = y; },
            resizeTo(w, h) { resizeCalls.push([w, h]); this.outerWidth = w; this.outerHeight = h; this.innerWidth = w; this.innerHeight = h - 60; },
        };
        const res1 = applyWindowBoundsToWindow(mockWin, {
            left: 100, top: 50, width: 1200, height: 800, innerWidth: 1200, innerHeight: 760, isMaximized: false,
        });
        expect(res1.didMove).to.equal(true);
        expect(res1.didResize).to.equal(true);
        expect(resizeCalls[resizeCalls.length - 1]).to.deep.equal([1200, 820]);

        // applyWindowBoundsToWindow: skipInnerIfMaximized skips inner chrome resize when maximized
        const maxCalls = [];
        const mockMaxWin = {
            screenLeft: 0, screenTop: 0, outerWidth: 1920, outerHeight: 1080,
            innerWidth: 1920, innerHeight: 1020, screen: { availLeft: 0, availTop: 0 },
            moveTo() {},
            resizeTo(w, h) { maxCalls.push([w, h]); },
        };
        applyWindowBoundsToWindow(mockMaxWin, {
            left: 0, top: 0, width: 1920, height: 1080, innerWidth: 1920, innerHeight: 1044, isMaximized: true,
        }, { skipInnerIfMaximized: true });
        expect(maxCalls.length).to.equal(0);

        // readLocalStorageItem fallback on SecurityError
        const origLS = Object.getOwnPropertyDescriptor(window, 'localStorage');
        overrideProp(window, 'localStorage', {
            getItem() { throw new Error('SecurityError'); },
        });
        expect(readLocalStorageItem('anyKey', 'fallbackVal')).to.equal('fallbackVal');
        if (origLS) {
            Object.defineProperty(window, 'localStorage', origLS);
        }

        // UI._isTransientZeroOrigin & _getOpenWindowRects fallback to targetBounds
        const transientPopup = {
            closed: false, screenLeft: 0, screenTop: 0, outerWidth: 800, outerHeight: 600,
            screen: { left: 0, top: 0, availLeft: 0, availTop: 0 },
        };
        UI.displayWindows = new Map([['primary', 'primary'], ['sec-tz', transientPopup]]);
        UI.windowTargetBounds = new Map([['sec-tz', { left: 1920, top: 0, width: 1920, height: 1080 }]]);
        expect(UI._isTransientZeroOrigin(transientPopup, transientPopup.screen, UI.windowTargetBounds.get('sec-tz'))).to.equal(true);
        const openRects = UI._getOpenWindowRects(null);
        expect(openRects.some(r => r.left === 1920 && r.width === 800)).to.equal(true);

        // mergeWithExisting in _restoreDesiredSecondaryMonitors aligns active subset to desired.layout.primary
        UI.savedMonitorLayout = new Map([['primary', { x: 0, y: 0 }], ['sec-right', { x: 2560, y: 0 }]]);
        UI.savedMonitorDimensions = new Map([
            ['primary', { serverWidth: 2560, serverHeight: 1404 }],
            ['sec-right', { serverWidth: 1920, serverHeight: 1044 }],
        ]);
        overrideProp(window, 'open', () => ({ closed: false }));
        const openedMerged = UI._restoreDesiredSecondaryMonitors({
            count: 1,
            windows: [{ windowId: 'sec-left', targetBounds: { left: 0, top: 0, width: 1920, height: 1080 } }],
            layout: {
                primary: { x: 1920, y: 0, serverWidth: 2560, serverHeight: 1404 },
                'sec-left': { x: 0, y: 0, serverWidth: 1920, serverHeight: 1044 },
            },
        }, true);
        expect(openedMerged).to.equal(1);
        expect(UI.savedMonitorLayout.get('primary').x).to.equal(1920);
        expect(UI.savedMonitorLayout.get('sec-right').x).to.equal(4480);
        const restoredLeft = Array.from(UI.savedMonitorLayout.entries()).find(([k]) => k !== 'primary' && k !== 'sec-right');
        expect(restoredLeft[1].x).to.equal(0);
    });
});
