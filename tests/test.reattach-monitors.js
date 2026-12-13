/* global globalThis */
const expect = chai.expect;

import RFB from '../core/rfb.js';
import KasmVideoDecoder from '../core/decoders/kasmvideo.js';
import { encodings } from '../core/encodings.js';
import {
    MAX_VIDEO_SCREEN_ID,
    deriveConnectionID,
    isValidVideoScreenId,
    normalizeAntiAliasing,
    normalizeBooleanSetting,
    normalizeIntSetting,
    normalizeResizeMode,
    normalizeServerScreenId,
    normalizeWaylandRect,
    compactMonitorRects,
    computeMonitorBounds,
    sanitizeServerScreenIds,
    validateDesktopLayout,
} from '../core/util/multi-monitor.js';
import UI from '../app/ui.js';
import { SecondaryPresenceTracker } from '../app/secondary-presence.js';
import ScreenUI from '../app/ui_screen.js';
import FakeWebSocket from './fake.websocket.js';

describe('Multi-Monitor Disconnect, Auto-Reattach, and Layout Restoration', function () {
    "use strict";

    let clock;
    let raf;
    let realSetTimeout;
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
        ensureEl('noVNC_container');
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
        ]) {
            ensureEl('noVNC_setting_' + key, 'input');
        }
        ensureEl('noVNC_displays');
        ensureEl('noVNC_connection_stats');
        ensureEl('noVNC_fps_chart');
        ensureEl('noVNC_rtt_chart');
        ensureEl('noVNC_jitter_chart');
        ensureEl('noVNC_bandwidth_chart');
        if (typeof SharedWorker === 'undefined' && typeof globalThis !== 'undefined') {
            overrideProp(globalThis, 'SharedWorker', class MockSharedWorker {
                constructor() {
                    this.port = {
                        start() {},
                        postMessage() {},
                        close() {},
                        onmessage: null,
                    };
                }
            });
        }
    }

    function nextTick() {
        return new Promise(r => realSetTimeout(r, 0));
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

            addEventListener(type, fn) {
                if (type === 'message') {
                    this._listeners.add(fn);
                }
            }

            removeEventListener(type, fn) {
                if (type === 'message') {
                    this._listeners.delete(fn);
                }
            }

            postMessage(data) {
                if (this._closed) {
                    throw new Error(`BroadcastChannel ${this.name} is closed`);
                }
                const peers = Array.from(channelsByName.get(this.name) || []);
                for (const peer of peers) {
                    if (peer === this || peer._closed) continue;
                    const event = { data: structuredCloneSafe(data) };
                    for (const fn of Array.from(peer._listeners)) {
                        fn(event);
                    }
                    if (typeof peer.onmessage === 'function') {
                        peer.onmessage(event);
                    }
                }
            }

            close() {
                this._closed = true;
                this._listeners.clear();
                const set = channelsByName.get(this.name);
                if (set) {
                    set.delete(this);
                }
            }
        }

        return { MockBroadcastChannel, channelsByName };
    }

    function structuredCloneSafe(val) {
        if (val === null || typeof val !== 'object') return val;
        if (val instanceof ArrayBuffer) return val.slice(0);
        if (ArrayBuffer.isView(val)) {
            return new val.constructor(val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength));
        }
        if (Array.isArray(val)) return val.map(structuredCloneSafe);
        const out = {};
        for (const k of Object.keys(val)) {
            out[k] = structuredCloneSafe(val[k]);
        }
        return out;
    }

    function makePrimaryRFB(width = 1920, height = 1080) {
        const touchInput = document.createElement('textarea');
        touchInput.id = 'noVNC_keyboardinput';
        const host = document.createElement('div');
        Object.defineProperty(host, 'offsetWidth', { value: width, configurable: true });
        Object.defineProperty(host, 'offsetHeight', { value: height, configurable: true });
        host.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
        container.appendChild(host);

        const rfb = new RFB(host, touchInput, 'wss://host:8444/websockify', {}, undefined, true);
        clock.tick();
        rfb._sock._websocket._open();
        rfb._fbWidth = width;
        rfb._fbHeight = height;
        rfb._fbDepth = 24;
        rfb._supportsSetDesktopSize = true;
        rfb._resizeSession = true;
        rfb._screenSize();
        rfb._updateConnectionState('connected');
        rfbs.push(rfb);
        return rfb;
    }

    function makeSecondaryRFB(width = 1280, height = 720) {
        const touchInput = document.createElement('textarea');
        touchInput.id = 'noVNC_keyboardinput';
        const host = document.createElement('div');
        Object.defineProperty(host, 'offsetWidth', { value: width, configurable: true });
        Object.defineProperty(host, 'offsetHeight', { value: height, configurable: true });
        host.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
        container.appendChild(host);

        const rfb = new RFB(host, touchInput, '', {}, undefined, false);
        rfb._resizeSession = true;
        rfbs.push(rfb);
        return rfb;
    }

    beforeEach(function () {
        FakeWebSocket.replace();
        ensureTestDomFixtures();
        realSetTimeout = window.setTimeout;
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
        if (UI._presenceInstance) {
            UI._presenceInstance.dispose();
            UI._presenceInstance = null;
        }
        UI._saveBlockedDesiredSecondaries(null);
        UI._pendingManualRestoreHint = false;
        ScreenUI._cachedSessionScope = null;
        UI.rfb = undefined;
        UI.monitors = [];
        UI.sortedMonitors = [];
        UI.registeredWindows = new Map([['primary', 'primary']]);
        UI.displayWindows = new Map([['primary', 'primary']]);
        UI.windowTargetBounds.clear();
        UI.savedMonitorLayout.clear();
        UI.savedServerScreens = { primaryServerScreenId: null, knownServerScreenIds: [] };
        UI._restoringMonitorLayout = false;
        try { window.sessionStorage?.clear(); } catch (e) { /* ignore storage unavailable */ }
        try { window.localStorage?.clear(); } catch (e) { /* ignore storage unavailable */ }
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
        UI.rfb = undefined;
        UI.connected = false;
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

    it('should guard secondarydisconnected to primary and close _controlChannel on disconnect', function () {
        const primary = makePrimaryRFB();
        const secondary1 = makeSecondaryRFB();
        const secondary2 = makeSecondaryRFB();

        secondary1.attachSecondaryDisplay(null);
        secondary2.attachSecondaryDisplay(null);

        const eventsOnSecondary2 = [];
        const observerChannel = new BroadcastChannel(primary.connectionID);
        observerChannel.addEventListener('message', (ev) => {
            eventsOnSecondary2.push(ev.data.eventType);
        });

        // Disconnecting a single secondary must NOT broadcast secondarydisconnected
        secondary1.disconnect(true);
        expect(eventsOnSecondary2).to.include('unregister');
        expect(eventsOnSecondary2).to.not.include('secondarydisconnected');
        expect(secondary1._controlChannel).to.be.null;

        // Disconnecting primary MUST broadcast secondarydisconnected
        primary.disconnect();
        expect(eventsOnSecondary2).to.include('secondarydisconnected');
        expect(primary._controlChannel).to.be.null;
        observerChannel.close();

        // Guarded teardown handles partial channel/display stubs without throwing
        secondary1._controlChannel = {};
        secondary1._boundHandleControlMessage = () => {};
        const displayDispose = secondary1._display.constructor.prototype.dispose;
        secondary1._display = { dispose: displayDispose, clear() {} };
        secondary1._disconnect();
        expect(secondary1._controlChannel).to.be.null;
        secondary1._matchesSessionScope = null;
        secondary1._handleControlMessage({ data: { eventType: 'screenRegistrationConfirmed', args: ['s1', 1] } });
    });

    it('should not send unregister when secondary disconnects due to primary disconnect', function () {
        const primary = makePrimaryRFB();
        const secondary = makeSecondaryRFB();
        secondary.attachSecondaryDisplay(null);

        const seenEvents = [];
        const spyChannel = new BroadcastChannel(primary.connectionID);
        spyChannel.addEventListener('message', ev => seenEvents.push(ev.data.eventType));

        // Primary disconnect notifies secondaries
        secondary.disconnect(false);
        expect(seenEvents).to.not.include('unregister');
        expect(secondary._rfbConnectionState).to.equal('disconnected');
        spyChannel.close();
    });

    it('should broadcast primaryconnected and complete reattach with confirmation and encodings', function () {
        const primary = makePrimaryRFB(1920, 1080);
        const secondary = makeSecondaryRFB(1280, 720);

        const firstScreen = secondary.attachSecondaryDisplay(null);
        expect(primary._display.screens.length).to.equal(2);
        expect(secondary._display.screenIndex).to.equal(1);

        // Simulate primary disconnect, then secondary disconnect without unregistering
        primary.disconnect();
        secondary.disconnect(false);

        // Reconnect primary
        const primary2 = makePrimaryRFB(1920, 1080);
        const sendEncodingsSpy = sinon.spy(primary2, '_sendEncodings');
        const reattachedEvents = [];
        primary2.addEventListener('screenregistered', e => reattachedEvents.push(e.detail));

        // Reattach secondary with preserved prior coordinates
        const secondary2 = makeSecondaryRFB(1280, 720);
        const priorScreen = { ...firstScreen, x: 1920, y: 240 };
        const newScreen = secondary2.reattachSecondaryDisplay(priorScreen, null);

        // reattachSecondaryDisplay must return the new RFB's screen, not the stale arg
        expect(newScreen).to.not.equal(priorScreen);
        expect(newScreen.screenID).to.equal(secondary2._display.screenID);

        // Primary should have added the reattached screen at (1920, 240), confirmed it, and resent encodings
        expect(primary2._display.screens.length).to.equal(2);
        expect(primary2._display.screens[1].x).to.equal(1920);
        expect(primary2._display.screens[1].y).to.equal(240);
        expect(primary2._display.screens[1].y2).to.equal(240 + 720);
        expect(sendEncodingsSpy.calledOnce).to.equal(true);
        expect(secondary2._display.screenIndex).to.equal(1);
        expect(secondary2._display.screens[0].x).to.equal(1920);
        expect(secondary2._display.screens[0].y).to.equal(240);
        expect(reattachedEvents.length).to.equal(1);
        expect(reattachedEvents[0].reattach).to.equal(true);
    });

    it('should preserve custom (x, y) in Display.addScreen when preservePosition is true and normalize on removeScreen', function () {
        const primary = makePrimaryRFB(1920, 1080);
        const d = primary._display;

        // Initial add (preservePosition = false) pushes to far right with y=0
        const idx1 = d.addScreen('sec-1', 1280, 720, 1, 720, 1280, 1, 1280, 720, 0, 0, 'win-1', false);
        expect(idx1).to.equal(1);
        expect(d.screens[1].x).to.equal(1920);
        expect(d.screens[1].y).to.equal(0);

        // Remove and re-add with preservePosition = true and custom (x, y)
        expect(d.removeScreen('sec-1')).to.equal(true);
        const idx2 = d.addScreen('sec-2', 1280, 720, 1, 720, 1280, 1, 1280, 720, 500, 1080, 'win-1', true);
        expect(idx2).to.equal(1);
        expect(d.screens[1].x).to.equal(500);
        expect(d.screens[1].y).to.equal(1080);
        expect(d.screens[1].x2).to.equal(1780);
        expect(d.screens[1].y2).to.equal(1800);

        // Shift primary right via applyScreenPlan (secondary on left)
        const changed = d.applyScreenPlan({
            screens: [
                { screenID: d.screenID, x: 1280, y: 0 },
                { screenID: 'sec-2', x: 0, y: 0 },
            ]
        });
        expect(changed).to.equal(true);
        expect(d.screens[0].x).to.equal(1280);
        expect(d.screens[1].x).to.equal(0);

        // Removing the left secondary should normalize primary back to (0, 0)
        expect(d.removeScreen('sec-2')).to.equal(true);
        expect(d.screens[0].x).to.equal(0);
        expect(d.screens[0].y).to.equal(0);
    });

    it('should relay Canvas2D rects and encoded H.264 frames cleanly after reattach', async function () {
        const primary = makePrimaryRFB(1920, 1080);
        const secondary = makeSecondaryRFB(1280, 720);

        const s1 = secondary.attachSecondaryDisplay(null);
        // Drain SharedWorker MessagePort handoff
        for (let i = 0; i < 6; i++) await nextTick();
        clock.tick(10);

        // Disconnect primary & secondary
        primary.disconnect();
        secondary.disconnect(false);

        // Reconnect primary & reattach secondary
        const primary2 = makePrimaryRFB(1920, 1080);
        const secondary2 = makeSecondaryRFB(1280, 720);
        secondary2.reattachSecondaryDisplay({ ...s1, x: 1920, y: 120 }, null);
        for (let i = 0; i < 6; i++) await nextTick();
        clock.tick(10);

        // Verify BroadcastChannel Canvas2D rect relay to reattached secondary
        const fillSpy = sinon.spy(secondary2._display._renderer, 'fillRect');
        primary2._display.fillRect(1930, 150, 40, 30, [255, 0, 0], 1, false);
        primary2._display.flip(1, 2);
        clock.tick(20);
        expect(fillSpy.calledOnce).to.equal(true);
        expect(fillSpy.firstCall.args.slice(0, 4)).to.deep.equal([10, 30, 40, 30]);

        // Verify SharedWorker encodedFramePort relay for H.264 frames after reattach using real _handleEncodedFrame
        expect(primary2._display.screens[1].encodedFramePort).to.not.be.null;
        expect(secondary2._display._encodedFramePort).to.not.be.null;

        const decodedCalls = [];
        const origVideoDecoder = window.VideoDecoder;
        const origEncodedChunk = window.EncodedVideoChunk;
        window.EncodedVideoChunk = class MockEncodedVideoChunk {
            constructor(init) { Object.assign(this, init); }
        };
        window.VideoDecoder = class MockVideoDecoder {
            constructor({ output }) { this._output = output; }
            configure() {}
            decode(chunk) {
                decodedCalls.push(chunk);
                this._output({
                    timestamp: chunk.timestamp,
                    displayWidth: 640,
                    displayHeight: 480,
                    codedWidth: 640,
                    codedHeight: 480,
                    close() {}
                });
            }
            close() {}
        };
        if (typeof globalThis !== 'undefined') {
            globalThis.EncodedVideoChunk = window.EncodedVideoChunk;
            globalThis.VideoDecoder = window.VideoDecoder;
        }
        const drawVideoSpy = sinon.spy(secondary2._display, 'drawVideoFrame');
        try {
            const decoder = new KasmVideoDecoder(primary2, primary2._display);
            const payload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);
            const sock = {
                rQwait() { return false; },
                rQshift8() { return 0; },
                rQshift32() { return 0; },
                rQshiftBytes() { return new Uint8Array(0); }
            };
            decoder._readData = () => [1, encodings.pseudoEncodingStreamingModeAVC, payload];
            const ok = decoder._processVideoFrameRect(1, 1, 1940, 140, 640, 480, sock, primary2._display, 24, 2);
            expect(ok).to.equal(true);
            for (let i = 0; i < 6; i++) await nextTick();
            expect(decodedCalls.length).to.equal(1);
            expect(drawVideoSpy.calledOnce).to.equal(true);
            expect(drawVideoSpy.firstCall.args.slice(1, 5)).to.deep.equal([20, 20, 640, 480]);
        } finally {
            window.VideoDecoder = origVideoDecoder;
            window.EncodedVideoChunk = origEncodedChunk;
            if (typeof globalThis !== 'undefined') {
                globalThis.VideoDecoder = origVideoDecoder;
                globalThis.EncodedVideoChunk = origEncodedChunk;
            }
        }
    });

    it('should restore custom arranged (x, y) layouts including shifted primary in UI on reconnect', function () {
        // Set up Displays canvas dimensions (12x scale preview canvas)
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 600;
        mmCanvas.height = 400;

        UI.savedMonitorLayout.clear();
        window.sessionStorage.clear();
        UI.registeredWindows = new Map([['primary', 'primary']]);
        UI.displayWindows = new Map([['primary', 'primary'], ['win-left', { closed: false }], ['win-right', { closed: false }]]);

        // Initial connect: Primary 1920x1080 + Secondary Left 1280x720 + Secondary Right 1600x900
        const primary1 = makePrimaryRFB(1920, 1080);
        UI.rfb = primary1;
        primary1.addEventListener('screenregistered', UI.screenRegistered);

        primary1._display.addScreen('s-left-1', 1280, 720, 1, 720, 1280, 1, 1280, 720, 0, 0, 'win-left', false);
        primary1._display.addScreen('s-right-1', 1600, 900, 1, 900, 1600, 1, 1600, 900, 0, 0, 'win-right', false);

        // User arranges: Secondary Left at (0, 0), Primary shifted to (1280, 0), Secondary Right at (3200, 180)
        const arrangedPlan = {
            serverWidth: 4800,
            serverHeight: 1080,
            screens: [
                { screenID: primary1._display.screenID, serverWidth: 1920, serverHeight: 1080, x: 1280, y: 0 },
                { screenID: 's-left-1', serverWidth: 1280, serverHeight: 720, x: 0, y: 0 },
                { screenID: 's-right-1', serverWidth: 1600, serverHeight: 900, x: 3200, y: 180 },
            ]
        };
        UI.initMonitors(arrangedPlan);
        UI.setScreenPlan();

        expect(UI.savedMonitorLayout.get('primary')).to.deep.equal({ x: 1280, y: 0 });
        expect(UI.savedMonitorLayout.get('win-left')).to.deep.equal({ x: 0, y: 0 });
        expect(UI.savedMonitorLayout.get('win-right')).to.deep.equal({ x: 3200, y: 180 });

        // Disconnect primary (simulate timeout)
        primary1.disconnect();
        UI.rfb = undefined;
        UI.monitors = [];
        UI.sortedMonitors = [];

        // Reconnect primary (fresh RFB, Primary starts at (0, 0))
        const primary2 = makePrimaryRFB(1920, 1080);
        UI.rfb = primary2;
        UI.registeredWindows = new Map([['primary', 'primary']]);
        primary2.addEventListener('screenregistered', UI.screenRegistered);

        // Staggered reattach: win-right reattaches BEFORE win-left!
        const secRight = makeSecondaryRFB(1600, 900);
        setTestSearch('?windowId=win-right');
        secRight.reattachSecondaryDisplay({ screenID: 'old-r', x: 3200, y: 180 }, null);
        setTestSearch('');
        // Temporarily normalized to [primary (0,0), win-right (1920,180)], WITHOUT clobbering savedMonitorLayout
        expect(primary2._display.screens[0].x).to.equal(0);
        expect(primary2._display.screens[1].x).to.equal(1920);
        expect(primary2._display.screens[1].y).to.equal(180);
        expect(UI.savedMonitorLayout.get('primary')).to.deep.equal({ x: 1280, y: 0 });

        // Now win-left reattaches (simulate windowId via direct reattach message)
        const secLeft = makeSecondaryRFB(1280, 720);
        setTestSearch('?windowId=win-left');
        secLeft.reattachSecondaryDisplay({ screenID: 'old-l', x: 0, y: 0 }, null);
        setTestSearch('');

        // Full 3-monitor layout must be accurately restored: win-left (0,0), primary (1280,0), win-right (3200,180)
        expect(primary2._display.screens[0].x).to.equal(1280);
        expect(primary2._display.screens[0].y).to.equal(0);
        expect(primary2._display.screens[1].x).to.equal(3200);
        expect(primary2._display.screens[1].y).to.equal(180);
        expect(primary2._display.screens[2].x).to.equal(0);
        expect(primary2._display.screens[2].y).to.equal(0);

        // Also test ScreenUI control channel resilience and auto-reattach
        ScreenUI.rfb = null;
        ScreenUI.screen = {};
        ScreenUI.screenID = null;
        ScreenUI.autoReattach = false;
        ScreenUI.lastPrimaryScreenID = null;
        if (ScreenUI.controlChannel) {
            ScreenUI.controlChannel.close();
            ScreenUI.controlChannel = null;
        }
        setTestSearch('?windowId=win-screenui');
        ScreenUI.connect();
        expect(ScreenUI.autoReattach).to.equal(true);
        const initialScreenId = ScreenUI.screenID;
        expect(primary2._display.screens.length).to.equal(4);

        // Primary disconnects -> ScreenUI stays listening on controlChannel and clears UI.rfb without unregistering
        primary2.disconnect();
        expect(ScreenUI.rfb).to.be.null;
        expect(ScreenUI.controlChannel).to.not.be.null;
        expect(ScreenUI.autoReattach).to.equal(true);

        // Primary reconnects -> automatically broadcasts primaryconnected -> ScreenUI auto-reattaches!
        const primary3 = makePrimaryRFB(1920, 1080);
        expect(ScreenUI.rfb).to.not.be.null;
        expect(ScreenUI.screenID).to.not.equal(initialScreenId);
        expect(primary3._display.screens.length).to.equal(2);
        expect(ScreenUI.lastPrimaryScreenID).to.equal(primary3._display.screenID);

        setTestSearch('');
        ScreenUI.disconnect(false);
        if (ScreenUI.controlChannel) {
            ScreenUI.controlChannel.close();
            ScreenUI.controlChannel = null;
        }
    });

    it('should handle above/below layout, partial reattach, unregister pruning, and multi-cycle reconnects', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 600;
        mmCanvas.height = 400;

        UI.savedMonitorLayout.clear();
        window.sessionStorage.clear();
        UI.registeredWindows = new Map([['primary', 'primary']]);
        UI.displayWindows = new Map([['primary', 'primary'], ['win-top', { closed: false }], ['win-bottom', { closed: false }]]);

        const primary1 = makePrimaryRFB(1920, 1080);
        UI.rfb = primary1;
        primary1.addEventListener('screenregistered', UI.screenRegistered);

        primary1._display.addScreen('s-top', 1280, 720, 1, 720, 1280, 1, 1280, 720, 0, 0, 'win-top', false);
        primary1._display.addScreen('s-bot', 1280, 720, 1, 720, 1280, 1, 1280, 720, 0, 0, 'win-bottom', false);

        // Arrange: win-top at (0, 0), Primary at (0, 720), win-bottom at (200, 1800)
        UI.initMonitors({
            serverWidth: 1920,
            serverHeight: 2520,
            screens: [
                { screenID: primary1._display.screenID, serverWidth: 1920, serverHeight: 1080, x: 0, y: 720 },
                { screenID: 's-top', serverWidth: 1280, serverHeight: 720, x: 0, y: 0 },
                { screenID: 's-bot', serverWidth: 1280, serverHeight: 720, x: 200, y: 1800 },
            ]
        });
        UI.setScreenPlan();

        expect(UI.savedMonitorLayout.get('primary')).to.deep.equal({ x: 0, y: 720 });
        expect(UI.savedMonitorLayout.get('win-top')).to.deep.equal({ x: 0, y: 0 });
        expect(UI.savedMonitorLayout.get('win-bottom')).to.deep.equal({ x: 200, y: 1800 });

        // Cycle 1: disconnect & reconnect ONLY win-bottom (win-top closed while disconnected)
        primary1.disconnect();
        UI.rfb = undefined;
        const primary2 = makePrimaryRFB(1920, 1080);
        UI.rfb = primary2;
        UI.registeredWindows = new Map([['primary', 'primary']]);
        primary2.addEventListener('screenregistered', UI.screenRegistered);

        const secBot = makeSecondaryRFB(1280, 720);
        setTestSearch('?windowId=win-bottom');
        secBot.reattachSecondaryDisplay({ screenID: 'old-bot', x: 200, y: 1800 }, null);
        setTestSearch('');

        // Normalized active subset [primary (0, 720), win-bottom (200, 1800)] -> [(0, 0), (200, 1080)]
        expect(primary2._display.screens[0].x).to.equal(0);
        expect(primary2._display.screens[0].y).to.equal(0);
        expect(primary2._display.screens[1].x).to.equal(200);
        expect(primary2._display.screens[1].y).to.equal(1080);

        // Cycle 2: disconnect & reconnect again (multi-cycle)
        const sBotScreen = secBot._display.screens[0];
        primary2.disconnect();
        secBot.disconnect(false);
        UI.rfb = undefined;

        const primary3 = makePrimaryRFB(1920, 1080);
        UI.rfb = primary3;
        UI.registeredWindows = new Map([['primary', 'primary']]);
        primary3.addEventListener('screenregistered', UI.screenRegistered);

        const secBot2 = makeSecondaryRFB(1280, 720);
        setTestSearch('?windowId=win-bottom');
        secBot2.reattachSecondaryDisplay(sBotScreen, null);
        setTestSearch('');

        expect(primary3._display.screens[0].y).to.equal(0);
        expect(primary3._display.screens[1].x).to.equal(200);
        expect(primary3._display.screens[1].y).to.equal(1080);

        // Explicit secondary close (unregister) removes win-bottom and clears single-monitor saved layout
        secBot2.disconnect(true);
        expect(primary3._display.screens.length).to.equal(1);
        expect(UI.savedMonitorLayout.size).to.equal(0);

        // Stale primary messages while disconnected are ignored
        primary3.disconnect();
        primary3._handleControlMessage({
            data: { eventType: 'reattach', screenID: 'stale', width: 800, height: 600 }
        });
        expect(primary3._display.screens.length).to.equal(1);
        expect(primary3._display._broadcastChannel).to.be.null;
        expect(secBot2._display._broadcastChannel).to.be.null;
        expect(secBot2._display._encodedFramePort).to.be.null;
    });

    it('should preserve L-shaped 3-monitor layout without removeSpaces scrambling and handle duplicate register safely', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 600;
        mmCanvas.height = 400;

        UI.registeredWindows = new Map([['primary', 'primary']]);
        UI.displayWindows = new Map([['primary', 'primary'], ['win-top', { closed: false }], ['win-side', { closed: false }]]);

        const primary1 = makePrimaryRFB(1920, 1080);
        UI.rfb = primary1;
        primary1.addEventListener('screenregistered', UI.screenRegistered);

        primary1._display.addScreen('s-top', 1280, 720, 1, 720, 1280, 1, 1280, 720, 0, 0, 'win-top', false);
        primary1._display.addScreen('s-side', 1600, 900, 1, 900, 1600, 1, 1600, 900, 0, 0, 'win-side', false);

        // L-shaped layout: win-top at (0, 0), primary at (0, 720), win-side at (1920, 360)
        UI.initMonitors({
            serverWidth: 3520,
            serverHeight: 1800,
            screens: [
                { screenID: primary1._display.screenID, serverWidth: 1920, serverHeight: 1080, x: 0, y: 720 },
                { screenID: 's-top', serverWidth: 1280, serverHeight: 720, x: 0, y: 0 },
                { screenID: 's-side', serverWidth: 1600, serverHeight: 900, x: 1920, y: 360 },
            ]
        });
        UI.setScreenPlan();

        primary1.disconnect();
        UI.rfb = undefined;

        const primary2 = makePrimaryRFB(1920, 1080);
        UI.rfb = primary2;
        UI.registeredWindows = new Map([['primary', 'primary']]);
        primary2.addEventListener('screenregistered', UI.screenRegistered);

        const secTop = makeSecondaryRFB(1280, 720);
        setTestSearch('?windowId=win-top');
        secTop.reattachSecondaryDisplay({ screenID: 'old-top', x: 0, y: 0 }, null);
        const secSide = makeSecondaryRFB(1600, 900);
        setTestSearch('?windowId=win-side');
        secSide.reattachSecondaryDisplay({ screenID: 'old-side', x: 1920, y: 360 }, null);
        setTestSearch('');

        // Exact L-shaped coordinates must survive restore intact
        expect(primary2._display.screens[0].x).to.equal(0);
        expect(primary2._display.screens[0].y).to.equal(720);
        expect(primary2._display.screens[1].x).to.equal(0);
        expect(primary2._display.screens[1].y).to.equal(0);
        expect(primary2._display.screens[2].x).to.equal(1920);
        expect(primary2._display.screens[2].y).to.equal(360);

        // Duplicate register message for existing screenID must not throw
        primary2._handleControlMessage({
            data: {
                eventType: 'register',
                screenID: secTop._display.screenID,
                windowId: 'win-top',
                width: 1280, height: 720, pixelRatio: 1,
                containerHeight: 720, containerWidth: 1280, scale: 1,
                serverWidth: 1280, serverHeight: 720, x: 0, y: 0, details: {}
            }
        });
        expect(primary2._display.screens.length).to.equal(3);

        // Removing top screen normalizes remaining screens and pushes shifted (x, y) to secSide
        secTop.disconnect(true);
        expect(primary2._display.screens[0].y).to.equal(360);
        expect(primary2._display.screens[1].y).to.equal(0);
        expect(secSide._display.screens[0].y).to.equal(0);
    });

    it('should preserve mismatched-height L-shaped layout when opening or refreshing Displays panel', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 600;
        mmCanvas.height = 400;

        UI.registeredWindows = new Map([['primary', 'primary']]);
        UI.displayWindows = new Map([['primary', 'primary'], ['win-1', { closed: false }], ['win-2', { closed: false }]]);

        const primary1 = makePrimaryRFB(1920, 1200);
        UI.rfb = primary1;
        primary1.addEventListener('screenregistered', UI.screenRegistered);

        primary1._display.addScreen('s-1', 1920, 1080, 1, 1080, 1920, 1, 1920, 1080, 1920, 0, 'win-1', true);
        primary1._display.addScreen('s-2', 1920, 1200, 1, 1200, 1920, 1, 1920, 1200, 0, 1200, 'win-2', true);

        UI.initMonitors({
            serverWidth: 3840,
            serverHeight: 2400,
            screens: [
                { screenID: primary1._display.screenID, serverWidth: 1920, serverHeight: 1200, x: 0, y: 0 },
                { screenID: 's-1', serverWidth: 1920, serverHeight: 1080, x: 1920, y: 0 },
                { screenID: 's-2', serverWidth: 1920, serverHeight: 1200, x: 0, y: 1200 },
            ]
        });
        UI.setScreenPlan();

        // Disconnect and reconnect
        primary1.disconnect();
        UI.rfb = undefined;
        const primary2 = makePrimaryRFB(1920, 1200);
        UI.rfb = primary2;
        UI.registeredWindows = new Map([['primary', 'primary']]);
        primary2.addEventListener('screenregistered', UI.screenRegistered);

        const sec1 = makeSecondaryRFB(1920, 1080);
        setTestSearch('?windowId=win-1');
        sec1.reattachSecondaryDisplay({ screenID: 'old-1', x: 1920, y: 0 }, null);
        const sec2 = makeSecondaryRFB(1920, 1200);
        setTestSearch('?windowId=win-2');
        sec2.reattachSecondaryDisplay({ screenID: 'old-2', x: 0, y: 1200 }, null);
        setTestSearch('');

        // Open Displays panel and click Refresh — must NOT scramble (0,1200) into (0,1080)
        UI.openDisplays();
        UI.displaysRefresh();

        expect(primary2._display.screens[0].x).to.equal(0);
        expect(primary2._display.screens[0].y).to.equal(0);
        expect(primary2._display.screens[1].x).to.equal(1920);
        expect(primary2._display.screens[1].y).to.equal(0);
        expect(primary2._display.screens[2].x).to.equal(0);
        expect(primary2._display.screens[2].y).to.equal(1200);
        expect(UI._hasMonitorOverlap(primary2.getScreenPlan())).to.equal(false);
    });

    it('should defer firstUpdate 1-screen resize on reconnect and preserve server RandR screen IDs', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 600;
        mmCanvas.height = 400;

        // Reproduce exact live setup: VNC-0 (0x3b) 2512x1408 at (2508, 0), VNC-1 (0x249) 2508x1404 at (0, 0)
        UI.savedMonitorLayout = new Map([
            ['primary', { x: 2508, y: 0 }],
            ['win-left', { x: 0, y: 0 }],
        ]);
        UI.registeredWindows = new Map([['primary', 'primary']]);
        UI.displayWindows = new Map([['primary', 'primary'], ['win-left', { closed: false }]]);

        const touchInput = document.createElement('textarea');
        touchInput.id = 'noVNC_keyboardinput';
        const host = document.createElement('div');
        Object.defineProperty(host, 'offsetWidth', { value: 2512, configurable: true });
        Object.defineProperty(host, 'offsetHeight', { value: 1408, configurable: true });
        host.getBoundingClientRect = () => ({ left: 0, top: 0, width: 2512, height: 1408 });
        container.appendChild(host);

        const primary = new RFB(host, touchInput, 'wss://host:8444/websockify', {
            expectedSecondaryScreens: 1,
        }, undefined, true);
        rfbs.push(primary);
        UI.rfb = primary;
        primary.addEventListener('screenregistered', UI.screenRegistered);

        clock.tick();
        primary._sock._websocket._open();
        primary._fbWidth = 5020;
        primary._fbHeight = 1408;
        primary._fbDepth = 24;
        primary._resizeSession = true;
        primary._updateConnectionState('connected');

        const setDesktopSizeSpy = sinon.spy(RFB.messages, 'setDesktopSize');
        try {
            // Build ExtendedDesktopSize FBU from Xvnc with 2 existing valid encoder IDs (< 8):
            // Screen 0: id=0x00000002, x=2508, y=0, w=2512, h=1408
            // Screen 1: id=0x00000003, x=0,    y=0, w=2508, h=1404
            const extMsg = [
                0x00, 0x00, 0x00, 0x01,             // FBU, 1 rect
                0x00, 0x00, 0x00, 0x00,             // reason=0, status=0
                (5020 >> 8) & 0xff, 5020 & 0xff,    // fbWidth=5020
                (1408 >> 8) & 0xff, 1408 & 0xff,    // fbHeight=1408
                0xff, 0xff, 0xfe, 0xcc,             // ExtendedDesktopSize (-308)
                0x02, 0x00, 0x00, 0x00,             // 2 screens + padding
                // Screen 0: id=0x02, x=2508, y=0, w=2512, h=1408, flags=0
                0x00, 0x00, 0x00, 0x02,
                (2508 >> 8) & 0xff, 2508 & 0xff,
                0x00, 0x00,
                (2512 >> 8) & 0xff, 2512 & 0xff,
                (1408 >> 8) & 0xff, 1408 & 0xff,
                0x00, 0x00, 0x00, 0x00,
                // Screen 1: id=0x03, x=0, y=0, w=2508, h=1404, flags=0
                0x00, 0x00, 0x00, 0x03,
                0x00, 0x00,
                0x00, 0x00,
                (2508 >> 8) & 0xff, 2508 & 0xff,
                (1404 >> 8) & 0xff, 1404 & 0xff,
                0x00, 0x00, 0x00, 0x00,
            ];

            // Server sends initial ExtendedDesktopSize BEFORE secondary has reattached
            primary._sock._websocket._receiveData(new Uint8Array(extMsg));

            // MUST NOT send a 1-screen SetDesktopSize (which would unplug secondary and evacuate windows!)
            expect(setDesktopSizeSpy.calledOnce).to.equal(false);

            // 30ms later, secondary reattaches with exact matching size 2508x1404
            clock.tick(30);
            const sec = makeSecondaryRFB(2508, 1404);
            setTestSearch('?windowId=win-left');
            sec.reattachSecondaryDisplay({ screenID: 'old-left', x: 0, y: 0 }, null);
            setTestSearch('');

            // Advance past 500ms resize debounce: layout matches server 100%, so SetDesktopSize is skipped!
            clock.tick(600);
            expect(setDesktopSizeSpy.calledOnce).to.equal(false);
            expect(primary._display.screens[0].serverWidth).to.equal(2512);
            expect(primary._display.screens[0].x).to.equal(2508);
            expect(primary._display.screens[1].x).to.equal(0);

            // Now resize secondary slightly (2508x1404 -> 2508x1400): SetDesktopSize MUST preserve IDs 0x02 & 0x03!
            Object.defineProperty(sec._target, 'offsetHeight', { value: 1400, configurable: true });
            sec._target.getBoundingClientRect = () => ({ left: 0, top: 0, width: 2508, height: 1400 });
            sec._requestRemoteResize();
            clock.tick(600);

            expect(setDesktopSizeSpy.calledOnce).to.equal(true);
            const sentSize = setDesktopSizeSpy.firstCall.args[1];
            expect(sentSize.screens.length).to.equal(2);
            expect(sentSize.screens[0].serverScreenId).to.equal(0x02);
            expect(sentSize.screens[1].serverScreenId).to.equal(0x03);
        } finally {
            setDesktopSizeSpy.restore();
        }
    });

    it('should place new secondary windows onto free monitor space or unmaximized free sub-rectangles', async function () {
        const origAutoEl = document.getElementById('noVNC_auto_placement');

        try {
            let autoInput = origAutoEl;
            if (!autoInput) {
                autoInput = document.createElement('input');
                autoInput.id = 'noVNC_auto_placement';
                autoInput.type = 'checkbox';
                autoInput.checked = true;
                document.body.appendChild(autoInput);
            } else {
                autoInput.checked = true;
            }
            if (!document.getElementById('noVNC_displays')) {
                const disp = document.createElement('div');
                disp.id = 'noVNC_displays';
                document.body.appendChild(disp);
            }

            UI.displayWindows = new Map([['primary', 'primary']]);
            UI.screenDetails = null;
            UI._screenDetailsPromise = null;
            UI._windowManagementPermissionState = null;

            const leftMonitor = { left: 0, top: 0, width: 2560, height: 1440, availLeft: 0, availTop: 0, availWidth: 2560, availHeight: 1400 };
            const rightMonitor = { left: 2560, top: 0, width: 2560, height: 1440, availLeft: 2560, availTop: 0, availWidth: 2560, availHeight: 1400 };
            const details = { screens: [leftMonitor, rightMonitor], currentScreen: rightMonitor };

            // 1. Primary maximized on Right monitor with Windows 8px DWM border overhang onto Left monitor
            overrideProp(window, 'screenLeft', 2552);
            overrideProp(window, 'screenTop', -8);
            overrideProp(window, 'outerWidth', 2576);
            overrideProp(window, 'outerHeight', 1416);
            overrideProp(window, 'screen', { ...rightMonitor, isExtended: true });
            overrideProp(window, 'getScreenDetails', () => Promise.resolve(details));

            // Opening Displays pre-fetches UI.screenDetails so addSecondaryMonitor runs synchronously
            UI.openDisplays();
            await UI._screenDetailsPromise;
            expect(UI.screenDetails).to.equal(details);

            const openCalls = [];
            overrideProp(window, 'open', (url, target, features) => {
                const fakeWin = { closed: false, screenLeft: 0, screenTop: 0, outerWidth: 2560, outerHeight: 1400 };
                openCalls.push({ url, target, features, fakeWin });
                return fakeWin;
            });

            // Disconnected addSecondaryMonitor returns early without opening a popup
            Object.assign(UI, { rfb: undefined });
            await UI.addSecondaryMonitor();
            expect(openCalls.length).to.equal(0);

            Object.assign(UI, { rfb: makePrimaryRFB(2560, 1400) });
            await UI.addSecondaryMonitor();
            expect(openCalls.length).to.equal(1);
            expect(openCalls[0].features).to.equal('popup=yes,left=0,top=0,width=2560,height=1400');
            expect(openCalls[0].url).to.include('targetLeft=0&targetTop=0&targetWidth=2560&targetHeight=1400');

            // 2. Close the popup and open again: must STILL choose the free Left monitor (no off-by-one wrap bug!)
            Object.assign(openCalls[0].fakeWin, { closed: true });
            await UI.addSecondaryMonitor();
            expect(openCalls.length).to.equal(2);
            expect(openCalls[1].features).to.equal('popup=yes,left=0,top=0,width=2560,height=1400');

            // 3. Suppose Left monitor has a half-width window (left half 0..1280): next window should take free right half (1280..2560)!
            overrideProp(openCalls[1].fakeWin, 'outerWidth', 1280);
            const halfBounds = UI._selectSecondaryWindowBounds(details);
            expect(halfBounds).to.deep.equal({ left: 1280, top: 0, width: 1280, height: 1400 });

            // 4. Single-monitor / no-getScreenDetails fallback when Primary is maximized: opens unmaximized 75% window, NOT maximized!
            overrideProp(window, 'screenLeft', 0);
            overrideProp(window, 'screenTop', 0);
            overrideProp(window, 'outerWidth', 2560);
            overrideProp(window, 'outerHeight', 1400);
            overrideProp(window, 'screen', { availLeft: 0, availTop: 0, availWidth: 2560, availHeight: 1400, isExtended: false });
            Object.assign(UI, {
                displayWindows: new Map([['primary', 'primary']]),
            });
            const singleFallback = UI._selectSecondaryWindowBounds(null);
            expect(singleFallback.width).to.equal(1920);
            expect(singleFallback.height).to.equal(1050);
            expect(singleFallback.left).to.equal(320);
            expect(singleFallback.top).to.equal(175);
        } finally {
            if (!origAutoEl) {
                document.getElementById('noVNC_auto_placement')?.remove();
            }
            Object.assign(UI, {
                screenDetails: null,
                _screenDetailsPromise: null,
                _windowManagementPermissionState: null,
                displayWindows: new Map([['primary', 'primary']]),
            });
        }
    });

    it('should arrange newly registered secondary displays on the matching left/right/top side of primary', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 700;
        mmCanvas.height = 230;

        try {
            UI.savedMonitorLayout.clear();
            UI.registeredWindows = new Map([['primary', 'primary']]);
            UI.displayWindows = new Map([['primary', 'primary']]);

            const primary = makePrimaryRFB(2512, 1408);
            primary._updateConnectionState('connected');
            UI.rfb = primary;
            primary.addEventListener('screenregistered', UI.screenRegistered);

            // Primary window is on the RIGHT physical monitor (2560, 0), secondary opens on LEFT physical monitor (0, 0)
            overrideProp(window, 'screenLeft', 2560);
            overrideProp(window, 'screenTop', 0);
            overrideProp(window, 'outerWidth', 2560);
            overrideProp(window, 'outerHeight', 1400);

            const secLeft = makeSecondaryRFB(2508, 1404);
            setTestSearch('?windowId=win-phys-left');
            const leftScreen = secLeft.attachSecondaryDisplay({ left: 0, top: 0, width: 2560, height: 1400 });
            setTestSearch('');

            // Secondary (left) should be placed at x=0 and Primary (right) shifted to x=2508!
            expect(primary._display.screens[1].screenID).to.equal(leftScreen.screenID);
            expect(primary._display.screens[1].x).to.equal(0);
            expect(primary._display.screens[1].y).to.equal(0);
            expect(primary._display.screens[0].x).to.equal(2508);
            expect(primary._display.screens[0].y).to.equal(0);

            // Also verify vertical arrangement when Primary is on BOTTOM monitor (0, 1440) and Secondary opens on TOP monitor (0, 0)
            UI.savedMonitorLayout.clear();
            UI.registeredWindows = new Map([['primary', 'primary']]);
            const primary2 = makePrimaryRFB(1920, 1080);
            primary2._updateConnectionState('connected');
            UI.rfb = primary2;
            primary2.addEventListener('screenregistered', UI.screenRegistered);

            overrideProp(window, 'screenLeft', 0);
            overrideProp(window, 'screenTop', 1440);
            overrideProp(window, 'outerWidth', 1920);
            overrideProp(window, 'outerHeight', 1080);

            const secTop = makeSecondaryRFB(1920, 1080);
            setTestSearch('?windowId=win-phys-top');
            const topScreen = secTop.attachSecondaryDisplay({ left: 0, top: 0, width: 1920, height: 1080 });
            setTestSearch('');

            expect(primary2._display.screens[1].screenID).to.equal(topScreen.screenID);
            expect(primary2._display.screens[1].x).to.equal(0);
            expect(primary2._display.screens[1].y).to.equal(0);
            expect(primary2._display.screens[0].x).to.equal(0);
            expect(primary2._display.screens[0].y).to.equal(1080);
        } finally {
            UI.rfb = null;
            UI.savedMonitorLayout.clear();
        }
    });

    it('should re-assert multi-monitor layout and keep primary/secondary RandR IDs unswapped if an X11 daemon disables VNC-0', function () {
        const primary = makePrimaryRFB(2512, 1408);
        primary.resizeSession = true;
        primary._updateConnectionState('connected');
        primary._fbWidth = 5020;
        primary._fbHeight = 1408;

        const sec = makeSecondaryRFB(2508, 1404);
        sec.attachSecondaryDisplay(null);
        primary.applyScreenPlan({
            serverWidth: 5020,
            serverHeight: 1408,
            screens: [
                { screenID: primary._display.screenID, serverWidth: 2512, serverHeight: 1408, x: 2508, y: 0 },
                { screenID: primary._display.screens[1].screenID, serverWidth: 2508, serverHeight: 1404, x: 0, y: 0 },
            ]
        });

        // 1. Server initially reports 2 screens: id 2 at 2508,0 and id 3 at 0,0
        const initialExt = [
            0x00, 0x00, 0x00, 0x01,
            0x00, 0x01, 0x00, 0x00,
            (5020 >> 8) & 0xff, 5020 & 0xff,
            (1408 >> 8) & 0xff, 1408 & 0xff,
            0xff, 0xff, 0xfe, 0xcc,
            0x02, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x02, (2508 >> 8) & 0xff, 2508 & 0xff, 0x00, 0x00, (2512 >> 8) & 0xff, 2512 & 0xff, (1408 >> 8) & 0xff, 1408 & 0xff, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, (2508 >> 8) & 0xff, 2508 & 0xff, (1404 >> 8) & 0xff, 1404 & 0xff, 0x00, 0x00, 0x00, 0x00,
        ];
        primary._sock._websocket._receiveData(new Uint8Array(initialExt));

        const setDesktopSizeSpy = sinon.spy(RFB.messages, 'setDesktopSize');
        try {

            // 2. XFCE xfsettingsd inside X11 spontaneously disables screen id 2 (reason=0, 1 screen left: id 3 at 0,0)
            const collapsedExt = [
                0x00, 0x00, 0x00, 0x01,
                0x00, 0x00, 0x00, 0x00, // reason = 0 (server resized on its own)
                (2508 >> 8) & 0xff, 2508 & 0xff,
                (1404 >> 8) & 0xff, 1404 & 0xff,
                0xff, 0xff, 0xfe, 0xcc,
                0x01, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, (2508 >> 8) & 0xff, 2508 & 0xff, (1404 >> 8) & 0xff, 1404 & 0xff, 0x00, 0x00, 0x00, 0x00,
            ];
            primary._sock._websocket._receiveData(new Uint8Array(collapsedExt));

            // 3. Advance 600ms: client must automatically re-assert 2 screens AND keep id 2 on screen 0 and id 3 on screen 1!
            clock.tick(600);
            expect(setDesktopSizeSpy.calledOnce).to.equal(true);
            const reasserted = setDesktopSizeSpy.firstCall.args[1];
            expect(reasserted.screens.length).to.equal(2);
            expect(reasserted.screens[0].serverScreenId).to.equal(0x02);
            expect(reasserted.screens[1].serverScreenId).to.equal(0x03);
        } finally {
            setDesktopSizeSpy.restore();
        }
    });

    it('should require positional screen index match in _serverLayoutMatches and handle WebRTC layer/offer lifecycle', function () {
        const primary = makePrimaryRFB(1920, 1080);
        primary.resizeSession = true;
        primary._expectedSecondaryScreens = 2;
        primary._updateConnectionState('connected');

        const setDesktopSizeSpy = sinon.spy(RFB.messages, 'setDesktopSize');
        try {
            // Server has 3 screens in order: [0x02 @ (1280,0) 1920x1080, 0x03 @ (0,0) 1280x720, 0x04 @ (3200,180) 1600x900]
            const ext3 = [
                0x00, 0x00, 0x00, 0x01,
                0x00, 0x00, 0x00, 0x00,
                (4800 >> 8) & 0xff, 4800 & 0xff,
                (1080 >> 8) & 0xff, 1080 & 0xff,
                0xff, 0xff, 0xfe, 0xcc,
                0x03, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x02, (1280 >> 8) & 0xff, 1280 & 0xff, 0x00, 0x00, (1920 >> 8) & 0xff, 1920 & 0xff, (1080 >> 8) & 0xff, 1080 & 0xff, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, (1280 >> 8) & 0xff, 1280 & 0xff, (720 >> 8) & 0xff, 720 & 0xff, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x04, (3200 >> 8) & 0xff, 3200 & 0xff, (180 >> 8) & 0xff, 180 & 0xff, (1600 >> 8) & 0xff, 1600 & 0xff, (900 >> 8) & 0xff, 900 & 0xff, 0x00, 0x00, 0x00, 0x00,
            ];
            primary._sock._websocket._receiveData(new Uint8Array(ext3));
            expect(setDesktopSizeSpy.calledOnce).to.equal(false);

            // Reattach in REVERSED order: win-right (1600x900 @ 3200,180) first, then win-left (1280x720 @ 0,0)
            const secRight = makeSecondaryRFB(1600, 900);
            secRight.reattachSecondaryDisplay({ screenID: 'old-r', x: 3200, y: 180 }, null);
            const secLeft = makeSecondaryRFB(1280, 720);
            secLeft.reattachSecondaryDisplay({ screenID: 'old-l', x: 0, y: 0 }, null);
            primary.applyScreenPlan({
                serverWidth: 4800,
                serverHeight: 1080,
                screens: [
                    { screenID: primary._display.screenID, serverWidth: 1920, serverHeight: 1080, x: 1280, y: 0 },
                    { screenID: primary._display.screens[1].screenID, serverWidth: 1600, serverHeight: 900, x: 3200, y: 180 },
                    { screenID: primary._display.screens[2].screenID, serverWidth: 1280, serverHeight: 720, x: 0, y: 0 },
                ]
            });

            // Because screen indices 1 & 2 are swapped vs server rects, SetDesktopSize MUST be sent with [0x02, 0x04, 0x03]!
            clock.tick(600);
            expect(setDesktopSizeSpy.calledOnce).to.equal(true);
            const sent = setDesktopSizeSpy.firstCall.args[1];
            expect(sent.screens.map(s => s.serverScreenId)).to.deep.equal([0x02, 0x04, 0x03]);

            // Verify WebRTC _teardownAllWebRTCScreens removes _webrtcLayer so ResizeObserver is recreated on re-enable
            const host = document.createElement('div');
            const layer1 = primary._webrtc._ensureWebRTCLayer(host);
            expect(primary._webrtc._webrtcLayer).to.equal(layer1);
            expect(primary._webrtc._webrtcLayerObserver).to.not.be.null;
            primary._webrtc._teardownAllWebRTCScreens();
            expect(primary._webrtc._webrtcLayer).to.be.null;
            expect(primary._webrtc._webrtcLayerObserver).to.be.null;
            const layer2 = primary._webrtc._ensureWebRTCLayer(host);
            expect(layer2).to.not.equal(layer1);
            expect(primary._webrtc._webrtcLayerObserver).to.not.be.null;
            primary._webrtc._teardownAllWebRTCScreens();
        } finally {
            setDesktopSizeSpy.restore();
        }
    });

    it('should close gaps on live resize and middle unregister, preserve L-shape on 3rd monitor add, and avoid stale serverReportedWidth overlap', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 700;
        mmCanvas.height = 230;

        UI.savedMonitorLayout.clear();
        window.sessionStorage.clear();
        UI.registeredWindows = new Map([['primary', 'primary']]);
        UI.displayWindows = new Map([['primary', 'primary'], ['win-2', { closed: false }], ['win-3', { closed: false }]]);

        // 1. Live window shrink must close the gap and update savedMonitorLayout; live grow must also update savedMonitorLayout
        const primary = makePrimaryRFB(2560, 1400);
        primary.resizeSession = true;
        primary._updateConnectionState('connected');
        UI.rfb = primary;
        primary.addEventListener('screenregistered', UI.screenRegistered);
        primary.addEventListener('reattachwindowcomplete', UI._pruneSavedMonitorLayout);

        const sec2 = makeSecondaryRFB(2560, 1400);
        setTestSearch('?windowId=win-2');
        sec2.attachSecondaryDisplay(null);
        setTestSearch('');
        expect(primary._display.screens[1].x).to.equal(2560);
        expect(UI.savedMonitorLayout.get('win-2')).to.deep.equal({ x: 2560, y: 0 });

        // Unmaximize Primary to 1400x900 -> live _windowResize must close gap so Secondary moves to x=1400!
        primary._target.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1400, height: 900 });
        primary._windowResize();
        expect(primary._display.screens[1].x).to.equal(1400);
        expect(UI.savedMonitorLayout.get('win-2')).to.deep.equal({ x: 1400, y: 0 });

        // Maximize Primary back to 2560x1400 -> live _windowResize must push Secondary to x=2560 AND save it!
        primary._target.getBoundingClientRect = () => ({ left: 0, top: 0, width: 2560, height: 1400 });
        primary._windowResize();
        expect(primary._display.screens[1].x).to.equal(2560);
        expect(UI.savedMonitorLayout.get('win-2')).to.deep.equal({ x: 2560, y: 0 });

        // 2. Closing middle monitor of 3 must close the gap BEFORE SetDesktopSize is sent!
        const sec3 = makeSecondaryRFB(1920, 1080);
        setTestSearch('?windowId=win-3');
        sec3.attachSecondaryDisplay(null);
        setTestSearch('');
        expect(primary._display.screens.length).to.equal(3);
        expect(primary._display.screens[2].x).to.equal(5120);

        const setDesktopSizeSpy = sinon.spy(RFB.messages, 'setDesktopSize');
        try {
            // Unregister middle monitor (sec2), while its window is still open (simulating F5 reload: displayWindows must keep win-2!)
            sec2.disconnect(true);
            expect(UI.displayWindows.has('win-2')).to.equal(true);
            expect(primary._display.screens.length).to.equal(2);
            expect(primary._display.screens[1].x).to.equal(2560);
            expect(setDesktopSizeSpy.calledOnce).to.equal(true);
            expect(setDesktopSizeSpy.firstCall.args[1].serverWidth).to.equal(2560 + 1920);

            // 3. Adding a 3rd monitor to a custom L-shaped 2-monitor layout preserves the L-shape!
            UI.initMonitors({
                serverWidth: 2560,
                serverHeight: 2480,
                screens: [
                    { screenID: primary._display.screenID, serverWidth: 2560, serverHeight: 1400, x: 0, y: 1080 },
                    { screenID: primary._display.screens[1].screenID, serverWidth: 1920, serverHeight: 1080, x: 0, y: 0 },
                ]
            });
            UI.setScreenPlan();
            const secNew = makeSecondaryRFB(1600, 900);
            setTestSearch('?windowId=win-2');
            secNew.attachSecondaryDisplay(null);
            setTestSearch('');
            // Primary stays at (0, 1080), top secondary stays at (0, 0), new 3rd monitor joins cleanly at (2560, 0)!
            expect(primary._display.screens[0].y).to.equal(1080);
            expect(primary._display.screens[1].y).to.equal(0);
            expect(primary._display.screens[2].x).to.equal(2560);

            // 4. Primary resized while disconnected (1600 -> 2560) must NOT send overlapping SetDesktopSize on reconnect
            setDesktopSizeSpy.restore();
        } catch (err) {
            setDesktopSizeSpy.restore();
            throw err;
        }

        UI.savedMonitorLayout = new Map([['primary', { x: 0, y: 0 }], ['win-r', { x: 1600, y: 0 }]]);
        UI.registeredWindows = new Map([['primary', 'primary']]);
        const priResized = makePrimaryRFB(2560, 1400);
        priResized.resizeSession = true;
        priResized._supportsSetDesktopSize = false;
        priResized._expectedSecondaryScreens = 1;
        priResized._updateConnectionState('connected');
        UI.rfb = priResized;
        priResized.addEventListener('screenregistered', UI.screenRegistered);
        priResized.addEventListener('reattachwindowcomplete', UI._pruneSavedMonitorLayout);

        const extOld = [
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
            (3520 >> 8) & 0xff, 3520 & 0xff, (1080 >> 8) & 0xff, 1080 & 0xff,
            0xff, 0xff, 0xfe, 0xcc, 0x02, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, (1600 >> 8) & 0xff, 1600 & 0xff, (900 >> 8) & 0xff, 900 & 0xff, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x03, (1600 >> 8) & 0xff, 1600 & 0xff, 0x00, 0x00, (1920 >> 8) & 0xff, 1920 & 0xff, (1080 >> 8) & 0xff, 1080 & 0xff, 0x00, 0x00, 0x00, 0x00,
        ];
        priResized._sock._websocket._receiveData(new Uint8Array(extOld));
        // Primary's canvas must NOT expand to full 3520px fbWidth while awaiting secondary reattach!
        expect(priResized._canvas.width).to.equal(1600);
        const secR = makeSecondaryRFB(1920, 1080);
        setTestSearch('?windowId=win-r');
        secR.reattachSecondaryDisplay({ screenID: 'old-r', x: 1600, y: 0 }, null);
        setTestSearch('');
        // Because Primary grew to 2560x1400, getScreenPlan ignores stale 1600x900 and pushes win-r to x=2560!
        expect(priResized._display.screens[1].x).to.equal(2560);

        // 5. If expected secondary never reattaches (Primary F5 + closed secondary), 1500ms timeout prunes savedMonitorLayout
        UI.savedMonitorLayout = new Map([['primary', { x: 0, y: 0 }], ['win-gone', { x: 1920, y: 0 }]]);
        UI._persistSavedMonitorLayout();
        UI.registeredWindows = new Map([['primary', 'primary']]);
        const priF5 = makePrimaryRFB(1920, 1080);
        priF5.resizeSession = true;
        priF5._supportsSetDesktopSize = false;
        priF5._expectedSecondaryScreens = 1;
        priF5._updateConnectionState('connected');
        UI.rfb = priF5;
        priF5.addEventListener('reattachwindowcomplete', UI._pruneSavedMonitorLayout);
        priF5._sock._websocket._receiveData(new Uint8Array(extOld));
        expect(UI.savedMonitorLayout.size).to.equal(2);
        clock.tick(1600);
        expect(UI.savedMonitorLayout.size).to.equal(0);
        expect(window.sessionStorage.getItem(UI.SAVED_MONITOR_LAYOUT_KEY)).to.be.null;
    });

    it('should support Wayland (0,0) relative positioning, windowTargetBounds, and taller top-monitor vertical stacking', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 700;
        mmCanvas.height = 230;

        try {
            // 1. Wayland: Primary reports screenLeft=0, screenTop=0 while currentScreen is Right monitor (2560, 0)
            const leftMon = { left: 0, top: 0, width: 2560, height: 1440, availLeft: 0, availTop: 0, availWidth: 2560, availHeight: 1400 };
            const rightMon = { left: 2560, top: 0, width: 2560, height: 1440, availLeft: 2560, availTop: 0, availWidth: 2560, availHeight: 1400 };
            UI.screenDetails = { screens: [leftMon, rightMon], currentScreen: rightMon };
            overrideProp(window, 'screenLeft', 0);
            overrideProp(window, 'screenTop', 0);
            overrideProp(window, 'outerWidth', 2560);
            overrideProp(window, 'outerHeight', 1400);
            overrideProp(window, 'screen', rightMon);

            UI.savedMonitorLayout.clear();
            UI.registeredWindows = new Map([['primary', 'primary']]);
            const primary = makePrimaryRFB(2560, 1400);
            primary._updateConnectionState('connected');
            UI.rfb = primary;
            primary.addEventListener('screenregistered', UI.screenRegistered);

            const secLeft = makeSecondaryRFB(2560, 1400);
            setTestSearch('?windowId=win-wl-left');
            secLeft.attachSecondaryDisplay({ left: 0, top: 0, width: 2560, height: 1400 });
            setTestSearch('');
            expect(primary._display.screens[1].x).to.equal(0);
            expect(primary._display.screens[0].x).to.equal(2560);

            // 2. Taller secondary (1920x1200) opening on 1080p physical monitor ABOVE Primary (0, 1080) must stack vertically at y=0 / y=1200!
            UI.screenDetails = null;
            UI.savedMonitorLayout.clear();
            UI.registeredWindows = new Map([['primary', 'primary']]);
            overrideProp(window, 'screenLeft', 0);
            overrideProp(window, 'screenTop', 1080);
            overrideProp(window, 'outerWidth', 1920);
            overrideProp(window, 'outerHeight', 1080);
            overrideProp(window, 'screen', { left: 0, top: 1080, width: 1920, height: 1080, availLeft: 0, availTop: 1080, availWidth: 1920, availHeight: 1080 });

            const priBottom = makePrimaryRFB(1920, 1080);
            priBottom._updateConnectionState('connected');
            UI.rfb = priBottom;
            priBottom.addEventListener('screenregistered', UI.screenRegistered);

            const secTallTop = makeSecondaryRFB(1920, 1200);
            setTestSearch('?windowId=win-tall-top');
            secTallTop.attachSecondaryDisplay({ left: 0, top: 0, width: 1920, height: 1080 });
            setTestSearch('');
            expect(priBottom._display.screens[1].x).to.equal(0);
            expect(priBottom._display.screens[1].y).to.equal(0);
            expect(priBottom._display.screens[0].x).to.equal(0);
            expect(priBottom._display.screens[0].y).to.equal(1200);
        } finally {
            UI.screenDetails = null;
            UI.rfb = null;
            UI.savedMonitorLayout.clear();
        }
    });

    it('should translate Wayland curL/curT against window.screen before moveTo and report targetLeft=0 on ScreenUI connect', function () {
        const moveToCalls = [];
        const resizeToCalls = [];
        const replaceStateCalls = [];

        try {
            window.localStorage.removeItem('autoPlacement');
            overrideProp(window, 'screenLeft', 0);
            overrideProp(window, 'screenTop', 0);
            overrideProp(window, 'outerWidth', 2560);
            overrideProp(window, 'outerHeight', 1400);
            overrideProp(window, 'screen', {
                left: 2560, top: 0, width: 2560, height: 1440,
                availLeft: 2560, availTop: 0, availWidth: 2560, availHeight: 1400,
                isExtended: true
            });
            overrideProp(window, 'getScreenDetails', () => Promise.resolve({ screens: [] }));
            overrideProp(window, 'moveTo', (x, y) => moveToCalls.push([x, y]));
            overrideProp(window, 'resizeTo', (w, h) => resizeToCalls.push([w, h]));
            const mockReplaceState = (...args) => replaceStateCalls.push(args);
            mockReplaceState._isTestStub = true;
            overrideProp(window, 'history', { replaceState: mockReplaceState });

            const primary = makePrimaryRFB(2560, 1400);
            const receivedRegisters = [];
            const obs = new BroadcastChannel(primary.connectionID);
            obs.addEventListener('message', (ev) => {
                if (ev.data && ev.data.eventType === 'register') {
                    receivedRegisters.push(ev.data);
                }
            });

            setTestSearch('?windowId=win-wl0&targetLeft=0&targetTop=0&targetWidth=2560&targetHeight=1400');
            ScreenUI.connect();

            expect(moveToCalls).to.deep.equal([[0, 0]]);
            expect(resizeToCalls).to.deep.equal([[2560, 1400]]);
            expect(replaceStateCalls.length).to.equal(1);
            expect(receivedRegisters.length).to.equal(1);
            expect(receivedRegisters[0].details).to.deep.equal({
                left: 0,
                top: 0,
                width: 2560,
                height: 1400
            });
            obs.close();
        } finally {
            setTestSearch('');
        }
    });

    it('should update primary viewport and scaling when resizeSession is false across initial connect, add, unregister, re-add, and reattach timeout', function () {
        // 1. resizeSession = false, scaleViewport = true (e.g. resize='scale') on initial 1-window connect to 2-screen 3840x1080 server
        const primaryScale = makePrimaryRFB(1920, 1080);
        primaryScale._supportsSetDesktopSize = false;
        primaryScale._resizeSession = false;
        primaryScale._scaleViewport = true;

        let scaleCalls1 = 0;
        const origUpdateScale1 = primaryScale._updateScale.bind(primaryScale);
        primaryScale._updateScale = () => { scaleCalls1 += 1; return origUpdateScale1(); };
        const origSetDesktopSize = RFB.messages.setDesktopSize;
        let sentSetDesktopCount = 0;
        RFB.messages.setDesktopSize = (...args) => { sentSetDesktopCount += 1; return origSetDesktopSize(...args); };
        try {
            const extServerTwoScreens = [
                0x00, 0x00, 0x00, 0x01,
                0x00, 0x00, 0x00, 0x00,
                0x0f, 0x00, (1080 >> 8) & 0xff, 1080 & 0xff,
                0xff, 0xff, 0xfe, 0xcc,
                0x02, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x03, 0x07, 0x80, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0x00, 0x00, 0x00, 0x00
            ];
            primaryScale._sock._websocket._receiveData(new Uint8Array(extServerTwoScreens));
            expect(primaryScale._display.screens.length).to.equal(1);
            expect(primaryScale._display.screens[0].serverWidth).to.equal(3840);
            expect(primaryScale._display.scale).to.equal(0.5);
            expect(sentSetDesktopCount).to.equal(0);

            // Attach 1st secondary -> Primary shrinks to 1920, Secondary lands at x=1920 (inside 3840 fb!), scale=1.0
            const sec1 = makeSecondaryRFB(1920, 1080);
            sec1.attachSecondaryDisplay(null);
            expect(primaryScale._display.screens.length).to.equal(2);
            expect(primaryScale._display.screens[0].serverWidth).to.equal(1920);
            expect(primaryScale._display.screens[1].x).to.equal(1920);
            expect(primaryScale._display.scale).to.equal(1);
            expect(sentSetDesktopCount).to.equal(0);

            // Unregister secondary -> Primary restores 3840, scale=0.5, still NO SetDesktopSize
            const scaleCallsBeforeUnreg = scaleCalls1;
            sec1.disconnect(true);
            expect(sentSetDesktopCount).to.equal(0);
            expect(primaryScale._display.screens.length).to.equal(1);
            expect(primaryScale._display.screens[0].serverWidth).to.equal(3840);
            expect(primaryScale._display.scale).to.equal(0.5);
            expect(scaleCalls1 > scaleCallsBeforeUnreg).to.equal(true);

            // Attach 2nd secondary -> Primary must shrink BACK to 1920 and Secondary must land at x=1920 (not 3840!), scale=1.0
            const sec2 = makeSecondaryRFB(1920, 1080);
            sec2.attachSecondaryDisplay(null);
            expect(primaryScale._display.screens.length).to.equal(2);
            expect(primaryScale._display.screens[0].serverWidth).to.equal(1920);
            expect(primaryScale._display.screens[1].x).to.equal(1920);
            expect(primaryScale._display.scale).to.equal(1);
            expect(sentSetDesktopCount).to.equal(0);
        } finally {
            RFB.messages.setDesktopSize = origSetDesktopSize;
        }

        // 2. reattachwindowcomplete timeout with 1 screen must also restore full fb and invoke _updateScale (scale=0.5)
        const host = document.createElement('div');
        Object.defineProperty(host, 'offsetWidth', { value: 1920, configurable: true });
        Object.defineProperty(host, 'offsetHeight', { value: 1080, configurable: true });
        host.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1920, height: 1080 });
        container.appendChild(host);
        const touchInput = document.createElement('textarea');
        const primaryTimeout = new RFB(host, touchInput, 'wss://host:8444/websockify', { expectedSecondaryScreens: 1 }, undefined, true);
        rfbs.push(primaryTimeout);
        clock.tick();
        primaryTimeout._sock._websocket._open();
        primaryTimeout._fbWidth = 3840;
        primaryTimeout._fbHeight = 1080;
        primaryTimeout._fbDepth = 24;
        primaryTimeout._supportsSetDesktopSize = false;
        primaryTimeout._resizeSession = false;
        primaryTimeout._scaleViewport = true;
        primaryTimeout._updateConnectionState('connected');
        primaryTimeout._serverScreenRects = [
            { id: 0x02, flags: 0, x: 0, y: 0, width: 1920, height: 1080 },
            { id: 0x03, flags: 0, x: 1920, y: 0, width: 1920, height: 1080 }
        ];
        primaryTimeout._display.resize(3840, 1080);
        expect(primaryTimeout._display.screens[0].serverWidth).to.equal(1920);

        let scaleCalls2 = 0;
        const origUpdateScale2 = primaryTimeout._updateScale.bind(primaryTimeout);
        primaryTimeout._updateScale = () => { scaleCalls2 += 1; return origUpdateScale2(); };
        const extInitial = [
            0x00, 0x00, 0x00, 0x01,
            0x00, 0x00, 0x00, 0x00,
            0x0f, 0x00, (1080 >> 8) & 0xff, 1080 & 0xff,
            0xff, 0xff, 0xfe, 0xcc,
            0x01, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0x00, 0x00, 0x00, 0x00
        ];
        primaryTimeout._sock._websocket._receiveData(new Uint8Array(extInitial));
        // Wait past 1500ms reattach window without any secondary connecting
        clock.tick(1600);
        expect(primaryTimeout._expectedSecondaryScreens).to.equal(0);
        expect(primaryTimeout._display.screens[0].serverWidth).to.equal(3840);
        expect(primaryTimeout._display.scale).to.equal(0.5);
        expect(scaleCalls2 > 0).to.equal(true);
    });

    it('should persist server screen IDs across reconnects even with single-screen or swapped ExtendedDesktopSize and reset on server restart', function () {
        window.sessionStorage.clear();
        UI.savedServerScreens = { primaryServerScreenId: null, knownServerScreenIds: [] };

        // 1. First session discovers [0x02, 0x03] via serverscreenschanged and persists to sessionStorage
        const rfb1 = makePrimaryRFB(1920, 1080);
        rfb1.addEventListener('serverscreenschanged', UI._onServerScreensChanged);
        const extTwoScreens = [
            0x00, 0x00, 0x00, 0x01,
            0x00, 0x00, 0x00, 0x00,
            0x0f, 0x00, (1080 >> 8) & 0xff, 1080 & 0xff,
            0xff, 0xff, 0xfe, 0xcc,
            0x02, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x03, 0x07, 0x80, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0x00, 0x00, 0x00, 0x00
        ];
        rfb1._sock._websocket._receiveData(new Uint8Array(extTwoScreens));
        expect(UI.savedServerScreens.primaryServerScreenId).to.equal(0x02);
        expect(UI.savedServerScreens.knownServerScreenIds).to.deep.equal([0x02, 0x03]);

        // Clear in-memory state to simulate page reload while sessionStorage remains
        rfb1.disconnect();
        UI.savedServerScreens = { primaryServerScreenId: null, knownServerScreenIds: [] };
        UI._loadSavedServerScreens();
        expect(UI.savedServerScreens.primaryServerScreenId).to.equal(0x02);
        expect(UI.savedServerScreens.knownServerScreenIds).to.deep.equal([0x02, 0x03]);

        // 2. Reconnect seeded with saved IDs: server initially reports ONLY [0x03]
        const host2 = document.createElement('div');
        Object.defineProperty(host2, 'offsetWidth', { value: 1920, configurable: true });
        Object.defineProperty(host2, 'offsetHeight', { value: 1080, configurable: true });
        host2.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1920, height: 1080 });
        container.appendChild(host2);
        const touch2 = document.createElement('textarea');
        const rfb2 = new RFB(host2, touch2, 'wss://host:8444/websockify', {
            primaryServerScreenId: UI.savedServerScreens.primaryServerScreenId,
            knownServerScreenIds: UI.savedServerScreens.knownServerScreenIds
        }, undefined, true);
        rfbs.push(rfb2);
        clock.tick();
        rfb2._sock._websocket._open();
        rfb2._fbWidth = 1920;
        rfb2._fbHeight = 1080;
        rfb2._fbDepth = 24;
        rfb2._supportsSetDesktopSize = false;
        rfb2._resizeSession = true;
        rfb2._updateConnectionState('connected');
        rfb2.addEventListener('serverscreenschanged', UI._onServerScreensChanged);

        const extOnlySecondaryId = [
            0x00, 0x00, 0x00, 0x01,
            0x00, 0x00, 0x00, 0x00,
            0x07, 0x80, (1080 >> 8) & 0xff, 1080 & 0xff,
            0xff, 0xff, 0xfe, 0xcc,
            0x01, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0x00, 0x00, 0x00, 0x00
        ];
        rfb2._sock._websocket._receiveData(new Uint8Array(extOnlySecondaryId));
        // Must preserve primary=0x02 and keep knownServerScreenIds containing 0x02 and 0x03!
        expect(rfb2._primaryServerScreenId).to.equal(0x02);
        expect(rfb2._knownServerScreenIds).to.deep.equal([0x02, 0x03]);

        const plan = {
            serverWidth: 3840,
            serverHeight: 1080,
            screens: [
                { x: 0, y: 0, serverWidth: 1920, serverHeight: 1080 },
                { x: 1920, y: 0, serverWidth: 1920, serverHeight: 1080 }
            ]
        };
        rfb2._assignServerScreenIds(plan);
        expect(plan.screens[0].serverScreenId).to.equal(0x02);
        expect(plan.screens[1].serverScreenId).to.equal(0x03);

        // 3. Reconnect after server restart (reports completely new valid ID [0x05]) -> must reset stale seeded IDs!
        const host3 = document.createElement('div');
        Object.defineProperty(host3, 'offsetWidth', { value: 1920, configurable: true });
        Object.defineProperty(host3, 'offsetHeight', { value: 1080, configurable: true });
        host3.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1920, height: 1080 });
        container.appendChild(host3);
        const touch3 = document.createElement('textarea');
        const rfb3 = new RFB(host3, touch3, 'wss://host:8444/websockify', {
            primaryServerScreenId: UI.savedServerScreens.primaryServerScreenId,
            knownServerScreenIds: UI.savedServerScreens.knownServerScreenIds
        }, undefined, true);
        rfbs.push(rfb3);
        clock.tick();
        rfb3._sock._websocket._open();
        rfb3._fbWidth = 1920;
        rfb3._fbHeight = 1080;
        rfb3._fbDepth = 24;
        rfb3._supportsSetDesktopSize = false;
        rfb3._resizeSession = true;
        rfb3._updateConnectionState('connected');

        const extRestartedServer = [
            0x00, 0x00, 0x00, 0x01,
            0x00, 0x00, 0x00, 0x00,
            0x07, 0x80, (1080 >> 8) & 0xff, 1080 & 0xff,
            0xff, 0xff, 0xfe, 0xcc,
            0x01, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0x00, 0x00, 0x00, 0x00
        ];
        rfb3._sock._websocket._receiveData(new Uint8Array(extRestartedServer));
        expect(rfb3._primaryServerScreenId).to.equal(0x05);
        expect(rfb3._knownServerScreenIds).to.deep.equal([0x05]);
    });

    it('should connect both displays on Monitor 1 Connect across open/reopened 1->2 and 2->1 transitions', function () {
        const mockElemProto = Object.getPrototypeOf(document.documentElement);
        const origClosest = mockElemProto.closest;
        if (!mockElemProto.closest) {
            mockElemProto.closest = function () { return null; };
        }
        const stylePatchedIds = [
            'noVNC_connection_stats',
            'noVNC_fps_chart',
            'noVNC_rtt_chart',
            'noVNC_jitter_chart',
            'noVNC_bandwidth_chart',
        ];
        for (const id of stylePatchedIds) {
            const el = document.getElementById(id);
            if (!el.style.setProperty) {
                el.style.setProperty = function (k, v) { this[k] = v; };
            }
        }
        const perfStatsEl = document.getElementById('noVNC_setting_enable_perf_stats');
        perfStatsEl.type = 'checkbox';
        if (perfStatsEl.tagName !== 'SELECT') {
            delete perfStatsEl.options;
        }
        const sent = [];

        function stubRfbSocket(rfb) {
            const ws = rfb._sock._websocket;
            const origWsSend = ws.send.bind(ws);
            ws.send = (arr) => {
                sent.push(Array.from(arr));
                return origWsSend(arr);
            };
            rfb._sendEncodings = () => {};
            rfb._requestFullRefresh = () => {};
            rfb._updateContinuousUpdates = () => {};
        }

        function decodeLastSetDesktopSize() {
            const frames = sent.filter(f => f[0] === 251);
            expect(frames.length).to.not.equal(0);
            const buf = frames[frames.length - 1];
            const fbW = (buf[2] << 8) | buf[3];
            const fbH = (buf[4] << 8) | buf[5];
            const count = buf[6];
            const screens = [];
            for (let i = 0; i < count; i++) {
                const o = 8 + i * 16;
                screens.push({
                    id: ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0,
                    x: (buf[o + 4] << 8) | buf[o + 5],
                    y: (buf[o + 6] << 8) | buf[o + 7],
                    width: (buf[o + 8] << 8) | buf[o + 9],
                    height: (buf[o + 10] << 8) | buf[o + 11],
                });
            }
            return { fbW, fbH, screens };
        }

        try {
            if (window.screen) {
                overrideProp(window.screen, 'isExtended', true);
            }
            for (const [key, val] of [
                ['host', '127.0.0.1'],
                ['port', '8444'],
                ['path', 'websockify'],
                ['encrypt', true],
                ['resize', 'remote'],
                ['reconnect', false],
            ]) {
                const el = document.getElementById('noVNC_setting_' + key);
                if (el.tagName !== 'SELECT') {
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

            // Verify applySettings fix: scaleViewport stays true in scale mode (resizeSession = false)
            const hostSec = document.createElement('div');
            const sec = new RFB(hostSec, document.createElement('textarea'), '', {}, null, false);
            rfbs.push(sec);
            sec.attachSecondaryDisplay(null);
            sec._handleControlMessage({
                data: { eventType: 'applySettings', args: [false, true, true, false, 2, null, null] }
            });
            expect(sec.scaleViewport).to.equal(true);
            expect(sec.resizeSession).to.equal(false);
            sec.disconnect(true);

            // 1. Both windows still open after Primary tab reload (empty sessionStorage, cleared displayWindows)
            //    Pre-seed localStorage desired 2-display state + active ScreenUI on Monitor 2 (800x600 mock windows)
            const desiredKey = UI._getDesiredSecondariesKey();
            window.localStorage.setItem(desiredKey, JSON.stringify({
                count: 1,
                windows: [{ windowId: 'open-sec-1', targetBounds: { left: 1920, top: 0, width: 1920, height: 1080 } }],
                layout: { primary: { x: 800, y: 0 }, 'open-sec-1': { x: 0, y: 0 } },
                updatedAt: Date.now()
            }));
            setTestSearch('?windowId=open-sec-1');
            ScreenUI.start();

            let openCalls = [];
            overrideProp(window, 'open', (url, target, features) => {
                const fakeWin = { closed: false, screen: { left: 1920, top: 0, width: 1920, height: 1080 } };
                openCalls.push({ url, target, features, fakeWin });
                return fakeWin;
            });

            // Simulate ScreenUI already having replied to probe_secondaries when UI loads
            UI._presence.init();
            UI._presence.probe();
            expect(UI._presence.hasProbed('open-sec-1')).to.equal(true);

            // Connect via Monitor 1 Connect click: must NOT open a duplicate window, must wait & reattach existing ScreenUI!
            // Restore Primary URL cleanly just for UI._getConnectionID while ScreenUI keeps ?windowId=open-sec-1 during reattach
            UI.connect({ type: 'click' });
            const p1 = UI.rfb;
            rfbs.push(p1);
            expect(openCalls.length).to.equal(0);
            expect(p1._expectedSecondaryScreens).to.equal(1);

            clock.tick();
            stubRfbSocket(p1);
            p1._sock._websocket._open();
            p1._fbWidth = 1920;
            p1._fbHeight = 1080;
            p1._fbDepth = 24;
            p1._resizeSession = true;
            p1._clipViewport = true;
            p1._updateConnectionState('connected');
            setTestSearch('');

            // First server update arrives while server is currently in 1-display mode (1 -> 2 transition)
            p1._sock._websocket._receiveData(buildServerExtDesktop([
                { id: 0x02, x: 0, y: 0, width: 1920, height: 1080 }
            ], 0, 0));

            // ScreenUI should have auto-reattached to UI.rfb!
            expect(ScreenUI.rfb).to.not.be.null;
            expect(p1._display.screens.length).to.equal(2);
            rfbs.push(ScreenUI.rfb);

            clock.tick(600);
            const planAfterReattach = decodeLastSetDesktopSize();
            expect(planAfterReattach.screens.length).to.equal(2);
            // Shifted primary layout restored from localStorage (primary at x=800, sec at x=0)
            expect(planAfterReattach.screens[0].x).to.equal(800);
            expect(planAfterReattach.screens[1].x).to.equal(0);

            // Simulate other-client (reason=2) dropping screen count to 1 -> must re-assert 2 screens!
            sent.length = 0;
            p1._sock._websocket._receiveData(buildServerExtDesktop([
                { id: 0x02, x: 0, y: 0, width: 1920, height: 1080 }
            ], 2, 0));
            clock.tick(600);
            expect(decodeLastSetDesktopSize().screens.length).to.equal(2);

            // Explicit 2 -> 1 while connected (ScreenUI unregisters): drops server to 1 screen and clears desired secondaries
            sent.length = 0;
            ScreenUI.disconnect(true);
            expect(p1._display.screens.length).to.equal(1);
            expect(decodeLastSetDesktopSize().screens.length).to.equal(1);
            expect(UI._loadDesiredSecondaries().count).to.equal(0);

            // Restore desired 2-display state as if user kept 2 displays before disconnecting for Work
            window.localStorage.setItem(desiredKey, JSON.stringify({
                count: 1,
                windows: [{ windowId: 'open-sec-1', targetBounds: { left: 1920, top: 0, width: 1920, height: 1080 } }],
                layout: { primary: { x: 800, y: 0 }, 'open-sec-1': { x: 0, y: 0 } },
                updatedAt: Date.now()
            }));

            // Disconnect Monitor 1 cleanly
            UI.disconnect();

            // Simulate Secondary window closed before moving to 1-monitor Work laptop
            if (ScreenUI.controlChannel) {
                ScreenUI.controlChannel.close();
                ScreenUI.controlChannel = null;
            }
            ScreenUI.autoReattach = false;
            ScreenUI._cachedWindowId = null;

            // 2. Work (2 -> 1 transition): single physical monitor (isExtended = false), no open secondary
            UI._presence.clearProbed();
            UI.displayWindows = new Map([['primary', 'primary']]);
            if (window.screen) {
                overrideProp(window.screen, 'isExtended', false);
            }
            openCalls = [];
            sent.length = 0;
            UI.connect({ type: 'click' });
            const pWork = UI.rfb;
            rfbs.push(pWork);
            expect(openCalls.length).to.equal(0);
            expect(pWork._expectedSecondaryScreens).to.equal(0);
            // Home's localStorage desired preference stays intact even after temporary 1-display Work session
            expect(UI._loadDesiredSecondaries().count).to.equal(1);

            clock.tick();
            stubRfbSocket(pWork);
            pWork._sock._websocket._open();
            pWork._fbWidth = 3840;
            pWork._fbHeight = 1080;
            pWork._fbDepth = 24;
            pWork._resizeSession = true;
            pWork._clipViewport = true;
            pWork._updateConnectionState('connected');
            pWork._sock._websocket._receiveData(buildServerExtDesktop([
                { id: 0x02, x: 0, y: 0, width: 1920, height: 1080 },
                { id: 0x03, x: 1920, y: 0, width: 1920, height: 1080 }
            ], 0, 0));
            expect(decodeLastSetDesktopSize().screens.length).to.equal(1);
            UI.disconnect();

            // 3. Return Home (1 -> 2): ScreenUI was closed (browser restart), isExtended = true -> Connect opens Monitor 2 automatically!
            if (window.screen) {
                overrideProp(window.screen, 'isExtended', true);
            }
            openCalls = [];
            UI.displayWindows = new Map([['primary', 'primary']]);
            UI._presence.clearProbed();
            UI.savedMonitorLayout.clear();
            UI.connect({ type: 'click' });
            const pHome = UI.rfb;
            rfbs.push(pHome);
            expect(openCalls.length).to.equal(1);
            expect(openCalls[0].url).to.include('autoConnect=1');
            expect(pHome._expectedSecondaryScreens).to.equal(1);
            const restoredIds = Array.from(UI.displayWindows.keys()).filter(id => id !== 'primary');
            expect(restoredIds.length).to.equal(1);
            const restoredWinId = restoredIds[0];

            clock.tick();
            stubRfbSocket(pHome);
            pHome._sock._websocket._open();

            // 4. Explicit 2 -> 1 while disconnected: Monitor 2 closes -> clears desired secondaries so next Connect stays 1 display
            const connId = pHome.connectionID;
            const restoredWin = UI.displayWindows.get(restoredWinId);
            UI.disconnect();
            expect(UI.rfb).to.equal(undefined);
            restoredWin.closed = true;
            const closingCh = new BroadcastChannel(connId);
            closingCh.postMessage({ eventType: 'secondaryclosed', windowId: restoredWinId });
            closingCh.close();
            clock.tick(200);
            expect(UI._loadDesiredSecondaries().count).to.equal(0);
            openCalls = [];
            UI.displayWindows = new Map([['primary', 'primary']]);
            UI._presence.clearProbed();
            UI.connect({ type: 'click' });
            rfbs.push(UI.rfb);
            expect(UI.rfb).to.not.equal(pHome);
            expect(openCalls.length).to.equal(0);
            expect(UI.rfb._expectedSecondaryScreens).to.equal(0);
            clock.tick();
            stubRfbSocket(UI.rfb);
            UI.rfb._sock._websocket._open();
            UI.disconnect();

            // Stale pending close timer on a closed window is cancelled synchronously when UI.connect() prunes displayWindows
            UI._presence.init();
            const pruneCh = new BroadcastChannel(connId);
            UI.displayWindows = new Map([['primary', 'primary'], ['win-pruned-1', { closed: true }]]);
            pruneCh.postMessage({ eventType: 'secondaryclosed', windowId: 'win-pruned-1' });
            expect(UI._presence.isPendingOrReloading('win-pruned-1')).to.equal(true);
            UI.connect({ type: 'click' });
            rfbs.push(UI.rfb);
            expect(UI._presence.isPendingOrReloading('win-pruned-1')).to.equal(false);
            pruneCh.close();
            clock.tick();
            stubRfbSocket(UI.rfb);
            UI.rfb._sock._websocket._open();
            UI.disconnect();
        } finally {
            if (origClosest === undefined) {
                delete mockElemProto.closest;
            } else {
                mockElemProto.closest = origClosest;
            }
            if (perfStatsEl && perfStatsEl.tagName !== 'SELECT') {
                perfStatsEl.type = 'text';
            }
            setTestSearch('');
        }
    });

    it('should handle pure multi-monitor helpers (hash connectionID, asymmetric Wayland, 2x2 compaction, bounds, validation)', function () {
        expect(deriveConnectionID('https://host:8444/index.html?host=a#path=foo/bar')).to.equal('https://host:8444/');
        expect(deriveConnectionID('https://host:8444/screen.html?windowId=1#foo/bar')).to.equal('https://host:8444/');

        // Asymmetric monitors on Wayland (laptop 1440x900 @ 0,0 + external 1920x1080 @ 1440,0)
        const asymExt = { left: 1440, top: 0, width: 1920, height: 1080, availLeft: 1440, availTop: 0, availWidth: 1920, availHeight: 1080 };
        expect(normalizeWaylandRect(0, 0, 1920, 1080, asymExt)).to.deep.equal({ left: 1440, top: 0, width: 1920, height: 1080 });
        // Lagging win.screen on X11 Mon1 while window is actually at global 3840 on Mon2 must NOT double-shift
        const mon1 = { left: 1920, top: 0, width: 1920, height: 1080, availLeft: 1920, availTop: 0, availWidth: 1920, availHeight: 1080 };
        expect(normalizeWaylandRect(3840, 0, 1920, 1080, mon1)).to.deep.equal({ left: 3840, top: 0, width: 1920, height: 1080 });
        // Windows minimized (-32000, -32000) must NOT shift
        expect(normalizeWaylandRect(-32000, -32000, 160, 28, mon1)).to.deep.equal({ left: -32000, top: -32000, width: 160, height: 28 });

        // 4-monitor 2x2 grid compaction when M0 grows
        const grid = [
            { x: 0, y: 0, w: 256, h: 144 },
            { x: 192, y: 0, w: 192, h: 108 },
            { x: 0, y: 108, w: 192, h: 108 },
            { x: 192, y: 108, w: 192, h: 108 },
        ];
        compactMonitorRects(grid);
        expect(grid[1].x).to.equal(256);
        expect(grid[2].y).to.equal(144);
        expect(grid[3].x >= 192 && grid[3].y >= 144).to.equal(true);
        expect(UI._hasMonitorOverlap({
            screens: grid.map(g => ({ x: g.x, y: g.y, serverWidth: g.w, serverHeight: g.h }))
        })).to.equal(false);

        // Vertical stack compaction preserves vertical stacking when top monitor grows
        const vstack = [
            { x: 0, y: 0, w: 128, h: 108 },
            { x: 0, y: 72, w: 192, h: 108 },
        ];
        compactMonitorRects(vstack);
        expect(vstack[1]).to.deep.equal({ x: 0, y: 108, w: 192, h: 108 });

        // 3-monitor L-shape compaction closes gaps when Primary shrinks
        const lshape = [
            { x: 0, y: 0, w: 140, h: 90 },
            { x: 192, y: 0, w: 192, h: 108 },
            { x: 0, y: 108, w: 140, h: 108 },
        ];
        compactMonitorRects(lshape);
        expect(lshape[1].x).to.equal(140);
        expect(lshape[2].y).to.equal(90);

        // Bounds calculation with negative/non-zero origin
        const bounds = computeMonitorBounds([{ x: -50, y: 20, w: 100, h: 60 }, { x: 50, y: 20, w: 120, h: 60 }], 600, 400);
        expect(bounds.left).to.equal(-50);
        expect(bounds.top).to.equal(20);
        expect(bounds.width).to.equal(220);
        expect(bounds.height).to.equal(60);

        // Layout validation guards U16/bounds/integers/overlaps
        expect(validateDesktopLayout({
            serverWidth: 1920,
            serverHeight: 1080,
            screens: [{ x: 0, y: 0, serverWidth: 1920, serverHeight: 1080 }]
        })).to.equal(true);
        expect(validateDesktopLayout({
            serverWidth: 1920,
            serverHeight: 1080,
            screens: [{ x: -10, y: 0, serverWidth: 1920, serverHeight: 1080 }]
        })).to.equal(false);
        expect(validateDesktopLayout({
            serverWidth: 1920,
            serverHeight: 1080,
            screens: [{ x: 70000, y: 0, serverWidth: 1920, serverHeight: 1080 }]
        })).to.equal(false);
        expect(validateDesktopLayout({
            serverWidth: 1920,
            serverHeight: 1080,
            screens: [{ x: 0.5, y: 0, serverWidth: 1920, serverHeight: 1080 }]
        })).to.equal(false);
        expect(validateDesktopLayout({
            serverWidth: 2560,
            serverHeight: 1080,
            screens: [
                { x: 0, y: 0, serverWidth: 1920, serverHeight: 1080 },
                { x: 1000, y: 0, serverWidth: 1280, serverHeight: 720 },
            ]
        })).to.equal(false);

        // Negative-origin monitor on Wayland shifts local (0,0) -> (-1920, 0), while X11 straddling does not double-shift
        const negMon = { left: -1920, top: 0, width: 1920, height: 1080, availLeft: -1920, availTop: 0, availWidth: 1920, availHeight: 1080 };
        expect(normalizeWaylandRect(0, 0, 800, 600, negMon)).to.deep.equal({ left: -1920, top: 0, width: 800, height: 600 });
        expect(normalizeWaylandRect(1800, 0, 800, 600, mon1)).to.deep.equal({ left: 1800, top: 0, width: 800, height: 600 });

        // Compact 0.4px canvas gap and 6px diagonal offset cleanly into edge-sharing non-overlapping layout
        const subPixelGap = [
            { x: 0, y: 0, w: 100, h: 60 },
            { x: 100.4, y: 0, w: 100, h: 60 },
        ];
        compactMonitorRects(subPixelGap);
        expect(subPixelGap[1].x).to.equal(100);

        const diagonalOffset = [
            { x: 0, y: 0, w: 100, h: 60 },
            { x: 106, y: 66, w: 100, h: 60 },
        ];
        compactMonitorRects(diagonalOffset);
        expect(UI._isMonitorLayoutContiguous({
            screens: diagonalOffset.map(r => ({ x: r.x, y: r.y, serverWidth: r.w, serverHeight: r.h }))
        })).to.equal(true);
    });

    it('should support late expectSecondaryScreens, non-ExtendedDesktopSize timeout, and late ExtendedDesktopSize in resize=false', function () {
        // 1. Late expectSecondaryScreens after _supportsSetDesktopSize=true works and _windowResize keeps 1500ms deferral
        const primary = makePrimaryRFB(1920, 1080);
        primary._supportsSetDesktopSize = true;
        primary._expectedSecondaryScreens = 0;
        const setDesktopSizeSpy = sinon.spy(RFB.messages, 'setDesktopSize');
        try {
            primary.expectSecondaryScreens(1);
            expect(primary._expectedSecondaryScreens).to.equal(1);
            primary._windowResize();
            clock.tick(600);
            expect(setDesktopSizeSpy.calledOnce).to.equal(false);
            clock.tick(1000);
            expect(primary._expectedSecondaryScreens).to.equal(0);
            expect(primary._reattachWindowDone).to.equal(true);
            expect(setDesktopSizeSpy.calledOnce).to.equal(true);
        } finally {
            setDesktopSizeSpy.restore();
        }

        // 2. Non-ExtendedDesktopSize server with expectedSecondaryScreens > 0 never leaves canvas 0x0 and completes after 1500ms
        const host = document.createElement('div');
        Object.defineProperty(host, 'offsetWidth', { value: 1280, configurable: true });
        Object.defineProperty(host, 'offsetHeight', { value: 720, configurable: true });
        host.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 720 });
        container.appendChild(host);
        const touch = document.createElement('textarea');
        const noExt = new RFB(host, touch, 'wss://host:8444/websockify', { expectedSecondaryScreens: 1 }, undefined, true);
        rfbs.push(noExt);
        clock.tick();
        noExt._sock._websocket._open();
        noExt._supportsSetDesktopSize = false;
        noExt._resize(1280, 720);
        noExt._updateConnectionState('connected');
        noExt._scheduleRemoteResize();
        expect(noExt._canvas.width).to.equal(1280);
        expect(noExt._canvas.height).to.equal(720);
        clock.tick(1600);
        expect(noExt._expectedSecondaryScreens).to.equal(0);

        // 3. resize=false with secondary attaching BEFORE ExtendedDesktopSize updates primary viewport from ExtendedDesktopSize
        const host3 = document.createElement('div');
        Object.defineProperty(host3, 'offsetWidth', { value: 1000, configurable: true });
        Object.defineProperty(host3, 'offsetHeight', { value: 800, configurable: true });
        host3.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800 });
        container.appendChild(host3);
        const priNoRes = new RFB(host3, document.createElement('textarea'), 'wss://host:8444/websockify', {}, undefined, true);
        rfbs.push(priNoRes);
        clock.tick();
        priNoRes._sock._websocket._open();
        priNoRes._fbWidth = 1920;
        priNoRes._fbHeight = 1080;
        priNoRes._fbDepth = 24;
        priNoRes._resizeSession = false;
        priNoRes._scaleViewport = true;
        priNoRes._supportsSetDesktopSize = false;
        priNoRes._updateConnectionState('connected');
        const secEarly = makeSecondaryRFB(1280, 720);
        secEarly.attachSecondaryDisplay(null);
        expect(priNoRes._display.screens.length).to.equal(2);
        const extLater = [
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
            (3200 >> 8) & 0xff, 3200 & 0xff, (1080 >> 8) & 0xff, 1080 & 0xff,
            0xff, 0xff, 0xfe, 0xcc, 0x02, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x03, 0x07, 0x80, 0x00, 0x00, 0x05, 0x00, 0x02, 0xd0, 0x00, 0x00, 0x00, 0x00,
        ];
        priNoRes._sock._websocket._receiveData(new Uint8Array(extLater));
        expect(priNoRes._canvas.width).to.equal(1920);
        expect(priNoRes._canvas.height).to.equal(1080);
    });

    it('should remap async queues, close VideoFrames, preserve serverScreenId, and guard WebRTC/port indices on 3-monitor removeScreen and dispose', async function () {
        const primary = makePrimaryRFB(1920, 1080);
        primary._resizeSession = true;
        primary._updateConnectionState('connected');
        const sec1 = makeSecondaryRFB(1280, 720);
        const sec2 = makeSecondaryRFB(1600, 900);
        sec1.attachSecondaryDisplay(null);
        sec2.attachSecondaryDisplay(null);
        for (let i = 0; i < 6; i++) await nextTick();

        // Assign serverScreenIds [0x02, 0x03, 0x04]
        const ext3 = [
            0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
            (4800 >> 8) & 0xff, 4800 & 0xff, (1080 >> 8) & 0xff, 1080 & 0xff,
            0xff, 0xff, 0xfe, 0xcc, 0x03, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, (1920 >> 8) & 0xff, 1920 & 0xff, (1080 >> 8) & 0xff, 1080 & 0xff, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x03, (1920 >> 8) & 0xff, 1920 & 0xff, 0x00, 0x00, (1280 >> 8) & 0xff, 1280 & 0xff, (720 >> 8) & 0xff, 720 & 0xff, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00, 0x00, 0x04, (3200 >> 8) & 0xff, 3200 & 0xff, 0x00, 0x00, (1600 >> 8) & 0xff, 1600 & 0xff, (900 >> 8) & 0xff, 900 & 0xff, 0x00, 0x00, 0x00, 0x00,
        ];
        primary._sock._websocket._receiveData(new Uint8Array(ext3));
        clock.tick(600);
        expect(primary._display.screens[1].serverScreenId).to.equal(0x03);
        expect(primary._display.screens[2].serverScreenId).to.equal(0x04);

        // Queue a rect + VideoFrames across screens 1 and 2 before removing screen 1
        let closed1 = 0;
        let closed2 = 0;
        const vf1 = { displayWidth: 100, displayHeight: 100, codedWidth: 100, codedHeight: 100, close() { closed1++; } };
        const vf2 = { displayWidth: 100, displayHeight: 100, codedWidth: 100, codedHeight: 100, close() { closed2++; } };
        primary._display.videoFrameRect(1, vf1, 10, 1930, 10, 100, 100);
        primary._display.videoFrameRect(2, vf2, 10, 3210, 10, 100, 100);
        primary._display._webrtcRelayQueue.set(2, [{ webrtc: { kind: 1, screenId: 2, payload: 'stale' } }]);

        const setDesktopSizeSpy = sinon.spy(RFB.messages, 'setDesktopSize');
        try {
            sec1.disconnect(true);
            for (let i = 0; i < 6; i++) await nextTick();
            // Removed screen 1's VideoFrame must be closed; screen 2's VideoFrame must be remapped to screenIndex=1
            expect(closed1).to.equal(1);
            expect(closed2).to.equal(0);
            const qFrame = primary._display._asyncFrameQueue.find(f => f[0] === 10);
            expect(qFrame[2].length).to.equal(2);
            expect(qFrame[2][1].screenId).to.equal(1);
            expect(qFrame[2][1].screenLocations[0].screenIndex).to.equal(1);
            // Stale WebRTC relay queue for shifted index discarded
            expect(primary._display._webrtcRelayQueue.has(1)).to.equal(false);
            // Sec2 must keep its encoder ID 0x04 rather than stealing closed Sec1's 0x03!
            expect(setDesktopSizeSpy.calledOnce).to.equal(true);
            expect(setDesktopSizeSpy.firstCall.args[1].screens.map(s => s.serverScreenId)).to.deep.equal([0x02, 0x04]);
        } finally {
            setDesktopSizeSpy.restore();
        }

        // Secondary rejects stale WebRTC signal for mismatched screenId
        const routeSpy = sinon.spy(sec2._webrtc, '_routeWebRTCSignal');
        sec2._webrtc._onRelayedWebRTCSignal(1, 2, 'stale-sdp');
        expect(routeSpy.calledOnce).to.equal(false);
        routeSpy.restore();

        // Display.dispose() drains _syncFrameQueue and closes VideoFrames/ImageBitmaps
        let syncVfClosed = 0;
        let syncBmpClosed = 0;
        sec2._display._syncFrameQueue.push(
            { type: 'video_frame', frame: { close() { syncVfClosed++; } }, screenLocations: [{ x: 0, y: 0 }] },
            { type: 'bitmap', img: { close() { syncBmpClosed++; } }, screenLocations: [{ x: 0, y: 0 }] }
        );
        sec2.disconnect(false);
        expect(syncVfClosed).to.equal(1);
        expect(syncBmpClosed).to.equal(1);
        expect(sec2._display._syncFrameQueue.length).to.equal(0);
        try { vf2.close(); } catch (e) { /* already closed */ }
    });

    it('should avoid multi-primary BroadcastChannel storms, survive secondary F5 reload, preserve layout on restart register, handle partial popup block, and isolate sessions', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 600;
        mmCanvas.height = 400;

        for (const [key, val] of [
            ['host', '127.0.0.1'],
            ['port', '8444'],
            ['path', 'sessionA'],
            ['encrypt', true],
            ['resize', 'remote'],
            ['reconnect', false],
        ]) {
            const el = document.getElementById('noVNC_setting_' + key);
            if (el.tagName !== 'SELECT') {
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

        // 1. Cross-session isolation in localStorage
        const keyA = UI._getDesiredSecondariesKey();
        UI.forceSetting('path', 'sessionB', false);
        const keyB = UI._getDesiredSecondariesKey();
        expect(keyA).to.not.equal(keyB);
        UI.forceSetting('path', 'sessionA', false);

        // 2. Two primary tabs do NOT ping-pong or pollute probed secondaries / windowTargetBounds when secondary is owned by Primary 2
        const primary1 = makePrimaryRFB(1920, 1080);
        UI.rfb = primary1;
        UI._presence.init();
        const rebroadcastSpy = sinon.spy(primary1, 'rebroadcastPrimaryConnected');
        const ch = new BroadcastChannel(primary1.connectionID);
        ch.postMessage({
            eventType: 'secondary_alive',
            windowId: 'win-on-p2',
            screenID: 'sec-on-p2',
            primaryScreenID: 'some-other-primary-id',
            targetBounds: { left: 1920, top: 0, width: 1280, height: 720 },
        });
        expect(rebroadcastSpy.calledOnce).to.equal(false);
        expect(UI._presence.hasProbed('win-on-p2')).to.equal(false);
        expect(UI.windowTargetBounds.has('win-on-p2')).to.equal(false);
        rebroadcastSpy.restore();

        // 3. Secondary F5 reload grace: secondaryclosed followed by secondary_alive within 150ms preserves window & layout
        const fakeWin = { closed: false };
        UI.displayWindows.set('win-reload', fakeWin);
        UI.savedMonitorLayout = new Map([['primary', { x: 1280, y: 0 }], ['win-reload', { x: 0, y: 0 }]]);
        UI._persistSavedMonitorLayout();
        ch.postMessage({ eventType: 'secondaryclosed', windowId: 'win-reload' });
        clock.tick(50);
        ch.postMessage({
            eventType: 'secondary_alive',
            windowId: 'win-reload',
            screenID: 'sec-reloaded',
            primaryScreenID: primary1._display.screenID,
        });
        clock.tick(200);
        expect(UI.displayWindows.has('win-reload')).to.equal(true);
        expect(UI.savedMonitorLayout.has('win-reload')).to.equal(true);
        ch.close();

        // 4. Browser restart register after Primary is connected restores custom layout
        primary1.addEventListener('screenregistered', UI.screenRegistered);
        UI.savedMonitorLayout = new Map([['primary', { x: 1280, y: 0 }], ['win-restored', { x: 0, y: 0 }]]);
        UI.registeredWindows = new Map([['primary', 'primary']]);
        const secNew = makeSecondaryRFB(1280, 720);
        setTestSearch('?windowId=win-restored');
        secNew.attachSecondaryDisplay(null);
        setTestSearch('');
        expect(primary1._display.screens[0].x).to.equal(1280);
        expect(primary1._display.screens[1].x).to.equal(0);

        // 5. Partial popup block during _restoreDesiredSecondaryMonitors preserves desired count = 2 even after popup 1 registers
        let openAttempt = 0;
        const restoreOpen = overrideProp(window, 'open', () => {
            openAttempt++;
            return openAttempt === 1 ? { closed: false } : null;
        });
        try {
            const opened = UI._restoreDesiredSecondaryMonitors({
                count: 2,
                windows: [
                    { windowId: 'old-1', targetBounds: { left: 1920, top: 0, width: 1280, height: 720 } },
                    { windowId: 'old-2', targetBounds: { left: 3200, top: 0, width: 1280, height: 720 } },
                ],
                layout: { primary: { x: 0, y: 0 }, 'old-1': { x: 1920, y: 0 }, 'old-2': { x: 3200, y: 0 } },
            });
            expect(opened).to.equal(1);
            expect(UI._loadDesiredSecondaries().count).to.equal(2);
            expect(UI._blockedDesiredSecondaries.count).to.equal(1);
        } finally {
            restoreOpen();
        }

        // 6. _largestFreeRectOnScreen keeps identical free rect when 4 surrounding obstacles occur
        const freeRes = UI._largestFreeRectOnScreen(
            { left: 0, top: 0, width: 2000, height: 1200 },
            [
                { left: 0, top: 0, width: 600, height: 1200 },
                { left: 1400, top: 0, width: 600, height: 1200 },
                { left: 0, top: 0, width: 2000, height: 300 },
                { left: 0, top: 900, width: 2000, height: 300 },
            ],
            false
        );
        expect(freeRes.rect).to.deep.equal({ left: 600, top: 300, width: 800, height: 600 });
    });

    it('should normalize forcedResolution strings, restore snapshots, handle encoded-frame decode/disposal errors, and preserve layout across full secondary F5 reload & unconfirmed primary switch', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 600;
        mmCanvas.height = 400;

        // 1. forcedResolutionX/Y string coercion prevents string concatenation in SetDesktopSize & validateDesktopLayout
        const primary = makePrimaryRFB(1920, 1080);
        primary.forcedResolutionX = '1280';
        primary.forcedResolutionY = '720';
        expect(primary.forcedResolutionX).to.equal(1280);
        expect(primary.forcedResolutionY).to.equal(720);
        const forcedSize = primary._display.getScreenSize(1, '1280', '720', false, true, true, 0, true);
        expect(forcedSize.serverWidth).to.equal(1280);
        expect(forcedSize.serverHeight).to.equal(720);
        expect(validateDesktopLayout(forcedSize)).to.equal(true);
        primary.forcedResolutionX = '0';
        expect(primary.forcedResolutionX).to.equal(null);

        // 2. snapshotScreens / restoreScreens restores serverReportedWidth/Height on aborted resize
        primary._display.applyServerResolution(1600, 900, 0);
        const snap = primary._display.snapshotScreens();
        primary._display.applyServerResolution(0, 0, 0);
        primary._display.restoreScreens(snap);
        expect(primary._display.screens[0].serverReportedWidth).to.equal(1600);
        expect(primary._display.screens[0].serverReportedHeight).to.equal(900);

        // 3. applyScreenPlan rejects non-integers and overlapping screens
        const secPlanCheck = makeSecondaryRFB(1280, 720);
        secPlanCheck.attachSecondaryDisplay(null);
        let nonIntThrew = false;
        try {
            primary.applyScreenPlan({
                serverWidth: 3200,
                serverHeight: 1080,
                screens: [
                    { screenID: primary._display.screenID, x: 0.5, y: 0, serverWidth: 1920, serverHeight: 1080 },
                    { screenID: secPlanCheck._display.screenID, x: 1920, y: 0, serverWidth: 1280, serverHeight: 720 },
                ]
            });
        } catch (err) {
            nonIntThrew = true;
        }
        expect(nonIntThrew).to.equal(true);
        let overlapThrew = false;
        try {
            primary.applyScreenPlan({
                serverWidth: 1920,
                serverHeight: 1080,
                screens: [
                    { screenID: primary._display.screenID, x: 0, y: 0, serverWidth: 1920, serverHeight: 1080 },
                    { screenID: secPlanCheck._display.screenID, x: 500, y: 0, serverWidth: 1280, serverHeight: 720 },
                ]
            });
        } catch (err) {
            overlapThrew = true;
        }
        expect(overlapThrew).to.equal(true);
        secPlanCheck.disconnect(true);

        // 4. drawVideoFrame and _handleEncodedFrame safely close VideoFrames when renderer is null or disposed and recover on decode error
        let closedMissingRenderer = 0;
        const secVid = makeSecondaryRFB(1280, 720);
        const savedRenderer = secVid._display._renderer;
        secVid._display._renderer = null;
        secVid._display.drawVideoFrame({ close() { closedMissingRenderer++; } }, 0, 0, 1280, 720);
        expect(closedMissingRenderer).to.equal(1);
        secVid._display._renderer = savedRenderer;

        let asyncFrameClosed = 0;
        const fakeInstances = [];
        overrideProp(globalThis, 'VideoDecoder', class MockVideoDecoder {
            constructor(init) {
                this._init = init;
                this.state = 'configured';
                fakeInstances.push(this);
            }
            configure() {}
            decode() { throw new Error('corrupt chunk'); }
            close() { this.state = 'closed'; }
        });
        overrideProp(globalThis, 'EncodedVideoChunk', class MockEncodedChunk {
            constructor(opts) { this.opts = opts; }
        });
        secVid._display._configureLocalDecoder = () => {};
        secVid._display._handleEncodedFrame({
            data: { codec: 'h264', keyFrame: true, streamMode: 0, data: new Uint8Array([1, 2]), x: 0, y: 0, width: 1280, height: 720, frameId: 1 }
        });
        expect(secVid._display._localDecoderNeedKey).to.equal(true);
        expect(secVid._display._localDecoderMeta.size).to.equal(0);
        secVid._display._disposed = true;
        fakeInstances[0]._init.output({ timestamp: 1, close() { asyncFrameClosed++; } });
        expect(asyncFrameClosed).to.equal(1);
        secVid._display._disposed = false;
        secVid.disconnect(false);

        // 5. Full Secondary F5 reload flow (secondaryclosed + unregister before reload): layout preserved and restored on re-register
        UI.rfb = primary;
        UI._presence.init();
        primary.addEventListener('screenregistered', UI.screenRegistered);
        const reloadedPopup = { closed: false };
        UI.displayWindows = new Map([['primary', 'primary'], ['win-f5', reloadedPopup]]);
        setTestSearch('?windowId=win-f5');
        ScreenUI.connect();
        setTestSearch('');
        const secF5Width = ScreenUI.screen.serverWidth;
        const secF5Height = ScreenUI.screen.serverHeight;
        UI._saveMonitorLayout({
            screens: [
                { screenID: primary._display.screenID, x: secF5Width, y: 0, serverWidth: 1920, serverHeight: 1080 },
                { screenID: ScreenUI.screenID, x: 0, y: 0, serverWidth: secF5Width, serverHeight: secF5Height },
            ]
        });
        // Trigger unload sequence matching cleanupSecondaryOnUnload (secondaryclosed then unregister)
        const f5Chan = new BroadcastChannel(primary.connectionID);
        f5Chan.postMessage({ eventType: 'secondaryclosed', windowId: 'win-f5', screenID: ScreenUI.screenID });
        ScreenUI.disconnect(true);
        if (ScreenUI.controlChannel) {
            ScreenUI.controlChannel.close();
            ScreenUI.controlChannel = null;
        }
        ScreenUI.screen = {};
        ScreenUI.screenID = null;
        f5Chan.close();
        expect(UI.savedMonitorLayout.has('win-f5')).to.equal(true);
        expect(UI._loadDesiredSecondaries().count).to.equal(1);

        // Reloaded ScreenUI starts on ?windowId=win-f5, sends secondary_alive, then connects -> custom left-hand layout restored
        setTestSearch('?windowId=win-f5');
        ScreenUI.start();
        ScreenUI._postSecondaryAlive();
        ScreenUI.connect();
        setTestSearch('');
        expect(primary._display.screens.length).to.equal(2);
        expect(primary._display.screens[0].x).to.equal(secF5Width);
        expect(primary._display.screens[1].x).to.equal(0);
        ScreenUI.disconnect(true);

        // 6. Unconfirmed ScreenUI primary switch sends unregister (no zombie) and terminate clears UI.rfb if close blocked
        const orphanCheck = new BroadcastChannel(primary.connectionID);
        const sawUnreg = [];
        orphanCheck.addEventListener('message', (ev) => {
            if (ev.data && ev.data.eventType === 'unregister') {
                sawUnreg.push(ev.data.screenID);
            }
        });
        setTestSearch('?windowId=win-race');
        ScreenUI.connect();
        ScreenUI._registrationConfirmed = false;
        ScreenUI.handleControlMessage({ data: { eventType: 'primaryconnected', screenID: 'primary-two' } });
        setTestSearch('');
        expect(sawUnreg.length).to.equal(1);
        ScreenUI.handleControlMessage({ data: { eventType: 'terminate' } });
        expect(ScreenUI.rfb).to.equal(null);
        expect(ScreenUI.connected).to.equal(false);
        orphanCheck.close();

        // 7. disconnectFinished hides Displays button & ScreenUI strips targetWidth-only params
        document.getElementById('noVNC_displays_button').classList.remove('noVNC_hidden');
        UI.disconnectFinished({ detail: { clean: true } });
        expect(document.getElementById('noVNC_displays_button').classList.contains('noVNC_hidden')).to.equal(true);
        const stripCalls = [];
        const stripStub = (...args) => stripCalls.push(args);
        stripStub._isTestStub = true;
        overrideProp(window, 'history', { replaceState: stripStub });
        ScreenUI.screen = {};
        ScreenUI.screenID = null;
        setTestSearch('?windowId=win-strip&targetWidth=900&targetHeight=700');
        ScreenUI.connect();
        setTestSearch('');
        expect(stripCalls.length).to.equal(1);
        expect(stripCalls[0][2]).to.not.include('targetWidth');

        // 8. KasmVideoDecoder.resetScreensFrom clears removed/shifted screen decoders
        const kv = new KasmVideoDecoder(primary, primary._display);
        let closedDec = 0;
        kv._decoders.set(0, { decoder: { close() { closedDec += 10; } } });
        kv._decoders.set(1, { decoder: { close() { closedDec += 1; } } });
        kv._decoders.set(2, { decoder: { close() { closedDec += 1; } } });
        kv.resetScreensFrom(1);
        expect(closedDec).to.equal(2);
        expect(kv._decoders.has(0)).to.equal(true);
        expect(kv._decoders.has(1)).to.equal(false);

        // 9. _handleExtendedDesktopSize updates secondary even if server lists secondary at screenRects[0]
        const priExt = makePrimaryRFB(1920, 1080);
        priExt._resizeSession = false;
        const secExt = makeSecondaryRFB(1280, 720);
        secExt.attachSecondaryDisplay(null);
        priExt._display.applyServerResolution(0, 0, 1);
        priExt._primaryServerScreenId = 0x01;
        priExt._FBU = { x: 0, y: 0, width: 3200, height: 1080, encoding: 0 };
        priExt._sock._rQ = new Uint8Array([
            2, 0, 0, 0,
            0x00, 0x00, 0x00, 0x02, 0x07, 0x80, 0x00, 0x00, 0x05, 0x00, 0x02, 0xd0, 0, 0, 0, 0,
            0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x07, 0x80, 0x04, 0x38, 0, 0, 0, 0,
        ]);
        priExt._sock._rQi = 0;
        priExt._sock._rQlen = priExt._sock._rQ.length;
        priExt._handleExtendedDesktopSize();
        expect(priExt._display.screens[1].serverReportedWidth).to.equal(1280);
        expect(priExt._display.screens[1].serverReportedHeight).to.equal(720);
        secExt.disconnect(true);

        // 10. Partial popup block keeps blocked count = 2 AFTER first restored popup registers and empty screenRegistered({}) preserves saved layout
        UI.rfb = priExt;
        priExt.addEventListener('screenregistered', UI.screenRegistered);
        UI.registeredWindows = new Map([['primary', 'primary']]);
        let popupIdx = 0;
        const restorePartialOpen = overrideProp(window, 'open', () => {
            popupIdx++;
            return popupIdx === 1 ? { closed: false } : null;
        });
        try {
            UI.displayWindows = new Map([['primary', 'primary']]);
            UI._restoreDesiredSecondaryMonitors({
                count: 2,
                windows: [
                    { windowId: 'old-a', targetBounds: { left: 1920, top: 0, width: 1280, height: 720 } },
                    { windowId: 'old-b', targetBounds: { left: 3200, top: 0, width: 1280, height: 720 } },
                ],
                layout: { primary: { x: 0, y: 0 }, 'old-a': { x: 1920, y: 0 }, 'old-b': { x: 3200, y: 0 } },
            });
            const openedWinId = Array.from(UI.displayWindows.keys()).find(k => k !== 'primary');
            expect(Boolean(openedWinId)).to.equal(true);
            setTestSearch(`?windowId=${openedWinId}`);
            const firstPopupSec = makeSecondaryRFB(1280, 720);
            firstPopupSec.attachSecondaryDisplay(null);
            setTestSearch('');
            // Empty detail screenRegistered({}) must NOT overwrite savedMonitorLayout
            const expectedSizeBefore = UI.savedMonitorLayout.size;
            priExt.dispatchEvent(new CustomEvent('screenregistered', {}));
            expect(UI.savedMonitorLayout.size).to.equal(expectedSizeBefore);
            expect(UI._loadDesiredSecondaries().count).to.equal(2);
            firstPopupSec.disconnect(true);
        } finally {
            restorePartialOpen();
        }

        // 11. monitorMouseUp is safe when UI.rfb is null
        UI.rfb = undefined;
        UI.sortedMonitors = [{ x: 0, y: 0, w: 100, h: 60, scale: 1, num: 1, fill: '#fff', isDragging: true }];
        UI.monitorDragOk = true;
        UI.monitorMouseUp({ preventDefault() {}, stopPropagation() {} });
        expect(UI.monitorDragOk).to.equal(false);
    });

    it('should prevent cross-tab secondary hijack, handle async probe ordering, isolate sessionScope, persist blocked slots across reconnects, and support real F5 register-before-alive', function () {
        const mmCanvas = document.getElementById('noVNC_multiMonitorWidget');
        mmCanvas.width = 600;
        mmCanvas.height = 400;
        if (window.screen) {
            overrideProp(window.screen, 'isExtended', true);
        }
        for (const [key, val] of [
            ['host', '127.0.0.1'],
            ['port', '8444'],
            ['path', 'sessionA'],
            ['encrypt', true],
            ['resize', 'remote'],
            ['reconnect', false],
        ]) {
            const el = document.getElementById('noVNC_setting_' + key);
            if (el.tagName !== 'SELECT') {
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

        // 1. Confirmed secondary on Primary 1 ignores primaryconnected, secondarydisconnected, and terminate from Primary 2
        const primary1 = makePrimaryRFB(1920, 1080);
        setTestSearch('?windowId=win-p1-s1');
        ScreenUI.connect();
        setTestSearch('');
        expect(primary1._display.screens.length).to.equal(2);
        expect(ScreenUI._registrationConfirmed).to.equal(true);
        const origPrimaryId = ScreenUI.lastPrimaryScreenID;

        const primary2 = makePrimaryRFB(1920, 1080);
        // primary2 auto-broadcasts primaryconnected; confirmed ScreenUI must stay on primary1
        expect(primary1._display.screens.length).to.equal(2);
        expect(primary2._display.screens.length).to.equal(1);
        expect(ScreenUI.lastPrimaryScreenID).to.equal(origPrimaryId);
        // primary2 disconnect (secondarydisconnected) and terminate must not affect ScreenUI on primary1
        primary2.terminate();
        primary2.disconnect();
        expect(ScreenUI.rfb).to.not.equal(null);
        expect(ScreenUI.lastPrimaryScreenID).to.equal(origPrimaryId);
        ScreenUI.disconnect(true);
        if (ScreenUI.controlChannel) {
            ScreenUI.controlChannel.close();
            ScreenUI.controlChannel = null;
        }
        ScreenUI.screen = {};
        ScreenUI.screenID = null;
        primary1.disconnect();

        // 2. Async probe_secondaries: secondary_alive arriving BEFORE primary_active gets purged from probed secondaries & windowTargetBounds
        UI.rfb = undefined;
        UI._presence.init();
        const spyCh = new BroadcastChannel(primary1.connectionID);
        spyCh.postMessage({
            eventType: 'secondary_alive',
            windowId: 'win-foreign',
            screenID: 'sec-foreign',
            primaryScreenID: 'foreign-primary-1',
            targetBounds: { left: 1920, top: 0, width: 1280, height: 720 },
        });
        expect(UI._presence.hasProbed('win-foreign')).to.equal(true);
        expect(UI.windowTargetBounds.has('win-foreign')).to.equal(true);
        spyCh.postMessage({
            eventType: 'primary_active',
            instanceId: 'other-tab-id',
            primaryScreenID: 'foreign-primary-1',
            windowIds: ['win-foreign'],
        });
        expect(UI._presence.hasProbed('win-foreign')).to.equal(false);
        expect(UI.windowTargetBounds.has('win-foreign')).to.equal(false);
        expect(UI._presence.hasForeignPrimary('foreign-primary-1')).to.equal(true);
        // primary_inactive releases foreign records once that tab disconnects
        spyCh.postMessage({
            eventType: 'primary_inactive',
            instanceId: 'other-tab-id',
            primaryScreenID: 'foreign-primary-1',
        });
        expect(UI._presence.hasForeignPrimary('foreign-primary-1')).to.equal(false);
        spyCh.close();

        // 3. Session scoping via sessionScope isolates sessionA vs sessionB on same origin
        const rfbA = new RFB(document.createElement('div'), document.createElement('textarea'), 'wss://host:8444/sessionA', { sessionScope: 'host:8444/sessionA' }, undefined, true);
        rfbs.push(rfbA);
        clock.tick();
        rfbA._sock._websocket._open();
        rfbA._updateConnectionState('connected');
        setTestSearch('?windowId=win-sec-b&sessionScope=' + encodeURIComponent('host:8444/sessionB'));
        const rfbB = new RFB(document.createElement('div'), document.createElement('textarea'), '', { sessionScope: 'host:8444/sessionB' }, undefined, false);
        rfbs.push(rfbB);
        rfbB.attachSecondaryDisplay(null);
        setTestSearch('');
        expect(rfbA._display.screens.length).to.equal(1);
        rfbB.disconnect(false);
        rfbA.disconnect();

        // 4. Blocked popup slots survive disconnectFinished / reconnect and delete credited keys from blocked.layout
        const priBlocked = makePrimaryRFB(1920, 1080);
        UI.rfb = priBlocked;
        priBlocked.addEventListener('screenregistered', UI.screenRegistered);
        UI.registeredWindows = new Map([['primary', 'primary']]);
        let popAttempt = 0;
        const restoreBlock = overrideProp(window, 'open', () => {
            popAttempt++;
            return popAttempt === 1 ? { closed: false } : null;
        });
        try {
            UI._restoreDesiredSecondaryMonitors({
                count: 2,
                windows: [
                    { windowId: 'old-b1', targetBounds: { left: 1920, top: 0, width: 1280, height: 720 } },
                    { windowId: 'old-b2', targetBounds: { left: 3200, top: 0, width: 1280, height: 720 } },
                ],
                layout: { primary: { x: 0, y: 0 }, 'old-b1': { x: 1920, y: 0 }, 'old-b2': { x: 3200, y: 0 } },
            });
        } finally {
            restoreBlock();
        }
        // Simulate transient disconnectFinished while popup 1 remains open
        priBlocked.disconnect();
        UI.disconnectFinished({ detail: { clean: true } });
        expect(UI._blockedDesiredSecondaries).to.not.equal(null);
        expect(UI._loadBlockedDesiredSecondaries().count).to.equal(1);
        const openedB1 = Array.from(UI.displayWindows.keys()).find(k => k !== 'primary');
        const priReconn = makePrimaryRFB(1920, 1080);
        UI.rfb = priReconn;
        priReconn.addEventListener('screenregistered', UI.screenRegistered);
        setTestSearch(`?windowId=${openedB1}`);
        const secB1 = makeSecondaryRFB(1280, 720);
        secB1.attachSecondaryDisplay(null);
        setTestSearch('');
        expect(UI._loadDesiredSecondaries().count).to.equal(2);
        // Manual Add Monitor fills remaining blocked slot and deletes old-b2 from blocked/desired layout
        setTestSearch('?windowId=manual-b2');
        const secB2 = makeSecondaryRFB(1280, 720);
        secB2.attachSecondaryDisplay(null);
        setTestSearch('');
        expect(UI._blockedDesiredSecondaries).to.equal(null);
        expect(UI._loadBlockedDesiredSecondaries()).to.equal(null);
        expect(Object.hasOwn(UI._loadDesiredSecondaries().layout, 'old-b2')).to.equal(false);
        secB1.disconnect(true);
        secB2.disconnect(true);

        // 5. Real F5 order: register arrives BEFORE secondary_alive, plus >150ms unreferenced reload grace (600ms)
        UI.rfb = priReconn;
        UI._presence.init();
        const unrefCh = new BroadcastChannel(priReconn.connectionID);
        UI.displayWindows = new Map([['primary', 'primary']]);
        UI.savedMonitorLayout = new Map([['primary', { x: 1280, y: 0 }], ['win-unref', { x: 0, y: 0 }]]);
        UI._persistSavedMonitorLayout();
        unrefCh.postMessage({ eventType: 'secondaryclosed', windowId: 'win-unref' });
        clock.tick(250);
        // Still within 600ms unreferenced F5 grace: register arrives BEFORE secondary_alive!
        setTestSearch('?windowId=win-unref');
        const secUnref = makeSecondaryRFB(1280, 720);
        secUnref.attachSecondaryDisplay(null);
        setTestSearch('');
        expect(priReconn._display.screens[0].x).to.equal(1280);
        expect(priReconn._display.screens[1].x).to.equal(0);
        expect(UI._presence.isPendingOrReloading('win-unref')).to.equal(false);
        expect(UI._presence.hasPendingTransitions()).to.equal(false);
        unrefCh.close();
        secUnref.disconnect(true);

        // 6. KasmVideoDecoder.resetScreensFrom also prunes stale _timestampMap entries
        const kv2 = new KasmVideoDecoder(priReconn, priReconn._display);
        kv2._timestampMap.set(1, { screenId: 0 });
        kv2._timestampMap.set(2, { screenId: 1 });
        kv2.resetScreensFrom(1);
        expect(kv2._timestampMap.has(1)).to.equal(true);
        expect(kv2._timestampMap.has(2)).to.equal(false);
    });

    it('should encapsulate discovery, foreign-primary filtering, and reload-vs-close grace timers in SecondaryPresenceTracker', function () {
        const displayWindows = new Map([['primary', 'primary']]);
        const registeredWindows = new Map([['primary', 'primary']]);
        const targetBoundsMap = new Map();
        const savedLayouts = new Set();
        const closedCalls = [];
        let pruneCalls = 0;

        const rfb = makePrimaryRFB(1920, 1080);
        rfb._rfbConnectionState = 'connected';
        const connId = rfb.connectionID;

        const tracker = new SecondaryPresenceTracker({
            getConnectionID: () => connId,
            getSessionScope: () => 'host:8443/app',
            isSafeWindowKey: key => typeof key === 'string' && key.length > 0 && key !== '__proto__',
            getState: () => ({
                rfb,
                displayWindows,
                registeredWindows,
                hasSavedLayout: winId => savedLayouts.has(winId),
            }),
            setTargetBounds: (winId, bounds) => targetBoundsMap.set(winId, bounds),
            deleteTargetBounds: winId => targetBoundsMap.delete(winId),
            onWindowClosed: (winId) => {
                displayWindows.delete(winId);
                targetBoundsMap.delete(winId);
                closedCalls.push(winId);
            },
            onPruneNeeded: () => {
                pruneCalls++;
            },
        });

        const peerCh = new BroadcastChannel(connId);
        try {
            tracker.init();

            // 1. Session scope filtering ignores mismatched scopes
            peerCh.postMessage({
                eventType: 'secondary_alive',
                windowId: 'win-other-scope',
                screenID: 'sec-other-scope',
                sessionScope: 'host:8443/other',
            });
            expect(tracker.hasProbed('win-other-scope')).to.equal(false);

            // 2. Foreign primary tracking isolates other-tab secondaries and survives probe(false)
            peerCh.postMessage({
                eventType: 'primary_active',
                instanceId: 'foreign-inst',
                primaryScreenID: 'foreign-primary',
                sessionScope: 'host:8443/app',
                windowIds: ['win-foreign'],
            });
            expect(tracker.hasForeignPrimary('foreign-primary')).to.equal(true);
            tracker.probe(false);
            expect(tracker.hasForeignPrimary('foreign-primary')).to.equal(true);
            peerCh.postMessage({
                eventType: 'secondary_alive',
                windowId: 'win-foreign',
                screenID: 'sec-foreign',
                primaryScreenID: 'foreign-primary',
                sessionScope: 'host:8443/app',
                targetBounds: { left: 1920, top: 0, width: 800, height: 600 },
            });
            expect(tracker.hasProbed('win-foreign')).to.equal(false);
            expect(targetBoundsMap.has('win-foreign')).to.equal(false);

            // 3. Referenced open window across slow reload: 150ms close grace -> 2000ms reload guard, cancelled by markRegistered
            displayWindows.set('win-open-reload', { closed: false });
            peerCh.postMessage({ eventType: 'secondaryclosed', windowId: 'win-open-reload' });
            clock.tick(150);
            expect(closedCalls).to.deep.equal([]);
            expect(tracker.isPendingOrReloading('win-open-reload')).to.equal(true);
            clock.tick(1999);
            expect(pruneCalls).to.equal(0);
            tracker.markRegistered('win-open-reload');
            expect(tracker.isPendingOrReloading('win-open-reload')).to.equal(false);
            clock.tick(500);
            expect(pruneCalls).to.equal(0);

            // 4. secondary_alive canceling pending close arms 1500ms alive-reload guard that triggers onPruneNeeded if never registered
            peerCh.postMessage({ eventType: 'secondaryclosed', windowId: 'win-alive-timeout' });
            clock.tick(50);
            peerCh.postMessage({
                eventType: 'secondary_alive',
                windowId: 'win-alive-timeout',
                screenID: 'sec-alive-timeout',
                primaryScreenID: rfb._display.screenID,
                targetBounds: { left: 1920, top: 0, width: 1024, height: 768 },
            });
            expect(tracker.isPendingOrReloading('win-alive-timeout')).to.equal(true);
            expect(targetBoundsMap.get('win-alive-timeout')).to.deep.equal({ left: 1920, top: 0, width: 1024, height: 768 });
            clock.tick(1500);
            expect(pruneCalls).to.equal(1);
            expect(tracker.isPendingOrReloading('win-alive-timeout')).to.equal(false);

            // 5. Unreferenced window uses 600ms grace before invoking onWindowClosed
            peerCh.postMessage({ eventType: 'secondaryclosed', windowId: 'win-unref-close' });
            clock.tick(599);
            expect(closedCalls).to.deep.equal([]);
            clock.tick(1);
            expect(closedCalls).to.deep.equal(['win-unref-close']);

            // 6. dispose() cancels active close/reload timers and clears tracked state
            peerCh.postMessage({ eventType: 'secondaryclosed', windowId: 'win-dispose' });
            expect(tracker.hasPendingTransitions()).to.equal(true);
            tracker.dispose();
            expect(tracker.hasPendingTransitions()).to.equal(false);
            expect(tracker.probedCount).to.equal(0);
            expect(tracker.hasForeignPrimary('foreign-primary')).to.equal(false);
            clock.tick(5000);
            expect(closedCalls).to.deep.equal(['win-unref-close']);
        } finally {
            tracker.dispose();
            peerCh.close();
        }
    });

    it('should reject out-of-range server screen IDs (>= 8), trigger SetDesktopSize normalization, and route KasmVideo rects by bounds', function () {
        // 1. Multi-monitor helper normalization handles edge inputs (-0, floats, strings, NaN/null) and duplicates
        expect(MAX_VIDEO_SCREEN_ID).to.equal(7);
        expect(isValidVideoScreenId(0)).to.equal(true);
        expect(isValidVideoScreenId(-0)).to.equal(true);
        expect(isValidVideoScreenId(7)).to.equal(true);
        expect(isValidVideoScreenId(8)).to.equal(false);
        expect(isValidVideoScreenId(1.5)).to.equal(false);
        expect(isValidVideoScreenId('0')).to.equal(false);
        expect(isValidVideoScreenId(NaN)).to.equal(false);
        expect(isValidVideoScreenId(null)).to.equal(false);
        expect(isValidVideoScreenId(undefined)).to.equal(false);
        expect(isValidVideoScreenId(410529358)).to.equal(false);
        expect(Object.is(normalizeServerScreenId(-0), 0)).to.equal(true);
        expect(normalizeServerScreenId(1.5)).to.equal(null);
        expect(normalizeServerScreenId('0')).to.equal(null);
        expect(normalizeServerScreenId(410529358)).to.equal(null);
        expect(sanitizeServerScreenIds([0, -0, 410529358, 0x3b, 3, 3, -1, 1.5, '2', NaN, null, undefined, 8])).to.deep.equal([0, 3]);

        // 2. Stale sessionStorage IDs >= 8 are discarded on load and on live serverscreenschanged events
        window.sessionStorage.clear();
        window.sessionStorage.setItem(UI.SAVED_SERVER_SCREENS_KEY, JSON.stringify({
            primaryServerScreenId: 410529358,
            knownServerScreenIds: [0, 410529358, 2]
        }));
        UI.savedServerScreens = { primaryServerScreenId: null, knownServerScreenIds: [] };
        UI._loadSavedServerScreens();
        expect(UI.savedServerScreens).to.deep.equal({
            primaryServerScreenId: null,
            knownServerScreenIds: [0, 2]
        });

        // 3a. When screenRects[0].id >= 8 on a multi-screen list, geometric fallback recovers (0, 0) primary ID,
        // and _serverLayoutMatches rejects serverScreenId: null even when server rect has id: 0
        const fallbackPrimary = makePrimaryRFB(1920, 1080);
        fallbackPrimary._supportsSetDesktopSize = false;
        fallbackPrimary.addEventListener('serverscreenschanged', UI._onServerScreensChanged);
        fallbackPrimary._updateConnectionState('connected');
        const fallbackSec = makeSecondaryRFB(1280, 720);
        fallbackSec.attachSecondaryDisplay(null);
        fallbackPrimary._sock._websocket._receiveData(buildServerExtDesktop([
            { id: 410529358, x: 1920, y: 0, width: 1280, height: 720 },
            { id: 0, x: 0, y: 0, width: 1920, height: 1080 },
        ], 0, 0));
        expect(fallbackPrimary._primaryServerScreenId).to.equal(0);
        fallbackPrimary._serverScreenRects = [{ id: 0, x: 0, y: 0, width: 1920, height: 1080 }];
        fallbackPrimary._fbWidth = 1920;
        fallbackPrimary._fbHeight = 1080;
        expect(fallbackPrimary._serverLayoutMatches({
            serverWidth: 1920,
            serverHeight: 1080,
            screens: [
                { x: 0, y: 0, serverWidth: 1920, serverHeight: 1080, serverScreenId: null },
            ]
        })).to.equal(false);
        UI._onServerScreensChanged({ detail: { primaryServerScreenId: 410529358, knownServerScreenIds: [0, 410529358, 2] } });
        expect(UI.savedServerScreens).to.deep.equal({ primaryServerScreenId: null, knownServerScreenIds: [0, 2] });
        expect(JSON.parse(window.sessionStorage.getItem(UI.SAVED_SERVER_SCREENS_KEY))).to.deep.equal({
            primaryServerScreenId: null,
            knownServerScreenIds: [0, 2]
        });
        fallbackSec.disconnect(true);
        fallbackPrimary.disconnect();

        // 3b. When Xvnc reports [0, 410529358] BOTH on firstUpdate and post-firstUpdate (reason=2), client rejects 410529358 and requests [0, 1]
        const primary = makePrimaryRFB(2508, 1404);
        primary._resizeSession = true;
        primary._supportsSetDesktopSize = false;
        primary._updateConnectionState('connected');
        primary._display.screens[0].serverScreenId = 0;

        const sec = makeSecondaryRFB(2512, 1408);
        sec.attachSecondaryDisplay(null);
        primary._display.screens[1].serverScreenId = 410529358;

        let setDesktopSizeSpy = sinon.spy(RFB.messages, 'setDesktopSize');
        try {
            const badId = 410529358;
            const extBadIds = [
                0x00, 0x00, 0x00, 0x01,
                0x00, 0x00, 0x00, 0x00,
                (5020 >> 8) & 0xff, 5020 & 0xff,
                (1408 >> 8) & 0xff, 1408 & 0xff,
                0xff, 0xff, 0xfe, 0xcc,
                0x02, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, (2508 >> 8) & 0xff, 2508 & 0xff, (1404 >> 8) & 0xff, 1404 & 0xff, 0x00, 0x00, 0x00, 0x00,
                (badId >>> 24) & 0xff, (badId >>> 16) & 0xff, (badId >>> 8) & 0xff, badId & 0xff, (2508 >> 8) & 0xff, 2508 & 0xff, 0x00, 0x00, (2512 >> 8) & 0xff, 2512 & 0xff, (1408 >> 8) & 0xff, 1408 & 0xff, 0x00, 0x00, 0x00, 0x00
            ];
            primary._sock._websocket._receiveData(new Uint8Array(extBadIds));

            // 410529358 must NOT enter _knownServerScreenIds and _serverLayoutMatches must NOT skip SetDesktopSize!
            expect(primary._knownServerScreenIds).to.deep.equal([0]);
            expect(setDesktopSizeSpy.calledOnce).to.equal(true);
            const normalizedSize = setDesktopSizeSpy.firstCall.args[1];
            expect(normalizedSize.screens.map(s => s.serverScreenId)).to.deep.equal([0, 1]);
            expect(primary._display.screens[1].serverReportedWidth).to.equal(2512);
            expect(primary._display.screens[1].serverReportedHeight).to.equal(1408);

            // Post-firstUpdate (reason=2) ExtendedDesktopSize with valid screen count but id >= 8 still schedules [0, 1] normalization
            setDesktopSizeSpy.restore();
            setDesktopSizeSpy = sinon.spy(RFB.messages, 'setDesktopSize');
            primary._supportsSetDesktopSize = true;
            primary._display.screens[1].serverScreenId = 1;
            primary._sock._websocket._receiveData(buildServerExtDesktop([
                { id: 0, x: 0, y: 0, width: 2508, height: 1404 },
                { id: badId, x: 2508, y: 0, width: 2512, height: 1408 },
            ], 2, 0));
            clock.tick(600);
            expect(setDesktopSizeSpy.calledOnce).to.equal(true);
            expect(setDesktopSizeSpy.firstCall.args[1].screens.map(s => s.serverScreenId)).to.deep.equal([0, 1]);

            // 3c. Mixed unmatched + matched IDs on 3 screens do not clobber matched screens[1]'s server resolution
            const sec2 = makeSecondaryRFB(1600, 900);
            sec2.attachSecondaryDisplay(null);
            primary._display.screens[1].serverScreenId = 1;
            primary._display.screens[2].serverScreenId = 2;
            primary._sock._websocket._receiveData(buildServerExtDesktop([
                { id: 0, x: 0, y: 0, width: 2508, height: 1404 },
                { id: 410529358, x: 5020, y: 0, width: 1600, height: 900 },
                { id: 1, x: 2508, y: 0, width: 2512, height: 1408 },
            ], 1, 0));
            expect(primary._display.screens[1].serverReportedWidth).to.equal(2512);
            expect(primary._display.screens[1].serverReportedHeight).to.equal(1408);
            expect(primary._display.screens[2].serverReportedWidth).to.equal(1600);
            expect(primary._display.screens[2].serverReportedHeight).to.equal(900);
            sec2.disconnect(true);
        } finally {
            setDesktopSizeSpy.restore();
        }

        // 4. Real Display + RFB bounds-based KasmVideo routing (partial straddle, stale serverReportedWidth, and removed secondary)
        const realDisplay = primary._display;
        const relayed = [];
        const pushed = [];
        let closedStale = false;
        let imageModeCount = 0;
        primary.addEventListener('imagemode', () => { imageModeCount++; });
        realDisplay._screens[0].serverWidth = 1280;
        realDisplay._screens[0].serverHeight = 720;
        // Stale expanded serverReportedWidth while _resizeSession === true must NOT steal screen 1's rects
        realDisplay._screens[0].serverReportedWidth = 2560;
        realDisplay._screens[0].serverReportedHeight = 1440;
        realDisplay._screens[1].x = 1280;
        realDisplay._screens[1].y = 0;
        realDisplay._screens[1].serverWidth = 1920;
        realDisplay._screens[1].serverHeight = 1080;
        realDisplay._screens[1].x2 = 3200;
        realDisplay._screens[1].y2 = 1080;
        realDisplay._screens[1].encodedFramePort = { postMessage(msg) { relayed.push(msg); } };
        const origAsyncPush = realDisplay._asyncRenderQPush.bind(realDisplay);
        realDisplay._asyncRenderQPush = rect => pushed.push(rect);

        const origVideoDecoder = globalThis.VideoDecoder;
        const origEncodedChunk = globalThis.EncodedVideoChunk;
        const decodedChunks = [];
        let createdDecoders = 0;
        globalThis.EncodedVideoChunk = class MockEncodedVideoChunk {
            constructor(init) { Object.assign(this, init); }
        };
        globalThis.VideoDecoder = class MockVideoDecoder {
            constructor() {
                this.state = 'configured';
                createdDecoders++;
            }
            configure() {}
            decode(chunk) { decodedChunks.push(chunk); }
            close() { this.state = 'closed'; }
        };
        try {
            const kv = new KasmVideoDecoder(primary, realDisplay);
            kv._decoders.set(1, { decoder: { close() { closedStale = true; } } });
            kv._readData = () => [1, encodings.pseudoEncodingStreamingModeAVC, new Uint8Array([0, 0, 0, 1, 0x65])];

            // Straddling rect (10px on Primary, 1910px on Secondary) stamped screenId=0 routes to Secondary 1 via max overlap!
            expect(kv._processVideoFrameRect(0, 1, 1270, 0, 1920, 1080, null, realDisplay, 24, 90)).to.equal(true);
            expect(closedStale).to.equal(true);
            expect(relayed.length).to.equal(1);
            expect(relayed[0].x).to.equal(-10);
            expect(pushed[0].screenLocations).to.deep.equal([{ x: -10, y: 0, screenIndex: 1 }]);

            // Swapped screenId=1 on Primary bounds decodes locally on decoder 0
            expect(kv._processVideoFrameRect(1, 1, 0, 0, 1280, 720, null, realDisplay, 24, 91)).to.equal(true);
            expect(decodedChunks.length).to.equal(1);
            expect(kv._timestampMap.get(1).screenId).to.equal(0);

            // Equal-area tie-breaker favors incoming screenId
            realDisplay._screens[1].x = 0;
            realDisplay._screens[1].x2 = 1280;
            expect(realDisplay._resolveVideoScreenIndex(1, 0, 0, 640, 480)).to.equal(1);
            realDisplay._screens[1].x = 1280;
            realDisplay._screens[1].x2 = 3200;

            // Removed secondary: _screens.length becomes 1 (resizing primary back to 2508x1404);
            // orphaned screenId=1 P-frame at disjoint (2508, 0) returns -1, does NOT touch Primary decoder,
            // and pushes a null placeholder into real Display._asyncFrameQueue so LastRect completes without stalling!
            sec.disconnect(true);
            expect(realDisplay._screens.length).to.equal(1);
            expect(realDisplay._resolveVideoScreenIndex(1, 2508, 0, 1920, 1080)).to.equal(-1);
            realDisplay._asyncRenderQPush = origAsyncPush;
            let completeSpy = sinon.spy(realDisplay, '_asyncFrameComplete');
            kv._readData = () => [0, encodings.pseudoEncodingStreamingModeAVC, new Uint8Array([0, 0, 0, 1, 0x41])];
            realDisplay.dummyRect(0, 0, 10, 10, 92);
            expect(kv._processVideoFrameRect(1, 1, 2508, 0, 1920, 1080, null, realDisplay, 24, 92)).to.equal(true);
            realDisplay.flip(92, 3, true);
            expect(completeSpy.calledOnce).to.equal(true);
            expect(decodedChunks.length).to.equal(1);
            expect(createdDecoders).to.equal(1);
            expect(imageModeCount).to.equal(0);

            // Already-decoded VideoFrame finishing after removeScreen also closes cleanly & completes async queue
            completeSpy.restore();
            completeSpy = sinon.spy(realDisplay, '_asyncFrameComplete');
            let orphanedClosed = false;
            const orphanFrame = {
                displayWidth: 1920,
                displayHeight: 1080,
                codedWidth: 1920,
                codedHeight: 1080,
                close() { orphanedClosed = true; }
            };
            realDisplay.dummyRect(0, 0, 10, 10, 93);
            realDisplay.videoFrameRect(1, orphanFrame, 93, 2508, 0, 1920, 1080);
            expect(orphanedClosed).to.equal(true);
            realDisplay.flip(93, 3, true);
            expect(completeSpy.calledOnce).to.equal(true);
            completeSpy.restore();
        } finally {
            globalThis.VideoDecoder = origVideoDecoder;
            globalThis.EncodedVideoChunk = origEncodedChunk;
        }

        // 5. Stale pending close timer for closed w1 does not wipe awaiting w2 from localStorage during UI.connect()
        setTestSearch('');
        const desiredConnKey = UI._getDesiredSecondariesKey();
        window.localStorage.setItem(desiredConnKey, JSON.stringify({
            count: 2,
            windows: [
                { windowId: 'win-stale-1', targetBounds: { left: 1920, top: 0, width: 1280, height: 720 } },
                { windowId: 'win-await-2', targetBounds: { left: 3200, top: 0, width: 1280, height: 720 } },
            ],
            layout: { primary: { x: 0, y: 0 }, 'win-stale-1': { x: 1920, y: 0 }, 'win-await-2': { x: 3200, y: 0 } },
            updatedAt: Date.now()
        }));
        UI.rfb = makePrimaryRFB(1920, 1080);
        UI.rfb._expectedSecondaryScreens = 1;
        UI._presence.init();
        const chRace = new BroadcastChannel(UI.rfb.connectionID);
        // Simulate unreferenced w1 closed 100ms before secondary still finishes attaching
        chRace.postMessage({ eventType: 'secondaryclosed', windowId: 'win-stale-1' });
        clock.tick(600);
        chRace.close();
        const remainingDesired = UI._loadDesiredSecondaries();
        expect(remainingDesired.count).to.equal(1);
        expect(remainingDesired.windows.map(w => w.windowId)).to.deep.equal(['win-await-2']);
    });

    it('should propagate URL/session HiDPI, resize, and anti-aliasing settings to secondary windows, validate malformed inputs, and sync changes without looping', function () {
        // 1. Direct helper validation checks
        expect(normalizeBooleanSetting('false', true)).to.equal(false);
        expect(normalizeBooleanSetting('0', true)).to.equal(false);
        expect(normalizeBooleanSetting('true', false)).to.equal(true);
        expect(normalizeAntiAliasing(null, 0)).to.equal(0);
        expect(normalizeAntiAliasing('2', 0)).to.equal(2);
        expect(normalizeAntiAliasing('bad', 0)).to.equal(0);
        expect(normalizeIntSetting(null, 2, 0, 5)).to.equal(2);
        expect(normalizeIntSetting('nan', 6, 0, 9)).to.equal(6);
        expect(normalizeIntSetting('5', 2, 0, 5)).to.equal(5);
        expect(normalizeResizeMode('scale', 'remote')).to.equal('scale');
        expect(normalizeResizeMode('invalid', 'remote')).to.equal('remote');

        // 2. Simulate user environment where localStorage has enable_hidpi='false', resize='scale', anti_aliasing unset (null),
        //    while Primary is launched with ?path=vnc/websockify&resize=remote&enable_hidpi=true
        window.localStorage.setItem('enable_hidpi', 'false');
        window.localStorage.setItem('resize', 'scale');
        window.localStorage.removeItem('anti_aliasing');
        window.localStorage.removeItem('video_quality');
        window.localStorage.removeItem('quality');
        window.localStorage.removeItem('compression');
        setTestSearch('?path=vnc/websockify&resize=remote&enable_hidpi=true');
        UI.initSettings();

        const pri = makePrimaryRFB(2508, 1344);
        pri.enableHiDpi = true;
        pri.resizeSession = true;
        pri.antiAliasing = 0;
        pri.videoQuality = 2;
        UI.rfb = pri;

        const secUrl = UI._buildSecondaryUrl('win-props-1', { left: 2560, top: 0, width: 2560, height: 1440 }, true);
        const parsedSecUrl = new URL(secUrl);
        expect(parsedSecUrl.searchParams.get('windowId')).to.equal('win-props-1');
        expect(parsedSecUrl.searchParams.get('enable_hidpi')).to.equal('true');
        expect(parsedSecUrl.searchParams.get('anti_aliasing')).to.equal('0');
        expect(parsedSecUrl.searchParams.get('resize')).to.equal('remote');
        expect(parsedSecUrl.searchParams.get('video_quality')).to.equal('2');

        // 3. Secondary loads that URL while localStorage still has stale 'false'/'scale'/null -> must honor URL & avoid NaN
        setTestSearch(parsedSecUrl.search);
        ScreenUI.connect();
        const sec = ScreenUI.rfb;
        rfbs.push(sec);
        expect(sec.enableHiDpi).to.equal(true);
        expect(sec.antiAliasing).to.equal(0);
        expect(sec.resizeSession).to.equal(true);
        expect(sec.videoQuality).to.equal(2);
        expect(Number.isNaN(sec.qualityLevel)).to.equal(false);
        expect(Number.isNaN(sec.compressionLevel)).to.equal(false);
        expect(sec.qualityLevel).to.equal(6);
        expect(sec.compressionLevel).to.equal(2);

        // Primary confirms Screen 2 registration and pushes applySettings (including antiAliasing at args[7])
        clock.tick(10);
        expect(pri._display.screens.length).to.equal(2);
        expect(sec._display.screenIndex).to.equal(1);

        // Pre-confirm resize queued on secondary flushes cleanly when screenRegistrationConfirmed arrives
        sec._display.screens[0].screenIndex = 0;
        sec._windowResize();
        clock.tick(520);
        expect(sec._pendingSecondaryResizeOnConfirm).to.equal(true);
        let reattachSpy = sinon.spy(sec, '_registerSecondaryDisplay');
        sec._handleControlMessage({
            data: {
                eventType: 'screenRegistrationConfirmed',
                screenID: pri._display.screenID,
                args: [sec._display.screenID, 1, 1920, 0]
            }
        });
        expect(sec._pendingSecondaryResizeOnConfirm).to.equal(false);
        expect(reattachSpy.calledOnce).to.equal(true);
        reattachSpy.restore();

        // Toggling antiAliasing on Primary syncs to Secondary without causing an infinite reattach loop
        let secReattachCount = 0;
        const origRegisterSec = sec._registerSecondaryDisplay;
        sec._registerSecondaryDisplay = function (...args) {
            secReattachCount++;
            return origRegisterSec.apply(this, args);
        };
        try {
            pri.antiAliasing = 2;
            pri.updateConnectionSettings();
            clock.tick(10);
            expect(sec.antiAliasing).to.equal(2);
            expect(secReattachCount).to.equal(0);
        } finally {
            sec._registerSecondaryDisplay = origRegisterSec;
        }

        // 4. Secondary without URL override converges to Primary's active settings on register,
        //    and coerces 'false'/malformed localStorage values safely when Primary also has HiDPI disabled
        ScreenUI.disconnect(true);
        window.localStorage.setItem('enable_hidpi', 'false');
        window.localStorage.setItem('anti_aliasing', 'garbage');
        window.localStorage.setItem('resize', 'invalid-mode');
        setTestSearch('?windowId=win-props-2');
        ScreenUI.connect();
        const secSynced = ScreenUI.rfb;
        rfbs.push(secSynced);
        expect(secSynced.enableHiDpi).to.equal(true);
        expect(secSynced.antiAliasing).to.equal(2);

        ScreenUI.disconnect(true);
        pri.enableHiDpi = false;
        pri.antiAliasing = 0;
        pri.updateConnectionSettings();
        UI.initSetting('enable_hidpi', 'false');
        UI.initSetting('anti_aliasing', 'garbage');
        UI.initSetting('resize', 'invalid-mode');
        setTestSearch('?windowId=win-props-3');
        ScreenUI.connect();
        const secFallback = ScreenUI.rfb;
        rfbs.push(secFallback);
        expect(secFallback.enableHiDpi).to.equal(false);
        expect(secFallback.antiAliasing).to.equal(0);
        expect(secFallback.resizeSession).to.equal(true);
        ScreenUI.applyResizeMode();
        expect(secFallback.enableHiDpi).to.equal(false);
        expect(secFallback.antiAliasing).to.equal(0);
    });
});
