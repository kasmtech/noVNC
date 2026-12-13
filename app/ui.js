/*
 * KasmVNC: HTML5 VNC client
 * Copyright (C) 2020 Kasm Technologies
 * Copyright (C) 2019 The noVNC Authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * See README.md for usage and integration instructions.
 */

import {showNotification} from "../core/util/notifications";

window._noVNC_has_module_support = true;
window.addEventListener("load", function() {
    if (window._noVNC_has_module_support) return;
    var loader = document.createElement("script");
    loader.src = "vendor/browser-es-module-loader/dist/browser-es-module-loader.js";
    document.head.appendChild(loader);
});


window.updateSetting = (name, value) => {
    WebUtil.writeSetting(name, value);

    switch (name) {
        case "translate_shortcuts":
            UI.updateShortcutTranslation();
        break;
    }
}

import '@interactjs/pointer-events'
import '@interactjs/actions/drag'
import interact from '@interactjs/interact';
import "core-js/stable";
import "regenerator-runtime/runtime";
import * as Log from '../core/util/logging.js';
import {
    applyWindowBoundsToWindow,
    captureClientWindowState,
    deriveConnectionID,
    normalizeAntiAliasing,
    normalizeBooleanSetting,
    normalizeIntSetting,
    normalizeResizeMode,
    normalizeWaylandRect,
    compactMonitorRects,
    computeMonitorBounds,
    normalizeServerScreenId,
    readLocalStorageItem,
    reconstructSavedDesktopLayout,
    resolveRestoredWindowBounds,
    sanitizeSavedWindowBounds,
    sanitizeServerScreenIds,
    windowBoundsSignature,
} from '../core/util/multi-monitor.js';
import { SecondaryPresenceTracker } from './secondary-presence.js';
import _, { l10n } from './localization.js';
import { isTouchDevice, isSafari, hasScrollbarGutter, dragThreshold, supportsBinaryClipboard, isFirefox, isWindows, isIOS, supportsPointerLock, supportsKeyboardLock }
    from '../core/util/browser.js';
import { setCapture, getPointerEvent } from '../core/util/events.js';
import KeyTable from "../core/input/keysym.js";
import RFB from "../core/rfb.js";
import { MouseButtonMapper, XVNC_BUTTONS } from "../core/mousebuttonmapper.js";
import * as WebUtil from "./webutil.js";
import { uuidv4 } from '../core/util/strings.js';
import BasicChart from '../core/chart.js';
import {
    UI_SETTINGS_STREAM_MODE_QUALITY_SETTINGS_GROUPS,
    UI_SETTINGS_CONTROL_ID as UI_SETTINGS,
    FPS
} from './constants.js';
import {encodings} from "../core/encodings.js";
import { normalizeFrameRate } from "../core/util/frame-rate.js";
import CodecDetector, {CODEC_VARIANT_NAMES, preferredCodecs} from "../core/codecs";
import { perfLogger } from '../core/util/performance-logger.js';

// Enable performance logging
// perfLogger.enable(5000);

const PAGE_TITLE = "KasmVNC";

var currentEventCount = -1;
var idleCounter = 0;

