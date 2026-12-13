import RFB from "../core/rfb.js";
import * as WebUtil from "./webutil.js";
import { isTouchDevice, isSafari, hasScrollbarGutter, dragThreshold, supportsBinaryClipboard, isFirefox, isWindows, isIOS, supportsPointerLock }
    from '../core/util/browser.js';
import { MouseButtonMapper, XVNC_BUTTONS } from "../core/mousebuttonmapper.js";
import * as Log from '../core/util/logging.js';
import {
    captureClientWindowState,
    deriveConnectionID,
    normalizeAntiAliasing,
    normalizeBooleanSetting,
    normalizeIntSetting,
    normalizeResizeMode,
    normalizeWaylandRect,
} from '../core/util/multi-monitor.js';
import {showNotification} from "../core/util/notifications";

const UI = {
    connected: false,
    screenID: null,
    screen: {},
    screens: [],
    multiMonitorSupport: (typeof BroadcastChannel !== "undefined" && typeof SharedWorker !== "undefined"),
    get supportsMultiMonitor() {
        return this.multiMonitorSupport;
    },
    controlChannel: null,
    _controlChannelCtor: null,
    _cachedWindowId: null,
    _cachedSessionScope: null,
    autoReattach: false,
    lastPrimaryScreenID: null,
    _pendingPrimaryScreenID: null,
    _registrationConfirmed: false,
    _terminatingFromPrimary: false,
    _primaryUnloadCloseTimer: null,
    _boundsPollInterval: null,
    _boundsResizeTimer: null,
    _lastBoundsSig: '',
    _onBoundsResizeHandler: null,
    draggingTab: false,

    _getConnectionID() {
        const href = (typeof window !== 'undefined' && window.location && window.location.href) ? window.location.href : '';
        return deriveConnectionID(href);
    },

    _getSessionScope() {
        try {
            if (typeof window !== 'undefined' && window.location && window.location.search) {
                const scope = new URLSearchParams(window.location.search).get('sessionScope');
                if (scope) {
                    UI._cachedSessionScope = scope;
                    return scope;
                }
            }
        } catch (e) { /* ignore invalid location */ }
        return UI._cachedSessionScope || null;
    },

    _matchesSessionScope(incomingScope) {
        const ownScope = UI._getSessionScope();
        return !ownScope || !incomingScope || ownScope === incomingScope;
    },

    _matchesPrimaryOrUnconfirmed(incomingPrimaryId) {
        const activePrimaryId = UI.lastPrimaryScreenID || UI._pendingPrimaryScreenID;
        if (UI.rfb && UI._registrationConfirmed && activePrimaryId &&
            incomingPrimaryId && activePrimaryId !== incomingPrimaryId) {
            return false;
        }
        return true;
    },

    _getWindowId() {
        try {
            if (typeof window !== 'undefined' && window.location && window.location.search) {
                const id = new URLSearchParams(window.location.search).get('windowId');
                if (id) {
                    UI._cachedWindowId = id;
                    return id;
                }
            }
        } catch (e) { /* ignore invalid location */ }
        return UI._cachedWindowId || null;
    },

    _readWindowBounds() {
        if (typeof window === 'undefined' || window.localStorage.getItem('autoPlacement') !== null) {
            return null;
        }
        return captureClientWindowState(window, null, window.screen);
    },

    _cancelPrimaryUnloadClose() {
        if (UI._primaryUnloadCloseTimer !== null) {
            clearTimeout(UI._primaryUnloadCloseTimer);
            UI._primaryUnloadCloseTimer = null;
        }
    },

    _boundsSignature(bounds) {
        if (!bounds) {
            return '';
        }
        return `${bounds.left},${bounds.top},${bounds.width},${bounds.height},${bounds.innerWidth},${bounds.innerHeight}`;
    },

    _postSecondaryBoundsChanged() {
        if (!UI.rfb || !UI.connected) {
            return;
        }
        const bounds = UI._readWindowBounds();
        if (!bounds) {
            return;
        }
        const sig = UI._boundsSignature(bounds);
        if (sig === UI._lastBoundsSig) {
            return;
        }
        UI._lastBoundsSig = sig;
        UI._initControlChannel();
        if (!UI.controlChannel) {
            return;
        }
        const windowId = UI._getWindowId();
        if (!windowId) {
            return;
        }
        try {
            UI.controlChannel.postMessage({
                eventType: 'secondary_bounds_changed',
                windowId,
                screenID: UI.screenID || (UI.screen && UI.screen.screenID) || null,
                primaryScreenID: UI.lastPrimaryScreenID || UI._pendingPrimaryScreenID || null,
                sessionScope: UI._getSessionScope(),
                targetBounds: bounds,
            });
        } catch (e) { /* ignore closed channel */ }
    },

    _startBoundsTracking() {
        UI._stopBoundsTracking();
        if (typeof window === 'undefined') {
            return;
        }
        UI._lastBoundsSig = UI._boundsSignature(UI._readWindowBounds());
        UI._onBoundsResizeHandler = () => {
            clearTimeout(UI._boundsResizeTimer);
            UI._boundsResizeTimer = setTimeout(() => {
                UI._boundsResizeTimer = null;
                UI._postSecondaryBoundsChanged();
            }, 250);
        };
        window.addEventListener('resize', UI._onBoundsResizeHandler);
        UI._boundsPollInterval = setInterval(() => {
            if (!UI.rfb || !UI.connected) {
                UI._stopBoundsTracking();
                return;
            }
            UI._postSecondaryBoundsChanged();
        }, 2000);
    },

    _stopBoundsTracking() {
        clearTimeout(UI._boundsResizeTimer);
        UI._boundsResizeTimer = null;
        if (UI._boundsPollInterval !== null) {
            clearInterval(UI._boundsPollInterval);
            UI._boundsPollInterval = null;
        }
        if (UI._onBoundsResizeHandler && typeof window !== 'undefined') {
            window.removeEventListener('resize', UI._onBoundsResizeHandler);
        }
        UI._onBoundsResizeHandler = null;
        UI._lastBoundsSig = '';
    },

    _initControlChannel() {
        if (typeof BroadcastChannel === 'undefined') {
            return;
        }
        const connectionID = UI._getConnectionID();
        if (!connectionID) {
            return;
        }
        if (UI.controlChannel &&
            UI.controlChannel.name === connectionID &&
            !UI.controlChannel._closed &&
            UI._controlChannelCtor === BroadcastChannel) {
            return;
        }
        if (UI.controlChannel) {
            try {
                UI.controlChannel.removeEventListener('message', UI.handleControlMessage);
                UI.controlChannel.close();
            } catch (e) { /* ignore closed channel */ }
        }
        UI._controlChannelCtor = BroadcastChannel;
        UI.controlChannel = new BroadcastChannel(connectionID);
        UI.controlChannel.addEventListener('message', UI.handleControlMessage);
    },

    _postSecondaryAlive() {
        UI._initControlChannel();
        if (!UI.controlChannel) {
            return;
        }
        const windowId = UI._getWindowId();
        if (!windowId) {
            return;
        }
        try {
            UI.controlChannel.postMessage({
                eventType: 'secondary_alive',
                windowId,
                screenID: UI.screenID || (UI.screen && UI.screen.screenID) || null,
                primaryScreenID: UI.lastPrimaryScreenID || UI._pendingPrimaryScreenID || null,
                sessionScope: UI._getSessionScope(),
                targetBounds: UI._readWindowBounds(),
            });
        } catch (e) { /* ignore closed channel */ }
    },
    //Initial Loading of the UI
    prime() {
        this.start();
    },

    //Render default UI
    start() {
        UI._cachedWindowId = null;
        UI._cachedSessionScope = null;
        UI._getWindowId();
        UI._getSessionScope();
        try {
            if (window.sessionStorage && window.sessionStorage.getItem('kasmvnc_secondary_authed') === '1') {
                UI.autoReattach = true;
            }
        } catch (e) { /* ignore storage unavailable */ }
        UI._terminatingFromPrimary = false;
        let didUnloadCleanup = false;
        const cleanupSecondaryOnUnload = () => {
            if (didUnloadCleanup) {
                return;
            }
            didUnloadCleanup = true;
            UI._cancelPrimaryUnloadClose();
            UI._stopBoundsTracking();
            const windowId = UI._getWindowId();

            if (!UI._terminatingFromPrimary) {
                if (UI.controlChannel && windowId) {
                    try {
                        UI.controlChannel.postMessage({
                            eventType: 'secondaryclosed',
                            windowId,
                            screenID: UI.screenID || (UI.screen && UI.screen.screenID) || null,
                            sessionScope: UI._getSessionScope(),
                        });
                    } catch (err) { /* ignore channel teardown */ }
                }
                if (UI.rfb && windowId) {
                    // This is a secondary display - unregister it without disconnecting main session
                    UI.rfb._unregisterSecondaryDisplay();
                }
            }
            if (UI.controlChannel) {
                UI.controlChannel.removeEventListener('message', UI.handleControlMessage);
                UI.controlChannel.close();
                UI.controlChannel = null;
                UI._controlChannelCtor = null;
            }
        };
        window.addEventListener("pagehide", cleanupSecondaryOnUnload);
        window.addEventListener("unload", cleanupSecondaryOnUnload);
        window.addEventListener("pageshow", () => {
            didUnloadCleanup = false;
            UI._terminatingFromPrimary = false;
            UI._initControlChannel();
            if (UI.autoReattach || UI.rfb) {
                UI._postSecondaryAlive();
            }
        });

        UI._initControlChannel();

        // Settings with immediate effects
        UI.initSetting('logging', 'warn');
        UI.updateLogging();

        UI.addDefaultHandlers();
        UI.updateVisualState('disconnected');

        const webui_mode = window.localStorage.getItem('theme')?.toLowerCase() || 'dark'
        document.getElementById('screen').classList.add(webui_mode);

    },

    addDefaultHandlers() {
        document.getElementById('noVNC_connect_button').addEventListener('click', UI.connect);
        // Control panel events
        document.getElementById('toggleMenu').addEventListener('click', UI.toggleMenu);
        document.getElementById('closeMenu').addEventListener('click', UI.toggleMenu);
        document.getElementById('fullscreenTrigger').addEventListener('click', UI.fullscreenTrigger);
        document.getElementById('menuTab').addEventListener('mousemove', UI.dragTab);
        document.getElementById('menuTab').addEventListener('mouseup', UI.dragEnd);
        document.getElementById('menuTab').addEventListener('touchmove', UI.touchDragTab);
        document.getElementById('dragHandler').addEventListener('mousedown', UI.dragStart);
        document.getElementById('dragHandler').addEventListener('touchstart', UI.dragStart);
        document.getElementById('dragHandler').addEventListener('mouseup', UI.dragEnd);
        document.getElementById('dragHandler').addEventListener('touchend', UI.dragEnd);
        document.getElementById('menuTab').addEventListener('mouseleave', UI.dragEnd);
        // End control panel events
    },

    dragStart(e) {
        UI.draggingTab = true
    },
    dragEnd(e) {
        document.getElementById('menuTab').classList.remove('dragging')
        UI.draggingTab = false
    },

    dragTab(e) {
        if (UI.draggingTab) {
            document.getElementById('menuTab').style.top = (e.clientY - 10) + 'px'
            document.getElementById('menuTab').classList.add('dragging')
        }
    },
    touchDragTab(e) {
        if (UI.draggingTab) {
            e.preventDefault()
            const touch = e.touches[0]
            document.getElementById('menuTab').style.top = (touch.clientY - 10) + 'px'
            document.getElementById('menuTab').classList.add('dragging')
        }
    },

    fullscreenTrigger() {
        if (document.fullscreenElement || // alternative standard method
            document.mozFullScreenElement || // currently working methods
            document.webkitFullscreenElement ||
            document.msFullscreenElement) {
            if (document.exitFullscreen) {
                document.exitFullscreen();
            } else if (document.mozCancelFullScreen) {
                document.mozCancelFullScreen();
            } else if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            } else if (document.msExitFullscreen) {
                document.msExitFullscreen();
            }
        } else {
            if (document.documentElement.requestFullscreen) {
                document.documentElement.requestFullscreen();
            } else if (document.documentElement.mozRequestFullScreen) {
                document.documentElement.mozRequestFullScreen();
            } else if (document.documentElement.webkitRequestFullscreen) {
                document.documentElement.webkitRequestFullscreen(Element.ALLOW_KEYBOARD_INPUT);
            } else if (document.body.msRequestFullscreen) {
                document.body.msRequestFullscreen();
            }
        }

    },

    toggleMenu() {
        document.getElementById('mySidenav').classList.toggle('show_nav')
        const show = document.getElementById('mySidenav').classList.contains('show_nav')
        if (show) {
            document.getElementById('toggleMenuIcon').classList.add('rotate-180')
        } else {
            document.getElementById('toggleMenuIcon').classList.remove('rotate-180')
        }
    },

    getSetting(name, isBool, default_value) {
        let val = WebUtil.getConfigVar(name);
        if (val === null) {
            val = WebUtil.readSetting(name);
        }
        if ((typeof val === 'undefined' || val === 'undefined' || val === null) &&
            typeof default_value !== 'undefined' && default_value !== 'undefined' && default_value !== null) {
            val = default_value;
        }
        if (isBool) {
            return normalizeBooleanSetting(val, Boolean(default_value));
        }
        return val;
    },

    _getIntSetting(name, default_value, min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY) {
        return normalizeIntSetting(UI.getSetting(name, false, default_value), default_value, min, max);
    },

    connect(reattach = false) {
        const explicitReattach = (reattach === true);
        if (UI.rfb && !explicitReattach) {
            return;
        }
        const isReattach = explicitReattach || !!(UI.screen && UI.screen.screenID);
        UI.autoReattach = true;
        UI._registrationConfirmed = false;
        try {
            if (window.sessionStorage) {
                window.sessionStorage.setItem('kasmvnc_secondary_authed', '1');
            }
        } catch (e) { /* ignore storage unavailable */ }

        let parsedTarget = null;
        if (!isReattach && window.location && window.location.search) {
            try {
                const params = new URLSearchParams(window.location.search);
                const hasAutoConnect = params.has('autoConnect');
                const rawLeftStr = params.get('targetLeft');
                const rawTopStr = params.get('targetTop');
                const hasTargetCoords = rawLeftStr !== null && rawLeftStr.trim() !== '' &&
                    rawTopStr !== null && rawTopStr.trim() !== '';
                const hadTargetParams = hasAutoConnect ||
                    params.has('targetLeft') || params.has('targetTop') ||
                    params.has('targetWidth') || params.has('targetHeight') ||
                    params.has('targetInnerWidth') || params.has('targetInnerHeight');
                if (hasAutoConnect) {
                    params.delete('autoConnect');
                }
                if (params.has('targetLeft') || params.has('targetTop') ||
                    params.has('targetWidth') || params.has('targetHeight') ||
                    params.has('targetInnerWidth') || params.has('targetInnerHeight')) {
                    const tLeft = Number(rawLeftStr);
                    const tTop = Number(rawTopStr);
                    const rawWStr = params.get('targetWidth');
                    const rawHStr = params.get('targetHeight');
                    const rawIWStr = params.get('targetInnerWidth');
                    const rawIHStr = params.get('targetInnerHeight');
                    const tWidth = (rawWStr !== null && rawWStr.trim() !== '') ? Number(rawWStr) : NaN;
                    const tHeight = (rawHStr !== null && rawHStr.trim() !== '') ? Number(rawHStr) : NaN;
                    const tInnerW = (rawIWStr !== null && rawIWStr.trim() !== '') ? Number(rawIWStr) : NaN;
                    const tInnerH = (rawIHStr !== null && rawIHStr.trim() !== '') ? Number(rawIHStr) : NaN;
                    params.delete('targetLeft');
                    params.delete('targetTop');
                    params.delete('targetWidth');
                    params.delete('targetHeight');
                    params.delete('targetInnerWidth');
                    params.delete('targetInnerHeight');
                    if (hasTargetCoords && Number.isFinite(tLeft) && Number.isFinite(tTop)) {
                        const clampedW = Number.isFinite(tWidth) && tWidth > 0 ? Math.min(8192, Math.max(320, Math.round(tWidth))) : 0;
                        const clampedH = Number.isFinite(tHeight) && tHeight > 0 ? Math.min(8192, Math.max(240, Math.round(tHeight))) : 0;
                        const clampedIW = Number.isFinite(tInnerW) && tInnerW > 0 ? Math.min(8192, Math.max(100, Math.round(tInnerW))) : 0;
                        const clampedIH = Number.isFinite(tInnerH) && tInnerH > 0 ? Math.min(8192, Math.max(100, Math.round(tInnerH))) : 0;
                        parsedTarget = {
                            left: Math.round(tLeft),
                            top: Math.round(tTop),
                            width: clampedW,
                            height: clampedH,
                            innerWidth: clampedIW,
                            innerHeight: clampedIH,
                            didMove: false
                        };
                        const rawCurL = (typeof window.screenLeft === 'number') ? window.screenLeft : window.screenX;
                        const rawCurT = (typeof window.screenTop === 'number') ? window.screenTop : window.screenY;
                        const curW = window.outerWidth || window.innerWidth || 0;
                        const curH = window.outerHeight || window.innerHeight || 0;
                        const normCur = normalizeWaylandRect(rawCurL, rawCurT, curW, curH, window.screen);
                        const curL = normCur ? normCur.left : rawCurL;
                        const curT = normCur ? normCur.top : rawCurT;
                        const needsMove = !Number.isFinite(curL) || !Number.isFinite(curT) ||
                            Math.abs(curL - parsedTarget.left) > 4 || Math.abs(curT - parsedTarget.top) > 4;
                        const needsResize = parsedTarget.width > 0 && parsedTarget.height > 0 &&
                            (Math.abs(curW - parsedTarget.width) > 4 || Math.abs(curH - parsedTarget.height) > 4);
                        if (needsMove) {
                            window.moveTo(parsedTarget.left, parsedTarget.top);
                            parsedTarget.didMove = true;
                        }
                        if ((needsMove || needsResize) && parsedTarget.width > 0 && parsedTarget.height > 0) {
                            window.resizeTo(parsedTarget.width, parsedTarget.height);
                        }
                        if (parsedTarget.innerWidth > 0 && parsedTarget.innerHeight > 0 &&
                            window.innerWidth > 0 && window.outerWidth >= window.innerWidth) {
                            const chromeW = window.outerWidth - window.innerWidth;
                            const chromeH = window.outerHeight - window.innerHeight;
                            if (Math.abs(window.innerWidth - parsedTarget.innerWidth) > 2 ||
                                Math.abs(window.innerHeight - parsedTarget.innerHeight) > 2) {
                                window.resizeTo(
                                    parsedTarget.innerWidth + chromeW,
                                    parsedTarget.innerHeight + chromeH
                                );
                            }
                        }
                    }
                }
                if (hadTargetParams &&
                    window.history && typeof window.history.replaceState === 'function') {
                    const qs = params.toString();
                    const safePathname = String(window.location.pathname || '/').replace(/^\/+/, '/');
                    const cleanUrl = safePathname + (qs ? `?${qs}` : '') + (window.location.hash || '');
                    window.history.replaceState(null, '', cleanUrl);
                }
            } catch (e) {
                // Ignore cross-screen move restrictions if not granted
            }
        }

        let details = null
        const initialAutoPlacementValue = window.localStorage.getItem('autoPlacement')
        if (initialAutoPlacementValue === null) {
            const rawRepL = (typeof window.screenLeft === 'number') ? window.screenLeft : window.screenX;
            const rawRepT = (typeof window.screenTop === 'number') ? window.screenTop : window.screenY;
            let repWidth = window.outerWidth || window.innerWidth || 0;
            let repHeight = window.outerHeight || window.innerHeight || 0;
            const normRep = normalizeWaylandRect(rawRepL, rawRepT, repWidth, repHeight, window.screen);
            let repLeft = normRep ? normRep.left : rawRepL;
            let repTop = normRep ? normRep.top : rawRepT;
            if (parsedTarget && 'getScreenDetails' in window && window.screen && window.screen.isExtended &&
                (!Number.isFinite(repLeft) || !Number.isFinite(repTop) || parsedTarget.didMove ||
                 (repLeft === 0 && repTop === 0 && (parsedTarget.left !== 0 || parsedTarget.top !== 0)))) {
                repLeft = parsedTarget.left;
                repTop = parsedTarget.top;
                if (parsedTarget.width > 0) repWidth = parsedTarget.width;
                if (parsedTarget.height > 0) repHeight = parsedTarget.height;
            }
            details = {
                left: repLeft,
                top: repTop,
                width: repWidth,
                height: repHeight
            }
        }

        if (!UI.rfb) {
            const rawRenderMode = UI.getSetting('video_rendering_mode', false, 'canvas2d');
            const renderMode = (typeof rawRenderMode === 'string' && rawRenderMode.trim() !== '')
                ? rawRenderMode.trim()
                : 'canvas2d';
            UI.rfb = new RFB(document.getElementById('noVNC_container'),
                             document.getElementById('noVNC_keyboardinput'),
                             "", //URL
                             {
                                 shared: UI.getSetting('shared', true, true),
                                 repeaterID: UI.getSetting('repeaterID', false, ''),
                                 credentials: { password: null },
                                 hiDpi: UI.getSetting('enable_hidpi', true, false),
                                 videoRenderingMode: renderMode,
                                 sessionScope: UI._getSessionScope(),
                             },
                             null,
                             false // Not a primary display
            );
        }

        UI.rfb.addEventListener("connect", UI.connectFinished);
        //UI.rfb.addEventListener("disconnect", UI.disconnectFinished);
        //TODO: add support for forced static resolution for multiple monitors
        //UI.rfb.forcedResolutionX = UI.getSetting('forced_resolution_x', false);
        //UI.rfb.forcedResolutionY = UI.getSetting('forced_resolution_y', false);
        const resize_setting = normalizeResizeMode(UI.getSetting('resize', false, 'remote'), 'remote');
        UI.rfb.clipViewport = resize_setting !== 'off';
        UI.rfb.scaleViewport = resize_setting === 'scale';
        UI.rfb.resizeSession = resize_setting === 'remote';
        UI.rfb.qualityLevel = UI._getIntSetting('quality', 6, 0, 9);
        UI.rfb.dynamicQualityMin = UI._getIntSetting('dynamic_quality_min', 3, 0, 9);
        UI.rfb.dynamicQualityMax = UI._getIntSetting('dynamic_quality_max', 9, 0, 9);
        UI.rfb.jpegVideoQuality = UI._getIntSetting('jpeg_video_quality', 5, 0, 9);
        UI.rfb.webpVideoQuality = UI._getIntSetting('webp_video_quality', 5, 0, 9);
        UI.rfb.videoArea = UI._getIntSetting('video_area', 65, 1, 100);
        UI.rfb.videoTime = UI._getIntSetting('video_time', 5, 0);
        UI.rfb.videoOutTime = UI._getIntSetting('video_out_time', 3, 0);
        UI.rfb.videoScaling = UI._getIntSetting('video_scaling', 2, 0);
        UI.rfb.treatLossless = UI._getIntSetting('treat_lossless', 7, 0, 9);
        UI.rfb.maxVideoResolutionX = UI._getIntSetting('max_video_resolution_x', 960, 1);
        UI.rfb.maxVideoResolutionY = UI._getIntSetting('max_video_resolution_y', 540, 1);
        const frameRate = UI._getIntSetting('framerate', null, 1);
        if (frameRate !== null) {
            UI.rfb.frameRate = frameRate;
        }
        UI.rfb.compressionLevel = UI._getIntSetting('compression', 2, 0, 9);
        UI.rfb.showDotCursor = UI.getSetting('show_dot', true, false);
        const idleDisconnect = UI._getIntSetting('idle_disconnect', null, 0);
        if (idleDisconnect !== null) {
            UI.rfb.idleDisconnect = idleDisconnect;
        }
        UI.rfb.pointerRelative = UI.getSetting('pointer_relative', true, false);
        UI.rfb.videoQuality = UI._getIntSetting('video_quality', 2, 0, 5);
        UI.rfb.antiAliasing = normalizeAntiAliasing(UI.getSetting('anti_aliasing', false, 0), 0);
        UI.rfb.enableWebP = UI.getSetting('enable_webp', true, true);
        UI.rfb.clipboardUp = UI.getSetting('clipboard_up', true, true);
        UI.rfb.clipboardDown = UI.getSetting('clipboard_down', true, true);
        let seamlessClip = UI.getSetting('clipboard_seamless', true, true);
        if (isFirefox() || isSafari()) {
            seamlessClip = false;
        }
        UI.rfb.clipboardSeamless = seamlessClip;
        UI.rfb.keyboard.enableIME = UI.getSetting('enable_ime', true, false);
        UI.rfb.clipboardBinary = supportsBinaryClipboard() && UI.rfb.clipboardSeamless;
        UI.rfb.enableWebRTC = UI.getSetting('enable_webrtc', true, false);
        UI.rfb.mouseButtonMapper = UI.initMouseButtonMapper();
        if (UI.rfb.videoQuality === 5) {
            UI.rfb.enableQOI = true;
        }

        UI._initControlChannel();

        //attach or reattach this secondary display to the primary display
        const screen = isReattach
            ? UI.rfb.reattachSecondaryDisplay(UI.screen, details)
            : UI.rfb.attachSecondaryDisplay(details);
        UI.screenID = screen.screenID
        UI.screen = screen
        document.querySelector('title').textContent = 'Display ' + UI.screenID
        window.name = UI.screenID
        UI._postSecondaryAlive();

        if (supportsBinaryClipboard()) {
            // explicitly request permission to the clipboard
            navigator.permissions.query({ name: "clipboard-read" })
                .then((result) => { Log.Debug('binary clipboard enabled') })
                .catch(() => {});
        }
    },

    reattach() {
        UI.connect(true);
    },

    handleControlMessage(event) {
        if (!event || !event.data) {
            return;
        }
        if (!UI._matchesSessionScope(event.data.sessionScope)) {
            return;
        }
        switch (event.data.eventType) {
            case 'identify':
                if (UI._matchesPrimaryOrUnconfirmed(event.data.screenID)) {
                    UI.identify(event.data);
                }
                break;
            case 'secondarydisconnected':
                if (UI._matchesPrimaryOrUnconfirmed(event.data.screenID)) {
                    UI.updateVisualState('disconnected');
                }
                break;
            case 'terminate':
                if (UI._matchesPrimaryOrUnconfirmed(event.data.screenID)) {
                    UI._cancelPrimaryUnloadClose();
                    UI._terminatingFromPrimary = true;
                    UI.updateVisualState('disconnected');
                    try { window.close(); } catch (e) { /* ignore restricted window close */ }
                }
                break;
            case 'primary_unloading':
                if (UI._matchesPrimaryOrUnconfirmed(event.data.primaryScreenID || event.data.screenID)) {
                    UI._cancelPrimaryUnloadClose();
                    UI._primaryUnloadCloseTimer = setTimeout(() => {
                        UI._primaryUnloadCloseTimer = null;
                        UI._terminatingFromPrimary = true;
                        UI.updateVisualState('disconnected');
                        try { window.close(); } catch (e) { /* ignore restricted window close */ }
                    }, 500);
                }
                break;
            case 'primary_active':
                UI._cancelPrimaryUnloadClose();
                break;
            case 'probe_secondaries':
                UI._cancelPrimaryUnloadClose();
                if (UI.autoReattach || UI.rfb || (UI._getWindowId() && window.localStorage.getItem('autoPlacement') === null)) {
                    UI._postSecondaryAlive();
                }
                break;
            case 'screenRegistrationConfirmed':
                if (UI.rfb && UI.rfb._display && Array.isArray(event.data.args) &&
                    event.data.args[0] === UI.rfb._display.screenID) {
                    UI.lastPrimaryScreenID = event.data.screenID || null;
                    UI._pendingPrimaryScreenID = null;
                    UI._registrationConfirmed = true;
                }
                break;
            case 'primaryconnected':
                UI._cancelPrimaryUnloadClose();
                if (UI.autoReattach || (UI._getWindowId() && window.localStorage.getItem('autoPlacement') === null)) {
                    const incomingPrimaryId = event.data.screenID || null;
                    if (UI.rfb) {
                        const activePrimaryId = UI.lastPrimaryScreenID || UI._pendingPrimaryScreenID;
                        if (activePrimaryId && incomingPrimaryId && activePrimaryId === incomingPrimaryId) {
                            break;
                        }
                        if (UI._registrationConfirmed && activePrimaryId && incomingPrimaryId) {
                            break;
                        }
                        UI.disconnect(true);
                    }
                    UI._pendingPrimaryScreenID = incomingPrimaryId;
                    UI.lastPrimaryScreenID = incomingPrimaryId;
                    UI.reattach();
                }
                break;
        }
    },

    updateVisualState(state) {
        document.documentElement.classList.remove("noVNC_connecting");
        document.documentElement.classList.remove("noVNC_connected");
        document.documentElement.classList.remove("noVNC_disconnecting");
        document.documentElement.classList.remove("noVNC_reconnecting");
        document.documentElement.classList.remove("noVNC_disconnected");

        const transitionElem = document.getElementById("noVNC_transition_text");
        if (WebUtil.isInsideKasmVDI())
        {
            parent.postMessage({ action: 'connection_state', value: state}, '*' );
        }

        let connect_el = document.getElementById('noVNC_connect_dlg');

        switch (state) {
            case 'init':
                break;
            case 'connecting':
                transitionElem.textContent = _("Connecting...");
                document.documentElement.classList.add("noVNC_connecting");
                break;
            case 'connected':
                document.documentElement.classList.add("noVNC_connected");
                if (!connect_el.classList.contains("noVNC_hidden")) {
                    connect_el.classList.add('noVNC_hidden');
                }
                break;
            case 'disconnecting':
                transitionElem.textContent = _("Disconnecting...");
                document.documentElement.classList.add("noVNC_disconnecting");
                break;
            case 'disconnected':
                document.documentElement.classList.add("noVNC_disconnected");
                if (connect_el.classList.contains("noVNC_hidden")) {
                    connect_el.classList.remove('noVNC_hidden');
                }
                UI.disconnect(false);
                break;
            case 'reconnecting':
                transitionElem.textContent = _("Reconnecting...");
                document.documentElement.classList.add("noVNC_reconnecting");
                break;
            default:
                Log.Error("Invalid visual state: " + state);
                UI.showStatus(_("Internal error"), 'error');
                return;
        }
    },

    identify(data) {
        UI.screens = data.screens
        const screen = data.screens.find(el => el.id === UI.screenID)
        if (screen) {
            showNotification(screen.num);
            document.querySelector('title').textContent = 'Display ' + screen.num + ' - ' + UI.screenID;
        }
    },


    showStatus(text, statusType, time, kasm = false) {
        // If inside the full Kasm CDI framework, don't show messages unless explicitly told to
        if (WebUtil.isInsideKasmVDI() && !kasm) {
            return;
        }

        const statusElem = document.getElementById('noVNC_status');

        if (typeof statusType === 'undefined') {
            statusType = 'normal';
        }

        // Don't overwrite more severe visible statuses and never
        // errors. Only shows the first error.
        if (statusElem.classList.contains("noVNC_open")) {
            if (statusElem.classList.contains("noVNC_status_error")) {
                return;
            }
            if (statusElem.classList.contains("noVNC_status_warn") &&
                statusType === 'normal') {
                return;
            }
        }

        clearTimeout(UI.statusTimeout);

        switch (statusType) {
            case 'error':
                statusElem.classList.remove("noVNC_status_warn");
                statusElem.classList.remove("noVNC_status_normal");
                statusElem.classList.add("noVNC_status_error");
                break;
            case 'warning':
            case 'warn':
                statusElem.classList.remove("noVNC_status_error");
                statusElem.classList.remove("noVNC_status_normal");
                statusElem.classList.add("noVNC_status_warn");
                break;
            case 'normal':
            case 'info':
            default:
                statusElem.classList.remove("noVNC_status_error");
                statusElem.classList.remove("noVNC_status_warn");
                statusElem.classList.add("noVNC_status_normal");
                break;
        }

        statusElem.textContent = text;
        statusElem.classList.add("noVNC_open");

        // If no time was specified, show the status for 1.5 seconds
        if (typeof time === 'undefined') {
            time = 1500;
        }

        // Error messages do not timeout
        if (statusType !== 'error') {
            UI.statusTimeout = window.setTimeout(UI.hideStatus, time);
        }
    },

    hideStatus() {
        clearTimeout(UI.statusTimeout);
        document.getElementById('noVNC_status').classList.remove("noVNC_open");
    },

    disconnect(notifyPrimary = true) {
        UI._stopBoundsTracking();
        if (UI.rfb) {
            UI.rfb.disconnect(notifyPrimary);
            UI.rfb.removeEventListener("connect", UI.connectFinished);
            UI.rfb = null;
        }
        UI.connected = false;
        UI.lastPrimaryScreenID = null;
        UI._pendingPrimaryScreenID = null;
        UI._registrationConfirmed = false;
    },

    connectFinished(e) {
        UI.connected = true;
        UI.inhibitReconnect = false;
        UI._startBoundsTracking();

        UI.showStatus("Secondary Screen Connected");
        UI.updateVisualState('connected');

        // Do this last because it can only be used on rendered elements
        UI.rfb.focus();
    },

    initMouseButtonMapper() {
        const mouseButtonMapper = new MouseButtonMapper();

        const settings = WebUtil.readSetting("mouseButtonMapper");
        if (settings) {
            mouseButtonMapper.load(settings);
            return mouseButtonMapper;
        }

        mouseButtonMapper.set(0, XVNC_BUTTONS.LEFT_BUTTON);
        mouseButtonMapper.set(1, XVNC_BUTTONS.MIDDLE_BUTTON);
        mouseButtonMapper.set(2, XVNC_BUTTONS.RIGHT_BUTTON);
        mouseButtonMapper.set(3, XVNC_BUTTONS.BACK_BUTTON);
        mouseButtonMapper.set(4, XVNC_BUTTONS.FORWARD_BUTTON);
        WebUtil.writeSetting("mouseButtonMapper", mouseButtonMapper.dump());

        return mouseButtonMapper;
    },

    updateLogging() {
        WebUtil.initLogging(UI.getSetting('logging'));
    },

    // Initial page load read/initialization of settings
    initSetting(name, defVal) {
        // Check Query string followed by cookie
        let val = WebUtil.getConfigVar(name);
        if (val === null) {
            val = WebUtil.readSetting(name, defVal);
        }
        WebUtil.setSetting(name, val);
        return val;
    },

     // Apply remote resizing or local scaling
     applyResizeMode() {
        if (!UI.rfb) return;
        const resize_setting = normalizeResizeMode(UI.getSetting('resize', false, 'remote'), 'remote');
        UI.rfb.clipViewport = resize_setting !== 'off';
        UI.rfb.scaleViewport = resize_setting === 'scale';
        UI.rfb.resizeSession = resize_setting === 'remote' || !!(UI.rfb.forcedResolutionX && UI.rfb.forcedResolutionY);
        const idleDisconnect = UI._getIntSetting('idle_disconnect', null, 0);
        if (idleDisconnect !== null) {
            UI.rfb.idleDisconnect = idleDisconnect;
        }
        UI.rfb.videoQuality = UI._getIntSetting('video_quality', 2, 0, 5);
        UI.rfb.enableWebP = UI.getSetting('enable_webp', true, true);
        UI.rfb.enableHiDpi = UI.getSetting('enable_hidpi', true, false);
        UI.rfb.antiAliasing = normalizeAntiAliasing(UI.getSetting('anti_aliasing', false, 0), 0);
    },

}

UI.prime();
const initialAutoPlacementValue = window.localStorage.getItem('autoPlacement');
const initialAutoConnect = (typeof window !== 'undefined' && window.location && window.location.search)
    ? new URLSearchParams(window.location.search).get('autoConnect') === '1'
    : false;

if (initialAutoPlacementValue === null || initialAutoConnect) {
    UI.connect();
} else if (UI.autoReattach) {
    UI._postSecondaryAlive();
}
export default UI;