const UI = {

    connected: false,
    desktopName: "",

    statusTimeout: null,
    hideKeyboardTimeout: null,
    textInputFocusHideTimeout: null,
    textInputCaret: null,
    textInputPanY: 0,
    textInputViewportHandler: null,
    textInputSuppressed: false,
    idleControlbarTimeout: null,
    closeControlbarTimeout: null,

    controlbarGrabbed: false,
    controlbarDrag: false,
    controlbarMouseDownClientY: 0,
    controlbarMouseDownOffsetY: 0,

    inhibitReconnect: true,
    reconnectCallback: null,
    reconnectPassword: null,
    reconnectAttempts: 0,
    suppressDisconnectRx: false,
    kasmSessionLastActiveAt: null,
    kasmIdleDisconnectInS: null,
    kasmIdleTimeoutSent: false,
    _sessionTimeoutInterval: null,
    monitors: [],
    sortedMonitors: [],
    selectedMonitor: null,
    refreshRotation: 0,
    currentDisplay: null,
    screenDetails: null,
    _screenDetailsPromise: null,
    _screenDetailsInitPromise: null,
    _windowManagementPermissionState: null,
    displayWindows: new Map([['primary', 'primary']]),
    windowTargetBounds: new Map(),
    registeredWindows: new Map([['primary', 'primary']]),
    savedMonitorLayout: new Map(),
    savedMonitorDimensions: new Map(),
    _restoringMonitorLayout: false,
    SAVED_MONITOR_LAYOUT_KEY: 'kasmvnc_saved_monitor_layout',
    savedServerScreens: { primaryServerScreenId: null, knownServerScreenIds: [] },
    SAVED_SERVER_SCREENS_KEY: 'kasmvnc_saved_server_screens',
    SAVED_DISPLAY_PROFILE_KEY: 'kasmvnc_saved_display_profile',
    _primaryBoundsTimer: null,
    _primaryResizeSaveTimer: null,
    _primarySaveDebounceTimer: null,
    _lastPrimaryBoundsSig: '',
    _onPrimaryResizeHandler: null,
    _firstGestureRestoreHandler: null,
    _presenceInstance: null,
    get _presence() {
        if (!this._presenceInstance) {
            this._presenceInstance = new SecondaryPresenceTracker({
                getConnectionID: () => UI._getConnectionID(),
                getSessionScope: () => UI._getSessionScope(),
                isSafeWindowKey: key => UI._isSafeWindowKey(key),
                getState: () => ({
                    rfb: UI.rfb,
                    displayWindows: UI.displayWindows,
                    registeredWindows: UI.registeredWindows,
                    hasSavedLayout: winId => UI.savedMonitorLayout.has(winId),
                }),
                getTargetBounds: winId => UI.windowTargetBounds.get(winId) || null,
                setTargetBounds: (winId, bounds, fromLiveUpdate = false) => {
                    const clean = sanitizeSavedWindowBounds(bounds) || bounds;
                    UI.windowTargetBounds.set(winId, clean);
                    if (fromLiveUpdate && UI.rfb && !UI._restoringMonitorLayout && !UI._presence.unloading) {
                        UI._scheduleSaveDisplayProfile();
                    }
                },
                deleteTargetBounds: winId => UI.windowTargetBounds.delete(winId),
                onWindowClosed: (winId) => {
                    UI.displayWindows.delete(winId);
                    UI.windowTargetBounds.delete(winId);
                    UI.savedMonitorDimensions.delete(winId);
                    if (UI.savedMonitorLayout.delete(winId)) {
                        if (UI.savedMonitorLayout.size <= 1) {
                            UI.savedMonitorLayout.clear();
                            UI.savedMonitorDimensions.clear();
                        }
                        UI._persistSavedMonitorLayout();
                    }
                    UI._removeWindowFromDesiredSecondaries(winId);
                    if (UI.rfb && !UI._restoringMonitorLayout &&
                        !UI._presence.hasPendingTransitions()) {
                        const plan = UI.rfb.getScreenPlan();
                        if (!UI._isAwaitingSecondaryScreens(plan)) {
                            UI._saveDesiredSecondariesFromPlan(plan, UI.savedMonitorLayout);
                        }
                    }
                },
                onPruneNeeded: () => UI._pruneSavedMonitorLayout(),
            });
        }
        return this._presenceInstance;
    },
    _blockedDesiredSecondaries: null,
    BLOCKED_DESIRED_KEY: 'kasmvnc_blocked_desired_secondaries',
    _pendingManualRestoreHint: false,
    _pendingAutoconnectTimer: null,
    _autoconnectGeneration: 0,
    SAVED_DESIRED_SECONDARIES_KEY: 'kasmvnc_saved_desired_secondaries',
    STATS_INTERVAL_MS: 5000,
    fpsChart: null,
    enhancedMetrics: false,
    bandwidthChart: null,
    capacityChart: null,
    lastRxSample: null,
    jitterChart: null,
    rttChart: null,

    monitorDragOk: false,
    monitorStartX: 0,
    monitorStartY: 0,

    multiMonitorSupport: (typeof BroadcastChannel !== "undefined" && typeof SharedWorker !== "undefined"),
    get supportsMultiMonitor() {
        return this.multiMonitorSupport;
    },
    codecDetector: null,
    forcedCodecs: [],
    controlPanelAssetsModule: null,

    getControlPanelAssetsModule() {
        if (!UI.controlPanelAssetsModule) {
            UI.controlPanelAssetsModule = import('./control-panel-assets.js');
        }
        return UI.controlPanelAssetsModule;
    },

    loadControlPanelAssets() {
        return UI.getControlPanelAssetsModule()
            .then(module => module.applyControlPanelAssets());
    },

    loadKeyboardControlAssets() {
        return UI.getControlPanelAssetsModule()
            .then(module => module.applyKeyboardControlAssets());
    },

    prime: async () => {
        await WebUtil.initSettings();
        try {
            const detector = await (new CodecDetector()).detect();
            UI.codecDetector = detector;

            Log.Debug('Supported Codecs: ', detector.getSupportedCodecs());
        } catch (e) {
            Log.Warn('Failed to detect codecs: ', e);
        }

        if (document.readyState === "interactive" || document.readyState === "complete") {
            return UI.start();
        }

        return new Promise((resolve, reject) => {
            document.addEventListener('DOMContentLoaded', () => UI.start().then(resolve).catch(reject));
        });
    },

    // Render default UI and initialize settings menu
    start() {

        // If secondary monitor skip init
        if (window.location.href.includes("screen.html")) {
            return;
        }

        if (!WebUtil.isInsideKasmVDI() || WebUtil.getConfigVar('show_control_bar')) {
            UI.loadControlPanelAssets()
                .catch(err => Log.Error(`Couldn't load control panel assets: ${err}`));
        } else {
            document.getElementById('noVNC_control_bar_anchor').style.display = 'none';
        }

        // Initialize settings then apply quality presents
        UI.initSettings();
        UI.updateQuality();

        // Translate the DOM
        l10n.translateDOM();

        // Adapt the interface for touch screen devices
        if (isTouchDevice) {
            document.documentElement.classList.add("noVNC_touch");
            // Remove the address bar
            setTimeout(() => window.scrollTo(0, 1), 100);
        }

        // Restore control bar position
        if (WebUtil.readSetting('controlbar_pos') === 'right') {
            UI.toggleControlbarSide();
        }

        UI.initFullscreen();

        // Setup event handlers
        UI.addKeyboardControlsPanelHandlers();
        UI.addControlbarHandlers();
        UI.addTouchSpecificHandlers();
        UI.addExtraKeysHandlers();
        UI.addGamingHandlers();
        UI.addMachineHandlers();
        UI.addConnectionControlHandlers();
        UI.addClipboardHandlers();
        UI.addSettingsHandlers();
        UI.addDisplaysHandler();
        // UI.addMultiMonitorAddHandler();
        document.getElementById("noVNC_status").addEventListener('click', UI.hideStatus);
        UI.openControlbar();

        UI.updateVisualState('init');

        document.documentElement.classList.remove("noVNC_loading");

        UI._presence.probe();

        let autoconnect = WebUtil.getConfigVar('autoconnect', true);
        if (autoconnect === 'true' || autoconnect == '1') {
            autoconnect = true;
            const desired = UI._loadDesiredSecondaries();
            const profile = UI._loadDisplayProfile();
            const hasSavedSessionLayout = (() => {
                try {
                    return Boolean(window.sessionStorage && window.sessionStorage.getItem(UI.SAVED_MONITOR_LAYOUT_KEY));
                } catch (e) {
                    return false;
                }
            })();
            const hasProbeWait = Boolean(UI.supportsMultiMonitor && UI._presence.probedCount === 0 &&
                (desired.count > 0 || hasSavedSessionLayout));
            if (hasProbeWait || Boolean(profile && UI._screenDetailsInitPromise)) {
                clearTimeout(UI._pendingAutoconnectTimer);
                const autoconnectGen = ++UI._autoconnectGeneration;
                const connectOnce = () => {
                    clearTimeout(UI._pendingAutoconnectTimer);
                    UI._pendingAutoconnectTimer = null;
                    if (UI._autoconnectGeneration !== autoconnectGen) {
                        return;
                    }
                    if (typeof UI.rfb === 'undefined') {
                        UI.connect();
                    }
                };
                const delayMs = hasProbeWait ? 60 : 0;
                if (profile && UI._screenDetailsInitPromise) {
                    let settled = false;
                    UI._pendingAutoconnectTimer = setTimeout(() => {
                        if (!settled) {
                            settled = true;
                            connectOnce();
                        }
                    }, Math.max(delayMs, 120));
                    Promise.resolve(UI._screenDetailsInitPromise).then(() => {
                        if (settled || UI._autoconnectGeneration !== autoconnectGen) {
                            return;
                        }
                        settled = true;
                        clearTimeout(UI._pendingAutoconnectTimer);
                        UI._pendingAutoconnectTimer = null;
                        if (delayMs > 0) {
                            UI._pendingAutoconnectTimer = setTimeout(connectOnce, delayMs);
                        } else {
                            connectOnce();
                        }
                    });
                } else {
                    UI._pendingAutoconnectTimer = setTimeout(connectOnce, delayMs);
                }
            } else {
                UI.connect();
            }
        } else {
            autoconnect = false;
        }

        window.parent.postMessage({
            action: "noVNC_initialized",
            value: null
        }, "*");

        window.addEventListener("message", (e) => {
            if (e.source !== window.parent) {
                return;
            }

            if (typeof e.data !== "object" || !e.data.action) {
                return;
            }

            if (e.data.action === "show_keyboard_controls") {
                UI.showKeyboardControls();
            } else if (e.data.action === "hide_keyboard_controls") {
                UI.hideKeyboardControls();
            }
        });

        window.removeEventListener("pagehide", UI._handlePrimaryUnload);
        window.removeEventListener("unload", UI._handlePrimaryUnload);
        window.addEventListener("pagehide", UI._handlePrimaryUnload);
        window.addEventListener("unload", UI._handlePrimaryUnload);
        window.addEventListener("pageshow", () => {
            UI._presence.unloading = false;
            UI._presence.probe();
        });

        return Promise.resolve(UI.rfb);
    },

    _handlePrimaryUnload() {
        const urlParams = new URLSearchParams(window.location.search);
        const windowId = urlParams.get('windowId');
        if (!windowId) {
            const activePrimaryId = (UI.rfb && UI.rfb._display) ? UI.rfb._display.screenID : null;
            if (UI.connected && UI.rfb && !UI._restoringMonitorLayout &&
                !UI._presence.hasPendingTransitions()) {
                const plan = UI.rfb.getScreenPlan();
                if (!UI._isAwaitingSecondaryScreens(plan)) {
                    UI._saveDisplayProfileFromPlan(plan, UI.savedMonitorLayout);
                }
            }
            UI._presence.unloading = true;
            UI._presence.clearAllTimers();
            UI._presence.clearProbed();
            UI.displayWindows = new Map([['primary', 'primary']]);
            UI._presence.announcePrimaryUnloading(activePrimaryId);
            UI._presence.announcePrimaryInactive(activePrimaryId);
            if (UI.rfb) {
                UI.disconnect();
            }
        }
    },

    initFullscreen() {
        // Only show the button if fullscreen is properly supported
        // * Safari doesn't support alphanumerical input while in fullscreen
        if (!isSafari() &&
            (document.documentElement.requestFullscreen ||
             document.documentElement.mozRequestFullScreen ||
             document.documentElement.webkitRequestFullscreen ||
             document.body.msRequestFullscreen)) {
                UI.showControlInput("noVNC_fullscreen_button")
                UI.addFullscreenHandlers();
            }
    },

    initSettings() {
        // Logging selection dropdown
        const llevels = ['error', 'warn', 'info', 'debug'];
        for (let i = 0; i < llevels.length; i += 1) {
            UI.addOption(document.getElementById('noVNC_setting_logging'), llevels[i], llevels[i]);
        }

        if ('getScreenDetails' in window) {
            document.getElementById('noVNC_auto_placement_option').classList.add("show");
            UI._initScreenDetailsPermission();
        }

        const initialAutoPlacementValue = readLocalStorageItem('autoPlacement');
        if (initialAutoPlacementValue === null) {
            document.getElementById("noVNC_auto_placement").checked = true
        }

        // Settings with immediate effects
        UI.initSetting('logging', 'warn');
        UI.updateLogging();

        // Stream Quality Presets
        let qualityDropdown = document.getElementById("noVNC_setting_video_quality");
        qualityDropdown.appendChild(Object.assign(document.createElement("option"),{value:0,label:"Static"}))
        qualityDropdown.appendChild(Object.assign(document.createElement("option"),{value:1,label:"Low"}))
        qualityDropdown.appendChild(Object.assign(document.createElement("option"),{value:2,label:"Medium"}))
        qualityDropdown.appendChild(Object.assign(document.createElement("option"),{value:3,label:"High"}))
        qualityDropdown.appendChild(Object.assign(document.createElement("option"),{value:4,label:"Extreme"}))
        qualityDropdown.appendChild(Object.assign(document.createElement("option"),{value:5,label:"Lossless"}))
        qualityDropdown.appendChild(Object.assign(document.createElement("option"),{value:10,label:"Custom"}))

        // if port == 80 (or 443) then it won't be present and should be
        // set manually
        let port = window.location.port;
        if (!port) {
            if (window.location.protocol.substring(0, 5) == 'https') {
                port = 443;
            } else if (window.location.protocol.substring(0, 4) == 'http') {
                port = 80;
            }
        }

        /* Populate the controls if defaults are provided in the URL */
        UI.initSetting('host', window.location.hostname);
        UI.initSetting('port', port);
        UI.initSetting('encrypt', (window.location.protocol === "https:"));
        UI.initSetting('view_clip', false);
        /* UI.initSetting('resize', 'off'); */
        UI.initSetting('quality', 6);
        UI.initSetting('dynamic_quality_min', 3);
        UI.initSetting('dynamic_quality_max', 9);
        UI.initSetting('translate_shortcuts', true);
        UI.initSetting('treat_lossless', 7);
        UI.initSetting('jpeg_video_quality', 5);
        UI.initSetting('webp_video_quality', 5);
        UI.initSetting('video_quality', 2);
        UI.initSetting('anti_aliasing', 0);
        UI.initSetting('video_rendering_mode', 'canvas2d');
        UI.initSetting('video_area', 65);
        UI.initSetting('video_time', 5);
        UI.initSetting('video_out_time', 3);
        UI.initSetting('video_scaling', 2);
        UI.initSetting('max_video_resolution_x', 960);
        UI.initSetting('max_video_resolution_y', 540);
        UI.initSetting('framerate', FPS.MIN);
        UI.initSetting('framerate_image_mode', FPS.MIN);
        UI.initSetting('framerate_streaming_mode', FPS.MIN);
        UI.initSetting('compression', 2);
        UI.initSetting('shared', true);
        UI.initSetting('view_only', false);
        UI.initSetting('show_dot', false);
        UI.initSetting('path', 'websockify');
        UI.initSetting('repeaterID', '');
        UI.initSetting('reconnect', WebUtil.isInsideKasmVDI());
        UI.initSetting('reconnect_delay', 5000);
        UI.initSetting('reconnect_retries', 5);
        UI.initSetting('idle_disconnect', 20);
        UI.initSetting('prefer_local_cursor', true);
        UI.initSetting('toggle_control_panel', false);
        UI.initSetting('enable_perf_stats', false);
        UI.initSetting('enable_latency_stats', false);
        UI.initSetting('enable_threading', true);
        UI.initSetting('virtual_keyboard_visible', false);
        UI.initSetting('enable_ime', false);
        UI.initSetting('touch_mode', 'native');
        UI.initSetting('auto_keyboard', true);
        UI.initSetting('enable_webrtc', false);
        UI.initSetting('enable_hidpi', false);
        UI.initSetting('fallback_image_mode', false);

        UI.initSetting(UI_SETTINGS.STREAM_MODE, encodings.pseudoEncodingStreamingModeJpegWebp);
        // UI.initSetting(UI_SETTINGS.HW_PROFILE, UI_SETTING_PROFILE_OPTIONS.BASELINE);
        UI.initSetting(UI_SETTINGS.GOP, this.getSetting('framerate'));
        UI.initSetting(UI_SETTINGS.VIDEO_STREAM_QUALITY, 43);
        // UI.initSetting(UI_SETTINGS.PRESET, 3);

        UI.toggleKeyboardControls();

        if ((WebUtil.isInsideKasmVDI()) && (! WebUtil.getConfigVar('show_control_bar'))) {
            UI.initSetting('clipboard_up', false);
            UI.initSetting('clipboard_down', false);
            // Get the value sent in via URL parameter, default to off
            UI.initSetting('clipboard_seamless', false);
            // Kasm workspaces sets to true if it is allowed, but that does not mean it is supported
            let clip_s = UI.getSetting('clipboard_seamless');
            // Its enabled in Kasm Workspaces, but is it supported by the client
            if (clip_s) {
                if (isFirefox() || isSafari()) {
                    UI.forceSetting('clipboard_seamless', false);
                }
            }
            UI.initSetting('enable_webp', false);
            UI.initSetting('resize', 'off');
        } else {
            UI.initSetting('clipboard_up', true);
            UI.initSetting('clipboard_down', true);
            if (isFirefox() || isSafari()) {
                UI.initSetting('clipboard_seamless', false);
            } else {
                UI.initSetting('clipboard_seamless', true);
            }
            UI.initSetting('enable_webp', true);
            UI.initSetting('resize', 'remote');
        }

        if (WebUtil.isInsideKasmVDI()) {
            UI.initSetting('video_quality', WebUtil.getConfigVar('video_quality', 2));
        }

        UI._restoreSavedDisplaySettings();
        UI.setupSettingLabels();
        UI.updateQuality();

        // VDI setting
        let val = WebUtil.getConfigVar('kasmvnc_mode_preference');
        if (val === 'image') {
            UI.forcedCodecs = [encodings.pseudoEncodingStreamingModeJpegWebp];
            Log.Debug('VDI setting: image');
            return;
        }

        if (val != null) {
            UI.forcedCodecs = val.split('|').map(Number);
            Log.Debug('VDI setting: ' + UI.forcedCodecs);
        }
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
    // Adds a link to the label elements on the corresponding input elements
    setupSettingLabels() {
        const labels = document.getElementsByTagName('LABEL');
        for (let i = 0; i < labels.length; i++) {
            const htmlFor = labels[i].htmlFor;
            if (htmlFor != '') {
                const elem = document.getElementById(htmlFor);
                if (elem) elem.label = labels[i];
            } else {
                // If 'for' isn't set, use the first input element child
                const children = labels[i].children;
                for (let j = 0; j < children.length; j++) {
                    if (children[j].form !== undefined) {
                        children[j].label = labels[i];
                        break;
                    }
                }
            }
        }
    },

/* ------^-------
*     /INIT
* ==============
* EVENT HANDLERS
* ------v------*/

    addKeyboardControlsPanelHandlers() {
        // panel dragging
        interact(".keyboard-controls").draggable({
            allowFrom: ".handle",
            listeners: {
                move: (e) => {
                    const target = e.target;
                    const x = (parseFloat(target.getAttribute("data-x")) || 0) + e.dx;
                    const y = (parseFloat(target.getAttribute("data-y")) || 0) + e.dy;
                    target.style.transform = `translate(${x}px, ${y}px)`;
                    target.setAttribute("data-x", x);
                    target.setAttribute("data-y", y);
                },
            },
        });

        // panel expanding
        interact(".keyboard-controls .handle")
        .pointerEvents({ holdDuration: 350 })
        .on("hold", (e) => {
            const buttonsEl = document.querySelector(".keyboard-controls");

            const isOpen = buttonsEl.classList.contains("is-open");
            buttonsEl.classList.toggle("was-open", isOpen);
            buttonsEl.classList.toggle("is-open", !isOpen);

            setTimeout(() => buttonsEl.classList.remove("was-open"), 500);
        });

        // keyboard showing
        interact(".keyboard-controls .handle").on("tap", (e) => {
            if (e.dt < 150) {
                UI.toggleVirtualKeyboard();
            }
        });

        // panel buttons
        interact(".keyboard-controls .button.ctrl").on("tap", UI.toggleCtrl);
        interact(".keyboard-controls .button.alt").on("tap", UI.toggleAlt);
        interact(".keyboard-controls .button.windows").on("tap", UI.toggleWindows);
        interact(".keyboard-controls .button.tab").on("tap", UI.sendTab);
        interact(".keyboard-controls .button.escape").on("tap", UI.sendEsc);
        interact(".keyboard-controls .button.ctrlaltdel").on("tap", UI.sendCtrlAltDel);
    },

    addControlbarHandlers() {
        document.getElementById("noVNC_control_bar")
            .addEventListener('mousemove', UI.activateControlbar);
        document.getElementById("noVNC_control_bar")
            .addEventListener('mouseup', UI.activateControlbar);
        document.getElementById("noVNC_control_bar")
            .addEventListener('mousedown', UI.activateControlbar);
        document.getElementById("noVNC_control_bar")
            .addEventListener('keydown', UI.activateControlbar);

        document.getElementById("noVNC_control_bar")
            .addEventListener('mousedown', UI.keepControlbar);
        document.getElementById("noVNC_control_bar")
            .addEventListener('keydown', UI.keepControlbar);

        UI.addClickHandle('noVNC_view_drag_button', UI.toggleViewDrag);

        document.getElementById("noVNC_control_bar_handle")
            .addEventListener('mousedown', UI.controlbarHandleMouseDown);
        document.getElementById("noVNC_control_bar_handle")
            .addEventListener('mouseup', UI.controlbarHandleMouseUp);
        document.getElementById("noVNC_control_bar_handle")
            .addEventListener('mousemove', UI.dragControlbarHandle);
        // resize events aren't available for elements
        window.addEventListener('resize', UI.updateControlbarHandle);

        const exps = document.getElementsByClassName("noVNC_expander");
        for (let i = 0;i < exps.length;i++) {
            exps[i].addEventListener('click', UI.toggleExpander);
        }
    },

    addConnectionControlHandlers() {
        UI.addClickHandle('noVNC_disconnect_button', UI.disconnect);

        var connect_btn_el = document.getElementById("noVNC_connect_button_2");
        if (typeof(connect_btn_el) != 'undefined' && connect_btn_el != null)
        {
            connect_btn_el.addEventListener('click', UI.connect);
        }

    },

    addTouchSpecificHandlers() {
        document.getElementById("noVNC_keyboard_button")
            .addEventListener('click', UI.toggleVirtualKeyboard);
        document.getElementById("noVNC_keyboard_button")
            .addEventListener('touch', UI.toggleVirtualKeyboard);
        document.getElementById("noVNC_keyboardinput")
            .addEventListener('focus', UI.onfocusVirtualKeyboard);
        document.getElementById("noVNC_keyboardinput")
            .addEventListener('blur', UI.onblurVirtualKeyboard);
        document.getElementById("noVNC_keyboardinput")
            .addEventListener('submit', () => false);

        document.documentElement
            .addEventListener('mousedown', UI.keepVirtualKeyboard, true);

        document.getElementById("noVNC_control_bar")
            .addEventListener('touchstart', UI.activateControlbar);
        document.getElementById("noVNC_control_bar")
            .addEventListener('touchmove', UI.activateControlbar);
        document.getElementById("noVNC_control_bar")
            .addEventListener('touchend', UI.activateControlbar);
        document.getElementById("noVNC_control_bar")
            .addEventListener('input', UI.activateControlbar);

        document.getElementById("noVNC_control_bar")
            .addEventListener('touchstart', UI.keepControlbar);
        document.getElementById("noVNC_control_bar")
            .addEventListener('input', UI.keepControlbar);

        document.getElementById("noVNC_control_bar_handle")
            .addEventListener('touchstart', UI.controlbarHandleMouseDown);
        document.getElementById("noVNC_control_bar_handle")
            .addEventListener('touchend', UI.controlbarHandleMouseUp);
        document.getElementById("noVNC_control_bar_handle")
            .addEventListener('touchmove', UI.dragControlbarHandle);
    },

    addExtraKeysHandlers() {
        UI.addClickHandle('noVNC_toggle_extra_keys_button', UI.toggleExtraKeys);

        document.getElementById("noVNC_toggle_ctrl_button")
            .addEventListener('click', UI.toggleCtrl);
        document.getElementById("noVNC_toggle_windows_button")
            .addEventListener('click', UI.toggleWindows);
        document.getElementById("noVNC_toggle_alt_button")
            .addEventListener('click', UI.toggleAlt);
        document.getElementById("noVNC_send_tab_button")
            .addEventListener('click', UI.sendTab);
        document.getElementById("noVNC_send_esc_button")
            .addEventListener('click', UI.sendEsc);
        document.getElementById("noVNC_send_ctrl_alt_del_button")
            .addEventListener('click', UI.sendCtrlAltDel);
    },

    addGamingHandlers() {
        UI.addClickHandle('noVNC_game_mode_button', UI.toggleRelativePointer);
        document
            .getElementById("noVNC_setting_pointer_lock")
            .addEventListener("click", UI.togglePointerLock);
    },

    addMachineHandlers() {
        UI.addClickHandle('noVNC_power_button', UI.togglePowerPanel);

        document.getElementById("noVNC_shutdown_button")
            .addEventListener('click', () => UI.rfb.machineShutdown());
        document.getElementById("noVNC_reboot_button")
            .addEventListener('click', () => UI.rfb.machineReboot());
        document.getElementById("noVNC_reset_button")
            .addEventListener('click', () => UI.rfb.machineReset());
    },

    addClipboardHandlers() {
        UI.addClickHandle('noVNC_clipboard_button', UI.toggleClipboardPanel);

        document.getElementById("noVNC_clipboard_text")
            .addEventListener('change', UI.clipboardSend);
        document.getElementById("noVNC_clipboard_clear_button")
            .addEventListener('click', UI.clipboardClear);
    },

    // Add a call to save settings when the element changes,
    // unless the optional parameter changeFunc is used instead.
    addSettingChangeHandler(name, changeFunc) {
        const settingElem = document.getElementById("noVNC_setting_" + name);
        if (changeFunc === undefined) {
            changeFunc = () => UI.saveSetting(name);
        }
        settingElem.addEventListener('change', changeFunc);
    },

    addSettingChangeHandlerByName(name) {
        this.addSettingChangeHandler(name, UI.updatePropertyName(name));
    },

    addSettingsHandlers() {
        UI.addClickHandle('noVNC_settings_button', UI.toggleSettingsPanel);

        document.getElementById("noVNC_setting_enable_perf_stats").addEventListener('click', UI.showStats);
        document.getElementById("noVNC_setting_enable_latency_stats").addEventListener('click', UI.toggleLatencyStats);
        document.getElementById("noVNC_setting_enable_threading").addEventListener('click', UI.threading);
        document.getElementById("noVNC_auto_placement").addEventListener('change', UI.setAutoPlacement);

        UI.addSettingChangeHandler('encrypt');
        UI.addSettingChangeHandler('resize');
        UI.addSettingChangeHandler('resize', UI.applyResizeMode);
        UI.addSettingChangeHandler('resize', UI.updateViewClip);
        UI.addSettingChangeHandler('quality');
        UI.addSettingChangeHandler('quality', UI.updateQuality);
        UI.addSettingChangeHandler('dynamic_quality_min');
        UI.addSettingChangeHandler('dynamic_quality_min', UI.updateQuality);
        UI.addSettingChangeHandler('dynamic_quality_max');
        UI.addSettingChangeHandler('dynamic_quality_max', UI.updateQuality);
        UI.addSettingChangeHandler('translate_shortcuts');
        UI.addSettingChangeHandler('translate_shortcuts', UI.updateShortcutTranslation);
        UI.addSettingChangeHandler('treat_lossless');
        UI.addSettingChangeHandler('treat_lossless', UI.updateQuality);
        UI.addSettingChangeHandler('anti_aliasing');
        UI.addSettingChangeHandler('anti_aliasing', UI.updateQuality);
        UI.addSettingChangeHandler('video_rendering_mode');
        UI.addSettingChangeHandler('video_rendering_mode', UI.updateVideoRenderingMode);
        UI.addSettingChangeHandler('video_quality');
        UI.addSettingChangeHandler('video_quality', UI.updateQuality);
        UI.addSettingChangeHandler('jpeg_video_quality');
        UI.addSettingChangeHandler('jpeg_video_quality', UI.updateQuality);
        UI.addSettingChangeHandler('webp_video_quality');
        UI.addSettingChangeHandler('webp_video_quality', UI.updateQuality);
        UI.addSettingChangeHandler('video_area');
        UI.addSettingChangeHandler('video_area', UI.updateQuality);
        UI.addSettingChangeHandler('video_time');
        UI.addSettingChangeHandler('video_time', UI.updateQuality);
        UI.addSettingChangeHandler('video_out_time');
        UI.addSettingChangeHandler('video_out_time', UI.updateQuality);
        UI.addSettingChangeHandler('video_scaling');
        UI.addSettingChangeHandler('video_scaling', UI.updateQuality);
        UI.addSettingChangeHandler('max_video_resolution_x');
        UI.addSettingChangeHandler('max_video_resolution_x', UI.updateQuality);
        UI.addSettingChangeHandler('max_video_resolution_y');
        UI.addSettingChangeHandler('max_video_resolution_y', UI.updateQuality);
        UI.addSettingChangeHandler('framerate_image_mode', () => {
            const value = UI.getSettingElement('framerate_image_mode').value;
            UI.getSettingElement('framerate_streaming_mode').value = value;
            WebUtil.writeSetting('framerate_streaming_mode', value);
            UI.updateQuality();
        });
        UI.addSettingChangeHandler('framerate_streaming_mode', () => {
            const value = UI.getSettingElement('framerate_streaming_mode').value;
            WebUtil.writeSetting('framerate_streaming_mode', value);
            UI.updateQuality();
        });
        UI.addSettingChangeHandler('compression');
        UI.addSettingChangeHandler('compression', UI.updateCompression);
        UI.addSettingChangeHandler('view_clip');
        UI.addSettingChangeHandler('view_clip', UI.updateViewClip);
        UI.addSettingChangeHandler('shared');
        UI.addSettingChangeHandler('view_only');
        UI.addSettingChangeHandler('view_only', UI.updateViewOnly);
        UI.addSettingChangeHandler('show_dot');
        UI.addSettingChangeHandler('show_dot', UI.updateShowDotCursor);
        UI.addSettingChangeHandler('host');
        UI.addSettingChangeHandler('port');
        UI.addSettingChangeHandler('path');
        UI.addSettingChangeHandler('repeaterID');
        UI.addSettingChangeHandler('logging');
        UI.addSettingChangeHandler('logging', UI.updateLogging);
        UI.addSettingChangeHandler('reconnect');
        UI.addSettingChangeHandler('reconnect_delay');
        UI.addSettingChangeHandler('reconnect_retries');
        UI.addSettingChangeHandler('enable_webp');
        UI.addSettingChangeHandler('clipboard_seamless');
        UI.addSettingChangeHandler('clipboard_up');
        UI.addSettingChangeHandler('clipboard_down');
        UI.addSettingChangeHandler('toggle_control_panel');
        UI.addSettingChangeHandler('virtual_keyboard_visible');
        UI.addSettingChangeHandler('virtual_keyboard_visible', UI.toggleKeyboardControls);
        UI.addSettingChangeHandler('enable_ime');
        UI.addSettingChangeHandler('enable_ime', UI.toggleIMEMode);
        UI.addSettingChangeHandler('auto_keyboard');
        UI.addSettingChangeHandler('auto_keyboard', UI.updateAutoKeyboard);
        UI.addSettingChangeHandler('touch_mode');
        UI.addSettingChangeHandler('touch_mode', UI.updateTouchMode);
        UI.addSettingChangeHandler('enable_webrtc');
        UI.addSettingChangeHandler('enable_webrtc', UI.toggleWebRTC);
        UI.addSettingChangeHandler('enable_hidpi');
        UI.addSettingChangeHandler('enable_hidpi', UI.enableHiDpi);
        UI.addSettingChangeHandler('enable_threading');
        UI.addSettingChangeHandler('enable_threading', UI.threading);

        UI.addSettingChangeHandler(UI_SETTINGS.STREAM_MODE, UI.streamMode);
        // UI.addSettingChangeHandlerByName(UI_SETTINGS.HW_PROFILE);
        UI.addSettingChangeHandlerByName(UI_SETTINGS.GOP);
        UI.addSettingChangeHandlerByName(UI_SETTINGS.VIDEO_STREAM_QUALITY);
        // UI.addSettingChangeHandlerByName(UI_SETTINGS.PRESET);
    },

    addFullscreenHandlers() {
        UI.addClickHandle('noVNC_fullscreen_button', UI.toggleFullscreen);

        window.addEventListener('fullscreenchange', UI.updateFullscreenButton);
        window.addEventListener('mozfullscreenchange', UI.updateFullscreenButton);
        window.addEventListener('webkitfullscreenchange', UI.updateFullscreenButton);
        window.addEventListener('msfullscreenchange', UI.updateFullscreenButton);
    },

    addDisplaysHandler() {
        if (UI.supportsMultiMonitor) {
            UI.showControlInput("noVNC_displays_button");
            UI.addClickHandle('noVNC_displays_button', UI.openDisplays);
            UI.addClickHandle('noVNC_close_displays', UI.closeDisplays);
            UI.addClickHandle('noVNC_identify_monitors_button', UI._identify);
            UI.addClickHandle('noVNC_addMonitor', UI.addSecondaryMonitor);
            UI.addClickHandle('noVNC_refreshMonitors', UI.displaysRefresh);

        }
    },

    setAutoPlacement(e) {
        if (e.target.checked === false) {
            window.localStorage.setItem('autoPlacement', false)
        } else {
            window.localStorage.removeItem('autoPlacement')
            if ('getScreenDetails' in window && window.screen && window.screen.isExtended) {
                UI._ensureScreenDetails();
            }
        }
    },

    /*addMultiMonitorAddHandler() {
        if (UI.supportsBroadcastChannel) {
            UI.addClickHandle('noVNC_addmonitor_button', UI.addSecondaryMonitor);
        }
    },*/

/* ------^-------
 * /EVENT HANDLERS
 * ==============
 *     VISUAL
 * ------v------*/
    // Ignore clicks that are propogated from child elements in sub panels
    isControlPanelItemClick(e) {
        if (!e?.target?.classList || !e?.target?.parentNode)
            return false;

        return e.target.classList.contains('noVNC_button') && e.target.parentNode?.id !== 'noVNC_modifiers' ||
                e.target.classList.contains('noVNC_button_div') ||
                e.target.classList.contains('noVNC_heading');
    },

    // Disable/enable controls depending on connection state
    updateVisualState(state) {
        document.documentElement.classList.remove("noVNC_connecting");
        document.documentElement.classList.remove("noVNC_connected");
        document.documentElement.classList.remove("noVNC_disconnecting");
        document.documentElement.classList.remove("noVNC_reconnecting");
        document.documentElement.classList.remove("noVNC_disconnected");

        const transitionElem = document.getElementById("noVNC_transition_text");
        UI.sendMessage('connection_state', state);

        switch (state) {
            case 'init':
                break;
            case 'connecting':
                transitionElem.textContent = _("Connecting...");
                document.documentElement.classList.add("noVNC_connecting");
                break;
            case 'connected':
                document.documentElement.classList.add("noVNC_connected");
                break;
            case 'disconnecting':
                transitionElem.textContent = _("Disconnecting...");
                document.documentElement.classList.add("noVNC_disconnecting");
                break;
            case 'disconnected':
                document.documentElement.classList.add("noVNC_disconnected");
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

        if (UI.connected) {
            UI.updateViewClip();

            UI.disableSetting('encrypt');
            UI.disableSetting('shared');
            UI.disableSetting('host');
            UI.disableSetting('port');
            UI.disableSetting('path');
            UI.disableSetting('repeaterID');

            // Hide the controlbar after 2 seconds
            UI.closeControlbarTimeout = setTimeout(UI.closeControlbar, 2000);
        } else {
            UI.enableSetting('encrypt');
            UI.enableSetting('shared');
            UI.enableSetting('host');
            UI.enableSetting('port');
            UI.enableSetting('path');
            UI.enableSetting('repeaterID');
            UI.updatePowerButton();
            UI.keepControlbar();
        }
        //UI.updatePointerLockButton();

        // State change closes dialogs as they may not be relevant
        // anymore
        UI.closeAllPanels();
    },

    showStats() {
        // Read checkbox state directly and save it
        const perfStatsToggle = document.getElementById('noVNC_setting_enable_perf_stats');
        const enableStats = perfStatsToggle ? perfStatsToggle.checked : false;
        UI.saveSetting('enable_perf_stats');

        if (!enableStats)
            UI.lastRxSample = null;

        const showPanel = enableStats && !UI.enhancedMetrics;
        document.getElementById("noVNC_connection_stats")?.style.setProperty("visibility", showPanel ? "visible" : "hidden");
        document.getElementById("noVNC_charts_container")?.classList.toggle('visible', showPanel);

        ["noVNC_fps_chart", "noVNC_rtt_chart", "noVNC_jitter_chart", "noVNC_bandwidth_chart"].forEach((id) => {
            document.getElementById(id)?.style.setProperty("display", showPanel ? "flex" : "none");
        });

        UI.updateStatsPolling();
    },

    updateStatsPolling() {
        if (UI.statsInterval) {
            clearInterval(UI.statsInterval);
            UI.statsInterval = null;
        }

        if (UI.getSetting('enable_perf_stats') || UI.enhancedMetrics) {
            UI.statsInterval = setInterval(function () {
                if (UI.rfb) {
                    UI.rfb.requestBottleneckStats();
                }
            }, UI.STATS_INTERVAL_MS);
        }
    },

    updateEnhancedMetrics() {
        if (UI.enhancedMetrics)
            UI.forceSetting('enable_latency_stats', false, false);

        UI.showStats();
        if (UI.rfb) {
            UI.rfb.enableInputLatencyMeasurement(UI.getSetting('enable_latency_stats') || UI.enhancedMetrics);
        }
    },

    toggleLatencyStats() {
        UI.saveSetting('enable_latency_stats');
        if (!UI.rfb)
            return;

        const enabled = document.getElementById('noVNC_setting_enable_latency_stats').checked;
        UI.rfb.enableInputLatencyMeasurement(enabled || UI.enhancedMetrics);
    },

    threading() {
        if (UI.rfb) {
            if (UI.getSetting('enable_threading')) {
                UI.rfb.threading = true;
            } else {
                UI.rfb.threading = false;
            }
        }
        UI.saveSetting('enable_threading');
    },

    updatePropertyName(propertyName) {
        return UI.updateRfbProperty(propertyName, propertyName);
    },

    updateRfbProperty(propertyName, settingId) {
        return (event) => {
            if (UI.rfb) {
                UI.rfb  [propertyName] = Number(event.target.value);
            }
            UI.saveSetting(settingId);

            UI.updateQuality();
        }
    },

    gop(event) {
        if (UI.rfb) {
            UI.rfb.gop = Number(event.target.value);
        }
        UI.saveSetting(UI_SETTINGS.GOP);
    },

    videoStreamQuality(event) {
        if (UI.rfb) {
            UI.rfb.videoStreamQuality = Number(event.target.value);
        }
        Log.Debug('Saving quality:', event.target.value, 'Stream mode:', UI.getSetting(UI_SETTINGS.STREAM_MODE));
        Log.Debug('Codec configs:', UI.rfb?.videoCodecConfigurations);
        UI.saveSetting(UI_SETTINGS.VIDEO_STREAM_QUALITY);
    },

    qualityPreset(event) {
        if (UI.rfb) {
            UI.rfb.qualityPreset = Number(event.target.value);
        }
        UI.saveSetting(UI_SETTINGS.PRESET);
    },

    streamMode(event) {
        const value = Number(event.target.value);
        UI.saveSetting(UI_SETTINGS.STREAM_MODE);
        UI.applyStreamMode(value, event.configuration);
    },

    applyStreamMode(mode, configuration) {
        UI.toggleStreamModeGroupVisibility(mode);

        const isImageMode = mode === encodings.pseudoEncodingStreamingModeJpegWebp;
        if (!isImageMode) {
            const videoCodecConfigurations = UI.rfb?.videoCodecConfigurations;
            const config = configuration || videoCodecConfigurations?.[mode];

            if (WebUtil.isInsideKasmVDI()) {
                const settingValue = videoCodecConfigurations?.[mode]?.presets;
                if (settingValue) {
                    const quality = parseInt(WebUtil.readSetting('video_quality'));
                    const curQualityValue = parseInt(UI.getSetting(UI_SETTINGS.VIDEO_STREAM_QUALITY));
                    if (settingValue[quality] !== undefined && curQualityValue !== settingValue[quality]) {
                        UI.forceSetting(UI_SETTINGS.VIDEO_STREAM_QUALITY, settingValue[quality], false);
                    }
                }
            }

            UI.updateQualitySliderRange(mode, config);
        }

        const framerateSettingName = isImageMode ? 'framerate_image_mode' : 'framerate_streaming_mode';
        const frameRate = parseInt(UI.getSetting(framerateSettingName));
        UI.updateQuality(frameRate);
        UI.rfb?._requestFullRefresh();

        const streamModeElem = UI.getSettingElement(UI_SETTINGS.STREAM_MODE);
        const modeName = [...streamModeElem.options]
            .find(option => Number(option.value) === mode)?.text;

        Log.Info('Switching to mode: ', modeName ? modeName : 'Unknown Mode ', 'value:', mode);

        if (!WebUtil.isInsideKasmVDI() || UI.getSettingElement(UI_SETTINGS.SHOW_NOTIFICATIONS) || WebUtil.getConfigVar(UI_SETTINGS.SHOW_NOTIFICATIONS))
            showNotification(modeName || 'Mode Changed');
    },

    initStreamModeSetting(codecs, configurations) {
        const streamModeElem = UI.getSettingElement(UI_SETTINGS.STREAM_MODE);
        if (!streamModeElem)
            return;

        streamModeElem.innerHTML = "";

        // Always include the JPEG/WEBP image mode (fallback)
        const fallbackOption = {
            id: encodings.pseudoEncodingStreamingModeJpegWebp,
            label: "JPEG/WEBP (Images)"
        };
        const availableModes = [fallbackOption];

        const codecsAvailable = this.getAvailableStreamingModes(codecs);
        availableModes.push(...codecsAvailable);

        const previousValue = Number(UI.getSetting(UI_SETTINGS.STREAM_MODE));
        const selectedValue = this.getBestStreamingMode(availableModes, fallbackOption, previousValue);

        availableModes.sort((a, b) => b.id - a.id).forEach(option => {
            UI.addOption(streamModeElem, option.label, option.id);
        });

        streamModeElem.value = selectedValue;

        const config = configurations?.[selectedValue];
        UI.streamMode({target: streamModeElem, configuration: config});
        Log.Debug('Selected streaming mode: ', selectedValue);
        Log.Debug('Codec configuration:',  config);
        UI.sendMessage("update_codecs", {current: streamModeElem.value, codecs: availableModes});
    },

    updateQualitySliderRange(codecId, config) {
        const qualitySlider = UI.getSettingElement(UI_SETTINGS.VIDEO_STREAM_QUALITY);
        if (!qualitySlider) return;

        if (!config) {
            qualitySlider.min = 1;
            qualitySlider.max = 50;

            return;
        }

        qualitySlider.min = config.minQuality;
        qualitySlider.max = config.maxQuality;

        const currentValue = parseInt(qualitySlider.value);
        if (currentValue < config.minQuality) {
            qualitySlider.value = config.minQuality;
        } else if (currentValue > config.maxQuality) {
            qualitySlider.value = config.maxQuality;
        }

        const output = document.getElementById('noVNC_setting_video_stream_quality_output');
        if (output) {
            output.value = qualitySlider.value;
        }

        UI.saveSetting(UI_SETTINGS.VIDEO_STREAM_QUALITY);
    },

    getAvailableStreamingModes(codecs) {
        let result = [];
        if (!Array.isArray(codecs) || codecs.length === 0)
            return result;

        const forcedCodecs = UI.forcedCodecs;
        codecs = forcedCodecs.length > 0
            ? forcedCodecs.filter(id => codecs.includes(id))
            : codecs;

        const codecTuples = codecs.map((id) => {
            const label = CODEC_VARIANT_NAMES[id] ? CODEC_VARIANT_NAMES[id] : `Codec ${id}`;
            return {id, label};
        });

        result.push(...codecTuples);

        return result;
    },

    getBestStreamingMode(availableModes, fallbackOption, previousValue) {
        let result = fallbackOption.id;
        if (UI.forcedCodecs.length > 0) {
            const forcedMode = UI.forcedCodecs.find(id => availableModes.some(option => option.id === id));
            return forcedMode !== undefined ? forcedMode : fallbackOption.id;
        }

        // If we had a bad encoding event, force image mode
        if (UI.getSetting('fallback_image_mode')) {
            UI.forceSetting('fallback_image_mode', false, false);
            Log.Info('Defaulting to image mode due to previous encoding error');
            return encodings.pseudoEncodingStreamingModeJpegWebp;
        }

        // Restore selection if possible; otherwise default to JPEG/WEBP
        const hasPrevious = availableModes.some(option => option.id === previousValue);

        const availableIds = availableModes.map(option => option.id);
        const preferredMatch = preferredCodecs.filter(c => availableIds.includes(c));
        result = hasPrevious ? previousValue : encodings.pseudoEncodingStreamingModeJpegWebp;

        if (preferredMatch.length > 0) {
            if (result === encodings.pseudoEncodingStreamingModeJpegWebp) {
                result = preferredMatch[0];
            }
        }

        return result;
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

    activateControlbar(event) {
        clearTimeout(UI.idleControlbarTimeout);
        // We manipulate the anchor instead of the actual control
        // bar in order to avoid creating new a stacking group
        document.getElementById('noVNC_control_bar_anchor')
            .classList.remove("noVNC_idle");
        UI.idleControlbarTimeout = window.setTimeout(UI.idleControlbar, 2000);
    },

    idleControlbar() {
        // Don't fade if a child of the control bar has focus
        if (document.getElementById('noVNC_control_bar')
            .contains(document.activeElement) && document.hasFocus()) {
            UI.activateControlbar();
            return;
        }

        document.getElementById('noVNC_control_bar_anchor')
            .classList.add("noVNC_idle");
    },

    keepControlbar() {
        clearTimeout(UI.closeControlbarTimeout);
    },

    openControlbar() {
        document.getElementById('noVNC_control_bar')
            .classList.add("noVNC_open");
        UI.sendMessage('control_open', 'Control bar opened');
    },

    closeControlbar() {
        UI.closeAllPanels();
        document.getElementById('noVNC_control_bar')
            .classList.remove("noVNC_open");
        if (UI.rfb) {
            UI.rfb.focus();
        }
        UI.sendMessage('control_close', 'Control bar closed');
    },

    toggleControlbar() {
        if (document.getElementById('noVNC_control_bar')
            .classList.contains("noVNC_open")) {
            UI.closeControlbar();
        } else {
            UI.openControlbar();
        }
    },

    toggleControlbarSide() {
        // Temporarily disable animation, if bar is displayed, to avoid weird
        // movement. The transitionend-event will not fire when display=none.
        const bar = document.getElementById('noVNC_control_bar');
        const barDisplayStyle = window.getComputedStyle(bar).display;
        if (barDisplayStyle !== 'none') {
            bar.style.transitionDuration = '0s';
            bar.addEventListener('transitionend', () => bar.style.transitionDuration = '');
        }

        const anchor = document.getElementById('noVNC_control_bar_anchor');
        if (anchor.classList.contains("noVNC_right")) {
            WebUtil.writeSetting('controlbar_pos', 'left');
            anchor.classList.remove("noVNC_right");
        } else {
            WebUtil.writeSetting('controlbar_pos', 'right');
            anchor.classList.add("noVNC_right");
        }

        // Consider this a movement of the handle
        UI.controlbarDrag = true;
    },

    toggleStreamModeGroupVisibility(streamModeValue) {
        const isImageGroupVisible = streamModeValue === encodings.pseudoEncodingStreamingModeJpegWebp;
        const imageGroup = document.getElementById(UI_SETTINGS_STREAM_MODE_QUALITY_SETTINGS_GROUPS.IMAGE_GROUP);
        const videoGroup = document.getElementById(UI_SETTINGS_STREAM_MODE_QUALITY_SETTINGS_GROUPS.VIDEO_GROUP);
        if (imageGroup) {
            imageGroup.style.display = isImageGroupVisible ? 'block' : 'none';
        }
        if (videoGroup) {
            videoGroup.style.display = !isImageGroupVisible ? 'block' : 'none';
        }
    },

    showControlbarHint(show) {
        const hint = document.getElementById('noVNC_control_bar_hint');
        if (show) {
            hint.classList.add("noVNC_active");
        } else {
            hint.classList.remove("noVNC_active");
        }
    },

    dragControlbarHandle(e) {
        if (!UI.controlbarGrabbed) return;

        const ptr = getPointerEvent(e);

        const anchor = document.getElementById('noVNC_control_bar_anchor');
        if (ptr.clientX < (window.innerWidth * 0.1)) {
            if (anchor.classList.contains("noVNC_right")) {
                UI.toggleControlbarSide();
            }
        } else if (ptr.clientX > (window.innerWidth * 0.9)) {
            if (!anchor.classList.contains("noVNC_right")) {
                UI.toggleControlbarSide();
            }
        }

        if (!UI.controlbarDrag) {
            const dragDistance = Math.abs(ptr.clientY - UI.controlbarMouseDownClientY);

            if (dragDistance < dragThreshold) return;

            UI.controlbarDrag = true;
        }

        const eventY = ptr.clientY - UI.controlbarMouseDownOffsetY;

        UI.moveControlbarHandle(eventY);

        e.preventDefault();
        e.stopPropagation();
        UI.keepControlbar();
        UI.activateControlbar();
    },

    // Move the handle but don't allow any position outside the bounds
    moveControlbarHandle(viewportRelativeY) {
        const handle = document.getElementById("noVNC_control_bar_handle");
        const handleHeight = handle.getBoundingClientRect().height;
        const controlbarBounds = document.getElementById("noVNC_control_bar")
            .getBoundingClientRect();
        const margin = 10;

        // These heights need to be non-zero for the below logic to work
        if (handleHeight === 0 || controlbarBounds.height === 0) {
            return;
        }

        let newY = viewportRelativeY;

        // Check if the coordinates are outside the control bar
        if (newY < controlbarBounds.top + margin) {
            // Force coordinates to be below the top of the control bar
            newY = controlbarBounds.top + margin;

        } else if (newY > controlbarBounds.top +
                   controlbarBounds.height - handleHeight - margin) {
            // Force coordinates to be above the bottom of the control bar
            newY = controlbarBounds.top +
                controlbarBounds.height - handleHeight - margin;
        }

        // Corner case: control bar too small for stable position
        if (controlbarBounds.height < (handleHeight + margin * 2)) {
            newY = controlbarBounds.top +
                (controlbarBounds.height - handleHeight) / 2;
        }

        // The transform needs coordinates that are relative to the parent
        const parentRelativeY = newY - controlbarBounds.top;
        handle.style.transform = "translateY(" + parentRelativeY + "px)";
    },

    updateControlbarHandle() {
        // Since the control bar is fixed on the viewport and not the page,
        // the move function expects coordinates relative the the viewport.
        const handle = document.getElementById("noVNC_control_bar_handle");
        const handleBounds = handle.getBoundingClientRect();
        UI.moveControlbarHandle(handleBounds.top);
    },

    controlbarHandleMouseUp(e) {
        if ((e.type == "mouseup") && (e.button != 0)) return;

        // mouseup and mousedown on the same place toggles the controlbar
        if (UI.controlbarGrabbed && !UI.controlbarDrag) {
            UI.toggleControlbar();
            e.preventDefault();
            e.stopPropagation();
            UI.keepControlbar();
            UI.activateControlbar();
        }
        UI.controlbarGrabbed = false;
        UI.showControlbarHint(false);
    },

    controlbarHandleMouseDown(e) {
        if ((e.type == "mousedown") && (e.button != 0)) return;

        const ptr = getPointerEvent(e);

        const handle = document.getElementById("noVNC_control_bar_handle");
        const bounds = handle.getBoundingClientRect();

        // Touch events have implicit capture
        if (e.type === "mousedown") {
            setCapture(handle);
        }

        UI.controlbarGrabbed = true;
        UI.controlbarDrag = false;

        UI.showControlbarHint(true);

        UI.controlbarMouseDownClientY = ptr.clientY;
        UI.controlbarMouseDownOffsetY = ptr.clientY - bounds.top;
        e.preventDefault();
        e.stopPropagation();
        UI.keepControlbar();
        UI.activateControlbar();
    },

    toggleExpander(e) {
        if (this.classList.contains("noVNC_open")) {
            this.classList.remove("noVNC_open");
        } else {
            this.classList.add("noVNC_open");
        }
    },

    addClickHandle(domElementName, funcToCall) {
        /* Add click handler, will attach to parent if appropriate */
        var control = document.getElementById(domElementName);
        if (control.parentNode.classList.contains('noVNC_button_div')) {
            control.parentNode.addEventListener('click', funcToCall);
        } else {
            control.addEventListener('click', funcToCall);
        }
    },

    showControlInput(name) {
        var control = document.getElementById(name);
        /*var control_label = document.getElementById(name + '_label');
        if (control) {
            control.classList.remove("noVNC_hidden");
        }
        if (control_label) {
            control_label.classList.remove("noVNC_hidden");
        } */
        if (control.parentNode.classList.contains('noVNC_button_div')) {
            control.parentNode.classList.remove("noVNC_hidden")
        } else {
            control.classList.remove("noVNC_hidden")
        }
    },

    hideControlInput(name) {
        var control = document.getElementById(name);
        /*var control_label = document.getElementById(name + '_label');
        if (control) {
            control.classList.add("noVNC_hidden");
        }
        if (control_label) {
            control_label.classList.add("noVNC_hidden");
        }*/
        if (control.parentNode.classList.contains('noVNC_button_div')) {
            control.parentNode.classList.add("noVNC_hidden")
        } else {
            control.classList.add("noVNC_hidden")
        }
    },

/* ------^-------
 *    /VISUAL
 * ==============
 *    SETTINGS
 * ------v------*/

    // Initial page load read/initialization of settings
    initSetting(name, defVal) {
        // Check Query string followed by cookie
        let val = WebUtil.getConfigVar(name);
        if (val === null) {
            val = WebUtil.readSetting(name, defVal);
        }
        val = UI.sanitizeSetting(name, val);
        WebUtil.setSetting(name, val);
        UI.updateSetting(name);
        return val;
    },

    // Set the new value, update and disable form control setting
    forceSetting(name, val, disable=true) {
        val = UI.sanitizeSetting(name, val);
        WebUtil.setSetting(name, val);
        UI.updateSetting(name);
        if (disable) {
            UI.disableSetting(name);
        } else {
            UI.enableSetting(name);
        }
        UI.saveSetting(name);
    },

    // Update cookie and form control setting. If value is not set, then
    // updates from control to current cookie setting.
    updateSetting(name) {
        // Update the settings control
        let value = UI.getSetting(name);

        const ctrl = document.getElementById('noVNC_setting_' + name);
        if (!ctrl) return;

        if (ctrl.type === 'checkbox') {
            ctrl.checked = value;

        } else if (typeof ctrl.options !== 'undefined') {
            value = String(value);
            for (let i = 0; i < ctrl.options.length; i += 1) {
                if (ctrl.options[i].value === value) {
                    ctrl.selectedIndex = i;
                    break;
                }
            }
        } else {
            let value_label = document.getElementById('noVNC_setting_' + name + '_output');
            ctrl.value = value;
            if (value_label) {
                value_label.value = value;
            }
        }
    },

    // Ensure settings stay within supported bounds
    sanitizeSetting(name, value) {
        switch (name) {
            case 'framerate':
            case 'framerate_image_mode':
            case 'framerate_streaming_mode':
                return String(normalizeFrameRate(value, FPS.MIN));
            default:
                return value;
        }
    },

    // Save control setting to cookie
    saveSetting(name) {
        const ctrl = document.getElementById('noVNC_setting_' + name);
        if (!ctrl) return;
        let val;
        if (ctrl.type === 'checkbox') {
            val = ctrl.checked;
        } else if (typeof ctrl.options !== 'undefined') {
            val = ctrl.options[ctrl.selectedIndex].value;
        } else {
            val = ctrl.value;
        }
        const sanitized = UI.sanitizeSetting(name, val);
        if (sanitized !== val) {
            if (ctrl && typeof ctrl.value !== 'undefined') {
                ctrl.value = sanitized;
            }
            val = sanitized;
        }
        WebUtil.writeSetting(name, val);
        Log.Debug("Setting saved '" + name + "=" + val + "'");
        return val;
    },

    // Read form control compatible setting from cookie
    getSetting(name) {
        const ctrl = document.getElementById('noVNC_setting_' + name);
        let val = WebUtil.readSetting(name);

        if (val != null && ctrl?.type === 'checkbox') {
            const str = String(val).toLowerCase();
            const falseStrings = [ '0', 'no', 'false'];
            if (falseStrings.includes(str)) {
                val = false;
            } else {
                val = true;
            }
        }
        const sanitized = UI.sanitizeSetting(name, val);
        const currentStr = (val === null || typeof val === 'undefined') ? null : String(val);
        if (sanitized !== val && sanitized !== currentStr) {
            WebUtil.writeSetting(name, sanitized);
        }
        return sanitized;
    },

    getSettingElement(name) {
        return document.getElementById('noVNC_setting_' + name);
    },

    // These helpers compensate for the lack of parent-selectors and
    // previous-sibling-selectors in CSS which are needed when we want to
    // disable the labels that belong to disabled input elements.
    disableSetting(name) {
        const ctrl = document.getElementById('noVNC_setting_' + name);
        if (ctrl) {
            ctrl.disabled = true;
            if (ctrl.label) {
                ctrl.label.classList.add('noVNC_disabled');
            }
        }
    },

    enableSetting(name) {
        const ctrl = document.getElementById('noVNC_setting_' + name);
        if (ctrl) {
            ctrl.disabled = false;
            if (ctrl.label) {
                ctrl.label.classList.remove('noVNC_disabled');
            }
        }
    },

/* ------^-------
 *   /SETTINGS
 * ==============
 *    PANELS
 * ------v------*/

    closeAllPanels() {
        UI.closeSettingsPanel();
        UI.closePowerPanel();
        UI.closeClipboardPanel();
        UI.closeExtraKeys();
        UI.closeDisplays();
    },

/* ------^-------
 *   /PANELS
 * ==============
 * SETTINGS (panel)
 * ------v------*/

    openSettingsPanel() {
        UI.closeAllPanels();
        UI.openControlbar();

        // Refresh UI elements from saved cookies
        UI.updateSetting('encrypt');
        UI.updateSetting('view_clip');
        UI.updateSetting('resize');
        UI.updateSetting('quality');
        UI.updateSetting('dynamic_quality_min', 3);
        UI.updateSetting('dynamic_quality_max', 9);
        UI.updateSetting('treat_lossless', 7);
        UI.updateSetting('anti_aliasing', 0);
        UI.updateSetting('jpeg_video_quality', 5);
        UI.updateSetting('webp_video_quality', 5);
        UI.updateSetting('video_quality', 2);
        UI.updateSetting('video_area', 65);
        UI.updateSetting('video_time', 5);
        UI.updateSetting('video_out_time', 3);
        UI.updateSetting('video_scaling', 2);
        UI.updateSetting('max_video_resolution_x', 960);
        UI.updateSetting('max_video_resolution_y', 540);
        UI.updateSetting('framerate', FPS.MIN);
        UI.updateSetting('compression');
        UI.updateSetting('shared');
        UI.updateSetting('view_only');
        UI.updateSetting('path');
        UI.updateSetting('repeaterID');
        UI.updateSetting('logging');
        UI.updateSetting('reconnect');
        UI.updateSetting('reconnect_delay');
        UI.updateSetting('reconnect_retries');

        document.getElementById('noVNC_settings')
            .classList.add("noVNC_open");
        document.getElementById('noVNC_settings_button')
            .classList.add("noVNC_selected");
    },

    closeSettingsPanel() {
        document.getElementById('noVNC_settings')
            .classList.remove("noVNC_open");
        document.getElementById('noVNC_settings_button')
            .classList.remove("noVNC_selected");
    },

    toggleSettingsPanel(e) {
        if (!UI.isControlPanelItemClick(e)) {
            return false;
        }

        if (document.getElementById('noVNC_settings')
            .classList.contains("noVNC_open")) {
            UI.closeSettingsPanel();
        } else {
            UI.openSettingsPanel();
        }
    },

/* ------^-------
 *   /SETTINGS
 * ==============
 *     POWER
 * ------v------*/

    openPowerPanel() {
        UI.closeAllPanels();
        UI.openControlbar();

        document.getElementById('noVNC_power')
            .classList.add("noVNC_open");
        document.getElementById('noVNC_power_button')
            .classList.add("noVNC_selected");
    },

    closePowerPanel() {
        document.getElementById('noVNC_power')
            .classList.remove("noVNC_open");
        document.getElementById('noVNC_power_button')
            .classList.remove("noVNC_selected");
    },

    togglePowerPanel(e) {
        if (!UI.isControlPanelItemClick(e)) {
            return false;
        }

        if (document.getElementById('noVNC_power')
            .classList.contains("noVNC_open")) {
            UI.closePowerPanel();
        } else {
            UI.openPowerPanel();
        }
    },

    // Disable/enable power button
    updatePowerButton() {
        if (UI.connected &&
            UI.rfb.capabilities.power &&
            !UI.rfb.viewOnly) {
            UI.showControlInput('noVNC_power_button')
        } else {
            UI.hideControlInput('noVNC_power_button');
            // Close power panel if open
            UI.closePowerPanel();
        }
    },

/* ------^-------
 *    /POWER
 * ==============
 *   CLIPBOARD
 * ------v------*/

    openClipboardPanel() {
        UI.closeAllPanels();
        UI.openControlbar();

        document.getElementById('noVNC_clipboard')
            .classList.add("noVNC_open");
        document.getElementById('noVNC_clipboard_button')
            .classList.add("noVNC_selected");
    },

    closeClipboardPanel() {
        document.getElementById('noVNC_clipboard')
            .classList.remove("noVNC_open");
        document.getElementById('noVNC_clipboard_button')
            .classList.remove("noVNC_selected");
    },

    toggleClipboardPanel(e) {
        if (!UI.isControlPanelItemClick(e)) {
            return false;
        }

        if (document.getElementById('noVNC_clipboard')
            .classList.contains("noVNC_open")) {
            UI.closeClipboardPanel();
        } else {
            UI.openClipboardPanel();
        }
    },

    clipboardReceive(e) {
        if (UI.rfb.clipboardDown) {
           var curvalue = document.getElementById('noVNC_clipboard_text').value;
           if (curvalue !== e.detail.text) {
               Log.Debug(">> UI.clipboardReceive: " + e.detail.text.substr(0, 40) + "...");
               document.getElementById('noVNC_clipboard_text').value = e.detail.text;
               Log.Debug("<< UI.clipboardReceive");
           }
       }
    },

    //received bottleneck stats
    bottleneckStatsReceive(e) {
        if (!UI.rfb)
            return;

        try {
            Log.Debug(e.detail.text);
            let obj = JSON.parse(e.detail.text);
            let fps = UI.rfb.statsFps;
            const bottleneckStats = UI.getSetting('enable_perf_stats');
            if (bottleneckStats) {
                document.getElementById("noVNC_connection_stats").textContent = "CPU: " + obj[0] + "/" + obj[1] + " | Network: " + obj[2] + "/" + obj[3] + " | FPS: " + UI.rfb.statsFps + " Dropped FPS: " + UI.rfb.statsDroppedFps;
                if (UI.fpsChart) {
                    UI.fpsChart.update(Number(fps));
                }
            }

            if (bottleneckStats || UI.enhancedMetrics)
                UI.sendMessage("bottleneck_stats", {stats: obj, fps: fps, droppedFps: UI.rfb.statsDroppedFps});

        } catch (err) {
            console.log('Invalid bottleneck stats received from server.')
        }
    },

    inputLatencyReceive(e) {
        const d = e.detail;

        if (UI.enhancedMetrics) {
            UI.sendMessage('input_latency', {
                latest: d.latest,
                average: d.average,
                min: d.min,
                max: d.max,
                p50: d.p50,
                p95: d.p95,
                p99: d.p99,
                networkAvg: d.networkAvg,
                networkP95: d.networkP95,
                renderAvg: d.renderAvg,
                renderP95: d.renderP95
            });
        }

        if (UI.getSetting('enable_latency_stats')) {
            const stats = document.getElementById("noVNC_connection_stats");
            if (stats) {
                const tag = " | Latency: " + d.latest.toFixed(1) + "ms (min " + d.min.toFixed(1) + "ms, p95 " + d.p95.toFixed(1) + "ms)";
                if (stats.style.visibility === "visible") {
                    stats.innerHTML = stats.innerHTML.replace(/ \| Latency:.*$/, '') + tag;
                }
            }
        }
    },

    networkStatsReceive(e) {
        if (!UI.rfb)
            return;

        try {
            const [jitter, rtt, bandwidth] = JSON.parse(e.detail.text);

            if (UI.getSetting('enable_perf_stats')) {

                const updateChart = (chart, value) => {
                    if (chart && value !== undefined) {
                        chart.update(Number(value));
                    }
                };

                updateChart(UI.jitterChart, jitter);
                updateChart(UI.rttChart, rtt);

                const now = performance.now();
                const rxBytes = UI.rfb.statsRxBytes;
                const tcpRxBytes = UI.rfb.statsTcpRxBytes;
                if (UI.bandwidthChart && UI.capacityChart && UI.lastRxSample) {
                    const elapsed = (now - UI.lastRxSample.time) / 1000;
                    const capacity = Number(bandwidth);
                    const measured = (rxBytes - UI.lastRxSample.bytes) / elapsed;
                    const measuredTcp = (tcpRxBytes - UI.lastRxSample.tcpBytes) / elapsed;
                    const valid = (v) => Number.isFinite(v) && v >= 0;
                    if (elapsed > 0 && valid(measured)) {
                        const headroom = UI.rfb.statsTcpTransit && bandwidth != null && valid(capacity) && capacity > 0 && valid(measuredTcp)
                            ? Math.max(0, Math.min(100, 100 * (1 - measuredTcp / capacity)))
                            : null;
                        UI.capacityChart.update(headroom);
                        UI.bandwidthChart.labelSuffix = ` | Estimated Headroom: ${headroom === null ? 'N/A' : `${Number(headroom.toFixed(2))}%`}`;
                        UI.bandwidthChart.update(measured);
                    }
                }
                UI.lastRxSample = {time: now, bytes: rxBytes, tcpBytes: tcpRxBytes};
            }

            if (UI.enhancedMetrics)
                UI.sendMessage('network_stats', {jitter, rtt, bandwidth});

            Log.Debug(e.detail.text);
        } catch (err) {
            console.log('Invalid network stats received from server.')
        }
    },

    systemStatsReceive(e) {
        if (!UI.rfb)
            return;

        try {
            if (UI.enhancedMetrics) {
                const systemStats = JSON.parse(e.detail.text);
                UI.sendMessage('system_stats', systemStats);
            }
        } catch (err) {
            console.log('Invalid system stats received from server.')
        }
    },

    popupMessage: function (msg, secs) {
        if (!secs) {
            secs = 500;
        }
        // Quick popup to give feedback that selection was copied
        setTimeout(UI.showOverlay.bind(this, msg, secs), 200);
    },

    clipboardClear() {
        document.getElementById('noVNC_clipboard_text').value = "";
        UI.rfb.clipboardPasteFrom("");
    },

    clipboardSend() {
        const text = document.getElementById('noVNC_clipboard_text').value;
        Log.Debug(">> UI.clipboardSend: " + text.substr(0, 40) + "...");
        UI.rfb.clipboardPasteFrom(text);
        Log.Debug("<< UI.clipboardSend");
    },

    setConnectionQualityValues() {
        UI.rfb.qualityLevel = parseInt(UI.getSetting('quality'));
        UI.rfb.antiAliasing = normalizeAntiAliasing(UI.getSetting('anti_aliasing'), 0);
        UI.rfb.dynamicQualityMin = parseInt(UI.getSetting('dynamic_quality_min'));
        UI.rfb.dynamicQualityMax = parseInt(UI.getSetting('dynamic_quality_max'));
        UI.rfb.jpegVideoQuality = parseInt(UI.getSetting('jpeg_video_quality'));
        UI.rfb.webpVideoQuality = parseInt(UI.getSetting('webp_video_quality'));
        UI.rfb.videoArea = parseInt(UI.getSetting('video_area'));
        UI.rfb.videoTime = parseInt(UI.getSetting('video_time'));
        UI.rfb.videoOutTime = parseInt(UI.getSetting('video_out_time'));
        UI.rfb.videoScaling = parseInt(UI.getSetting('video_scaling'));
        UI.rfb.treatLossless = parseInt(UI.getSetting('treat_lossless'));
        UI.rfb.maxVideoResolutionX = parseInt(UI.getSetting('max_video_resolution_x'));
        UI.rfb.maxVideoResolutionY = parseInt(UI.getSetting('max_video_resolution_y'));

        // Read streamMode first so we can use it to determine which framerate setting to read
        UI.rfb.streamMode = parseInt(UI.getSetting(UI_SETTINGS.STREAM_MODE));
        const isImageMode = UI.rfb.streamMode === encodings.pseudoEncodingStreamingModeJpegWebp;
        const framerateSettingName = isImageMode ? 'framerate_image_mode' : 'framerate_streaming_mode';
        UI.rfb.frameRate = parseInt(UI.getSetting(framerateSettingName));
        Log.Info(`setConnectionQualityValues: streamMode=${UI.rfb.streamMode}, isImageMode=${isImageMode}, reading from '${framerateSettingName}', frameRate=${UI.rfb.frameRate}`);

        UI.rfb.enableWebP = normalizeBooleanSetting(UI.getSetting('enable_webp'), true);
        UI.rfb.videoQuality = normalizeIntSetting(UI.getSetting('video_quality'), 2, 0, 5);
        UI.rfb.enableHiDpi = normalizeBooleanSetting(UI.getSetting('enable_hidpi'), false);
        UI.rfb.threading = UI.getSetting('enable_threading');
        if (UI.getSetting('enable_latency_stats') || UI.enhancedMetrics) {
            UI.rfb.enableInputLatencyMeasurement(true);
        }

        if (UI.enhancedMetrics)
            UI.updateStatsPolling();
        // UI.rfb.hwEncoderProfile = parseInt(UI.getSetting(UI_SETTINGS.HW_PROFILE));
        UI.rfb.gop = parseInt(UI.getSetting(UI_SETTINGS.GOP));
        UI.rfb.videoStreamQuality = parseInt(UI.getSetting(UI_SETTINGS.VIDEO_STREAM_QUALITY));
        Log.Info('Loaded from localStorage - Quality: ', UI.rfb.videoStreamQuality, ' Stream mode: ', UI.rfb.streamMode, ' GOP:', UI.rfb.gop);
    },

/* ------^-------
 *  /CLIPBOARD
 * ==============
 *  CONNECTION
 * ------v------*/

    connect(event, password) {
        Log.Debug("UI.connect");

        // Ignore when rfb already exists
        if (typeof UI.rfb !== 'undefined') {
            return;
        }

        const host = UI.getSetting('host');
        const port = UI.getSetting('port');
        const path = UI.getSetting('path');

        if (typeof password === 'undefined') {
            password = WebUtil.getConfigVar('password');
            UI.reconnectPassword = password;
        }

        if (password === null) {
            password = undefined;
        }

        UI.hideStatus();

        window.name = 'primaryDisplay'

        if (!host) {
            Log.Error("Can't connect when host is: " + host);
            UI.showStatus(_("Must set host"), 'error');
            return;
        }

        UI.updateVisualState('connecting');

        let url;

        url = UI.getSetting('encrypt') ? 'wss' : 'ws';

        url += '://' + host;
        if (port) {
            url += ':' + port;
        }
        url += '/' + path;

        clearTimeout(UI._pendingAutoconnectTimer);
        UI._pendingAutoconnectTimer = null;
        UI._autoconnectGeneration++;
        UI._presence.unloading = false;
        UI._pendingManualRestoreHint = false;
        UI._presence.clearReloadTimers();
        UI._disarmFirstGestureSecondaryRestore();
        UI._loadSavedMonitorLayout();
        UI._loadSavedServerScreens();
        UI._blockedDesiredSecondaries = UI._loadBlockedDesiredSecondaries();
        UI.monitors = [];
        UI.sortedMonitors = [];
        UI.registeredWindows = new Map([['primary', 'primary']]);
        let prunedClosedWindow = false;
        for (const [windowId, win] of Array.from(UI.displayWindows.entries())) {
            if (windowId !== 'primary' && (!win || win.closed)) {
                UI._presence.markRegistered(windowId);
                UI.displayWindows.delete(windowId);
                UI.windowTargetBounds.delete(windowId);
                UI.savedMonitorDimensions.delete(windowId);
                UI._presence.deleteProbed(windowId);
                if (UI.savedMonitorLayout.delete(windowId)) {
                    prunedClosedWindow = true;
                }
                UI._removeWindowFromDesiredSecondaries(windowId);
            }
        }
        if (prunedClosedWindow) {
            if (UI.savedMonitorLayout.size <= 1) {
                UI.savedMonitorLayout.clear();
                UI.savedMonitorDimensions.clear();
            }
            UI._persistSavedMonitorLayout();
        }
        UI._presence.probe(false);

        const isExtended = (typeof window !== 'undefined' && window.screen) ? window.screen.isExtended : undefined;
        UI._restorePrimaryWindowState(isExtended);

        const openSecondaryIds = new Set(
            Array.from(UI.displayWindows.keys()).filter(id => id !== 'primary')
        );
        for (const probedId of UI._presence.getActiveProbedIds()) {
            openSecondaryIds.add(probedId);
        }
        let openSecondaryCount = openSecondaryIds.size;

        const desired = UI._loadDesiredSecondaries();
        if (desired.count === 0 && UI._blockedDesiredSecondaries) {
            UI._saveBlockedDesiredSecondaries(null);
        }
        if (openSecondaryCount > 0 && UI.savedMonitorLayout.size <= 1 && desired.layout && desired.layout.primary &&
            Number.isFinite(desired.layout.primary.x) && Number.isFinite(desired.layout.primary.y)) {
            const seeded = new Map([['primary', { x: desired.layout.primary.x, y: desired.layout.primary.y }]]);
            const seededDims = new Map();
            if (Number.isFinite(desired.layout.primary.serverWidth) && desired.layout.primary.serverWidth > 0 &&
                Number.isFinite(desired.layout.primary.serverHeight) && desired.layout.primary.serverHeight > 0) {
                seededDims.set('primary', {
                    serverWidth: Math.round(desired.layout.primary.serverWidth),
                    serverHeight: Math.round(desired.layout.primary.serverHeight),
                });
            }
            for (const openId of openSecondaryIds) {
                const entry = Object.prototype.hasOwnProperty.call(desired.layout, openId) ? desired.layout[openId] : null;
                if (entry && Number.isFinite(entry.x) && Number.isFinite(entry.y)) {
                    seeded.set(openId, { x: entry.x, y: entry.y });
                    if (Number.isFinite(entry.serverWidth) && entry.serverWidth > 0 &&
                        Number.isFinite(entry.serverHeight) && entry.serverHeight > 0) {
                        seededDims.set(openId, {
                            serverWidth: Math.round(entry.serverWidth),
                            serverHeight: Math.round(entry.serverHeight),
                        });
                    }
                }
            }
            if (seeded.size > 1) {
                UI.savedMonitorLayout = seeded;
                UI.savedMonitorDimensions = seededDims;
                UI._persistSavedMonitorLayout();
            }
        }

        const isUserConnect = Boolean(event && typeof event === 'object' && 'type' in event);
        if (desired.count > 0 && isExtended === true && UI.supportsMultiMonitor) {
            if (openSecondaryCount === 0) {
                const opened = UI._restoreDesiredSecondaryMonitors(desired);
                if (opened < desired.count && !isUserConnect) {
                    UI._pendingManualRestoreHint = true;
                }
            } else if (openSecondaryCount > 0 &&
                UI._blockedDesiredSecondaries && UI._blockedDesiredSecondaries.count > 0) {
                if (isUserConnect) {
                    UI._restoreDesiredSecondaryMonitors(UI._blockedDesiredSecondaries, true);
                } else {
                    UI._armFirstGestureSecondaryRestore();
                }
            }
            for (const id of UI.displayWindows.keys()) {
                if (id !== 'primary') {
                    openSecondaryIds.add(id);
                }
            }
            openSecondaryCount = openSecondaryIds.size;
        }

        let savedSecondaryCount = Math.max(0, UI.savedMonitorLayout.size - 1);
        if (openSecondaryCount === 0 && isExtended === false) {
            savedSecondaryCount = 0;
            if (UI.savedMonitorLayout.size > 0) {
                UI.savedMonitorLayout.clear();
                UI.savedMonitorDimensions.clear();
                UI._persistSavedMonitorLayout();
            }
        }
        const expectedSecondaryScreens = Math.max(openSecondaryCount, savedSecondaryCount);
        UI.showControlInput('noVNC_displays_button')
        UI.rfb = new RFB(document.getElementById('noVNC_container'),
                         document.getElementById('noVNC_keyboardinput'),
                         url,
                         {
                             shared: UI.getSetting('shared'),
                             repeaterID: UI.getSetting('repeaterID'),
                             credentials: { password: password },
                             videoRenderingMode: UI.getSetting('video_rendering_mode'),
                             lastActiveAt: UI.kasmSessionLastActiveAt,
                             preserveLastActiveAtOnConnect: UI.kasmSessionLastActiveAt !== null,
                             expectedSecondaryScreens,
                             primaryServerScreenId: UI.savedServerScreens.primaryServerScreenId,
                             knownServerScreenIds: UI.savedServerScreens.knownServerScreenIds,
                             sessionScope: UI._getSessionScope(),
                         },
                         UI.codecDetector?.getSupportedCodecIds(),
                         true );
        UI.rfb.addEventListener("connect", UI.connectFinished);
        UI.rfb.addEventListener("badencoding", (e) => {
            Log.Warn("Reconnecting due to encoding error or corrupted frame...");

            // Switch to image mode and mark that we had a bad encoding event
            UI.forceSetting('fallback_image_mode', true, false);
            UI.forceReconnect = true;
            UI.disconnect();
        });
        UI.rfb.addEventListener("disconnect", UI.disconnectFinished);
        UI.rfb.addEventListener("credentialsrequired", UI.credentials);
        UI.rfb.addEventListener("securityfailure", UI.securityFailed);
        UI.rfb.addEventListener("capabilities", UI.updatePowerButton);
        UI.rfb.addEventListener("clipboard", UI.clipboardReceive);
        UI.rfb.addEventListener("bottleneck_stats", UI.bottleneckStatsReceive);
        UI.rfb.addEventListener("network_stats", UI.networkStatsReceive);
        UI.rfb.addEventListener("system_stats", UI.systemStatsReceive);
        UI.rfb.addEventListener("inputlatency", UI.inputLatencyReceive);
        UI.rfb.addEventListener("bell", UI.bell);
        UI.rfb.addEventListener("desktopname", UI.updateDesktopName);
        UI.rfb.addEventListener("inputlock", UI.inputLockChanged);
        UI.rfb.addEventListener("inputlockerror", UI.inputLockError);
        UI.rfb.addEventListener("gamemodeforced", UI.onGameModeForced);
        UI.rfb.addEventListener("screenregistered", UI.screenRegistered);
        UI.rfb.addEventListener("reattachwindowcomplete", UI._pruneSavedMonitorLayout);
        UI.rfb.addEventListener("serverscreenschanged", UI._onServerScreensChanged);
        UI.rfb.addEventListener("sharedSessionUserJoin", UI.sharedSessionUserJoin);
        UI.rfb.addEventListener("sharedSessionUserLeft", UI.sharedSessionUserLeft);
        UI.rfb.addEventListener("imagemode", UI.switchToImageMode);
        UI.rfb.addEventListener("textinputfocus", UI.onTextInputFocus);
        UI.rfb.addEventListener("videocodecschange", (e) => {
            Log.Info('Codec configurations received:', e.detail?.configurations);
            UI.initStreamModeSetting(e.detail?.codecs, e.detail?.configurations);
        });

        UI.rfb.translateShortcuts = UI.getSetting('translate_shortcuts');
        UI.rfb.clipViewport = UI.getSetting('view_clip');
        UI.rfb.scaleViewport = UI.getSetting('resize') === 'scale';
        UI.rfb.resizeSession = UI.getSetting('resize') === 'remote';

        UI.setConnectionQualityValues();

        UI.rfb.compressionLevel = parseInt(UI.getSetting('compression'));
        UI.rfb.showDotCursor = UI.getSetting('show_dot');
        UI.rfb.idleDisconnect = UI.getSetting('idle_disconnect');
        UI.rfb.pointerRelative = UI.getSetting('pointer_relative');
        UI.rfb.clipboardUp = UI.getSetting('clipboard_up');
        UI.rfb.clipboardDown = UI.getSetting('clipboard_down');
        UI.rfb.clipboardSeamless = UI.getSetting('clipboard_seamless');
        UI.rfb.keyboard.enableIME = UI.getSetting('enable_ime');
        UI.rfb.touchMode = UI.getSetting('touch_mode');
        UI.rfb.autoKeyboard = UI.getSetting('auto_keyboard');
        UI.rfb.clipboardBinary = supportsBinaryClipboard() && UI.rfb.clipboardSeamless;
        UI.rfb.enableWebRTC = UI.getSetting('enable_webrtc');
        UI.rfb.mouseButtonMapper = UI.initMouseButtonMapper();
        // UI.rfb.qualityPreset = UI.getSetting(UI_SETTINGS.PRESET);
        if (UI.rfb.videoQuality === 5) {
            UI.rfb.enableQOI = true;
        }

        //Only explicitly request permission to clipboard on browsers that support binary clipboard access
        if (supportsBinaryClipboard()) {
            // explicitly request permission to the clipboard
            navigator.permissions.query({ name: "clipboard-read" })
                .then((result) => { Log.Debug('binary clipboard enabled') })
                .catch(() => {});
        }
        // KASM-960 workaround, disable seamless on Safari
        if (/^((?!chrome|android).)*safari/i.test(navigator.userAgent))
        {
            UI.rfb.clipboardSeamless = false;
        }
        UI.rfb.preferLocalCursor = UI.getSetting('prefer_local_cursor');
        UI.updateViewOnly(); // requires UI.rfb

        /****
        *    Kasm VDI specific
        *****/
        if (WebUtil.isInsideKasmVDI()) {
            if (window.addEventListener) { // Mozilla, Netscape, Firefox
                //window.addEventListener('load', WindowLoad, false);
                window.addEventListener('message', UI.receiveMessage, false);
            } else if (window.attachEvent) { //IE
                window.attachEvent('onload', WindowLoad);
                window.attachEvent('message', UI.receiveMessage);
            }
            if (UI.rfb.clipboardDown){
                UI.rfb.addEventListener("clipboard", UI.clipboardRx);
            }
            UI.rfb.addEventListener("activity", UI.kasmActivity);
            UI.rfb.addEventListener("disconnect", UI.disconnectedRx);
            if (! WebUtil.getConfigVar('show_control_bar')) {
                document.getElementById('noVNC_control_bar_anchor').setAttribute('style', 'display: none');
            }

            //keep alive for websocket connection to stay open, since we may not control reverse proxies
            //send a keep alive within a window that we control
            UI.startKasmSessionTimeoutInterval();
        } else {
            document.getElementById('noVNC_status').style.visibility = "visible";
        }

        const chartOptions = { sampleSeconds: UI.STATS_INTERVAL_MS / 1000, gridSeconds: 60 };
        UI.fpsChart = new BasicChart('noVNC_fps_chart_path', 'FPS', 60, 120, '', chartOptions);
        UI.bandwidthChart = new BasicChart('noVNC_bandwidth_path', 'Bandwidth', 60, 0, 'bytes/s', chartOptions);
        UI.capacityChart = new BasicChart('noVNC_bandwidth_capacity_path', '', 60, 100, '%', { ...chartOptions, style: BasicChart.Style.LINE, grid: false });
        UI.bandwidthChart.labelSuffix = ' | Estimated Headroom: N/A';
        UI.bandwidthChart.updateLabel();
        UI.rttChart = new BasicChart('noVNC_rtt_path', 'RTT', 60, 0, 'ms', chartOptions);
        UI.jitterChart = new BasicChart('noVNC_jitter_path', 'Jitter', 60, 0, 'ms', chartOptions);

        // The same function each time, so connecting again does not add a second listener.
        document.addEventListener('keyup', UI.onShortcutKeyup, true);
        UI._startPrimaryWindowTracking();
    },

    //key events for KasmVNC control
    onShortcutKeyup(event) {
        if (event.ctrlKey && event.shiftKey) {
            switch (event.keyCode) {
                case 49:
                    UI.toggleNav();
                    break;
                case 50:
                    UI.toggleRelativePointer();
                    break;
                case 51:
                    UI.togglePointerLock();
                    break;
            }
        }
    },

    disconnect() {
        const activePrimaryId = (UI.rfb && UI.rfb._display) ? UI.rfb._display.screenID : null;
        if (UI.connected && UI.rfb && !UI._restoringMonitorLayout &&
            !UI._presence.hasPendingTransitions()) {
            const plan = UI.rfb.getScreenPlan();
            if (!UI._isAwaitingSecondaryScreens(plan)) {
                UI._saveDisplayProfileFromPlan(plan, UI.savedMonitorLayout);
            }
        }
        UI._stopPrimaryWindowTracking();
        UI._disarmFirstGestureSecondaryRestore();
        UI.rfb.disconnect();
        UI._presence.announcePrimaryInactive(activePrimaryId);

        UI.fpsChart = null;
        UI.bandwidthChart = null;
        UI.capacityChart = null;
        UI.lastRxSample = null;
        UI.rttChart = null;
        UI.jitterChart = null;

        UI.connected = false;

        // Disable automatic reconnecting
        UI.inhibitReconnect = true;
        UI.reconnectAttempts = 0;
        UI.suppressDisconnectRx = false;

        UI.updateVisualState('disconnecting');

        UI.stopKasmSessionTimeoutInterval(true);
        UI.closeDisplays();
        UI.hideControlInput('noVNC_displays_button');
    },

    reconnect() {
        UI.reconnectCallback = null;

        // if reconnect has been disabled in the meantime, do nothing.
        if (UI.inhibitReconnect) {
            return;
        }


        UI.connect(null, UI.reconnectPassword);
    },

    cancelReconnect() {
        if (UI.reconnectCallback !== null) {
            clearTimeout(UI.reconnectCallback);
            UI.reconnectCallback = null;
        }

        UI.updateVisualState('disconnected');

        UI.openControlbar();
    },

    connectFinished(e) {
        UI.connected = true;
        UI.inhibitReconnect = false;
        UI.reconnectAttempts = 0;
        UI.suppressDisconnectRx = false;

        let msg;
        if (UI.getSetting('encrypt')) {
            msg = _("Connected (encrypted) to ") + UI.desktopName;
        } else {
            msg = _("Connected (unencrypted) to ") + UI.desktopName;
        }
        UI.showStatus(msg);
        if (UI._pendingManualRestoreHint && UI.rfb && UI.rfb._display && UI.rfb._display.screens.length <= 1) {
            UI._pendingManualRestoreHint = false;
            UI.showStatus('Saved multi-monitor layout ready — click anywhere or use Displays -> Add Monitor to restore secondary displays.', 'info', 5000);
        }
        if (UI.rfb && !UI._restoringMonitorLayout && !UI._presence.hasPendingTransitions()) {
            const plan = UI.rfb.getScreenPlan();
            if (plan && Array.isArray(plan.screens) && plan.screens.length === 1 && !UI._isAwaitingSecondaryScreens(plan)) {
                UI._saveDisplayProfileFromPlan(plan, UI.savedMonitorLayout);
            }
        }
        UI.showStats();
        UI.updateVisualState('connected');

        // Do this last because it can only be used on rendered elements
        UI.rfb.focus();
    },

    kasmActivity(event) {
        UI.kasmSessionLastActiveAt = event.detail.lastActiveAt;
        UI.kasmIdleTimeoutSent = false;
    },

    notifyKasmSessionTimeout() {
        if (UI.kasmIdleTimeoutSent) {
            return;
        }

        UI.kasmIdleTimeoutSent = true;
        UI.sendMessage('idle_session_timeout', 'Idle session timeout exceeded');

        // in some cases the intra-frame message could be blocked, fall back to navigating to a disconnect page.
        setTimeout(function() {
            window.location.replace('disconnected.html');
        }, 10000);
    },

    startKasmSessionTimeoutInterval() {
        if (UI.kasmSessionLastActiveAt === null && UI.rfb) {
            UI.kasmSessionLastActiveAt = UI.rfb.lastActiveAt;
        }

        if (UI.kasmIdleDisconnectInS === null && UI.rfb && Number.isFinite(parseFloat(UI.rfb.idleDisconnect))) {
            UI.kasmIdleDisconnectInS = parseFloat(UI.rfb.idleDisconnect) * 60;
        }

        if (UI._sessionTimeoutInterval !== null) {
            return;
        }

        UI._sessionTimeoutInterval = setInterval(function() {
            if (UI.kasmSessionLastActiveAt === null) {
                return;
            }

            const timeSinceLastActivityInS = (Date.now() - UI.kasmSessionLastActiveAt) / 1000;
            const idleDisconnectInS = UI.kasmIdleDisconnectInS || 1200; //20 minute default

            if (timeSinceLastActivityInS > idleDisconnectInS) {
                if (!UI.kasmIdleTimeoutSent) {
                    Log.Warn("Idle Disconnect reached, disconnecting rfb session...");
                    UI.notifyKasmSessionTimeout();
                }
            } else if (UI.rfb) {
                //send keep-alive
                UI.rfb.sendKeepAlive();
            }
        }, 5000);
    },

    stopKasmSessionTimeoutInterval(resetLastActiveAt=false) {
        if (UI._sessionTimeoutInterval !== null) {
            clearInterval(UI._sessionTimeoutInterval);
            UI._sessionTimeoutInterval = null;
        }

        if (resetLastActiveAt) {
            UI.kasmSessionLastActiveAt = null;
            UI.kasmIdleDisconnectInS = null;
            UI.kasmIdleTimeoutSent = false;
        }
    },

    shouldAutoReconnectDisconnect(e) {
        const detail = e.detail || {};
        return UI.getSetting('reconnect', false) === true &&
               !UI.inhibitReconnect &&
               !detail.serverNotice?.graceful;
    },

    getReconnectRetries() {
        const reconnectRetries = parseInt(UI.getSetting('reconnect_retries'), 10);
        if (!Number.isFinite(reconnectRetries) || reconnectRetries < 0) {
            return 5;
        }

        return reconnectRetries;
    },

    hasReconnectRetriesRemaining() {
        const reconnectRetries = UI.getReconnectRetries();
        return reconnectRetries === 0 || UI.reconnectAttempts < reconnectRetries;
    },

    reconnectRetriesExceeded() {
        UI.inhibitReconnect = true;
        UI.reconnectCallback = null;
        UI.updateVisualState('disconnected');
        UI.stopKasmSessionTimeoutInterval(true);

        if (WebUtil.isInsideKasmVDI()) {
            Log.Warn("Reconnect retries exhausted, notifying parent session timed out.");
            UI.notifyKasmSessionTimeout();
        } else {
            Log.Warn("Reconnect retries exhausted, automatic reconnect stopped.");
            UI.openControlbar();
        }
    },

    disconnectFinished(e) {
        const wasConnected = UI.connected;
        const activePrimaryId = (UI.rfb && UI.rfb._display) ? UI.rfb._display.screenID : null;

        // This variable is ideally set when disconnection starts, but
        // when the disconnection isn't clean or if it is initiated by
        // the server, we need to do it here as well since
        // UI.disconnect() won't be used in those cases.
        UI.connected = false;
        UI._stopPrimaryWindowTracking();
        if (!UI._blockedDesiredSecondaries || UI._blockedDesiredSecondaries.count <= 0) {
            UI._disarmFirstGestureSecondaryRestore();
        }

        UI.rfb = undefined;
        UI.monitors = [];
        UI.sortedMonitors = [];
        UI._pendingManualRestoreHint = false;
        UI._presence.announcePrimaryInactive(activePrimaryId);
        UI._presence.clearReloadTimers();
        UI.closeDisplays();
        UI.hideControlInput('noVNC_displays_button');

        if (UI.shouldAutoReconnectDisconnect(e)) {
            UI.suppressDisconnectRx = true;

            if (!UI.hasReconnectRetriesRemaining()) {
                UI.reconnectRetriesExceeded();
                return;
            }

            UI.reconnectAttempts++;
            UI.updateVisualState('reconnecting');

            const delay = parseInt(UI.getSetting('reconnect_delay'));
            UI.reconnectCallback = setTimeout(UI.reconnect, delay);
            return;
        } else if (!e.detail.clean) {
            UI.updateVisualState('disconnected');
            if (wasConnected) {
                UI.showStatus(_("Something went wrong, connection is closed"),
                              'error');
            } else {
                UI.showStatus(_("Failed to connect to server"), 'error');
            }
        } else {
            UI.updateVisualState('disconnected');
            UI.showStatus(_("Disconnected"), 'normal');
        }

        UI.stopKasmSessionTimeoutInterval(true);
        document.title = PAGE_TITLE;

        UI.openControlbar();

        if (UI.forceReconnect) {
            UI.forceReconnect = false;
            UI.connect(null, UI.reconnectPassword);
        }
    },

    securityFailed(e) {
        let msg = "";
        // On security failures we might get a string with a reason
        // directly from the server. Note that we can't control if
        // this string is translated or not.
        if ('reason' in e.detail) {
            msg = _("New connection has been rejected with reason: ") +
                e.detail.reason;
        } else {
            msg = _("New connection has been rejected");
        }
        UI.showStatus(msg, 'error');
    },

    switchToImageMode(e) {
        Log.Warn('Switching to image mode due to decoder error or incompatibility');

        const streamModeElem = UI.getSettingElement(UI_SETTINGS.STREAM_MODE);
        const mode = encodings.pseudoEncodingStreamingModeJpegWebp;
        streamModeElem.value = mode;
        UI.forceSetting(UI_SETTINGS.STREAM_MODE, mode, false);
        UI.applyStreamMode(mode);

        const availableModes = [...streamModeElem.options].map(option => ({
            id: Number(option.value),
            label: option.text
        }));

        UI.sendMessage("update_codecs", {current: mode, codecs: availableModes});
    },

    //send message to parent window
    sendMessage(name, value) {
        if (WebUtil.isInsideKasmVDI()) {
            parent.postMessage({ action: name, value: value }, '*' );
        }
    },

    //receive message from parent window
    receiveMessage(event) {
        if (event.source !== window.parent) {
            return;
        }

        if (event.data && event.data.action) {
            Log.Debug("Received message from parent window: " + event.data.action);
            switch (event.data.action) {
                case 'clipboardsnd':
                    if (UI.rfb && UI.rfb.clipboardUp) {
                        UI.rfb.clipboardPasteFrom(event.data.value);
                    }
                    break;
                case 'setvideoquality':
                    let value;

                    if (event.data.qualityLevel !== undefined) {
                        value = parseInt(event.data.qualityLevel);
                    } else if (event.data.value !== undefined) {
                        value = parseInt(event.data.value);
                    } else {
                        Log.Error("Invalid message received from parent window: " + event.data.action);
                        break;
                    }

                    const streamMode = parseInt(UI.getSetting(UI_SETTINGS.STREAM_MODE));
                    const isJpegWebp = streamMode === encodings.pseudoEncodingStreamingModeJpegWebp;
                    const settingKey = isJpegWebp ? 'video_quality' : UI_SETTINGS.VIDEO_STREAM_QUALITY;
                    const presets = UI.rfb?.videoCodecConfigurations?.[streamMode]?.presets;
                    const settingValue = isJpegWebp ? value : presets?.[value];

                    if (settingValue !== undefined) {
                        UI.forceSetting(settingKey, settingValue, false);
                    }

                    if (event.data.frameRate !== undefined) {
                        //apply preset mode values, but don't apply to connection
                        // apply quality preset quality level and override some settings (fps)
                        WebUtil.writeSetting('framerate', event.data.frameRate);
                        UI.updateQuality(event.data.frameRate);
                    } else {
                        UI.updateQuality();
                    }
                    break;
                case 'enable_game_mode':
                    if (UI.rfb && !UI.rfb.pointerRelative) {
                        UI.toggleRelativePointer();
                    }
                    break;
                case 'disable_game_mode':
                    if (UI.rfb && UI.rfb.pointerRelative) {
                        UI.toggleRelativePointer();
                    }
                    break;
                case 'enable_pointer_lock':
                    if (UI.rfb && !UI.rfb.pointerLock) {
                        UI.togglePointerLock();
                    }
                    break;
                case 'disable_pointer_lock':
                    if (UI.rfb && UI.rfb.pointerLock) {
                        UI.togglePointerLock();
                    }
                    break;
                case 'show_keyboard_controls':
                    if (!UI.getSetting('virtual_keyboard_visible')) {
                        UI.forceSetting('virtual_keyboard_visible', true, false);
                        UI.showKeyboardControls();
                    }
                    break;
                case 'hide_keyboard_controls':
                    if (UI.getSetting('virtual_keyboard_visible')) {
                        UI.forceSetting('virtual_keyboard_visible', true, false);
                        UI.hideKeyboardControls();
                    }
                    break;
                case 'enable_auto_keyboard':
                    UI.forceSetting('auto_keyboard', true, false);
                    UI.updateAutoKeyboard();

                    break;
                case 'disable_auto_keyboard':
                    UI.forceSetting('auto_keyboard', false, false);
                    UI.updateAutoKeyboard();

                    if (UI.textInputCaret) {
                        UI.clearTextInputPan();
                        UI.hideVirtualKeyboard();
                    }
                    break;
                case 'enable_ime_mode':
                    UI.forceSetting('enable_ime', true, false);
                    UI.toggleIMEMode();
                    break;
                case 'disable_ime_mode':
                    UI.forceSetting('enable_ime', false, false);
                    UI.toggleIMEMode();
                    break;
                case 'open_displays_mode':
                    if (UI.rfb) {
                        UI.openDisplays()
                    }
                    break;
                case 'close_displays_mode':
                    UI.closeDisplays()
                    break;
                case 'enable_webrtc':
                    if (!UI.getSetting('enable_webrtc')) {
                        UI.forceSetting('enable_webrtc', true, false);
                        UI.toggleWebRTC();
                    }
                    break;
                case 'disable_webrtc':
                    if (UI.getSetting('enable_webrtc')) {
                        UI.forceSetting('enable_webrtc', false, false);
                        UI.toggleWebRTC();
                    }
                    break;
                case 'resize':
                    UI.forceSetting('resize', event.data.value, false);
                    UI.applyResizeMode();
                    break;
                case 'set_resolution':
                    if (UI.rfb) {
                        UI.rfb.forcedResolutionX = event.data.value_x;
                        UI.rfb.forcedResolutionY = event.data.value_y;
                        UI.forceSetting('forced_resolution_x', event.data.value_x, false);
                        UI.forceSetting('forced_resolution_y', event.data.value_y, false);
                        UI.applyResizeMode();
                    }
                    break;
                case 'set_perf_stats':
                    UI.forceSetting('enable_perf_stats', event.data.value, false);
                    UI.showStats();
                    break;
                case 'set_latency_stats':
                    UI.forceSetting('enable_latency_stats', event.data.value, false);
                    UI.toggleLatencyStats();
                    break;
                case 'set_enhanced_metrics':
                    UI.enhancedMetrics = !!event.data.value;
                    UI.updateEnhancedMetrics();
                    break;
                case 'set_idle_timeout':
                    //message value in seconds
                    const idle_timeout_min = Math.ceil(event.data.value / 60);
                    UI.forceSetting('idle_disconnect', idle_timeout_min, false);
                    UI.kasmIdleDisconnectInS = event.data.value;
                    if (UI.rfb) {
                        UI.rfb.idleDisconnect = idle_timeout_min;
                    }
                    console.log(`Updated the idle timeout to ${event.data.value}s`);
                    break;
                case 'enable_hidpi':
                    UI.forceSetting('enable_hidpi', event.data.value, false);
                    UI.enableHiDpi();
                    break;
                case 'control_displays':
                    UI.sendMessage('can_control_displays', true);
                    break;
                case 'enable_threading':
                    UI.forceSetting('enable_threading', event.data.value, false);
                    UI.threading();
                    break;
                case 'terminate':
                    //terminate a session, different then disconnect in that it is assumed KasmVNC will be shutdown
                    if (UI.rfb) {
                        UI.rfb.terminate();
                    }
                    break;
                case 'set_streaming_mode':
                    let mode = encodings.pseudoEncodingStreamingModeJpegWebp;
                    if (event.data.value !== 'image') {
                        mode = parseInt(event.data.value);
                    }

                    UI.forceSetting(UI_SETTINGS.STREAM_MODE, mode, false);
                    if (mode !== encodings.pseudoEncodingStreamingModeJpegWebp) {
                        const imageQuality = parseInt(UI.getSetting('video_quality'));
                        const presets = UI.rfb?.videoCodecConfigurations?.[mode]?.presets;
                        if (Array.isArray(presets) && presets.length > 0) {
                            const index = Number.isFinite(imageQuality)
                                ? Math.max(0, Math.min(presets.length - 1, imageQuality))
                                : 0;
                            const streamQuality = presets[index];
                            if (streamQuality !== undefined) {
                                UI.forceSetting(UI_SETTINGS.VIDEO_STREAM_QUALITY, streamQuality, false);
                            }
                        }
                    }
                    UI.applyStreamMode(mode);
                    break;
                case 'set_gop':
                    UI.forceSetting(UI_SETTINGS.GOP, parseInt(event.data.value), false);
                    UI.updateQuality();
                    break;

            }
        }
    },

    disconnectedRx(event) {
        if (UI.suppressDisconnectRx) {
            UI.suppressDisconnectRx = false;
            Log.Info("Suppressing disconnectrx while automatic reconnect handles the disconnect");
            return;
        }

        if (UI.shouldAutoReconnectDisconnect(event)) {
            Log.Info("Suppressing disconnectrx while automatic reconnect is pending");
            return;
        }

        const detail = event.detail || {};
        UI.sendMessage('disconnectrx', detail.reason);
        if (detail.serverNotice && detail.serverNotice.graceful) {
            setTimeout(() => window.location.replace('disconnected.html'), 3000);
        }
    },

    toggleNav(){
        if (WebUtil.isInsideKasmVDI()) {
            UI.sendMessage('togglenav', null);
        } else {
            UI.toggleControlbar();
            UI.keepControlbar();
            UI.activateControlbar();
            UI.controlbarGrabbed = false;
            UI.showControlbarHint(false);
        }
    },

    clipboardRx(event) {
        UI.sendMessage('clipboardrx', event.detail.text);
    },

/* ------^-------
 *  /PASSWORD
 * ==============
 *   FULLSCREEN
 * ------v------*/

    toggleFullscreen() {
        if (WebUtil.isInsideKasmVDI()) {
             UI.sendMessage('fullscreen', 'Fullscreen clicked');
             return;
        }
        if (document.fullscreenElement || // alternative standard method
            document.mozFullScreenElement || // currently working methods
            document.webkitFullscreenElement ||
            document.msFullscreenElement) {
            if (supportsKeyboardLock) {
                navigator.keyboard.unlock();
            }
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
            // No need to explicitly ask for permission,
            // but it's expected that user grant it since Chromium 131.
            // See https://developer.chrome.com/blog/keyboard-lock-pointer-lock-permission
            if (supportsKeyboardLock) {
                navigator.keyboard.lock();
            }
        }
        UI.updateFullscreenButton();
    },

    updateFullscreenButton() {
        if (document.fullscreenElement || // alternative standard method
            document.mozFullScreenElement || // currently working methods
            document.webkitFullscreenElement ||
            document.msFullscreenElement ) {
            document.getElementById('noVNC_fullscreen_button')
                .classList.add("noVNC_selected");
        } else {
            document.getElementById('noVNC_fullscreen_button')
                .classList.remove("noVNC_selected");
        }
        UI.updatePointerLockButton();
    },

/* ------^-------
 *  /FULLSCREEN
 * ==============
 *     RESIZE
 * ------v------*/

    // Apply remote resizing or local scaling
    applyResizeMode() {
        if (!UI.rfb) {
            UI._saveDisplaySettingsToProfile();
            return;
        }
        const defaultResize = WebUtil.isInsideKasmVDI() ? 'off' : 'remote';
        const resize_setting = normalizeResizeMode(UI.getSetting('resize'), defaultResize);
        UI.rfb.clipViewport = resize_setting !== 'off';
        UI.rfb.scaleViewport = resize_setting === 'scale';
        UI.rfb.resizeSession = resize_setting === 'remote';
        UI.rfb.idleDisconnect = UI.getSetting('idle_disconnect');
        UI.rfb.videoQuality = normalizeIntSetting(UI.getSetting('video_quality'), 2, 0, 5);
        UI.rfb.enableWebP = normalizeBooleanSetting(UI.getSetting('enable_webp'), true);
        UI.rfb.enableHiDpi = normalizeBooleanSetting(UI.getSetting('enable_hidpi'), false);
        UI.rfb.threading = UI.getSetting('enable_threading');
        if (UI.getSetting('enable_latency_stats')) {
            UI.rfb.enableInputLatencyMeasurement(true);
        }

        if (UI.rfb.resizeSession) {
            UI.rfb.forcedResolutionX = null;
            UI.rfb.forcedResolutionY = null;
        } else {
            UI.rfb.forcedResolutionX = UI.getSetting('forced_resolution_x', false);
            UI.rfb.forcedResolutionY = UI.getSetting('forced_resolution_y', false);
        }

        UI.rfb.updateConnectionSettings();
        UI._saveDisplaySettingsToProfile();
    },

/* ------^-------
 *  /MULTI-MONITOR SUPPORT
 * ==============*/

    _identify(e) {
        if (!UI.rfb) {
            return;
        }
        UI.identify()
        UI.rfb.identify(UI.monitors)
    },

    identify(data) {
        showNotification('1');
    },

    openDisplays() {
        document.getElementById('noVNC_displays').classList.add("noVNC_open");
        const autoPlacementEl = document.getElementById('noVNC_auto_placement');
        if ((!autoPlacementEl || autoPlacementEl.checked) &&
            'getScreenDetails' in window &&
            window.screen && window.screen.isExtended &&
            !UI.screenDetails &&
            UI._windowManagementPermissionState !== 'denied') {
            UI._ensureScreenDetails();
        }
        if (UI.monitors.length < 1  && UI.rfb) {
            let screenPlan = UI.rfb.getScreenPlan();
            UI.initMonitors(screenPlan);
        }
        if (UI.monitors.length > 0) {
            UI.displayMonitors()
        }
    },

    closeDisplays() {
        document.getElementById('noVNC_displays').classList.remove("noVNC_open");
    },

    displaysRefresh() {
        if (!UI.rfb) {
            return;
        }
        const rotation = UI.refreshRotation + 180;
        let screenPlan = UI.rfb.getScreenPlan();
        document.getElementById('noVNC_refreshMonitors_icon').style.transform = "rotate(" + rotation + "deg)"
        UI.refreshRotation = rotation
        if (UI._isMonitorLayoutContiguous(screenPlan)) {
            UI.initMonitors(screenPlan);
            UI._centerMonitors();
            UI.draw();
        } else {
            UI.updateMonitors(screenPlan);
        }
    },

    _initScreenDetailsPermission() {
        if (!('getScreenDetails' in window) || !navigator.permissions || typeof navigator.permissions.query !== 'function') {
            UI._screenDetailsInitPromise = Promise.resolve(null);
            return UI._screenDetailsInitPromise;
        }
        UI._screenDetailsInitPromise = navigator.permissions.query({ name: 'window-management' }).then((status) => {
            UI._windowManagementPermissionState = status.state;
            status.onchange = () => {
                UI._windowManagementPermissionState = status.state;
                if (status.state === 'granted') {
                    UI._ensureScreenDetails();
                } else {
                    UI.screenDetails = null;
                }
            };
            if (status.state === 'granted') {
                return UI._ensureScreenDetails();
            }
            return null;
        }).catch(() => null);
        return UI._screenDetailsInitPromise;
    },

    _ensureScreenDetails() {
        if (UI.screenDetails) {
            return Promise.resolve(UI.screenDetails);
        }
        if (!('getScreenDetails' in window)) {
            return Promise.resolve(null);
        }
        if (UI._screenDetailsPromise) {
            return UI._screenDetailsPromise;
        }
        UI._screenDetailsPromise = window.getScreenDetails()
            .then((details) => {
                UI.screenDetails = details;
                UI._windowManagementPermissionState = 'granted';
                UI._screenDetailsPromise = null;
                return details;
            })
            .catch((err) => {
                if (err && err.name === 'NotAllowedError' && UI._windowManagementPermissionState === 'denied') {
                    UI.screenDetails = null;
                }
                UI._screenDetailsPromise = null;
                Log.Debug('getScreenDetails unavailable or not granted: ' + err);
                return null;
            });
        return UI._screenDetailsPromise;
    },

    _getWindowRect(win, fallbackScreen = null) {
        try {
            if (!win || win.closed) {
                return null;
            }
            const left = (typeof win.screenLeft === 'number') ? win.screenLeft : win.screenX;
            const top = (typeof win.screenTop === 'number') ? win.screenTop : win.screenY;
            const width = win.outerWidth || win.innerWidth || 0;
            const height = win.outerHeight || win.innerHeight || 0;
            return normalizeWaylandRect(left, top, width, height, fallbackScreen);
        } catch (e) {
            return null;
        }
    },

    _getOpenWindowRects(details = null) {
        const rects = [];
        const seenIds = new Set(['primary']);
        const primaryFallback = (details && details.currentScreen) ||
            (typeof window !== 'undefined' ? window.screen : null);
        const primaryRect = UI._getWindowRect(window, primaryFallback);
        if (primaryRect) {
            rects.push(primaryRect);
        }
        for (const [winId, win] of Array.from(UI.displayWindows.entries())) {
            if (winId === 'primary') {
                continue;
            }
            if (!win || win.closed) {
                UI.displayWindows.delete(winId);
                UI.windowTargetBounds.delete(winId);
                continue;
            }
            seenIds.add(winId);
            let winScreen = null;
            try { winScreen = win.screen || null; } catch (e) { /* ignore cross-origin window */ }
            const tb = UI.windowTargetBounds.get(winId);
            let rect = UI._getWindowRect(win, winScreen);
            if (tb) {
                const rawZero = UI._isTransientZeroOrigin(win, winScreen, tb);
                if (!rect || rawZero) {
                    rect = {
                        left: tb.left,
                        top: tb.top,
                        width: (rect && rect.width > 0) ? rect.width : tb.width,
                        height: (rect && rect.height > 0) ? rect.height : tb.height
                    };
                }
            }
            if (rect) {
                rects.push(rect);
            }
        }
        for (const [winId, probed] of UI._presence.getProbedEntries()) {
            if (seenIds.has(winId)) {
                continue;
            }
            const tb = (probed && probed.targetBounds) || UI.windowTargetBounds.get(winId);
            if (tb && Number.isFinite(tb.left) && Number.isFinite(tb.top) && tb.width > 0 && tb.height > 0) {
                rects.push({ left: tb.left, top: tb.top, width: tb.width, height: tb.height });
            }
        }
        return rects;
    },

    _largestFreeRectOnScreen(screenRect, occupiedRects, isCurrentScreen = false) {
        const sLeft = screenRect.left;
        const sTop = screenRect.top;
        const sRight = sLeft + screenRect.width;
        const sBottom = sTop + screenRect.height;
        const sliverW = Math.min(32, screenRect.width * 0.05);
        const sliverH = Math.min(32, screenRect.height * 0.05);

        const clipped = [];
        for (const obs of occupiedRects) {
            const left = Math.max(sLeft, obs.left);
            const top = Math.max(sTop, obs.top);
            const right = Math.min(sRight, obs.left + obs.width);
            const bottom = Math.min(sBottom, obs.top + obs.height);
            if ((right - left) > sliverW && (bottom - top) > sliverH) {
                clipped.push({ left, top, right, bottom });
            }
        }

        if (clipped.length === 0 && !isCurrentScreen) {
            return {
                isCompletelyFree: true,
                obstacleCount: 0,
                rect: { left: sLeft, top: sTop, width: screenRect.width, height: screenRect.height },
                area: screenRect.width * screenRect.height
            };
        }

        let free = [{ left: sLeft, top: sTop, right: sRight, bottom: sBottom }];
        for (const obs of clipped) {
            const next = [];
            for (const r of free) {
                if (obs.right <= r.left || obs.left >= r.right || obs.bottom <= r.top || obs.top >= r.bottom) {
                    next.push(r);
                    continue;
                }
                if (obs.left > r.left) {
                    next.push({ left: r.left, top: r.top, right: obs.left, bottom: r.bottom });
                }
                if (obs.right < r.right) {
                    next.push({ left: obs.right, top: r.top, right: r.right, bottom: r.bottom });
                }
                if (obs.top > r.top) {
                    next.push({ left: r.left, top: r.top, right: r.right, bottom: obs.top });
                }
                if (obs.bottom < r.bottom) {
                    next.push({ left: r.left, top: obs.bottom, right: r.right, bottom: r.bottom });
                }
            }
            free = next.filter((a, idx) =>
                (a.right - a.left) > 0 &&
                (a.bottom - a.top) > 0 &&
                !next.some((b, j) => {
                    if (idx === j) {
                        return false;
                    }
                    if (b.left === a.left && b.top === a.top && b.right === a.right && b.bottom === a.bottom) {
                        return j < idx;
                    }
                    return b.left <= a.left && b.top <= a.top && b.right >= a.right && b.bottom >= a.bottom;
                })
            );
        }

        const minW = Math.min(480, screenRect.width * 0.3);
        const minH = Math.min(360, screenRect.height * 0.3);
        let best = null;
        let bestArea = 0;
        for (const r of free) {
            const width = r.right - r.left;
            const height = r.bottom - r.top;
            const area = width * height;
            if (width >= minW && height >= minH && area > bestArea) {
                best = { left: r.left, top: r.top, width, height };
                bestArea = area;
            }
        }

        return {
            isCompletelyFree: false,
            obstacleCount: clipped.length + (isCurrentScreen && clipped.length === 0 ? 1 : 0),
            rect: best,
            area: bestArea
        };
    },

    _selectSecondaryWindowBounds(details = null) {
        const rawScreens = (details && details.screens && details.screens.length > 0)
            ? Array.from(details.screens)
            : ((typeof window !== 'undefined' && window.screen) ? [window.screen] : []);
        if (rawScreens.length === 0) {
            return null;
        }

        const occupiedRects = UI._getOpenWindowRects(details);
        const candidates = [];
        for (let i = 0; i < rawScreens.length; i++) {
            const scr = rawScreens[i];
            const width = scr.availWidth || scr.width || 0;
            const height = scr.availHeight || scr.height || 0;
            if (width <= 0 || height <= 0) {
                continue;
            }
            const screenRect = {
                left: scr.availLeft ?? scr.left ?? 0,
                top: scr.availTop ?? scr.top ?? 0,
                width,
                height
            };
            const isCurrentScreen = !!(details && details.currentScreen && scr === details.currentScreen);
            const analysis = UI._largestFreeRectOnScreen(screenRect, occupiedRects, isCurrentScreen);
            candidates.push({ index: i, screenRect, isCurrentScreen, ...analysis });
        }
        if (candidates.length === 0) {
            return null;
        }

        // 1. Prefer a completely free physical display (largest available area first).
        const completelyFree = candidates.filter(c => c.isCompletelyFree);
        if (completelyFree.length > 0) {
            completelyFree.sort((a, b) => b.area - a.area);
            return completelyFree[0].rect;
        }

        // 2. Otherwise pick the largest usable free rectangle across displays (preferring non-current screens).
        const nonCurrentWithFree = candidates.filter(c => !c.isCurrentScreen && c.rect !== null);
        if (nonCurrentWithFree.length > 0) {
            nonCurrentWithFree.sort((a, b) => b.area - a.area);
            return nonCurrentWithFree[0].rect;
        }
        const anyWithFree = candidates.filter(c => c.rect !== null);
        if (anyWithFree.length > 0) {
            anyWithFree.sort((a, b) => b.area - a.area);
            return anyWithFree[0].rect;
        }

        // 3. All known screens are covered: place an unmaximized, cascaded window so it never hides the existing window.
        let target = candidates[0];
        if (candidates.length > 1) {
            const nonCurrent = candidates.filter(c => !c.isCurrentScreen);
            if (nonCurrent.length > 0) {
                nonCurrent.sort((a, b) => a.obstacleCount - b.obstacleCount);
                const minObs = nonCurrent[0].obstacleCount;
                const tied = nonCurrent.filter(c => c.obstacleCount === minObs);
                if (tied.length > 1 && details && details.screens) {
                    const rrIndex = UI.increaseCurrentDisplay(details);
                    target = tied.find(c => c.index === rrIndex) || tied[0];
                } else {
                    target = nonCurrent[0];
                }
            }
        }
        const S = target.screenRect;
        const openSecondaryCount = Array.from(UI.displayWindows.keys()).filter(id => id !== 'primary').length;
        const ratio = candidates.length > 1 ? 0.8 : 0.75;
        const width = Math.max(Math.min(640, S.width), Math.round(S.width * ratio));
        const height = Math.max(Math.min(480, S.height), Math.round(S.height * ratio));
        const step = (openSecondaryCount % 5) * 28;
        const maxLeft = S.left + Math.max(0, S.width - width);
        const maxTop = S.top + Math.max(0, S.height - height);
        const left = Math.min(maxLeft, S.left + Math.round((S.width - width) / 2) + step);
        const top = Math.min(maxTop, S.top + Math.round((S.height - height) / 2) + step);
        return { left, top, width, height };
    },

    increaseCurrentDisplay(details) {
        const max = details.screens.length;
        const thisIndex = details.screens.findIndex(el => el === details.currentScreen);
        if (max <= 1) {
            return 0;
        }
        if (UI.currentDisplay === null || UI.currentDisplay >= max) {
            UI.currentDisplay = (thisIndex >= 0) ? thisIndex : 0;
        }
        UI.currentDisplay = (UI.currentDisplay + 1) % max;
        if (UI.currentDisplay === thisIndex) {
            UI.currentDisplay = (UI.currentDisplay + 1) % max;
        }
        return UI.currentDisplay;
    },

    async addSecondaryMonitor() {
        if (!UI.rfb) {
            return;
        }
        const windowId = uuidv4();
        const autoPlacementEl = document.getElementById('noVNC_auto_placement');
        const autoPlacement = autoPlacementEl ? autoPlacementEl.checked : true;

        let details = UI.screenDetails;
        let didAwaitPermission = false;
        if (autoPlacement && !details && 'getScreenDetails' in window &&
            window.screen && window.screen.isExtended) {
            if (UI._windowManagementPermissionState === 'denied') {
                UI.showStatus('Allow the browser Window Management permission for this site to move new displays to other monitors automatically.', 'info', 4000);
            } else {
                didAwaitPermission = true;
                details = await UI._ensureScreenDetails();
            }
        }

        const bounds = UI._selectSecondaryWindowBounds(autoPlacement ? details : null);
        const newDisplayUrl = UI._buildSecondaryUrl(windowId, autoPlacement ? bounds : null);
        let features = 'popup=yes';
        if (bounds) {
            const left = Math.round(bounds.left);
            const top = Math.round(bounds.top);
            const width = Math.max(320, Math.round(bounds.width));
            const height = Math.max(240, Math.round(bounds.height));
            features = `popup=yes,left=${left},top=${top},width=${width},height=${height}`;
        }

        Log.Debug(`Opening a secondary display ${newDisplayUrl} (${features})`);
        const newdisplay = window.open(newDisplayUrl, '_blank', features);
        if (newdisplay) {
            UI.displayWindows.set(windowId, newdisplay);
            if (bounds) {
                UI.windowTargetBounds.set(windowId, {
                    left: Math.round(bounds.left),
                    top: Math.round(bounds.top),
                    width: Math.max(320, Math.round(bounds.width)),
                    height: Math.max(240, Math.round(bounds.height))
                });
            }
        } else if (didAwaitPermission && details) {
            UI.showStatus('Permission granted — click Add Monitor again to open the secondary display.', 'info', 4000);
        } else {
            UI.showStatus('Pop-up blocked — allow pop-ups for this site to open secondary displays.', 'warn', 4000);
        }
    },

    initMonitors(screenPlan) {
        const { scale } = UI.multiMonitorSettings()
        let monitors = []
        let showNativeResolution = false
        let num = 1;
        screenPlan.screens.forEach(screen => {
            if (parseFloat(screen.pixelRatio) != 1) {
                showNativeResolution = true
            }
            monitors.push({
                id: screen.screenID,
                x: screen.x / scale,
                y: screen.y / scale,
                w: screen.serverWidth / scale,
                h: screen.serverHeight / scale,
                pixelRatio: screen.pixelRatio,
                scale: 1,
                fill: '#eeeeeecc',
                isDragging: false,
                num
            })
            num++
        })
        if (showNativeResolution) {
            document.getElementById('noVNC_setting_enable_hidpi_option').classList.add("show");
        } else {
            document.getElementById('noVNC_setting_enable_hidpi_option').classList.remove("show");
        }
        UI.monitors = monitors
        let deepCopyMonitors = JSON.parse(JSON.stringify(monitors))
        UI.sortedMonitors = deepCopyMonitors.sort((a, b) => {
            if (a.y >= b.y + (b.h / 2)) {
                return 1;
            }
            if (b.y >= a.y + (a.h / 2)) {
                return -1;
            }
            return a.x - b.x;
        });

    },

    updateMonitors(screenPlan) {
        UI.initMonitors(screenPlan)
        UI.recenter()
        UI.draw()
    },

    multiMonitorSettings() {
        const canvas = document.getElementById("noVNC_multiMonitorWidget")
        return {
            canvas,
            ctx: canvas.getContext("2d"),
            bb: canvas.getBoundingClientRect(),
            scale: 12,
            canvasWidth: canvas.width,
            canvasHeight: canvas.height,
        }
    },

    getMonitorEventCoords(e) {
        const { bb, canvas } = UI.multiMonitorSettings()

        const clientX = e.clientX || (e.touches && e.touches[0].clientX)
        const clientY = e.clientY || (e.touches && e.touches[0].clientY)
        const scaleX = canvas.width / bb.width;
        const scaleY = canvas.height / bb.height;

        return {
            mx: parseInt((clientX - bb.left) * scaleX),
            my: parseInt((clientY - bb.top) * scaleY)
        }
    },

    monitorMouseDown(e) {
        const monitors = UI.sortedMonitors
        e.preventDefault()
        e.stopPropagation()

        const { mx, my } = UI.getMonitorEventCoords(e)

        for (var i = 0; i < monitors.length; i++) {
            var mon = monitors[i]
            var monw = mon.w / mon.scale
            var monh = mon.h / mon.scale
            let monx = mon.x
            let mony = mon.y
            // Find the closest rect to drag
            if (mx > monx && mx < (monx + monw) && my > mony && my < (mony + monh)) {
                UI.monitorDragOk = true
                mon.isDragging = true
                UI.selectedMonitor = mon
                break // get out of the loop rather than dragging multiple
            }
        }
        UI.monitorStartX = mx
        UI.monitorStartY = my
        UI.draw()
    },

    monitorMouseUp(e) {
        const monitors = UI.sortedMonitors
        e.preventDefault()
        e.stopPropagation()

        // clear all the dragging flags
        UI.monitorDragOk = false
        for (var i = 0; i < monitors.length; i++) {
            monitors[i].isDragging = false
        }
        if (!UI.rfb) {
            UI.draw();
            return;
        }
        monitors.sort((a, b) => {
            if (a.y >= b.y + (b.h / 2)) {
                return 1;
            }
            if (b.y >= a.y + (a.h / 2)) {
                return -1;
            }
            return a.x - b.x;
        });
        UI.recenter()
        UI.draw()
    },

    monitorMouseMove(e) {
        const monitors = UI.sortedMonitors
        if (UI.monitorDragOk) {
            e.preventDefault()
            e.stopPropagation()

            const { mx, my } = UI.getMonitorEventCoords(e)

            // calculate the distance the mouse has moved
            // since the last mousemove
            var dx = mx - UI.monitorStartX
            var dy = my - UI.monitorStartY

            // move each rect that isDragging
            // by the distance the mouse has moved
            // since the last mousemove
            for (var i = 0; i < monitors.length; i++) {
                var m = monitors[i]
                if (m.isDragging) {
                    m.x += dx
                    m.y += dy
                }
            }

            // redraw the scene with the new rect positions
            UI.draw()

            // reset the starting mouse position for the next mousemove
            UI.monitorStartX = mx
            UI.monitorStartY = my
        }
    },

    recenter() {
        const monitors = UI.sortedMonitors
        UI.removeSpaces()
        if (!monitors.length) {
            return;
        }
        const { startLeft, startTop } = UI.getSizes(monitors)

        for (var i = 0; i < monitors.length; i++) {
            var m = monitors[i];
            m.x += startLeft
            m.y += startTop
        }
        UI.setScreenPlan()
    },

    removeSpaces() {
        compactMonitorRects(UI.sortedMonitors);
    },

    rect(ctx, x, y, w, h) {
        ctx.beginPath();
        if (typeof ctx.roundRect !== 'undefined') {
            ctx.roundRect(x, y, w, h, 5);
        } else {
            // fallback for old browsers
            ctx.rect(x, y, w, h);
        }
        ctx.stroke();
        ctx.closePath();
        ctx.fill();
    },

    draw() {
        const { ctx, canvasWidth, canvasHeight, scale } = UI.multiMonitorSettings()
        const monitors = UI.sortedMonitors
        ctx.clearRect(0, 0, canvasWidth, canvasHeight);

        ctx.rect(0, 0, canvasWidth, canvasHeight);

        for (var i = 0; i < monitors.length; i++) {
            var m = monitors[i];
            ctx.fillStyle = m.fill;
            ctx.lineWidth = 1;
            ctx.lineJoin = "round";
            ctx.strokeStyle = m === UI.selectedMonitor ? "#2196F3" : "#aaa";
            UI.rect(ctx, m.x, m.y, (m.w / m.scale), (m.h / m.scale));
            ctx.font = "13px sans-serif";
            ctx.textAlign = "right";
            ctx.textBaseline = "top";
            ctx.fillStyle = "#000";
            ctx.fillText((m.num), (m.x + m.w) - 4, m.y + 4);
            ctx.font = "200 11px sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(UI.toFixed(m.w * scale, 2) + ' x ' + UI.toFixed(m.h * scale, 2), m.x + (m.w / 2), m.y + (m.h / 2));
        }
    },

    toFixed(num, maxDecimals = 2) {
        return parseFloat(num.toFixed(maxDecimals));
    },

    getSizes(monitors) {
        const { canvasWidth, canvasHeight } = UI.multiMonitorSettings();
        return computeMonitorBounds(monitors, canvasWidth, canvasHeight);
    },

    _getConnectionID() {
        const href = (typeof window !== 'undefined' && window.location && window.location.href) ? window.location.href : '';
        return deriveConnectionID(href);
    },

    _readScopeSetting(name) {
        try {
            const el = (typeof document !== 'undefined') ? document.getElementById('noVNC_setting_' + name) : null;
            if (!el) {
                return '';
            }
            return String(UI.getSetting(name) || '');
        } catch (e) {
            return '';
        }
    },

    _getSessionScope() {
        const host = UI._readScopeSetting('host');
        const port = UI._readScopeSetting('port');
        const path = UI._readScopeSetting('path');
        return (host || port || path) ? `${host}:${port}/${path}` : '';
    },

    _matchesSessionScope(incomingScope) {
        const ownScope = UI._getSessionScope();
        return !ownScope || !incomingScope || ownScope === incomingScope;
    },

    _getDesiredSecondariesKey() {
        const connId = UI._getConnectionID();
        const scope = UI._getSessionScope() || 'default';
        return `${UI.SAVED_DESIRED_SECONDARIES_KEY}:${connId}|${scope}`;
    },

    _getDisplayProfileKey() {
        const connId = UI._getConnectionID();
        const scope = UI._getSessionScope() || 'default';
        return `${UI.SAVED_DISPLAY_PROFILE_KEY}:${connId}|${scope}`;
    },

    _sanitizeDesktopEntry(raw) {
        if (!raw || typeof raw !== 'object' ||
            !Number.isFinite(raw.x) || !Number.isFinite(raw.y)) {
            return null;
        }
        return {
            x: Math.round(raw.x),
            y: Math.round(raw.y),
            serverWidth: (Number.isFinite(raw.serverWidth) && raw.serverWidth > 0) ? Math.round(raw.serverWidth) : 0,
            serverHeight: (Number.isFinite(raw.serverHeight) && raw.serverHeight > 0) ? Math.round(raw.serverHeight) : 0,
            pixelRatio: (Number.isFinite(raw.pixelRatio) && raw.pixelRatio > 0) ? Number(raw.pixelRatio) : 1,
        };
    },

    _loadDisplayProfile() {
        try {
            if (typeof window === 'undefined' || !window.localStorage) {
                return null;
            }
            const raw = window.localStorage.getItem(UI._getDisplayProfileKey());
            if (raw) {
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    return null;
                }
                const primaryObj = (parsed.primary && typeof parsed.primary === 'object') ? parsed.primary : null;
                const primary = primaryObj ? {
                    windowBounds: sanitizeSavedWindowBounds(primaryObj.windowBounds),
                    desktop: UI._sanitizeDesktopEntry(primaryObj.desktop),
                } : null;
                const singleScreenPrimaryBounds = sanitizeSavedWindowBounds(parsed.singleScreenPrimaryBounds);
                const secondaries = Array.isArray(parsed.secondaries)
                    ? parsed.secondaries
                        .filter(s => s && UI._isSafeWindowKey(s.windowId))
                        .map(s => ({
                            windowId: s.windowId,
                            windowBounds: sanitizeSavedWindowBounds(s.windowBounds),
                            desktop: UI._sanitizeDesktopEntry(s.desktop),
                        }))
                    : [];
                const settingsObj = (parsed.settings && typeof parsed.settings === 'object') ? parsed.settings : null;
                const settings = settingsObj ? {
                    enableHiDpi: (typeof settingsObj.enableHiDpi === 'boolean') ? settingsObj.enableHiDpi : null,
                    resize: (settingsObj.resize === 'off' || settingsObj.resize === 'scale' || settingsObj.resize === 'remote') ? settingsObj.resize : null,
                } : null;
                return {
                    version: 1,
                    updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
                    primaryServerScreenId: normalizeServerScreenId(parsed.primaryServerScreenId),
                    knownServerScreenIds: sanitizeServerScreenIds(parsed.knownServerScreenIds),
                    settings,
                    primary,
                    singleScreenPrimaryBounds,
                    secondaries,
                };
            }
        } catch (e) {
            return null;
        }
        // Synthesize from legacy kasmvnc_saved_desired_secondaries if present
        const desired = UI._loadDesiredSecondaries();
        if (desired.count > 0) {
            const pPos = (desired.layout && desired.layout.primary) ? desired.layout.primary : null;
            return {
                version: 1,
                updatedAt: 0,
                primaryServerScreenId: UI.savedServerScreens.primaryServerScreenId,
                knownServerScreenIds: UI.savedServerScreens.knownServerScreenIds.slice(),
                settings: null,
                primary: pPos ? { windowBounds: null, desktop: UI._sanitizeDesktopEntry(pPos) } : null,
                singleScreenPrimaryBounds: null,
                secondaries: desired.windows.map((w) => {
                    const lPos = (desired.layout && Object.prototype.hasOwnProperty.call(desired.layout, w.windowId))
                        ? desired.layout[w.windowId]
                        : null;
                    return {
                        windowId: w.windowId,
                        windowBounds: sanitizeSavedWindowBounds(w.targetBounds),
                        desktop: UI._sanitizeDesktopEntry(lPos),
                    };
                }),
            };
        }
        return null;
    },

    _writeDisplayProfile(profile) {
        try {
            if (typeof window === 'undefined' || !window.localStorage) {
                return;
            }
            const key = UI._getDisplayProfileKey();
            if (!profile) {
                window.localStorage.removeItem(key);
            } else {
                window.localStorage.setItem(key, JSON.stringify(profile));
            }
        } catch (e) { /* ignore storage unavailable */ }
    },

    _readCurrentDisplaySettings() {
        const defaultResize = WebUtil.isInsideKasmVDI() ? 'off' : 'remote';
        return {
            enableHiDpi: normalizeBooleanSetting(UI.getSetting('enable_hidpi'), false),
            resize: normalizeResizeMode(UI.getSetting('resize'), defaultResize),
        };
    },

    _restoreSavedDisplaySettings() {
        if (WebUtil.isInsideKasmVDI()) {
            return;
        }
        const profile = UI._loadDisplayProfile();
        const settings = profile && profile.settings;
        if (!settings) {
            return;
        }
        if (typeof settings.enableHiDpi === 'boolean') {
            const val = UI.sanitizeSetting('enable_hidpi', settings.enableHiDpi);
            WebUtil.setSetting('enable_hidpi', val);
            UI.updateSetting('enable_hidpi');
        }
        if (settings.resize === 'off' || settings.resize === 'scale' || settings.resize === 'remote') {
            const val = UI.sanitizeSetting('resize', settings.resize);
            WebUtil.setSetting('resize', val);
            UI.updateSetting('resize');
        }
    },

    _saveDisplaySettingsToProfile() {
        if (WebUtil.isInsideKasmVDI()) {
            return;
        }
        const settings = UI._readCurrentDisplaySettings();
        const prev = UI._loadDisplayProfile();
        if (prev) {
            prev.updatedAt = Date.now();
            prev.settings = settings;
            UI._writeDisplayProfile(prev);
        } else {
            UI._writeDisplayProfile({
                version: 1,
                updatedAt: Date.now(),
                primaryServerScreenId: UI.savedServerScreens.primaryServerScreenId,
                knownServerScreenIds: UI.savedServerScreens.knownServerScreenIds.slice(),
                settings,
                primary: null,
                singleScreenPrimaryBounds: null,
                secondaries: [],
            });
        }
    },

    _capturePrimaryWindowBounds() {
        if (typeof window === 'undefined' || readLocalStorageItem('autoPlacement') !== null) {
            return null;
        }
        const fallback = (UI.screenDetails && UI.screenDetails.currentScreen) || window.screen || null;
        return captureClientWindowState(window, UI.screenDetails, fallback);
    },

    _restorePrimaryWindowState(isExtended) {
        if (typeof window === 'undefined' || readLocalStorageItem('autoPlacement') !== null ||
            WebUtil.isInsideKasmVDI()) {
            return false;
        }
        const profile = UI._loadDisplayProfile();
        if (!profile) {
            return false;
        }
        const savedBounds = (isExtended === false)
            ? (profile.singleScreenPrimaryBounds || (profile.primary && profile.primary.windowBounds))
            : (profile.primary && profile.primary.windowBounds);
        if (!savedBounds) {
            return false;
        }
        const fallback = (UI.screenDetails && UI.screenDetails.currentScreen) || window.screen || null;
        const target = resolveRestoredWindowBounds(
            savedBounds,
            UI.screenDetails,
            fallback,
            [],
            { isSecondary: false, isExtended }
        );
        if (!target) {
            return false;
        }
        const cur = UI._getWindowRect(window, fallback);
        const applied = applyWindowBoundsToWindow(window, target, {
            currentRect: cur,
            skipInnerIfMaximized: true,
        });
        return applied.didMove || applied.didResize;
    },

    _scheduleSaveDisplayProfile() {
        clearTimeout(UI._primarySaveDebounceTimer);
        UI._primarySaveDebounceTimer = setTimeout(() => {
            UI._primarySaveDebounceTimer = null;
            if (!UI.rfb || !UI.connected || UI._restoringMonitorLayout || UI._presence.unloading ||
                UI._presence.hasPendingTransitions()) {
                return;
            }
            const plan = UI.rfb.getScreenPlan();
            if (plan && !UI._isAwaitingSecondaryScreens(plan)) {
                UI._saveDisplayProfileFromPlan(plan, UI.savedMonitorLayout);
            }
        }, 150);
    },

    _startPrimaryWindowTracking() {
        UI._stopPrimaryWindowTracking();
        if (typeof window === 'undefined') {
            return;
        }
        UI._lastPrimaryBoundsSig = windowBoundsSignature(UI._capturePrimaryWindowBounds());
        UI._onPrimaryResizeHandler = () => {
            clearTimeout(UI._primaryResizeSaveTimer);
            UI._primaryResizeSaveTimer = setTimeout(() => {
                UI._primaryResizeSaveTimer = null;
                if (!UI.rfb || !UI.connected || UI._restoringMonitorLayout || UI._presence.unloading ||
                    UI._presence.hasPendingTransitions()) {
                    return;
                }
                const bounds = UI._capturePrimaryWindowBounds();
                UI._lastPrimaryBoundsSig = windowBoundsSignature(bounds);
                const plan = UI.rfb.getScreenPlan();
                if (plan && !UI._isAwaitingSecondaryScreens(plan)) {
                    UI._saveDisplayProfileFromPlan(plan, UI.savedMonitorLayout);
                }
            }, 300);
        };
        window.addEventListener('resize', UI._onPrimaryResizeHandler);
        UI._primaryBoundsTimer = setInterval(() => {
            if (!UI.rfb || UI.rfb._rfbConnectionState === 'disconnected') {
                UI._stopPrimaryWindowTracking();
                return;
            }
            if (!UI.connected || UI._restoringMonitorLayout || UI._presence.unloading ||
                UI._presence.hasPendingTransitions()) {
                return;
            }
            const bounds = UI._capturePrimaryWindowBounds();
            const sig = windowBoundsSignature(bounds);
            if (sig && sig !== UI._lastPrimaryBoundsSig) {
                UI._lastPrimaryBoundsSig = sig;
                const plan = UI.rfb.getScreenPlan();
                if (plan && !UI._isAwaitingSecondaryScreens(plan)) {
                    UI._saveDisplayProfileFromPlan(plan, UI.savedMonitorLayout);
                }
            }
        }, 2000);
    },

    _stopPrimaryWindowTracking() {
        clearTimeout(UI._primaryResizeSaveTimer);
        UI._primaryResizeSaveTimer = null;
        clearTimeout(UI._primarySaveDebounceTimer);
        UI._primarySaveDebounceTimer = null;
        if (UI._primaryBoundsTimer !== null) {
            clearInterval(UI._primaryBoundsTimer);
            UI._primaryBoundsTimer = null;
        }
        if (UI._onPrimaryResizeHandler && typeof window !== 'undefined') {
            window.removeEventListener('resize', UI._onPrimaryResizeHandler);
        }
        UI._onPrimaryResizeHandler = null;
        UI._lastPrimaryBoundsSig = '';
    },

    _disarmFirstGestureSecondaryRestore() {
        if (UI._firstGestureRestoreHandler && typeof window !== 'undefined') {
            window.removeEventListener('pointerdown', UI._firstGestureRestoreHandler, true);
            window.removeEventListener('keydown', UI._firstGestureRestoreHandler, true);
        }
        UI._firstGestureRestoreHandler = null;
    },

    _armFirstGestureSecondaryRestore() {
        if (typeof window === 'undefined' || UI._firstGestureRestoreHandler) {
            return;
        }
        const handler = (ev) => {
            if (ev && ev.type === 'keydown' &&
                (ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta')) {
                return;
            }
            UI._disarmFirstGestureSecondaryRestore();
            if (!UI.rfb || !UI._blockedDesiredSecondaries || UI._blockedDesiredSecondaries.count <= 0) {
                return;
            }
            const openBefore = Array.from(UI.displayWindows.keys()).filter(id => id !== 'primary').length;
            const opened = UI._restoreDesiredSecondaryMonitors(UI._blockedDesiredSecondaries, openBefore > 0);
            if (opened > 0 && UI.rfb && typeof UI.rfb.expectSecondaryScreens === 'function') {
                const openNow = Array.from(UI.displayWindows.keys()).filter(id => id !== 'primary').length;
                UI.rfb.expectSecondaryScreens(openNow);
            }
        };
        UI._firstGestureRestoreHandler = handler;
        window.addEventListener('pointerdown', handler, true);
        window.addEventListener('keydown', handler, true);
    },

    _saveBlockedDesiredSecondaries(data) {
        UI._blockedDesiredSecondaries = data || null;
        try {
            if (typeof window === 'undefined' || !window.sessionStorage) {
                return;
            }
            if (!data || !Number.isInteger(data.count) || data.count <= 0) {
                window.sessionStorage.removeItem(UI.BLOCKED_DESIRED_KEY);
            } else {
                window.sessionStorage.setItem(UI.BLOCKED_DESIRED_KEY, JSON.stringify(data));
            }
        } catch (e) { /* ignore storage unavailable */ }
    },

    _loadBlockedDesiredSecondaries() {
        try {
            if (typeof window === 'undefined' || !window.sessionStorage) {
                return null;
            }
            const raw = window.sessionStorage.getItem(UI.BLOCKED_DESIRED_KEY);
            if (!raw) {
                return null;
            }
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.count) || parsed.count <= 0) {
                return null;
            }
            return {
                count: parsed.count,
                windows: Array.isArray(parsed.windows) ? parsed.windows : [],
                layout: (parsed.layout && typeof parsed.layout === 'object' && !Array.isArray(parsed.layout))
                    ? parsed.layout : null,
                openedWindowIds: Array.isArray(parsed.openedWindowIds) ? parsed.openedWindowIds : [],
                creditedWindowIds: Array.isArray(parsed.creditedWindowIds) ? parsed.creditedWindowIds : [],
            };
        } catch (e) {
            return null;
        }
    },

    _isSafeWindowKey(key) {
        return typeof key === 'string' && key.length > 0 &&
            key !== 'primary' && key !== '__proto__' &&
            key !== 'constructor' && key !== 'prototype';
    },

    _loadDesiredSecondaries() {
        const empty = { count: 0, windows: [], layout: null };
        try {
            if (typeof window === 'undefined' || !window.localStorage) {
                return empty;
            }
            const raw = window.localStorage.getItem(UI._getDesiredSecondariesKey());
            if (!raw) {
                return empty;
            }
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || !Number.isInteger(parsed.count) || parsed.count <= 0) {
                return empty;
            }
            const windows = Array.isArray(parsed.windows)
                ? parsed.windows
                    .filter(w => w && UI._isSafeWindowKey(w.windowId))
                    .map(w => ({
                        windowId: w.windowId,
                        targetBounds: sanitizeSavedWindowBounds(w.targetBounds),
                    }))
                : [];
            const layout = (parsed.layout && typeof parsed.layout === 'object' && !Array.isArray(parsed.layout))
                ? parsed.layout
                : null;
            return { count: parsed.count, windows, layout };
        } catch (e) {
            return empty;
        }
    },

    _writeDesiredSecondaries(data) {
        try {
            if (typeof window === 'undefined' || !window.localStorage) {
                return;
            }
            const key = UI._getDesiredSecondariesKey();
            if (!data || !Number.isInteger(data.count) || data.count <= 0) {
                window.localStorage.removeItem(key);
            } else {
                window.localStorage.setItem(key, JSON.stringify(data));
            }
        } catch (e) { /* ignore storage unavailable */ }
    },

    _isTransientZeroOrigin(win, winScreen, targetBounds) {
        if (!win || !targetBounds || (targetBounds.left === 0 && targetBounds.top === 0)) {
            return false;
        }
        try {
            const rl = (typeof win.screenLeft === 'number') ? win.screenLeft : win.screenX;
            const rt = (typeof win.screenTop === 'number') ? win.screenTop : win.screenY;
            const wsLeft = winScreen ? (winScreen.left ?? winScreen.availLeft ?? 0) : 0;
            const wsTop = winScreen ? (winScreen.top ?? winScreen.availTop ?? 0) : 0;
            return (rl === 0 && rt === 0 && wsLeft === 0 && wsTop === 0);
        } catch (e) {
            return false;
        }
    },

    _removeWindowFromDesiredSecondaries(windowId) {
        if (!UI._isSafeWindowKey(windowId)) {
            return;
        }
        if (readLocalStorageItem(UI._getDisplayProfileKey())) {
            const profile = UI._loadDisplayProfile();
            if (profile) {
                const nextSecondaries = profile.secondaries.filter(s => s.windowId !== windowId);
                if (nextSecondaries.length !== profile.secondaries.length) {
                    profile.secondaries = nextSecondaries;
                    profile.updatedAt = Date.now();
                    UI._writeDisplayProfile(profile);
                }
            }
        }
        const desired = UI._loadDesiredSecondaries();
        if (desired.count <= 0) {
            return;
        }
        const beforeLen = desired.windows.length;
        const filtered = desired.windows.filter(w => w.windowId !== windowId);
        const removedFromList = beforeLen - filtered.length;
        let nextCount = desired.count;
        if (removedFromList > 0) {
            nextCount = Math.max(0, desired.count - removedFromList);
        } else if (beforeLen === 0) {
            nextCount = Math.max(0, desired.count - 1);
        } else {
            return;
        }
        let nextLayout = null;
        if (desired.layout) {
            nextLayout = {};
            for (const [k, v] of Object.entries(desired.layout)) {
                if (k !== windowId && (k === 'primary' || UI._isSafeWindowKey(k))) {
                    nextLayout[k] = v;
                }
            }
            if (Object.keys(nextLayout).length <= 1) {
                nextLayout = null;
            }
        }
        if (nextCount <= 0) {
            UI._writeDesiredSecondaries(null);
        } else {
            UI._writeDesiredSecondaries({
                count: nextCount,
                windows: filtered,
                layout: nextLayout,
                updatedAt: Date.now(),
            });
        }
    },

    _saveDisplayProfileFromPlan(screenPlan, layoutMap = null) {
        if (UI._restoringMonitorLayout || UI._presence.unloading ||
            !screenPlan || !Array.isArray(screenPlan.screens) || screenPlan.screens.length === 0) {
            return;
        }
        const isExtended = (typeof window !== 'undefined' && window.screen) ? window.screen.isExtended : undefined;
        const prev = UI._loadDisplayProfile();
        const primaryBounds = UI._capturePrimaryWindowBounds();
        const pScr = screenPlan.screens[0];
        const pLayout = (layoutMap && layoutMap.get('primary')) || UI.savedMonitorLayout.get('primary');
        const primaryDesktop = {
            x: Number.isFinite(pScr.x) ? Math.round(pScr.x) : (pLayout ? pLayout.x : 0),
            y: Number.isFinite(pScr.y) ? Math.round(pScr.y) : (pLayout ? pLayout.y : 0),
            serverWidth: (Number.isFinite(pScr.serverWidth) && pScr.serverWidth > 0) ? Math.round(pScr.serverWidth) : 0,
            serverHeight: (Number.isFinite(pScr.serverHeight) && pScr.serverHeight > 0) ? Math.round(pScr.serverHeight) : 0,
            pixelRatio: (Number.isFinite(pScr.pixelRatio) && pScr.pixelRatio > 0) ? Number(pScr.pixelRatio) : 1,
        };
        const pServerId = (UI.savedServerScreens.primaryServerScreenId !== null)
            ? UI.savedServerScreens.primaryServerScreenId
            : (prev ? prev.primaryServerScreenId : null);
        const knownServerIds = UI.savedServerScreens.knownServerScreenIds.length > 0
            ? UI.savedServerScreens.knownServerScreenIds.slice()
            : (prev ? prev.knownServerScreenIds.slice() : []);
        const currentSettings = WebUtil.isInsideKasmVDI()
            ? (prev ? prev.settings : null)
            : UI._readCurrentDisplaySettings();

        if (isExtended === false && screenPlan.screens.length <= 1) {
            UI._writeDisplayProfile({
                version: 1,
                updatedAt: Date.now(),
                primaryServerScreenId: pServerId,
                knownServerScreenIds: knownServerIds,
                settings: currentSettings,
                primary: prev ? prev.primary : { windowBounds: primaryBounds, desktop: primaryDesktop },
                singleScreenPrimaryBounds: primaryBounds || (prev ? prev.singleScreenPrimaryBounds : null),
                secondaries: prev ? prev.secondaries : [],
            });
            return;
        }

        const blocked = UI._blockedDesiredSecondaries;
        const blockedCount = (blocked && Number.isInteger(blocked.count) && blocked.count > 0) ? blocked.count : 0;
        const nextPrimary = {
            windowBounds: primaryBounds || (prev && prev.primary ? prev.primary.windowBounds : null),
            desktop: primaryDesktop,
        };

        if (screenPlan.screens.length <= 1 && blockedCount === 0) {
            const awaitingOrPending = UI._isAwaitingSecondaryScreens(screenPlan) || UI._presence.hasPendingTransitions();
            UI._writeDisplayProfile({
                version: 1,
                updatedAt: Date.now(),
                primaryServerScreenId: pServerId,
                knownServerScreenIds: knownServerIds,
                settings: currentSettings,
                primary: nextPrimary,
                singleScreenPrimaryBounds: prev ? prev.singleScreenPrimaryBounds : null,
                secondaries: (awaitingOrPending && prev) ? prev.secondaries : [],
            });
            if (!awaitingOrPending) {
                UI._writeDesiredSecondaries(null);
            }
            return;
        }

        const windows = [];
        const secondaries = [];
        const liveWindowIds = new Set();
        const layoutObj = {};
        if (primaryDesktop.serverWidth > 0 && primaryDesktop.serverHeight > 0) {
            layoutObj.primary = {
                x: primaryDesktop.x,
                y: primaryDesktop.y,
                serverWidth: primaryDesktop.serverWidth,
                serverHeight: primaryDesktop.serverHeight,
            };
        } else {
            layoutObj.primary = { x: primaryDesktop.x, y: primaryDesktop.y };
        }

        for (let i = 1; i < screenPlan.screens.length; i++) {
            const scr = screenPlan.screens[i];
            const windowId = UI.registeredWindows.get(scr.screenID);
            if (!windowId) {
                continue;
            }
            liveWindowIds.add(windowId);
            const win = UI.displayWindows.get(windowId);
            let winScreen = null;
            try { winScreen = win ? win.screen : null; } catch (e) { /* ignore cross-origin window */ }
            const prevSec = prev ? prev.secondaries.find(s => s.windowId === windowId) : null;
            const fallbackBounds = UI.windowTargetBounds.get(windowId) ||
                UI._presence.getProbed(windowId)?.targetBounds ||
                (prevSec ? prevSec.windowBounds : null) ||
                null;
            const liveBounds = (win && !win.closed && !UI._isTransientZeroOrigin(win, winScreen, fallbackBounds))
                ? captureClientWindowState(win, UI.screenDetails, winScreen)
                : null;
            const rawTarget = liveBounds || fallbackBounds;
            const targetBounds = sanitizeSavedWindowBounds(rawTarget);
            const sLayout = (layoutMap && layoutMap.get(windowId)) || UI.savedMonitorLayout.get(windowId);
            const secDesktop = {
                x: Number.isFinite(scr.x) ? Math.round(scr.x) : (sLayout ? sLayout.x : 0),
                y: Number.isFinite(scr.y) ? Math.round(scr.y) : (sLayout ? sLayout.y : 0),
                serverWidth: (Number.isFinite(scr.serverWidth) && scr.serverWidth > 0) ? Math.round(scr.serverWidth) : 0,
                serverHeight: (Number.isFinite(scr.serverHeight) && scr.serverHeight > 0) ? Math.round(scr.serverHeight) : 0,
                pixelRatio: (Number.isFinite(scr.pixelRatio) && scr.pixelRatio > 0) ? Number(scr.pixelRatio) : 1,
            };
            layoutObj[windowId] = (secDesktop.serverWidth > 0 && secDesktop.serverHeight > 0)
                ? { x: secDesktop.x, y: secDesktop.y, serverWidth: secDesktop.serverWidth, serverHeight: secDesktop.serverHeight }
                : { x: secDesktop.x, y: secDesktop.y };
            windows.push({ windowId, targetBounds });
            secondaries.push({ windowId, windowBounds: targetBounds, desktop: secDesktop });
        }

        const baseLayout = (Object.keys(layoutObj).length > 1)
            ? layoutObj
            : ((layoutMap && layoutMap.size > 1)
                ? Object.fromEntries(layoutMap.entries())
                : (UI.savedMonitorLayout.size > 1 ? Object.fromEntries(UI.savedMonitorLayout.entries()) : null));

        if (blockedCount > 0) {
            const extraWindows = Array.isArray(blocked.windows)
                ? blocked.windows.filter(w => w && !liveWindowIds.has(w.windowId))
                : [];
            const mergedWindows = [...windows, ...extraWindows];
            const mergedCount = Math.max(windows.length, screenPlan.screens.length - 1) + blockedCount;
            const blockedPrimary = (blocked.layout && blocked.layout.primary &&
                Number.isFinite(blocked.layout.primary.x) && Number.isFinite(blocked.layout.primary.y))
                ? blocked.layout.primary
                : (prev && prev.primary && prev.primary.desktop ? prev.primary.desktop : null);
            const dx = blockedPrimary ? Math.round(blockedPrimary.x - primaryDesktop.x) : 0;
            const dy = blockedPrimary ? Math.round(blockedPrimary.y - primaryDesktop.y) : 0;
            const shiftedPrimaryDesktop = {
                ...primaryDesktop,
                x: primaryDesktop.x + dx,
                y: primaryDesktop.y + dy,
            };
            const shiftedNextPrimary = {
                ...nextPrimary,
                desktop: shiftedPrimaryDesktop,
            };
            const shiftedSecondaries = secondaries.map(s => ({
                ...s,
                desktop: s.desktop ? { ...s.desktop, x: s.desktop.x + dx, y: s.desktop.y + dy } : s.desktop,
            }));
            let mergedLayout = {};
            if (baseLayout) {
                for (const [k, v] of Object.entries(baseLayout)) {
                    if (v && Number.isFinite(v.x) && Number.isFinite(v.y)) {
                        mergedLayout[k] = { ...v, x: v.x + dx, y: v.y + dy };
                    }
                }
            }
            if (!mergedLayout.primary) {
                mergedLayout.primary = (shiftedPrimaryDesktop.serverWidth > 0 && shiftedPrimaryDesktop.serverHeight > 0)
                    ? {
                        x: shiftedPrimaryDesktop.x,
                        y: shiftedPrimaryDesktop.y,
                        serverWidth: shiftedPrimaryDesktop.serverWidth,
                        serverHeight: shiftedPrimaryDesktop.serverHeight,
                    }
                    : { x: shiftedPrimaryDesktop.x, y: shiftedPrimaryDesktop.y };
            }
            if (blocked.layout) {
                for (const [k, v] of Object.entries(blocked.layout)) {
                    if (k !== 'primary' && !liveWindowIds.has(k) && v && Number.isFinite(v.x) && Number.isFinite(v.y)) {
                        mergedLayout[k] = v;
                    }
                }
            }
            if (Object.keys(mergedLayout).length <= 1) {
                mergedLayout = null;
            }
            const mergedSecondaries = [...shiftedSecondaries];
            for (const ew of extraWindows) {
                const lEntry = (mergedLayout && Object.prototype.hasOwnProperty.call(mergedLayout, ew.windowId))
                    ? mergedLayout[ew.windowId]
                    : null;
                mergedSecondaries.push({
                    windowId: ew.windowId,
                    windowBounds: sanitizeSavedWindowBounds(ew.targetBounds),
                    desktop: UI._sanitizeDesktopEntry(lEntry),
                });
            }
            const updatedAt = Date.now();
            UI._writeDisplayProfile({
                version: 1,
                updatedAt,
                primaryServerScreenId: pServerId,
                knownServerScreenIds: knownServerIds,
                settings: currentSettings,
                primary: shiftedNextPrimary,
                singleScreenPrimaryBounds: prev ? prev.singleScreenPrimaryBounds : null,
                secondaries: mergedSecondaries,
            });
            UI._writeDesiredSecondaries({
                count: mergedCount,
                windows: mergedWindows,
                layout: mergedLayout,
                updatedAt,
            });
            return;
        }

        const count = Math.max(windows.length, screenPlan.screens.length - 1);
        const updatedAt = Date.now();
        UI._writeDisplayProfile({
            version: 1,
            updatedAt,
            primaryServerScreenId: pServerId,
            knownServerScreenIds: knownServerIds,
            settings: currentSettings,
            primary: nextPrimary,
            singleScreenPrimaryBounds: prev ? prev.singleScreenPrimaryBounds : null,
            secondaries,
        });
        UI._writeDesiredSecondaries({
            count,
            windows,
            layout: baseLayout,
            updatedAt,
        });
    },

    _saveDesiredSecondariesFromPlan(screenPlan, layoutMap = null) {
        UI._saveDisplayProfileFromPlan(screenPlan, layoutMap);
    },

    _readConfiguredSettingForSecondary(name) {
        const q = WebUtil.getConfigVar(name);
        if (q !== null) {
            return q;
        }
        const raw = WebUtil.readSetting(name);
        return (typeof raw !== 'undefined' && raw !== null) ? raw : null;
    },

    _buildSecondaryUrl(windowId, targetBounds, autoConnect = false) {
        const basePath = window.location.pathname.replace(/[^/]*$/, '');
        const params = new URLSearchParams();
        params.set('windowId', windowId);
        if (targetBounds && Number.isFinite(targetBounds.left) && Number.isFinite(targetBounds.top)) {
            const targetLeft = Math.round(targetBounds.left);
            const targetTop = Math.round(targetBounds.top);
            const targetWidth = Math.max(320, Math.round(targetBounds.width || 800));
            const targetHeight = Math.max(240, Math.round(targetBounds.height || 600));
            params.set('targetLeft', String(targetLeft));
            params.set('targetTop', String(targetTop));
            params.set('targetWidth', String(targetWidth));
            params.set('targetHeight', String(targetHeight));
            if (Number.isFinite(targetBounds.innerWidth) && targetBounds.innerWidth > 0 &&
                Number.isFinite(targetBounds.innerHeight) && targetBounds.innerHeight > 0) {
                params.set('targetInnerWidth', String(Math.max(100, Math.round(targetBounds.innerWidth))));
                params.set('targetInnerHeight', String(Math.max(100, Math.round(targetBounds.innerHeight))));
            }
        }
        if (autoConnect) {
            params.set('autoConnect', '1');
        }
        const scope = UI._getSessionScope();
        if (scope) {
            params.set('sessionScope', scope);
        }

        const rfb = UI.rfb;
        const hiDpiRaw = rfb ? rfb.enableHiDpi : UI.getSetting('enable_hidpi');
        if (hiDpiRaw !== null && typeof hiDpiRaw !== 'undefined') {
            params.set('enable_hidpi', String(normalizeBooleanSetting(hiDpiRaw, false)));
        }

        const aaRaw = (rfb && typeof rfb.antiAliasing !== 'undefined')
            ? rfb.antiAliasing
            : UI._readConfiguredSettingForSecondary('anti_aliasing');
        if (aaRaw !== null && typeof aaRaw !== 'undefined') {
            params.set('anti_aliasing', String(normalizeAntiAliasing(aaRaw, 0)));
        }

        const resizeRaw = rfb
            ? (rfb.resizeSession ? 'remote' : (rfb.scaleViewport ? 'scale' : 'off'))
            : UI.getSetting('resize');
        if (resizeRaw !== null && typeof resizeRaw !== 'undefined') {
            params.set('resize', normalizeResizeMode(resizeRaw, 'remote'));
        }

        const renderModeRaw = (rfb && typeof rfb._videoRenderingMode === 'string' && rfb._videoRenderingMode.trim() !== '')
            ? rfb._videoRenderingMode
            : UI._readConfiguredSettingForSecondary('video_rendering_mode');
        if (typeof renderModeRaw === 'string' && renderModeRaw.trim() !== '') {
            params.set('video_rendering_mode', renderModeRaw.trim());
        }

        const vqRaw = (rfb && typeof rfb.videoQuality !== 'undefined')
            ? rfb.videoQuality
            : UI._readConfiguredSettingForSecondary('video_quality');
        const vq = normalizeIntSetting(vqRaw, null, 0, 5);
        if (vq !== null) {
            params.set('video_quality', String(vq));
        }

        const webpRaw = (rfb && typeof rfb.enableWebP === 'boolean')
            ? rfb.enableWebP
            : UI._readConfiguredSettingForSecondary('enable_webp');
        if (webpRaw !== null && typeof webpRaw !== 'undefined') {
            params.set('enable_webp', String(normalizeBooleanSetting(webpRaw, true)));
        }

        return `${window.location.protocol}//${window.location.host}${basePath}screen.html?${params.toString()}`;
    },

    _restoreDesiredSecondaryMonitors(desired, mergeWithExisting = false) {
        if (!mergeWithExisting) {
            UI._saveBlockedDesiredSecondaries(null);
        }
        if (!desired || !desired.count || desired.count <= 0 || typeof window.open !== 'function') {
            return 0;
        }
        const autoPlacementEl = document.getElementById('noVNC_auto_placement');
        const autoPlacement = autoPlacementEl ? autoPlacementEl.checked : true;
        const screenDetails = autoPlacement ? UI.screenDetails : null;
        const restoredWindows = [];
        const nextLayout = new Map();
        const nextDims = new Map();
        if (mergeWithExisting && UI.savedMonitorLayout.size > 0) {
            const desiredPrimary = (desired.layout && desired.layout.primary &&
                Number.isFinite(desired.layout.primary.x) && Number.isFinite(desired.layout.primary.y))
                ? desired.layout.primary
                : null;
            const currentPrimary = UI.savedMonitorLayout.get('primary');
            const dx = (desiredPrimary && currentPrimary) ? Math.round(desiredPrimary.x - currentPrimary.x) : 0;
            const dy = (desiredPrimary && currentPrimary) ? Math.round(desiredPrimary.y - currentPrimary.y) : 0;
            for (const [k, v] of UI.savedMonitorLayout.entries()) {
                nextLayout.set(k, { x: v.x + dx, y: v.y + dy });
                const d = UI.savedMonitorDimensions.get(k);
                if (d) {
                    nextDims.set(k, { serverWidth: d.serverWidth, serverHeight: d.serverHeight });
                }
            }
        } else if (desired.layout && desired.layout.primary &&
            Number.isFinite(desired.layout.primary.x) && Number.isFinite(desired.layout.primary.y)) {
            nextLayout.set('primary', { x: desired.layout.primary.x, y: desired.layout.primary.y });
            if (Number.isFinite(desired.layout.primary.serverWidth) && desired.layout.primary.serverWidth > 0 &&
                Number.isFinite(desired.layout.primary.serverHeight) && desired.layout.primary.serverHeight > 0) {
                nextDims.set('primary', {
                    serverWidth: Math.round(desired.layout.primary.serverWidth),
                    serverHeight: Math.round(desired.layout.primary.serverHeight),
                });
            }
        }

        let openedCount = 0;
        let blocked = false;
        for (let i = 0; i < desired.count; i++) {
            const savedWin = (Array.isArray(desired.windows) && desired.windows[i]) ? desired.windows[i] : null;
            const newWindowId = uuidv4();
            const resolvedSaved = (savedWin && savedWin.targetBounds)
                ? resolveRestoredWindowBounds(
                    savedWin.targetBounds,
                    screenDetails,
                    null,
                    UI._getOpenWindowRects(screenDetails),
                    { isSecondary: true, isExtended: true }
                )
                : null;
            const bounds = resolvedSaved || UI._selectSecondaryWindowBounds(screenDetails);
            let features = 'popup=yes';
            if (bounds) {
                const l = Math.round(bounds.left);
                const t = Math.round(bounds.top);
                const w = Math.max(320, Math.round(bounds.innerWidth || bounds.width));
                const h = Math.max(240, Math.round(bounds.innerHeight || bounds.height));
                features = `popup=yes,left=${l},top=${t},width=${w},height=${h}`;
            }
            const url = UI._buildSecondaryUrl(newWindowId, autoPlacement ? bounds : null, true);
            const win = window.open(url, '_blank', features);
            if (!win) {
                blocked = true;
                UI.showStatus('Pop-up blocked — click anywhere or use Displays -> Add Monitor to restore secondary display.', 'warn', 4000);
                break;
            }
            openedCount++;
            UI.displayWindows.set(newWindowId, win);
            if (bounds) {
                const normalizedBounds = sanitizeSavedWindowBounds(bounds) || {
                    left: Math.round(bounds.left),
                    top: Math.round(bounds.top),
                    width: Math.max(320, Math.round(bounds.width)),
                    height: Math.max(240, Math.round(bounds.height)),
                };
                UI.windowTargetBounds.set(newWindowId, normalizedBounds);
                restoredWindows.push({ windowId: newWindowId, targetBounds: normalizedBounds });
            } else {
                restoredWindows.push({ windowId: newWindowId, targetBounds: null });
            }
            if (savedWin && desired.layout && Object.prototype.hasOwnProperty.call(desired.layout, savedWin.windowId) && nextLayout.has('primary')) {
                const pos = desired.layout[savedWin.windowId];
                if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
                    nextLayout.set(newWindowId, { x: pos.x, y: pos.y });
                    if (Number.isFinite(pos.serverWidth) && pos.serverWidth > 0 &&
                        Number.isFinite(pos.serverHeight) && pos.serverHeight > 0) {
                        nextDims.set(newWindowId, {
                            serverWidth: Math.round(pos.serverWidth),
                            serverHeight: Math.round(pos.serverHeight),
                        });
                    }
                }
            }
        }

        if (blocked) {
            const remainingWindows = Array.isArray(desired.windows)
                ? desired.windows.slice(openedCount)
                : [];
            const remainingCount = Math.max(desired.count - openedCount, remainingWindows.length);
            let blockedLayout = null;
            if (desired.layout) {
                blockedLayout = {};
                if (desired.layout.primary) {
                    blockedLayout.primary = desired.layout.primary;
                }
                for (const rem of remainingWindows) {
                    if (Object.prototype.hasOwnProperty.call(desired.layout, rem.windowId)) {
                        blockedLayout[rem.windowId] = desired.layout[rem.windowId];
                    }
                }
            }
            if (remainingCount > 0) {
                const prevOpened = mergeWithExisting && Array.isArray(desired.openedWindowIds)
                    ? desired.openedWindowIds : [];
                const prevCredited = mergeWithExisting && Array.isArray(desired.creditedWindowIds)
                    ? desired.creditedWindowIds : [];
                UI._saveBlockedDesiredSecondaries({
                    count: remainingCount,
                    windows: remainingWindows,
                    layout: blockedLayout,
                    openedWindowIds: [...prevOpened, ...restoredWindows.map(w => w.windowId)],
                    creditedWindowIds: prevCredited,
                });
                UI._armFirstGestureSecondaryRestore();
            }
        } else if (mergeWithExisting) {
            UI._saveBlockedDesiredSecondaries(null);
        }

        if (openedCount > 0) {
            if (nextLayout.has('primary') && nextLayout.size > 1) {
                UI.savedMonitorLayout = nextLayout;
                UI.savedMonitorDimensions = nextDims;
                UI._persistSavedMonitorLayout();
            }
            const remainingWindows = blocked && Array.isArray(desired.windows)
                ? desired.windows.slice(openedCount)
                : [];
            const existingDesired = mergeWithExisting ? UI._loadDesiredSecondaries() : null;
            const priorWindows = (existingDesired && Array.isArray(existingDesired.windows))
                ? existingDesired.windows.filter(w => w && UI.displayWindows.has(w.windowId) &&
                    !restoredWindows.some(rw => rw.windowId === w.windowId))
                : [];
            const mergedWindows = [...priorWindows, ...restoredWindows, ...remainingWindows];
            const preservedCount = mergeWithExisting
                ? Math.max(existingDesired?.count || 0, priorWindows.length + restoredWindows.length + (blocked ? Math.max(desired.count - openedCount, remainingWindows.length) : 0))
                : (blocked ? Math.max(desired.count, mergedWindows.length) : restoredWindows.length);
            let mergedLayoutObj = null;
            if (nextLayout.size > 1) {
                mergedLayoutObj = {};
                for (const [k, pos] of nextLayout.entries()) {
                    const d = nextDims.get(k);
                    mergedLayoutObj[k] = (d && d.serverWidth > 0 && d.serverHeight > 0)
                        ? { x: pos.x, y: pos.y, serverWidth: d.serverWidth, serverHeight: d.serverHeight }
                        : { x: pos.x, y: pos.y };
                }
            }
            if (blocked && desired.layout && mergedLayoutObj) {
                for (const rem of remainingWindows) {
                    if (Object.prototype.hasOwnProperty.call(desired.layout, rem.windowId)) {
                        mergedLayoutObj[rem.windowId] = desired.layout[rem.windowId];
                    }
                }
            }
            UI._writeDesiredSecondaries({
                count: preservedCount,
                windows: mergedWindows,
                layout: mergedLayoutObj || desired.layout,
                updatedAt: Date.now(),
            });
        }
        return openedCount;
    },

    _loadSavedServerScreens() {
        if (UI.savedServerScreens.primaryServerScreenId !== null || UI.savedServerScreens.knownServerScreenIds.length > 0) {
            return;
        }
        try {
            if (typeof window !== 'undefined' && window.sessionStorage) {
                const raw = window.sessionStorage.getItem(UI.SAVED_SERVER_SCREENS_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object') {
                        const pId = normalizeServerScreenId(parsed.primaryServerScreenId);
                        const known = sanitizeServerScreenIds(parsed.knownServerScreenIds);
                        UI.savedServerScreens = { primaryServerScreenId: pId, knownServerScreenIds: known };
                        if (pId !== null || known.length > 0) {
                            return;
                        }
                    }
                }
            }
        } catch (e) {
            Log.Debug('Failed to load saved server screens: ' + e);
        }
        const profile = UI._loadDisplayProfile();
        if (profile) {
            const pId = normalizeServerScreenId(profile.primaryServerScreenId);
            const known = sanitizeServerScreenIds(profile.knownServerScreenIds);
            if (pId !== null || known.length > 0) {
                UI.savedServerScreens = { primaryServerScreenId: pId, knownServerScreenIds: known };
            }
        }
    },

    _onServerScreensChanged(e) {
        const detail = e && e.detail ? e.detail : null;
        if (!detail) {
            return;
        }
        const pId = normalizeServerScreenId(detail.primaryServerScreenId);
        const known = sanitizeServerScreenIds(detail.knownServerScreenIds);
        UI.savedServerScreens = { primaryServerScreenId: pId, knownServerScreenIds: known };
        try {
            if (typeof window !== 'undefined' && window.sessionStorage) {
                if (pId !== null || known.length > 0) {
                    window.sessionStorage.setItem(UI.SAVED_SERVER_SCREENS_KEY, JSON.stringify(UI.savedServerScreens));
                } else {
                    window.sessionStorage.removeItem(UI.SAVED_SERVER_SCREENS_KEY);
                }
            }
        } catch (err) {
            Log.Debug('Failed to persist server screens: ' + err);
        }
        if (readLocalStorageItem(UI._getDisplayProfileKey())) {
            const profile = UI._loadDisplayProfile();
            if (profile) {
                profile.primaryServerScreenId = pId;
                profile.knownServerScreenIds = known;
                UI._writeDisplayProfile(profile);
            }
        }
    },

    _loadSavedMonitorLayout() {
        if (UI.savedMonitorLayout.size > 0) {
            return;
        }
        try {
            if (typeof window !== 'undefined' && window.sessionStorage) {
                const raw = window.sessionStorage.getItem(UI.SAVED_MONITOR_LAYOUT_KEY);
                if (raw) {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object') {
                        for (const [windowId, pos] of Object.entries(parsed)) {
                            if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
                                UI.savedMonitorLayout.set(windowId, { x: pos.x, y: pos.y });
                                if (Number.isFinite(pos.serverWidth) && pos.serverWidth > 0 &&
                                    Number.isFinite(pos.serverHeight) && pos.serverHeight > 0) {
                                    UI.savedMonitorDimensions.set(windowId, {
                                        serverWidth: Math.round(pos.serverWidth),
                                        serverHeight: Math.round(pos.serverHeight),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        } catch (e) {
            Log.Debug('Failed to load saved monitor layout: ' + e);
        }
    },

    _persistSavedMonitorLayout() {
        try {
            if (typeof window !== 'undefined' && window.sessionStorage) {
                if (UI.savedMonitorLayout.size > 1) {
                    const obj = {};
                    for (const [windowId, pos] of UI.savedMonitorLayout.entries()) {
                        const dims = UI.savedMonitorDimensions.get(windowId);
                        obj[windowId] = (dims && dims.serverWidth > 0 && dims.serverHeight > 0)
                            ? { x: pos.x, y: pos.y, serverWidth: dims.serverWidth, serverHeight: dims.serverHeight }
                            : { x: pos.x, y: pos.y };
                    }
                    window.sessionStorage.setItem(UI.SAVED_MONITOR_LAYOUT_KEY, JSON.stringify(obj));
                } else {
                    window.sessionStorage.removeItem(UI.SAVED_MONITOR_LAYOUT_KEY);
                }
            }
        } catch (e) {
            Log.Debug('Failed to persist monitor layout: ' + e);
        }
    },

    _saveMonitorLayout(screenPlan) {
        if (UI._restoringMonitorLayout || !screenPlan || !Array.isArray(screenPlan.screens) || screenPlan.screens.length <= 1) {
            return;
        }
        const nextLayout = new Map();
        const nextDims = new Map();
        for (let i = 0; i < screenPlan.screens.length; i++) {
            const screen = screenPlan.screens[i];
            const windowId = i === 0 ? 'primary' : UI.registeredWindows.get(screen.screenID);
            if (windowId && Number.isFinite(screen.x) && Number.isFinite(screen.y)) {
                nextLayout.set(windowId, { x: screen.x, y: screen.y });
                if (Number.isFinite(screen.serverWidth) && screen.serverWidth > 0 &&
                    Number.isFinite(screen.serverHeight) && screen.serverHeight > 0) {
                    nextDims.set(windowId, {
                        serverWidth: Math.round(screen.serverWidth),
                        serverHeight: Math.round(screen.serverHeight),
                    });
                }
            }
        }
        if (nextLayout.has('primary') && nextLayout.size > 1) {
            UI.savedMonitorLayout = nextLayout;
            UI.savedMonitorDimensions = nextDims;
            UI._persistSavedMonitorLayout();
            UI._saveDesiredSecondariesFromPlan(screenPlan, nextLayout);
        }
    },

    _pruneSavedMonitorLayout() {
        const activeWindowIds = new Set(['primary']);
        for (const windowId of UI.registeredWindows.values()) {
            if (windowId) {
                activeWindowIds.add(windowId);
            }
        }
        for (const windowId of UI._presence.getPendingAndReloadingIds()) {
            activeWindowIds.add(windowId);
        }
        for (const windowId of Array.from(UI.savedMonitorLayout.keys())) {
            if (!activeWindowIds.has(windowId)) {
                UI.savedMonitorLayout.delete(windowId);
                UI.savedMonitorDimensions.delete(windowId);
            }
        }
        UI._presence.pruneProbed(activeWindowIds);
        if (UI.savedMonitorLayout.size <= 1) {
            UI.savedMonitorLayout.clear();
            UI.savedMonitorDimensions.clear();
        } else {
            let minX = Number.MAX_SAFE_INTEGER;
            let minY = Number.MAX_SAFE_INTEGER;
            for (const pos of UI.savedMonitorLayout.values()) {
                minX = Math.min(minX, pos.x);
                minY = Math.min(minY, pos.y);
            }
            if (minX !== 0 || minY !== 0) {
                for (const pos of UI.savedMonitorLayout.values()) {
                    pos.x -= minX;
                    pos.y -= minY;
                }
            }
        }
        UI._persistSavedMonitorLayout();
        if (UI.rfb && !UI._restoringMonitorLayout &&
            !UI._presence.hasPendingTransitions()) {
            const screenPlan = UI.rfb.getScreenPlan();
            UI._saveDesiredSecondariesFromPlan(screenPlan, UI.savedMonitorLayout);
        }
    },

    _hasSavedLayoutForPlan(screenPlan) {
        UI._loadSavedMonitorLayout();
        if (!screenPlan || !Array.isArray(screenPlan.screens) || screenPlan.screens.length <= 1) {
            return false;
        }
        if (!UI.savedMonitorLayout.has('primary')) {
            return false;
        }
        for (let i = 1; i < screenPlan.screens.length; i++) {
            const windowId = UI.registeredWindows.get(screenPlan.screens[i].screenID);
            if (windowId && UI.savedMonitorLayout.has(windowId)) {
                return true;
            }
        }
        return false;
    },

    _applySavedMonitorLayout(screenPlan) {
        if (!screenPlan || !Array.isArray(screenPlan.screens) || screenPlan.screens.length === 0) {
            return false;
        }
        const layoutWithDims = new Map();
        for (const [windowId, pos] of UI.savedMonitorLayout.entries()) {
            const dims = UI.savedMonitorDimensions.get(windowId);
            layoutWithDims.set(
                windowId,
                (dims && dims.serverWidth > 0 && dims.serverHeight > 0)
                    ? { x: pos.x, y: pos.y, serverWidth: dims.serverWidth, serverHeight: dims.serverHeight }
                    : { x: pos.x, y: pos.y }
            );
        }
        const items = [];
        for (let i = 0; i < screenPlan.screens.length; i++) {
            const screen = screenPlan.screens[i];
            const windowKey = i === 0 ? 'primary' : UI.registeredWindows.get(screen.screenID);
            items.push({ windowKey, screen });
        }
        const res = reconstructSavedDesktopLayout(layoutWithDims, items);
        return res.matchedCount > 0 && res.allMatched;
    },

    _hasMonitorOverlap(screenPlan) {
        const screens = screenPlan && screenPlan.screens;
        if (!Array.isArray(screens) || screens.length <= 1) {
            return false;
        }
        for (let i = 0; i < screens.length; i++) {
            const a = screens[i];
            for (let j = i + 1; j < screens.length; j++) {
                const b = screens[j];
                if (a.x < b.x + b.serverWidth && a.x + a.serverWidth > b.x &&
                    a.y < b.y + b.serverHeight && a.y + a.serverHeight > b.y) {
                    return true;
                }
            }
        }
        return false;
    },

    _isMonitorLayoutContiguous(screenPlan) {
        const screens = screenPlan && screenPlan.screens;
        if (!Array.isArray(screens) || screens.length === 0) {
            return false;
        }
        if (UI._hasMonitorOverlap(screenPlan)) {
            return false;
        }
        let minX = Number.MAX_SAFE_INTEGER;
        let minY = Number.MAX_SAFE_INTEGER;
        for (let i = 0; i < screens.length; i++) {
            minX = Math.min(minX, screens[i].x);
            minY = Math.min(minY, screens[i].y);
        }
        if (minX !== 0 || minY !== 0) {
            return false;
        }
        if (screens.length === 1) {
            return true;
        }
        const visited = new Set([0]);
        const queue = [0];
        while (queue.length > 0) {
            const cur = queue.shift();
            const a = screens[cur];
            const aRight = a.x + a.serverWidth;
            const aBottom = a.y + a.serverHeight;
            for (let j = 0; j < screens.length; j++) {
                if (visited.has(j)) continue;
                const b = screens[j];
                const bRight = b.x + b.serverWidth;
                const bBottom = b.y + b.serverHeight;
                const hGap = Math.max(0, a.x - bRight, b.x - aRight);
                const vGap = Math.max(0, a.y - bBottom, b.y - aBottom);
                const vOverlap = Math.min(aBottom, bBottom) - Math.max(a.y, b.y);
                const hOverlap = Math.min(aRight, bRight) - Math.max(a.x, b.x);
                if ((hGap <= 2 && vOverlap >= 0) || (vGap <= 2 && hOverlap >= 0)) {
                    visited.add(j);
                    queue.push(j);
                }
            }
        }
        return visited.size === screens.length;
    },

    _centerMonitors() {
        const monitors = UI.sortedMonitors;
        if (!monitors.length) {
            return;
        }
        const { startLeft, startTop } = UI.getSizes(monitors);
        for (let i = 0; i < monitors.length; i++) {
            monitors[i].x += startLeft;
            monitors[i].y += startTop;
        }
    },

    _applyRestoredMonitors(screenPlan) {
        let maxRight = 0;
        let maxBottom = 0;
        for (let i = 0; i < screenPlan.screens.length; i++) {
            const s = screenPlan.screens[i];
            maxRight = Math.max(maxRight, s.x + s.serverWidth);
            maxBottom = Math.max(maxBottom, s.y + s.serverHeight);
        }
        screenPlan.serverWidth = maxRight;
        screenPlan.serverHeight = maxBottom;
        UI.initMonitors(screenPlan);
        UI._centerMonitors();
        UI.draw();
        if (UI.rfb) {
            UI.rfb.applyScreenPlan(screenPlan);
        }
    },

    setScreenPlan() {
        let monitors = UI.monitors
        let sortedMonitors = UI.sortedMonitors
        const { scale } = UI.multiMonitorSettings()
        const { top, left, width, height } = UI.getSizes(sortedMonitors)
        const screens = []
        for (var i = 0; i < monitors.length; i++) {
            var monitor = monitors[i];
            var a = sortedMonitors.find(el => el.id === monitor.id)
            screens.push({
                screenID: a.id,
                serverHeight: Math.round(a.h * scale),
                serverWidth: Math.round(a.w * scale),
                x: Math.round((a.x - left) * scale),
                y: Math.round((a.y - top) * scale)
            })
        }
        const screenPlan = {
            serverHeight: Math.round(height * scale),
            serverWidth: Math.round(width * scale),
            screens
        };
        if (UI._hasMonitorOverlap(screenPlan)) {
            const compactRects = screenPlan.screens.map(s => ({
                screen: s,
                x: s.x,
                y: s.y,
                w: s.serverWidth,
                h: s.serverHeight,
            }));
            compactMonitorRects(compactRects);
            let minX = Number.MAX_SAFE_INTEGER;
            let minY = Number.MAX_SAFE_INTEGER;
            for (const item of compactRects) {
                item.screen.x = Math.round(item.x);
                item.screen.y = Math.round(item.y);
                minX = Math.min(minX, item.screen.x);
                minY = Math.min(minY, item.screen.y);
            }
            let maxW = 0;
            let maxH = 0;
            for (const s of screenPlan.screens) {
                s.x -= minX;
                s.y -= minY;
                maxW = Math.max(maxW, s.x + s.serverWidth);
                maxH = Math.max(maxH, s.y + s.serverHeight);
            }
            screenPlan.serverWidth = maxW;
            screenPlan.serverHeight = maxH;
        }
        UI._saveMonitorLayout(screenPlan);
        if (UI.rfb) {
            UI.rfb.applyScreenPlan(screenPlan);
        }
    },

    displayMonitors() {
        const { canvas } = UI.multiMonitorSettings()

        // Remove any existing event listeners to avoid duplicates
        canvas.removeEventListener("mousedown", UI.monitorMouseDown, false)
        canvas.removeEventListener("mouseup", UI.monitorMouseUp, false)
        canvas.removeEventListener("mousemove", UI.monitorMouseMove, false)
        canvas.removeEventListener("touchstart", UI.monitorMouseDown, false)
        canvas.removeEventListener("touchend", UI.monitorMouseUp, false)
        canvas.removeEventListener("touchmove", UI.monitorMouseMove, false)

        canvas.addEventListener("mousedown", UI.monitorMouseDown, false)
        canvas.addEventListener("mouseup", UI.monitorMouseUp, false)
        canvas.addEventListener("mousemove", UI.monitorMouseMove, false)
        canvas.addEventListener("touchstart", UI.monitorMouseDown, false)
        canvas.addEventListener("touchend", UI.monitorMouseUp, false)
        canvas.addEventListener("touchmove", UI.monitorMouseMove, false)

        const screenPlan = UI.rfb ? UI.rfb.getScreenPlan() : null;
        if (screenPlan && UI._isMonitorLayoutContiguous(screenPlan)) {
            UI.initMonitors(screenPlan);
            UI._centerMonitors();
        } else {
            UI.recenter();
        }
        UI.draw()
    },



/* ------^-------
 *    /RESIZE
 * ==============
 * VIEW CLIPPING
 * ------v------*/

    // Update viewport clipping property for the connection. The normal
    // case is to get the value from the setting. There are special cases
    // for when the viewport is scaled or when a touch device is used.
    updateViewClip() {
        if (!UI.rfb) return;

        const scaling = UI.getSetting('resize') === 'scale';

        if (scaling) {
            // Can't be clipping if viewport is scaled to fit
            UI.forceSetting('view_clip', false);
            UI.rfb.clipViewport  = false;
        } else if (!hasScrollbarGutter) {
            // Some platforms have scrollbars that are difficult
            // to use in our case, so we always use our own panning
            UI.forceSetting('view_clip', true);
            UI.rfb.clipViewport = true;
        } else {
            UI.enableSetting('view_clip');
            UI.rfb.clipViewport = UI.getSetting('view_clip');
        }

        // Changing the viewport may change the state of
        // the dragging button
        UI.updateViewDrag();
    },

    /* ------^-------
    * /VIEW CLIPPING
    * ==============
    *  POINTER LOCK
    * ------v------*/

    updatePointerLockButton() {
        // Only show the button if the pointer lock API is properly supported
        // AND in fullscreen.
        if (
            UI.connected &&
            (document.pointerLockElement !== undefined ||
                document.mozPointerLockElement !== undefined)
        ) {
            UI.showControlInput("noVNC_setting_pointer_lock");
            UI.showControlInput("noVNC_game_mode_button");
        } else {
            UI.hideControlInput("noVNC_setting_pointer_lock");
            UI.hideControlInput("noVNC_game_mode_button");
        }
    },

    togglePointerLock() {
        if (!supportsPointerLock()) {
            UI.showStatus('Your browser does not support pointer lock.', 'info', 1500, true);
            //force pointer lock in UI to false and disable control
            UI.forceSetting('pointer_lock', false, true);
        } else {
            UI.rfb.pointerLock = !UI.rfb.pointerLock;
            if (UI.getSetting('pointer_lock') !== UI.rfb.pointerLock) {
                UI.forceSetting('pointer_lock', UI.rfb.pointerLock, false);
            }
        }
    },

    toggleRelativePointer(event=null, forcedToggleValue=null) {
        if (!supportsPointerLock()) {
            UI.showStatus('Your browser does not support pointer lock.', 'info', 1500, true);
            return;
        }

        var togglePosition = !UI.rfb.pointerRelative;

        if (UI.rfb.pointerLock !== togglePosition) {
            UI.rfb.pointerLock = togglePosition;
        }
        if (UI.rfb.pointerRelative !== togglePosition) {
            UI.rfb.pointerRelative = togglePosition;
        }

        if (togglePosition) {
            document.getElementById('noVNC_game_mode_button').classList.add("noVNC_selected");
        } else {
            document.getElementById('noVNC_game_mode_button').classList.remove("noVNC_selected");
            UI.forceSetting('pointer_lock', false, false);
        }

        UI.sendMessage('enable_game_mode', togglePosition);
        UI.sendMessage('enable_pointer_lock', togglePosition);

    },

/* ------^-------
 * /VIEW CLIPPING
 * ==============
 *    VIEWDRAG
 * ------v------*/

    toggleViewDrag() {
        if (!UI.rfb) return;

        UI.rfb.dragViewport = !UI.rfb.dragViewport;
        UI.updateViewDrag();
    },

    updateViewDrag() {
        if (!UI.connected) return;

        const viewDragButton = document.getElementById('noVNC_view_drag_button');

        if (!UI.rfb.clipViewport && UI.rfb.dragViewport) {
            // We are no longer clipping the viewport. Make sure
            // viewport drag isn't active when it can't be used.
            UI.rfb.dragViewport = false;
        }

        if (UI.rfb.dragViewport) {
            viewDragButton.classList.add("noVNC_selected");
        } else {
            viewDragButton.classList.remove("noVNC_selected");
        }

        if (UI.rfb.clipViewport) {
            UI.showControlInput('noVNC_view_drag_button');
        } else {
            UI.hideControlInput('noVNC_view_drag_button');
        }
    },

/* ------^-------
 *   /VIEWDRAG
 * ==============
 *    QUALITY
 * ------v------*/

    updateQuality(fps) {
        let present_mode = parseInt(UI.getSetting('video_quality'));
        let enable_qoi = false;
        const imageMode = parseInt(UI.getSetting(UI_SETTINGS.STREAM_MODE)) === encodings.pseudoEncodingStreamingModeJpegWebp;

        const forceFramerate = (fps) => {
            UI.forceSetting('framerate_image_mode', fps);
            UI.forceSetting('framerate_streaming_mode', fps, false);
            WebUtil.writeSetting('framerate', fps);
        };

        // video_quality preset values
        switch (present_mode) {
            case 10: //custom
                UI.enableSetting('dynamic_quality_min');
                UI.enableSetting('dynamic_quality_max');
                UI.enableSetting('treat_lossless');
                UI.enableSetting('video_time');
                UI.enableSetting('video_area');
                UI.enableSetting('max_video_resolution_x');
                UI.enableSetting('max_video_resolution_y');
                UI.enableSetting('jpeg_video_quality');
                UI.enableSetting('webp_video_quality');
                UI.enableSetting('framerate_image_mode');
                UI.enableSetting('video_scaling');
                UI.enableSetting('video_out_time');
                break;
            case 5: //lossless
                enable_qoi = true;
                fps = (fps && Number.isFinite(fps)) ? fps : FPS.MAX;
                UI.forceSetting('dynamic_quality_min', 9);
                UI.forceSetting('dynamic_quality_max', 9);
                forceFramerate(fps);
                UI.forceSetting('treat_lossless', 9);
                UI.forceSetting('video_time', 100);
                UI.forceSetting('video_area', 100);
                UI.forceSetting('max_video_resolution_x', 1920);
                UI.forceSetting('max_video_resolution_y', 1080);
                UI.forceSetting('jpeg_video_quality', 9);
                UI.forceSetting('webp_video_quality', 9);
                UI.forceSetting('video_scaling', 0);
                UI.forceSetting('video_out_time', 3);
                break;
            case 4: //extreme
                fps = (fps && Number.isFinite(fps)) ? fps : FPS.MAX;
                UI.forceSetting('dynamic_quality_min', 8);
                UI.forceSetting('dynamic_quality_max', 9);
                forceFramerate(fps);
                UI.forceSetting('treat_lossless', 9);
                UI.forceSetting('video_time', 100);
                UI.forceSetting('video_area', 100);
                UI.forceSetting('max_video_resolution_x', 1920);
                UI.forceSetting('max_video_resolution_y', 1080);
                UI.forceSetting('jpeg_video_quality', 9);
                UI.forceSetting('webp_video_quality', 9);
                UI.forceSetting('video_scaling', 0);
                UI.forceSetting('video_out_time', 3);
                break;
            case 3: // high
                fps = (fps && Number.isFinite(fps)) ? fps : FPS.MAX;
                UI.forceSetting('jpeg_video_quality', 8);
                UI.forceSetting('webp_video_quality', 8);
                UI.forceSetting('dynamic_quality_min', 7);
                UI.forceSetting('dynamic_quality_max', 9);
                UI.forceSetting('max_video_resolution_x', 1920);
                UI.forceSetting('max_video_resolution_y', 1080);
                forceFramerate(fps);
                UI.forceSetting('treat_lossless', 8);
                UI.forceSetting('video_time', 5);
                UI.forceSetting('video_area', 65);
                UI.forceSetting('video_scaling', 0);
                UI.forceSetting('video_out_time', 3);
                break;
            case 1: // low, resolution capped at 720p keeping aspect ratio
                fps = (fps && Number.isFinite(fps)) ? fps : FPS.MIN;
                UI.forceSetting('jpeg_video_quality', 5);
                UI.forceSetting('webp_video_quality', 4);
                UI.forceSetting('dynamic_quality_min', 3);
                UI.forceSetting('dynamic_quality_max', 7);
                UI.forceSetting('max_video_resolution_x', 960);
                UI.forceSetting('max_video_resolution_y', 540);
                forceFramerate(fps);
                UI.forceSetting('treat_lossless', 7);
                UI.forceSetting('video_time', 5);
                UI.forceSetting('video_area', 65);
                UI.forceSetting('video_scaling', 0);
                UI.forceSetting('video_out_time', 3);
                break;
            case 2: // medium
            case 0: // static resolution, but same settings as medium
            default:
                fps = (fps && Number.isFinite(fps)) ? fps : FPS.MIN;
                forceFramerate(fps);
                UI.forceSetting('jpeg_video_quality', 7);
                UI.forceSetting('webp_video_quality', 7);
                UI.forceSetting('dynamic_quality_min', 4);
                UI.forceSetting('dynamic_quality_max', 9);
                UI.forceSetting('max_video_resolution_x', 960);
                UI.forceSetting('max_video_resolution_y', 540);
                UI.forceSetting('treat_lossless', 7);
                UI.forceSetting('video_time', 5);
                UI.forceSetting('video_area', 65);
                UI.forceSetting('video_scaling', 0);
                UI.forceSetting('video_out_time', 3);
                break;
        }

        if (UI.rfb) {
            UI.setConnectionQualityValues();

            UI.rfb.enableQOI = enable_qoi;

            // Gracefully update settings server side
            UI.rfb.updateConnectionSettings();
        }
    },

/* ------^-------
 *   /QUALITY
 * ==============
 *  COMPRESSION
 * ------v------*/

    updateCompression() {
        if (!UI.rfb) return;

        UI.rfb.compressionLevel = parseInt(UI.getSetting('compression'));
    },

    updateVideoRenderingMode() {
        const mode = UI.getSetting('video_rendering_mode');
        Log.Info('Video rendering mode changed to: ', mode);
        UI.saveSetting('video_rendering_mode');
        // Reconnect to apply the new rendering mode
        if (UI.connected) {
            UI.forceReconnect = true;
            UI.disconnect();
        }
    },



/* ------^-------
 *  /COMPRESSION
 * ==============
 *  MOUSE AND KEYBOARD
 * ------v------*/

    updateShortcutTranslation() {
        UI.rfb.translateShortcuts = UI.getSetting('translate_shortcuts');
    },

    toggleKeyboardControls() {
        if (UI.getSetting('virtual_keyboard_visible')) {
            UI.showKeyboardControls();
        } else {
            UI.hideKeyboardControls();
        }
    },

    toggleIMEMode() {
        if (UI.rfb) {
            if (UI.getSetting('enable_ime')) {
                UI.rfb.keyboard.enableIME = true;
            } else {
                UI.rfb.keyboard.enableIME = false;
            }
        }
    },

    updateTouchMode() {
        if (UI.rfb) {
            UI.rfb.touchMode = UI.getSetting('touch_mode');
        }
    },

    updateAutoKeyboard() {
        if (UI.rfb)
            UI.rfb.autoKeyboard = UI.getSetting('auto_keyboard');
    },

    toggleWebRTC() {
        if (UI.rfb) {
            if (typeof RTCPeerConnection === 'undefined') {
                UI.showStatus('This browser does not support WebRTC UDP Data Channels.', 'warn', 5000, true);
                return;
            }

            if (UI.getSetting('enable_webrtc')) {
                UI.rfb.enableWebRTC = true;
            } else {
                UI.rfb.enableWebRTC = false;
            }
            UI.updateQuality();
        }
    },

    enableHiDpi() {
        if (UI.rfb) {
            UI.rfb.enableHiDpi = normalizeBooleanSetting(UI.getSetting('enable_hidpi'), false);
            UI.applyResizeMode();
        } else {
            UI._saveDisplaySettingsToProfile();
        }
    },

    showKeyboardControls() {
        UI.loadKeyboardControlAssets()
            .catch(err => Log.Error(`Couldn't load keyboard control assets: ${err}`));
        document.getElementById('noVNC_keyboard_control').classList.add("is-visible");
    },

    hideKeyboardControls() {
        document.getElementById('noVNC_keyboard_control').classList.remove("is-visible");
    },

    showVirtualKeyboard() {
        const input = document.getElementById('noVNC_keyboardinput');

        if (document.activeElement == input || !UI.rfb) return;

        if (UI.getSetting('virtual_keyboard_visible')) {
            document.getElementById('noVNC_keyboard_control_handle')
                .classList.add("noVNC_selected");
        }

        input.focus();

        try {
            const l = input.value.length;
            // Move the caret to the end
            input.setSelectionRange(l, l);
        } catch (err) {
            // setSelectionRange is undefined in Google Chrome
        }

        // ensure that the hidden input used for showing the virutal keyboard
        // does not steal focus if the user has closed it manually
        document.querySelector("canvas").addEventListener("touchstart", () => {
            if (document.activeElement === input) {
                input.blur();
            }
        }, { once: true });
    },

    hideVirtualKeyboard() {
        const input = document.getElementById('noVNC_keyboardinput');

        if (document.activeElement != input || !UI.rfb) return;

        if (UI.getSetting('virtual_keyboard_visible')) {
            document.getElementById('noVNC_keyboard_control_handle')
                .classList.remove("noVNC_selected");
        }

        input.blur();
    },

    toggleVirtualKeyboard() {
        if (document.getElementById('noVNC_keyboard_button')
            .classList.contains("noVNC_selected")) {
            UI.hideVirtualKeyboard();
        } else {
            UI.showVirtualKeyboard();
        }
    },

    onTextInputFocus(event) {
        const autoKeyboardPopUp = UI.getSetting('auto_keyboard');

        Log.Debug("Server text input focus: " + (event.detail.focused ? "gained" : "lost") +
            (isTouchDevice ? "" : " (ignored: not a touch device)") +
            (autoKeyboardPopUp ? "" : " (disabled)") +
            (UI.textInputSuppressed ? " (suppressed)" : ""));

        if (!isTouchDevice)
            return;

        clearTimeout(UI.textInputFocusHideTimeout);
        UI.textInputFocusHideTimeout = null;

        if (event.detail.focused) {
            if (event.detail.tapped)
                UI.textInputSuppressed = false;

            if (UI.textInputSuppressed || !autoKeyboardPopUp)
                return;

            UI.textInputCaret = event.detail.caret;

            if (!(isIOS() && UI.rfb.nativeTouchActive))
                UI.showVirtualKeyboard();

            UI.updateTextInputPan();

            if (window.visualViewport && !UI.textInputViewportHandler) {
                UI.textInputViewportHandler = () => UI.updateTextInputPan();
                window.visualViewport.addEventListener('resize', UI.textInputViewportHandler);
            }
        } else {
            UI.textInputSuppressed = false;

            UI.textInputFocusHideTimeout = setTimeout(() => {
                UI.textInputFocusHideTimeout = null;
                UI.clearTextInputPan();
                UI.hideVirtualKeyboard();
            }, 400);
        }
    },

    updateTextInputPan() {
        if (!UI.rfb || !UI.textInputCaret)
            return;

        const caret = UI.textInputCaret;
        const pos = UI.rfb.remoteToClientPos(caret.x, caret.y + caret.h);
        if (!pos) return;

        const visibleHeight = window.visualViewport ? window.visualViewport.height : document.documentElement.clientHeight;
        const margin = 40;
        const caretBottom = pos.y + UI.textInputPanY;
        let pan = caretBottom + margin - visibleHeight;
        if (pan < 0)
            pan = 0;

        UI.setTextInputPan(pan);
    },

    setTextInputPan(pan) {
        UI.textInputPanY = pan;
        const container = document.getElementById('noVNC_container');
        container.style.transition = 'transform 0.2s ease-out';
        container.style.transform = pan ? 'translateY(' + (-pan) + 'px)' : '';
    },

    clearTextInputPan() {
        UI.textInputCaret = null;
        if (UI.textInputPanY !== 0)
            UI.setTextInputPan(0);

        if (UI.textInputViewportHandler) {
            window.visualViewport.removeEventListener('resize', UI.textInputViewportHandler);
            UI.textInputViewportHandler = null;
        }
    },

    onfocusVirtualKeyboard(event) {
        document.getElementById('noVNC_keyboard_button')
            .classList.add("noVNC_selected");
        if (UI.rfb) {
            UI.rfb.focusOnClick = false;
        }
    },

    onblurVirtualKeyboard(event) {
        document.getElementById('noVNC_keyboard_button')
            .classList.remove("noVNC_selected");

        if (UI.getSetting('virtual_keyboard_visible')) {
            document.getElementById('noVNC_keyboard_control_handle')
                .classList.remove("noVNC_selected");
        }

        if (UI.rfb) {
            UI.rfb.focusOnClick = true;
        }

        if (UI.textInputCaret !== null)
            UI.textInputSuppressed = true;

        UI.clearTextInputPan();
    },

    keepVirtualKeyboard(event) {
        const input = document.getElementById('noVNC_keyboardinput');

        // Only prevent focus change if the virtual keyboard is active
        if (document.activeElement != input) {
            return;
        }

        // Only allow focus to move to other elements that need
        // focus to function properly
        if (event.target.form !== undefined) {
            switch (event.target.type) {
                case 'text':
                case 'email':
                case 'search':
                case 'password':
                case 'tel':
                case 'url':
                case 'textarea':
                case 'select-one':
                case 'select-multiple':
                    return;
            }
        }

        event.preventDefault();
    },

/* ------^-------
 *   /KEYBOARD
 * ==============
 *   EXTRA KEYS
 * ------v------*/

    openExtraKeys() {
        UI.closeAllPanels();
        UI.openControlbar();

        document.getElementById('noVNC_modifiers')
            .classList.add("noVNC_open");
        document.getElementById('noVNC_toggle_extra_keys_button')
            .classList.add("noVNC_selected");
    },

    disableSoftwareKeyboard() {
        document.querySelector("#noVNC_keyboard_button").disabled = true;
    },

    enableSoftwareKeyboard() {
        document.querySelector("#noVNC_keyboard_button").disabled = false;
    },

    closeExtraKeys() {
        document.getElementById('noVNC_modifiers')
            .classList.remove("noVNC_open");
        document.getElementById('noVNC_toggle_extra_keys_button')
            .classList.remove("noVNC_selected");
    },

    toggleExtraKeys(e) {
        if (!UI.isControlPanelItemClick(e)) {
            return false;
        }

        if (document.getElementById('noVNC_modifiers').classList.contains("noVNC_open")) {
            UI.closeExtraKeys();
        } else  {
            UI.openExtraKeys();
        }
    },

    sendEsc() {
        UI.sendKey(KeyTable.XK_Escape, "Escape");
    },

    sendTab() {
        UI.sendKey(KeyTable.XK_Tab, "Tab");
    },

    toggleCtrl() {
        const btn = document.getElementById('noVNC_toggle_ctrl_button');
        if (btn.classList.contains("noVNC_selected")) {
            UI.sendKey(KeyTable.XK_Control_L, "ControlLeft", false);
            btn.classList.remove("noVNC_selected");
        } else {
            UI.sendKey(KeyTable.XK_Control_L, "ControlLeft", true);
            btn.classList.add("noVNC_selected");
        }

        document.querySelector(".keyboard-controls .button.ctrl").classList.toggle("selected");
    },

    toggleWindows() {
        const btn = document.getElementById('noVNC_toggle_windows_button');
        if (btn.classList.contains("noVNC_selected")) {
            UI.sendKey(KeyTable.XK_Super_L, "MetaLeft", false);
            btn.classList.remove("noVNC_selected");
        } else {
            UI.sendKey(KeyTable.XK_Super_L, "MetaLeft", true);
            btn.classList.add("noVNC_selected");
        }

        document.querySelector(".keyboard-controls .button.windows").classList.toggle("selected");
    },

    toggleAlt() {
        const btn = document.getElementById('noVNC_toggle_alt_button');
        if (btn.classList.contains("noVNC_selected")) {
            UI.sendKey(KeyTable.XK_Alt_L, "AltLeft", false);
            btn.classList.remove("noVNC_selected");
        } else {
            UI.sendKey(KeyTable.XK_Alt_L, "AltLeft", true);
            btn.classList.add("noVNC_selected");
        }

        document.querySelector(".keyboard-controls .button.alt").classList.toggle("selected");
    },

    sendCtrlAltDel() {
        UI.rfb.sendCtrlAltDel();
        // See below
        UI.rfb.focus();
        UI.idleControlbar();
    },

    sendKey(keysym, code, down) {
        UI.rfb.sendKey(keysym, code, down);

        // Move focus to the screen in order to be able to use the
        // keyboard right after these extra keys.
        // The exception is when a virtual keyboard is used, because
        // if we focus the screen the virtual keyboard would be closed.
        // In this case we focus our special virtual keyboard input
        // element instead.
        if (document.getElementById('noVNC_keyboard_button')
            .classList.contains("noVNC_selected")) {
            document.getElementById('noVNC_keyboardinput').focus();
        } else {
            UI.rfb.focus();
        }
        // fade out the controlbar to highlight that
        // the focus has been moved to the screen
        UI.idleControlbar();
    },

/* ------^-------
 *   /EXTRA KEYS
 * ==============
 *     MISC
 * ------v------*/

    updateViewOnly() {
        if (!UI.rfb) return;
        UI.rfb.viewOnly = UI.getSetting('view_only');

        // Hide input related buttons in view only mode
        if (UI.rfb.viewOnly) {
            UI.hideControlInput("noVNC_keyboard_button");
            UI.hideControlInput("noVNC_toggle_extra_keys_button");
            UI.hideControlInput("noVNC_clipboard_button");
            UI.hideControlInput("noVNC_game_mode_button");
        } else {
            UI.showControlInput("noVNC_keyboard_button");
            UI.showControlInput("noVNC_toggle_extra_keys_button");
            UI.showControlInput("noVNC_clipboard_button");
            UI.showControlInput("noVNC_game_mode_button");
        }
    },

    updateShowDotCursor() {
        if (!UI.rfb) return;
        UI.rfb.showDotCursor = UI.getSetting('show_dot');
    },

    updateLogging() {
        WebUtil.initLogging(UI.getSetting('logging'));
    },

    updateDesktopName(e) {
        UI.desktopName = e.detail.name;
        // Display the desktop name in the document title
        document.title = e.detail.name + " - " + PAGE_TITLE;
    },

    inputLockChanged(e) {
        var pointer_lock_el = document.getElementById("noVNC_setting_pointer_lock");
        var pointer_rel_el = document.getElementById("noVNC_game_mode_button");

        if (e.detail.pointer) {
            pointer_lock_el.checked = true;
            UI.sendMessage('enable_pointer_lock', true);
            UI.closeControlbar();
            UI.showStatus('Press Esc Key to Exit Pointer Lock Mode', 'warn', 5000, true);
        } else {
            //If in game mode
            if (UI.rfb.pointerRelative) {
                UI.showStatus('Game Mode paused, click on screen to resume Game Mode.', 'warn', 5000, true);
            } else {
                UI.forceSetting('pointer_lock', false, false);
                document.getElementById('noVNC_game_mode_button')
                .classList.remove("noVNC_selected");
                UI.sendMessage('enable_pointer_lock', false);
            }
        }
    },

    onGameModeForced() {
        if (!UI.rfb.pointerRelative) {
            // Set the mode but do NOT call requestPointerLock() — browsers require a
            // user gesture for that. Setting pointerRelative=true is enough: rfb.js
            // will re-request pointer lock on the next click via _setLastActive().
            UI.rfb.pointerRelative = true;
            document.getElementById('noVNC_game_mode_button').classList.add("noVNC_selected");
            UI.showStatus('Game Mode required by this session. Click anywhere to engage.', 'warn', 5000, true);
        }
    },

    inputLockError(e) {
        UI.showStatus('Unable to enter pointer lock mode.', 'warn', 5000, true);
        UI.rfb.pointerRelative = false;

        document.getElementById('noVNC_game_mode_button').classList.remove("noVNC_selected");
        UI.forceSetting('pointer_lock', false, false);

        UI.sendMessage('enable_game_mode', false);
        UI.sendMessage('enable_pointer_lock', false);
    },

    bell(e) {
        if (WebUtil.getConfigVar('bell', 'on') === 'on') {
            const promise = document.getElementById('noVNC_bell').play();
            // The standards disagree on the return value here
            if (promise) {
                promise.catch((e) => {
                    if (e.name === "NotAllowedError") {
                        // Ignore when the browser doesn't let us play audio.
                        // It is common that the browsers require audio to be
                        // initiated from a user action.
                    } else {
                        Log.Error("Unable to play bell: " + e);
                    }
                });
            }
        }
    },

    _applyInitialRelativePosition(screenPlan, detail) {
        if (!detail || detail.reattach || detail.unregistered || !detail.screenID ||
            !Number.isFinite(detail.left) || !Number.isFinite(detail.top) ||
            !screenPlan || !Array.isArray(screenPlan.screens) || screenPlan.screens.length <= 1) {
            return;
        }
        const current = screenPlan.screens.findIndex(el => el.screenID === detail.screenID);
        if (current <= 0) {
            return;
        }
        const pFallback = (UI.screenDetails && UI.screenDetails.currentScreen) ||
            (typeof window !== 'undefined' ? window.screen : null);
        const pRect = UI._getWindowRect(window, pFallback);
        if (!pRect) {
            return;
        }
        const { left: pLeft, top: pTop, width: pWidth, height: pHeight } = pRect;
        if (detail.width > 0 && detail.height > 0) {
            const secCenterX = detail.left + (detail.width / 2);
            const secCenterY = detail.top + (detail.height / 2);
            if (secCenterX >= pLeft && secCenterX <= (pLeft + pWidth) &&
                secCenterY >= pTop && secCenterY <= (pTop + pHeight)) {
                return;
            }
        }
        const dx = detail.left - pLeft;
        const dy = detail.top - pTop;
        if (Math.abs(dx) < 50 && Math.abs(dy) < 50) {
            return;
        }

        const primaryScreen = screenPlan.screens[0];
        const secScreen = screenPlan.screens[current];
        const coordScale = (UI.rfb && UI.rfb.enableHiDpi)
            ? (primaryScreen.pixelRatio || window.devicePixelRatio || 1)
            : 1;

        const normDx = Math.abs(dx) / pWidth;
        const normDy = Math.abs(dy) / pHeight;
        const existingRects = [];
        for (let i = 0; i < screenPlan.screens.length; i++) {
            if (i === current) {
                continue;
            }
            const s = screenPlan.screens[i];
            existingRects.push({
                screen: s,
                x: s.x,
                y: s.y,
                w: s.serverWidth,
                h: s.serverHeight,
            });
        }

        let rawX;
        let rawY;
        if (normDx >= normDy) {
            const desiredY = Math.abs(dy) < pHeight * 0.5
                ? primaryScreen.y
                : (primaryScreen.y + Math.round(dy * coordScale));
            const targetMidY = desiredY + secScreen.serverHeight / 2;
            let anchor = primaryScreen;
            let bestDist = Infinity;
            for (const item of existingRects) {
                const s = item.screen;
                const dY = targetMidY < s.y ? (s.y - targetMidY)
                    : (targetMidY > s.y + s.serverHeight ? (targetMidY - (s.y + s.serverHeight)) : 0);
                const edgeBias = dx < 0 ? s.x : -(s.x + s.serverWidth);
                const score = dY * 10000 + edgeBias;
                if (score < bestDist) {
                    bestDist = score;
                    anchor = s;
                }
            }
            rawX = dx < 0 ? (anchor.x - secScreen.serverWidth) : (anchor.x + anchor.serverWidth);
            const minOverlapY = Math.min(1, anchor.serverHeight, secScreen.serverHeight);
            rawY = Math.max(anchor.y - secScreen.serverHeight + minOverlapY,
                            Math.min(anchor.y + anchor.serverHeight - minOverlapY, desiredY));
        } else {
            const desiredX = Math.abs(dx) < pWidth * 0.5
                ? primaryScreen.x
                : (primaryScreen.x + Math.round(dx * coordScale));
            const targetMidX = desiredX + secScreen.serverWidth / 2;
            let anchor = primaryScreen;
            let bestDist = Infinity;
            for (const item of existingRects) {
                const s = item.screen;
                const dX = targetMidX < s.x ? (s.x - targetMidX)
                    : (targetMidX > s.x + s.serverWidth ? (targetMidX - (s.x + s.serverWidth)) : 0);
                const edgeBias = dy < 0 ? s.y : -(s.y + s.serverHeight);
                const score = dX * 10000 + edgeBias;
                if (score < bestDist) {
                    bestDist = score;
                    anchor = s;
                }
            }
            rawY = dy < 0 ? (anchor.y - secScreen.serverHeight) : (anchor.y + anchor.serverHeight);
            const minOverlapX = Math.min(1, anchor.serverWidth, secScreen.serverWidth);
            rawX = Math.max(anchor.x - secScreen.serverWidth + minOverlapX,
                            Math.min(anchor.x + anchor.serverWidth - minOverlapX, desiredX));
        }
        const secRect = {
            screen: secScreen,
            x: rawX,
            y: rawY,
            w: secScreen.serverWidth,
            h: secScreen.serverHeight,
        };
        const allRects = [...existingRects, secRect];
        compactMonitorRects(allRects);
        for (const item of allRects) {
            item.screen.x = Math.round(item.x);
            item.screen.y = Math.round(item.y);
        }

        let minX = Number.MAX_SAFE_INTEGER;
        let minY = Number.MAX_SAFE_INTEGER;
        for (let i = 0; i < screenPlan.screens.length; i++) {
            minX = Math.min(minX, screenPlan.screens[i].x);
            minY = Math.min(minY, screenPlan.screens[i].y);
        }
        if (minX !== 0 || minY !== 0) {
            for (let i = 0; i < screenPlan.screens.length; i++) {
                screenPlan.screens[i].x -= minX;
                screenPlan.screens[i].y -= minY;
            }
        }
    },

    _isAwaitingSecondaryScreens(screenPlan) {
        if (!UI.rfb || !screenPlan || !Array.isArray(screenPlan.screens)) {
            return false;
        }
        return (UI.rfb._expectedSecondaryScreens > 0 &&
            (screenPlan.screens.length - 1) < UI.rfb._expectedSecondaryScreens) ||
            screenPlan.screens.length < UI.savedMonitorLayout.size;
    },

    screenRegistered(e) {
        console.log('screen registered')

        // Get the current screen plan
        // When a new display is added, it is defaulted to be placed to the far right relative to existing displays and to the top
        if (UI.rfb) {
            const detail = e && e.detail ? e.detail : null;
            if (detail && detail.windowId) {
                UI._presence.markRegistered(detail.windowId);
            }
            if (detail && detail.windowId && !detail.reattach && !detail.unregistered &&
                UI._blockedDesiredSecondaries && UI._blockedDesiredSecondaries.count > 0) {
                const blocked = UI._blockedDesiredSecondaries;
                const openedIds = Array.isArray(blocked.openedWindowIds) ? blocked.openedWindowIds : [];
                const creditedIds = Array.isArray(blocked.creditedWindowIds) ? blocked.creditedWindowIds : [];
                if (!openedIds.includes(detail.windowId) && !creditedIds.includes(detail.windowId)) {
                    creditedIds.push(detail.windowId);
                    blocked.creditedWindowIds = creditedIds;
                    blocked.count = Math.max(0, blocked.count - 1);
                    if (Array.isArray(blocked.windows) && blocked.windows.length > 0) {
                        const shiftedWin = blocked.windows.shift();
                        if (shiftedWin && shiftedWin.windowId && blocked.layout) {
                            delete blocked.layout[shiftedWin.windowId];
                        }
                    }
                    UI._saveBlockedDesiredSecondaries(blocked.count === 0 ? null : blocked);
                }
            }
            if (detail && detail.unregistered) {
                UI._pruneSavedMonitorLayout();
            }

            let screenPlan = UI.rfb.getScreenPlan();
            const isEmptyRefresh = !detail || (!detail.screenID && !detail.unregistered);
            const detailWindowId = (detail && detail.windowId) ||
                (detail && detail.screenID ? UI.registeredWindows.get(detail.screenID) : null);
            const hasSavedForDetail =
                ((detail && !detail.unregistered &&
                  (detail.reattach || (detailWindowId && UI.savedMonitorLayout.has(detailWindowId)))) ||
                 isEmptyRefresh);
            const stillAwaitingMore = UI._isAwaitingSecondaryScreens(screenPlan);
            if (hasSavedForDetail && UI._hasSavedLayoutForPlan(screenPlan)) {
                const allSaved = UI._applySavedMonitorLayout(screenPlan);
                const contiguous = UI._isMonitorLayoutContiguous(screenPlan);
                if (allSaved && contiguous) {
                    UI._restoringMonitorLayout = true;
                    try {
                        UI._applyRestoredMonitors(screenPlan);
                    } finally {
                        UI._restoringMonitorLayout = false;
                    }
                    if (!stillAwaitingMore) {
                        const dimsMatchSaved = screenPlan.screens.every((scr, idx) => {
                            const wid = idx === 0 ? 'primary' : UI.registeredWindows.get(scr.screenID);
                            const savedDim = wid ? UI.savedMonitorDimensions.get(wid) : null;
                            return !savedDim ||
                                (savedDim.serverWidth === scr.serverWidth && savedDim.serverHeight === scr.serverHeight);
                        });
                        if ((isEmptyRefresh || dimsMatchSaved) && !UI._presence.hasPendingTransitions()) {
                            UI._saveMonitorLayout(screenPlan);
                        } else {
                            UI._saveDisplayProfileFromPlan(screenPlan, UI.savedMonitorLayout);
                        }
                    }
                } else {
                    UI._restoringMonitorLayout = stillAwaitingMore;
                    try {
                        UI.updateMonitors(screenPlan);
                    } finally {
                        UI._restoringMonitorLayout = false;
                    }
                }
            } else if (!isEmptyRefresh || !stillAwaitingMore) {
                UI._applyInitialRelativePosition(screenPlan, detail);
                if (UI._isMonitorLayoutContiguous(screenPlan)) {
                    UI._applyRestoredMonitors(screenPlan);
                    if (!stillAwaitingMore) {
                        if (!UI._presence.hasPendingTransitions()) {
                            if (screenPlan.screens.length > 1) {
                                UI._saveMonitorLayout(screenPlan);
                            } else {
                                UI._saveDisplayProfileFromPlan(screenPlan, UI.savedMonitorLayout);
                            }
                        }
                    } else if (detail && detail.windowId && !detail.unregistered) {
                        for (let i = 0; i < screenPlan.screens.length; i++) {
                            const scr = screenPlan.screens[i];
                            const wid = i === 0 ? 'primary' : UI.registeredWindows.get(scr.screenID);
                            if (wid && Number.isFinite(scr.x) && Number.isFinite(scr.y)) {
                                UI.savedMonitorLayout.set(wid, { x: scr.x, y: scr.y });
                            }
                        }
                        UI._persistSavedMonitorLayout();
                    }
                } else {
                    UI._restoringMonitorLayout = stillAwaitingMore;
                    try {
                        UI.updateMonitors(screenPlan);
                    } finally {
                        UI._restoringMonitorLayout = false;
                    }
                }
            }
            UI._identify(UI.monitors)
        }

    },

    sharedSessionUserJoin(e) {
        Log.Info('shared session user joined: ' + e.detail)
        UI.sendMessage('sharedSessionUserJoin', e.detail)

    },

    sharedSessionUserLeft(e) {
        Log.Info('shared session user left: ' + e.detail)
        UI.sendMessage('sharedSessionUserLeft', e.detail)
    },

    //Helper to add options to dropdown.
    addOption(selectbox, text, value) {
        const optn = document.createElement("OPTION");
        optn.text = text;
        optn.value = value;
        selectbox.options.add(optn);
    },

/* ------^-------
 *    /MISC
 * ==============
 */
};

// Set up translations
const LINGUAS = ["af", "af_ZA", "am_ET", "am", "ar_AE", "ar_BH", "ar_DZ", "ar_EG", "ar_IN", "ar_IQ", "ar_JO", "ar_KW", "ar_LB", "ar_LY", "ar_MA", "ar_OM", "ar", "ar_QA", "ar_SA", "ar_SD", "ar_SY", "ar_TN", "ar_YE", "az_AZ", "az", "be_BY", "be", "bg_BG", "bg", "bn_BD", "bn_IN", "bn", "bs_BA", "bs", "ca_AD", "ca_ES", "ca_FR", "ca_IT", "ca", "cs_CZ", "cs", "cy_GB", "cy", "da_DK", "da", "de_AT", "de_BE", "de_CH", "de_DE", "de_LU", "de", "el", "es_AR", "es_BO", "es_CL", "es_CO", "es_CR", "es_CU", "es_DO", "es_EC", "es_ES", "es_GT", "es_HN", "es_MX", "es_NI", "es_PA", "es_PE", "es", "es_PR", "es_PY", "es_SV", "es_US", "es_UY", "es_VE", "et_EE", "et", "eu_ES", "eu", "fa_IR", "fa", "fi_FI", "fi", "fr_BE", "fr_CA", "fr_CH", "fr_FR", "fr_LU", "fr", "fy_DE", "fy_NL", "fy", "ga_IE", "ga", "gd_GB", "gd", "gl_ES", "gl", "gu_IN", "gu", "ha_NG", "ha", "he_IL", "he", "hi_IN", "hi", "hr_HR", "hr", "ht_HT", "ht", "hu_HU", "hu", "hy_AM", "hy", "id_ID", "id", "ig_NG", "ig", "is_IS", "is", "it_CH", "it_IT", "it", "ja_JP", "ja", "ka_GE", "ka", "kk_KZ", "kk", "km_KH", "km", "kn_IN", "kn", "ko_KR", "ko", "ku", "ku_TR", "ky_KG", "ky", "lb_LU", "lb", "lo_LA", "lo", "lt_LT", "lt", "lv_LV", "lv", "mg_MG", "mg", "mi_NZ", "mi", "mk_MK", "mk", "ml_IN", "ml", "mn_MN", "mn", "mr_IN", "mr", "ms_MY", "ms", "mt_MT", "mt", "my_MM", "my", "ne_NP", "ne", "nl_AW", "nl_BE", "nl_NL", "nl", "pa_IN", "pa_PK", "pa", "pl_PL", "pl", "ps_AF", "ps", "pt_BR", "pt", "pt_PT", "ro", "ro_RO", "ru", "ru_RU", "ru_UA", "sd_IN", "sd", "si_LK", "si", "sk", "sk_SK", "sl", "sl_SI", "so_DJ", "so_ET", "so_KE", "so", "so_SO", "sq_AL", "sq_MK", "sq", "st", "st_ZA", "sv_FI", "sv", "sv_SE", "sw_KE", "sw", "ta_IN", "ta_LK", "ta", "te_IN", "te", "tg", "tg_TJ", "th", "th_TH", "tl_PH", "tl", "tr_CY", "tr", "tr_TR", "tt", "tt_RU", "uk", "uk_UA", "ur_IN", "ur_PK", "ur", "uz", "uz_UZ", "vi", "vi_VN", "xh", "xh_ZA", "yi", "yi_US", "yo_NG", "yo", "zh_CN", "zh_TW", "zu", "zu_ZA"];
l10n.setup(LINGUAS);
if (l10n.language === "en" || l10n.dictionary !== undefined) {
    UI.prime();
} else {
    fetch('app/locale/' + l10n.language + '.json')
        .then((response) => {
            if (!response.ok) {
                throw Error("" + response.status + " " + response.statusText);
            }
            return response.json();
        })
        .then((translations) => { l10n.dictionary = translations; })
        .catch(err => Log.Error("Failed to load translations: " + err))
        .then(UI.prime);
}

export default UI;
