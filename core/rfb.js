/*
 * KasmVNC: HTML5 VNC client
 * Copyright (C) 2020 Kasm Technologies
 * Copyright (C) 2020 The noVNC Authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * See README.md for usage and integration instructions.
 *
 */

import { toUnsigned32bit, toSigned32bit } from './util/int.js';
import * as Log from './util/logging.js';
import { encodeUTF8, decodeUTF8, uuidv4 } from './util/strings.js';
import { hashUInt8Array } from './util/int.js';
import { dragThreshold, supportsCursorURIs, isTouchDevice, isWindows, isMac, isIOS, isDesktop } from './util/browser.js';
import { clientToElement } from './util/element.js';
import { setCapture } from './util/events.js';
import EventTargetMixin from './util/eventtarget.js';
import Display, { MAX_FB_DIMENSION } from "./display.js";
import {
    deriveConnectionID,
    isValidVideoScreenId,
    normalizeAntiAliasing,
    normalizeBooleanSetting,
    normalizeIntSetting,
    normalizeServerScreenId,
    sanitizeServerScreenIds,
    validateDesktopLayout,
} from './util/multi-monitor.js';
import Inflator from "./inflator.js";
import Deflator from "./deflator.js";
import Keyboard from "./input/keyboard.js";
import initializePrinterRelay from "./output/printer.js";
import initializeSmartcardRelay from "./output/smartcard.js";
import * as WebUtil from "../app/webutil.js";
import initializeFido2Relay from "./output/fido2.js";
import initializeSshAgentRelay from "./output/ssh_agent.js";
import GestureHandler from "./input/gesturehandler.js";
import IOSKeyboard from "./input/ioskeyboard.js";
import TextInputFocusGate from "./input/textinputfocusgate.js";
import Cursor from "./util/cursor.js";
import Websock from "./websock.js";
import DES from "./des.js";
import KeyTable from "./input/keysym.js";
import XtScancode from "./input/xtscancodes.js";
import { encodings } from "./encodings.js";
import {
    FRAME_RATE_MAX,
    FRAME_RATE_MIN,
    frameRateToPseudoEncoding,
    isValidFrameRate,
} from "./util/frame-rate.js";
import { messages } from "./messages.js";
import { MouseButtonMapper, xvncButtonToMask } from "./mousebuttonmapper.js";

import RawDecoder from "./decoders/raw.js";
import CopyRectDecoder from "./decoders/copyrect.js";
import RREDecoder from "./decoders/rre.js";
import HextileDecoder from "./decoders/hextile.js";
import KasmVideoDecoder from "./decoders/kasmvideo.js";
import WebRTCController from "./decoders/webrtc_controller.js";
import TightDecoder from "./decoders/tight.js";
import TightPNGDecoder from "./decoders/tightpng.js";
import UDPDecoder from "./decoders/udp.js";
import {FPS, UI_SETTING_PROFILE_OPTIONS} from '../app/constants.js';

// How many seconds to wait for a disconnect to finish
const DISCONNECT_TIMEOUT = 3;
const DEFAULT_BACKGROUND = 'rgb(40, 40, 40)';

// Minimum wait (ms) between two mouse moves
const MOUSE_MOVE_DELAY = 17;

// Wheel thresholds
let WHEEL_LINE_HEIGHT = 19; // Pixels for one line step (on Windows)

// Gesture thresholds
const GESTURE_ZOOMSENS = 75;
const GESTURE_SCRLSENS = 50;
const DOUBLE_TAP_TIMEOUT = 1000;
const DOUBLE_TAP_THRESHOLD = 50;

// Extended clipboard pseudo-encoding formats
const extendedClipboardFormatText   = 1;
/*eslint-disable no-unused-vars */
const extendedClipboardFormatRtf    = 1 << 1;
const extendedClipboardFormatHtml   = 1 << 2;
const extendedClipboardFormatDib    = 1 << 3;
const extendedClipboardFormatFiles  = 1 << 4;
/*eslint-enable */

// Extended clipboard pseudo-encoding actions
const extendedClipboardActionCaps    = 1 << 24;
const extendedClipboardActionRequest = 1 << 25;
const extendedClipboardActionPeek    = 1 << 26;
const extendedClipboardActionNotify  = 1 << 27;
const extendedClipboardActionProvide = 1 << 28;

export default class RFB extends EventTargetMixin {
    constructor(target, touchInput, urlOrChannel, options, videoCodecs, isPrimaryDisplay) {
        if (!target) {
            throw new Error("Must specify target");
        }
        if (!urlOrChannel && isPrimaryDisplay) {
            throw new Error("Must specify URL, WebSocket or RTCDataChannel");
        }

        super();

        this._target = target;

        if (typeof urlOrChannel === "string") {
            this._url = urlOrChannel;
        } else {
            this._url = null;
            this._rawChannel = urlOrChannel;
        }

        // Connection details
        options = options || {};
        this._rfbCredentials = options.credentials || {};
        this._shared = 'shared' in options ? !!options.shared : true;
        this._repeaterID = options.repeaterID || '';
        this._wsProtocols = options.wsProtocols || ['binary'];
        this._isPrimaryDisplay = (isPrimaryDisplay !== false);
        this.videoCodecs = videoCodecs;
        this._videoRenderingMode = options.videoRenderingMode || 'canvas2d';
        this._preserveLastActiveAtOnConnect = !!options.preserveLastActiveAtOnConnect;
        this._expectedSecondaryScreens = (Number.isInteger(options.expectedSecondaryScreens) && options.expectedSecondaryScreens > 0)
            ? options.expectedSecondaryScreens
            : 0;
        this._serverScreenRects = [];
        this._primaryServerScreenId = normalizeServerScreenId(options.primaryServerScreenId);
        this._knownServerScreenIds = sanitizeServerScreenIds(options.knownServerScreenIds);
        this._seededServerScreenIds = this._primaryServerScreenId !== null || this._knownServerScreenIds.length > 0;
        this._reattachWindowDone = false;
        this._serverResizeReassertCount = 0;
        this._serverResizeReassertWindowStart = 0;

        // Internal state
        this._rfbConnectionState = '';
        this._rfbInitState = '';
        this._rfbAuthScheme = -1;
        this._rfbCleanDisconnect = true;
        this._disconnectReason = null;
        this._disconnectCode = null;
        this._serverDisconnectNotice = null;
        this._lastServerDisconnectNotice = null;

        // Server capabilities
        this._rfbVersion = 0;
        this._rfbMaxVersion = 3.8;
        this._rfbTightVNC = false;
        this._rfbVeNCryptState = 0;
        this._rfbXvpVer = 0;
        this._fbWidth = 0;
        this._fbHeight = 0;
        this._fbName = "";
        this._capabilities = { power: false };
        this._supportsFence = false;
        this._supportsContinuousUpdates = false;
        this._enabledContinuousUpdates = false;
        this._supportsSetDesktopSize = false;
        this._connectionID = deriveConnectionID(
            typeof window !== 'undefined' && window.location ? window.location.href : ''
        );
        this._sessionScope = (typeof options.sessionScope === 'string' && options.sessionScope)
            ? options.sessionScope : null;
        this._boundPrimaryScreenID = null;
        this._screenFlags = 0;
        this._qemuExtKeyEventSupported = false;

        // kasm defaults
        this._jpegVideoQuality = 5;
        this._webpVideoQuality = 5;
        this._treatLossless = 7;
        this._preferBandwidth = true;
        this._dynamicQualityMin = 3;
        this._dynamicQualityMax = 9;
        this._videoArea = 65;
        this._pendingVideoQualityRefresh = false;
        this._videoTime = 5;
        this._videoOutTime = 3;
        this._videoScaling = 2;
        this._frameRate = FPS.MIN;
        this._maxVideoResolutionX = 960;
        this._maxVideoResolutionY = 540;
        this._forcedResolutionX = null;
        this._forcedResolutionY = null;
        this._clipboardBinary = true;
        this._resendClipboardNextUserDrivenEvent = true;
        this._webrtc = new WebRTCController(this);

        this._imageRectsSeen = false;

        this._hiDpi = 'hiDpi' in options ? normalizeBooleanSetting(options.hiDpi, false) : false;
        this._pendingSecondaryResizeOnConfirm = false;
        this._pendingSecondarySettingsSync = false;
        this._enableQOI = false;
        this._videoQuality = 2;
        this._enableWebP = false;

        this._trackFrameStats = false;

        // Client-side input-to-photon latency measurement
        this._inputLatencyEnabled = false;
        this._pendingInputs = [];
        this._latencyStats = [];
        this._maxPendingInputs = 50;
        this._nextMeasurementId = 1;
        this._inflightMeasurementId = null;
        this._pendingLatencyRender = null;

        this._clipboardText = null;
        this._clipboardServerCapabilitiesActions = {};
        this._clipboardServerCapabilitiesFormats = {};

        this._threading = true;
        this._touchMode = 'native';
        // Set when the server answers our touch pseudo-encoding with the
        // touch-supported message. Until then (or if it never arrives) touch
        // input falls back to the gesture emulation regardless of touchMode.
        this._serverSupportsTouch = false;

        // Internal objects
        this._sock = null;              // Websock object
        this._display = null;           // Display object
        this._flushing = false;         // Display flushing state
        this._keyboard = null;          // Keyboard input handler object
        this._gestures = null;          // Gesture input handler object

        // Timers
        this._disconnTimer = null;      // disconnection timer
        this._resizeTimeout = null;     // resize rate limiting
        this._mouseMoveTimer = null;
        this._forceFullFrameUpdateTimeout = null;

        // Decoder states
        this._decoders = {};

        this._FBU = {
            rects: 0, // current rect number
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            encoding: null,
            frame_id: 0,
            rect_total: 0, //Total rects in frame
        };

        // Mouse state
        this._mousePos = {};
        this._mouseButtonMask = 0;
        this._mouseLastMoveTime = 0;
        this._pointerLock = false;
        this._directMouseEnabled = false;
        this._directMouseRemainder = { x: 0, y: 0 };
        this._mouseLastPinchAndZoomTime = 0;
        this._viewportDragging = false;
        this._viewportDragPos = {};
        this._viewportHasMoved = false;
        this._accumulatedWheelDeltaX = 0;
        this._accumulatedWheelDeltaY = 0;
        this.mouseButtonMapper = null;
        this._mouseLastScreenIndex = -1;
        this._sendLeftClickonNextMove = false;

        // Gesture state
        this._gestureLastTapTime = null;
        this._gestureFirstDoubleTapEv = null;
        this._gestureLastMagnitudeX = 0;
        this._gestureLastMagnitudeY = 0;

        // Secondary Displays
        this._supportsMultiMonitor = (typeof BroadcastChannel !== "undefined" && typeof SharedWorker !== "undefined");
        this._boundHandleControlMessage = this._handleControlMessage.bind(this);
        if (this._supportsMultiMonitor) {
            this._controlChannel = new BroadcastChannel(this._connectionID);
            this._controlChannel.addEventListener('message', this._boundHandleControlMessage);
            Log.Debug("Attached to registrationChannel for secondary displays.")
        } else {
            Log.Warn("This browser does not support multi-monitor setups.");
        }
        if (!this._isPrimaryDisplay) {
            this._screenIndex = 2;
        }

        // Bound event handlers
        this._eventHandlers = {
            updateHiddenKeyboard: this._updateHiddenKeyboard.bind(this),
            focusCanvas: this._focusCanvas.bind(this),
            windowResize: this._windowResize.bind(this),
            handleMouse: this._handleMouse.bind(this),
            handlePointerLockChange: this._handlePointerLockChange.bind(this),
            handlePointerLockError: this._handlePointerLockError.bind(this),
            handleWheel: this._handleWheel.bind(this),
            handleGesture: this._handleGesture.bind(this),
            handleNativeTouch: this._handleNativeTouch.bind(this),
            handleFocusChange: this._handleFocusChange.bind(this),
            handleMouseOut: this._handleMouseOut.bind(this),
            handleVisibilityChange: this._handleVisibilityChange.bind(this),
        };

        // main setup
        Log.Debug(">> RFB.constructor");

        // Create DOM elements
        this._screen = document.createElement('div');
        this._screen.style.display = 'flex';
        this._screen.style.width = '100%';
        this._screen.style.height = '100%';
        this._screen.style.overflow = 'auto';
        this._screen.style.background = DEFAULT_BACKGROUND;
        this._canvas = document.createElement('canvas');
        this._canvas.style.margin = 'auto';
        // Some browsers add an outline on focus
        this._canvas.style.outline = 'none';
        this._canvas.width = 0;
        this._canvas.height = 0;
        this._canvas.tabIndex = -1;
        this._canvas.overflow = 'hidden';
        // this._canvas.style.zIndex = "2";
        this._screen.appendChild(this._canvas);

        // Cursor
        this._cursor = new Cursor();

        // XXX: TightVNC 2.8.11 sends no cursor at all until Windows changes
        // it. Result: no cursor at all until a window border or an edit field
        // is hit blindly. But there are also VNC servers that draw the cursor
        // in the framebuffer and don't send the empty local cursor. There is
        // no way to satisfy both sides.
        //
        // The spec is unclear on this "initial cursor" issue. Many other
        // viewers (TigerVNC, RealVNC, Remmina) display an arrow as the
        // initial cursor instead.
        this._cursorImage = RFB.cursors.none;

        // NB: nothing that needs explicit teardown should be done
        // before this point, since this can throw an exception
        try {
            this._display = new Display(this._canvas, this, this._isPrimaryDisplay, this._videoRenderingMode);
        } catch (exc) {
            Log.Error("Display exception: " + exc);
            throw exc;
        }
        this._display.onflush = this._onFlush.bind(this);
        this._display.onFrameRendered = this._onFrameRendered.bind(this);

        // populate decoder array with objects
        this._decoders[encodings.encodingRaw] = new RawDecoder();
        this._decoders[encodings.encodingCopyRect] = new CopyRectDecoder();
        this._decoders[encodings.encodingRRE] = new RREDecoder();
        this._decoders[encodings.encodingHextile] = new HextileDecoder();
        this._decoders[encodings.encodingKasmVideo] = new KasmVideoDecoder(this, this._display);
        this._decoders[encodings.encodingTight] = new TightDecoder(this._display);
        this._decoders[encodings.encodingTightPNG] = new TightPNGDecoder();
        this._decoders[encodings.encodingUDP] = new UDPDecoder();

        this._touchInput = touchInput;
        this._keyboard = new Keyboard(this._canvas, touchInput, navigator.keyboard);
        this._keyboard.onkeyevent = this._handleKeyEvent.bind(this);
        this._textInputFocusGate = new TextInputFocusGate((detail) => {
            this.dispatchEvent(new CustomEvent("textinputfocus", { detail }));
        });
        this._iosKeyboard = !isIOS() ? null : new IOSKeyboard(this._canvas, touchInput, {
            toRemote: (clientX, clientY) => {
                const pos = clientToElement(clientX, clientY, this._canvas);
                return { x: this._display.absX(pos.x), y: this._display.absY(pos.y) };
            },
            enabled: () => this.autoKeyboard,
        });

        this._gestures = new GestureHandler();

        if (this._isPrimaryDisplay) {
            this._setupWebSocket();
        }

        Log.Debug("<< RFB.constructor");

        // ===== PROPERTIES =====
        this.dragViewport = false;
        this.focusOnClick = true;
        this.autoKeyboard = true;
        this.lastActiveAt = options.lastActiveAt || Date.now();

        this._viewOnly = false;
        this._clipViewport = false;
        this._scaleViewport = false;
        this._resizeSession = false;
        this._lastVisibilityState = "visible";

        this._showDotCursor = false;
        if (options.showDotCursor !== undefined) {
            Log.Warn("Specifying showDotCursor as a RFB constructor argument is deprecated");
            this._showDotCursor = options.showDotCursor;
        }

        this._qualityLevel = 6;
        this._compressionLevel = 2;
        this._clipHash = 0;

        this._hwEncoderProfile = UI_SETTING_PROFILE_OPTIONS.BASELINE;
        this._gop = this._frameRate;
        this._videoStreamQuality = 23;
        this._qualityPreset = 3;
        this._streamMode = encodings.pseudoEncodingStreamingModeJpegWebp;
    }

    // ===== PROPERTIES =====
    get connectionID() { return this._connectionID; }

    expectSecondaryScreens(count) {
        if (!Number.isInteger(count) || count <= 0 || !this._isPrimaryDisplay || this._reattachWindowDone) {
            return;
        }
        if ((this._display.screens.length - 1) < count && count > this._expectedSecondaryScreens) {
            this._expectedSecondaryScreens = count;
            if (this._rfbConnectionState === 'connected') {
                this._scheduleRemoteResize();
            }
        }
    }

    rebroadcastPrimaryConnected() {
        if (this._isPrimaryDisplay && this._rfbConnectionState === 'connected') {
            this._proxyRFBMessage('primaryconnected');
        }
    }

    get translateShortcuts() { return this._keyboard.translateShortcuts; }
    set translateShortcuts(value) {
        this._keyboard.translateShortcuts = value;
    }

    get pointerLock() { return this._pointerLock; }
    set pointerLock(value) {
        if (!this._pointerLock) {
            if (this._canvas.requestPointerLock) {
                this._canvas.requestPointerLock();
                this._pointerLockChanging = true;
            } else if (this._canvas.mozRequestPointerLock) {
                this._canvas.mozRequestPointerLock();
                this._pointerLockChanging = true;
            }
        } else {
            if (window.document.exitPointerLock) {
                window.document.exitPointerLock();
                this._pointerLockChanging = true;
            } else if (window.document.mozExitPointerLock) {
                window.document.mozExitPointerLock();
                this._pointerLockChanging = true;
            }
        }
    }

    get pointerRelative() { return this._directMouseEnabled; }
    set pointerRelative(value)
    {
        this._directMouseEnabled = value;
        this._directMouseRemainder = { x: 0, y: 0 };
    }

    get keyboard() { return this._keyboard; }

    get clipboardBinary() { return this._clipboardMode; }
    set clipboardBinary(val) { this._clipboardMode = val; }

    get videoQuality() { return this._videoQuality; }
    set videoQuality(quality)
    {
        const parsed = normalizeIntSetting(quality, null, 0);
        if (parsed === null) {
            return;
        }
        if (this._videoQuality !== parsed) {
            this._pendingSecondarySettingsSync = true;
        }
        //if changing to or from a video quality mode that uses a fixed resolution server side
        if (this._videoQuality <= 1 || parsed <= 1) {
            this._pendingApplyResolutionChange = true;
        }
        this._videoQuality = parsed;
        this._pendingApplyEncodingChanges = true;
    }

    get preferBandwidth() { return this._preferBandwidth; }
    set preferBandwidth(val) {
        this._preferBandwidth = val;
        this._pendingApplyEncodingChanges = true;
    }

    get viewOnly() { return this._viewOnly; }
    set viewOnly(viewOnly) {
        Log.Debug("Setting viewOnly to " + viewOnly);
        this._viewOnly = viewOnly;

        if (this.isConnecting || this.isConnected) {
            if (viewOnly) {
                this._keyboard.ungrab();
            } else {
                this._keyboard.grab();
            }
        }
    }

    get capabilities() { return this._capabilities; }

    get touchButton() { return 0; }
    set touchButton(button) { Log.Warn("Using old API!"); }

    get clipViewport() { return this._clipViewport; }
    set clipViewport(viewport) {
        this._clipViewport = viewport;
    }

    get scaleViewport() { return this._scaleViewport; }
    set scaleViewport(scale) {
        if (this._scaleViewport !== scale) {
            this._scaleViewport = scale;
            this._pendingApplyResolutionChange = true;
        }
    }

    get resizeSession() { return this._resizeSession; }
    set resizeSession(resize) {
        this._resizeSession = resize;
        if (resize) {
            this.scaleViewport = true;
            this._pendingApplyResolutionChange = true;
        }
    }

    get showDotCursor() { return this._showDotCursor; }
    set showDotCursor(show) {
        this._showDotCursor = show;
        this._refreshCursor();
    }

    get background() { return this._screen.style.background; }
    set background(cssValue) { this._screen.style.background = cssValue; }

    get enableWebP() { return this._enableWebP; }
    set enableWebP(enabled) {
        if (this._enableWebP === enabled) {
            return;
        }
        this._enableWebP = enabled;
        this._pendingApplyEncodingChanges = true;
    }

    get enableQOI() { return this._enableQOI; }
    set enableQOI(enabled) {
        if(this._enableQOI === enabled) {
            return;
        }

        this._decoders[encodings.encodingTight].enableQOI = enabled;
        this._enableQOI = this._decoders[encodings.encodingTight].enableQOI

        if (this._enableQOI === enabled) {
            this._pendingApplyEncodingChanges = true;
        }

    }

    get antiAliasing() { return this._display.antiAliasing; }
    set antiAliasing(value) {
        const normalized = normalizeAntiAliasing(value, 0);
        if (normalized !== this._display.antiAliasing) {
            this._display.antiAliasing = normalized;
            this._pendingSecondarySettingsSync = true;
        }
    }

    get jpegVideoQuality() { return this._jpegVideoQuality; }
    set jpegVideoQuality(qualityLevel) {
        if (!Number.isInteger(qualityLevel) || qualityLevel < 0 || qualityLevel > 9) {
            Log.Error("qualityLevel must be an integer between 0 and 9");
            return;
        }

        if (this._jpegVideoQuality === qualityLevel) {
            return;
        }

        this._jpegVideoQuality = qualityLevel;
        this._pendingApplyEncodingChanges = true;
    }

    get webpVideoQuality() { return this._webpVideoQuality; }
    set webpVideoQuality(qualityLevel) {
        if (!Number.isInteger(qualityLevel) || qualityLevel < 0 || qualityLevel > 9) {
            Log.Error("qualityLevel must be an integer between 0 and 9");
            return;
        }

        if (this._webpVideoQuality === qualityLevel) {
            return;
        }

        this._webpVideoQuality = qualityLevel;
        this._pendingApplyEncodingChanges = true;
    }

    get treatLossless() { return this._treatLossless; }
    set treatLossless(qualityLevel) {
        if (!Number.isInteger(qualityLevel) || qualityLevel < 0 || qualityLevel > 9) {
            Log.Error("qualityLevel must be an integer between 0 and 9");
            return;
        }

        if (this._treatLossless === qualityLevel) {
            return;
        }

        this._treatLossless = qualityLevel;
    }

    get dynamicQualityMin() { return this._dynamicQualityMin; }
    set dynamicQualityMin(qualityLevel) {
        if (!Number.isInteger(qualityLevel) || qualityLevel < 0 || qualityLevel > 9) {
            Log.Error("qualityLevel must be an integer between 0 and 9");
            return;
        }

        if (this._dynamicQualityMin === qualityLevel) {
            return;
        }

        this._dynamicQualityMin = qualityLevel;
        this._pendingApplyEncodingChanges = true;
    }

    get dynamicQualityMax() { return this._dynamicQualityMax; }
    set dynamicQualityMax(qualityLevel) {
        if (!Number.isInteger(qualityLevel) || qualityLevel < 0 || qualityLevel > 9) {
            Log.Error("qualityLevel must be an integer between 0 and 9");
            return;
        }

        if (this._dynamicQualityMax === qualityLevel) {
            return;
        }

        this._dynamicQualityMax = qualityLevel;
        this._pendingApplyEncodingChanges = true;
    }

    get videoArea() {
        return this._videoArea;
    }
    set videoArea(area) {
        if (!Number.isInteger(area) || area < 0 || area > 100) {
            Log.Error("video area must be an integer between 0 and 100");
            return;
        }

        if (this._videoArea === area) {
            return;
        }

        this._videoArea = area;
        this._pendingApplyEncodingChanges = true;
    }

    get videoTime() {
        return this._videoTime;
    }
    set videoTime(value) {
        if (!Number.isInteger(value) || value < 0 || value > 100) {
            Log.Error("video time must be an integer between 0 and 100");
            return;
        }

        if (this._videoTime === value) {
            return;
        }

        this._videoTime = value;
        this._pendingApplyEncodingChanges = true;
    }

    get videoOutTime() {
        return this._videoOutTime;
    }
    set videoOutTime(value) {
        if (!Number.isInteger(value) || value < 0 || value > 100) {
            Log.Error("video out time must be an integer between 0 and 100");
            return;
        }

        if (this._videoOutTime === value) {
            return;
        }

        this._videoOutTime = value;
        this._pendingApplyEncodingChanges = true;
    }

    get videoScaling() {
        return this._videoScaling;
    }
    set videoScaling(value) {
        if (!Number.isInteger(value) || value < 0 || value > 2) {
            Log.Error("video scaling must be an integer between 0 and 2");
            return;
        }

        if (this._videoScaling === value) {
            return;
        }

        this._videoScaling = value;
        this._pendingApplyEncodingChanges = true;
    }

    get frameRate() { return this._frameRate; }
    set frameRate(value) {
        if (!isValidFrameRate(value)) {
            Log.Error(`frame rate must be an integer between ${FRAME_RATE_MIN} and ${FRAME_RATE_MAX}`);
            return;
        }

        if (this._frameRate === value) {
            return;
        }

        this._frameRate = value;
        this._pendingApplyEncodingChanges = true;
    }

    get maxVideoResolutionX() { return this._maxVideoResolutionX; }
    set maxVideoResolutionX(value) {
        if (!Number.isInteger(value) || value < 100 ) {
            Log.Error("max video resolution must be an integer greater than 100");
            return;
        }

        if (value > MAX_FB_DIMENSION) {
            Log.Warn("Clamping max video resolution width " + value + " to " + MAX_FB_DIMENSION);
            value = MAX_FB_DIMENSION;
        }

        if (this._maxVideoResolutionX === value) {
            return;
        }

        this._maxVideoResolutionX = value;
        this._pendingApplyVideoRes = true;
    }

    get maxVideoResolutionY() { return this._maxVideoResolutionY; }
    set maxVideoResolutionY(value) {
        if (!Number.isInteger(value) || value < 100 ) {
            Log.Error("max video resolution must be an integer greater than 100");
            return;
        }

        if (value > MAX_FB_DIMENSION) {
            Log.Warn("Clamping max video resolution height " + value + " to " + MAX_FB_DIMENSION);
            value = MAX_FB_DIMENSION;
        }

        if (this._maxVideoResolutionY === value) {
            return;
        }

        this._maxVideoResolutionY = value;
        this._pendingApplyVideoRes = true;
    }

    _normalizeForcedDimension(value) {
        if (value === null || value === undefined || value === '' || value === false) {
            return null;
        }
        const num = Number(value);
        if (!Number.isFinite(num) || num <= 0) {
            return null;
        }
        return Math.min(MAX_FB_DIMENSION, Math.floor(num));
    }

    get forcedResolutionX() { return this._forcedResolutionX; }
    set forcedResolutionX(value) {
        const normalized = this._normalizeForcedDimension(value);
        if (normalized !== this._forcedResolutionX) {
            this._forcedResolutionX = normalized;
            this._pendingApplyResolutionChange = true;
        }
    }

    get forcedResolutionY() { return this._forcedResolutionY; }
    set forcedResolutionY(value) {
        const normalized = this._normalizeForcedDimension(value);
        if (normalized !== this._forcedResolutionY) {
            this._forcedResolutionY = normalized;
            this._pendingApplyResolutionChange = true;
        }
    }

    get qualityLevel() {
        return this._qualityLevel;
    }
    set qualityLevel(qualityLevel) {
        if (!Number.isInteger(qualityLevel) || qualityLevel < 0 || qualityLevel > 9) {
            Log.Error("qualityLevel must be an integer between 0 and 9");
            return;
        }

        if (this._qualityLevel === qualityLevel) {
            return;
        }

        this._qualityLevel = qualityLevel;
        this._pendingApplyEncodingChanges = true;
    }

    get compressionLevel() {
        return this._compressionLevel;
    }
    set compressionLevel(compressionLevel) {
        if (!Number.isInteger(compressionLevel) || compressionLevel < 0 || compressionLevel > 9) {
            Log.Error("compressionLevel must be an integer between 0 and 9");
            return;
        }

        if (this._compressionLevel === compressionLevel) {
            return;
        }

        this._compressionLevel = compressionLevel;

        if (this.isConnected) {
            this._sendEncodings();
        }
    }

    get isConnected() {
        return this._rfbConnectionState === 'connected';
    }

    get isConnecting() {
        return this._rfbConnectionState === 'connecting';
    }

    get statsFps() { return this._display.fps; }
    get statsDroppedFps() { return this._display.droppedFps; }
    // WebRTC RTP media bytes are not counted (no counters in the WebRTC
    // controller), so this reports TCP receive bytes only.
    get statsRxBytes() {
        return this.statsTcpRxBytes;
    }
    get statsTcpRxBytes() {
        return this._sock ? this._sock.rxBytes : 0;
    }
    // True when the stream is not carried over a WebRTC session.
    get statsTcpTransit() {
        return !this._webrtc._webrtcSessionActive;
    }

    get enableWebRTC() { return this._webrtc._useUdp; }
    set enableWebRTC(value) {
        this._webrtc._useUdp = value;
        this._webrtc._applyWebRTCMediaState('toggle');
    }

    get enableHiDpi() { return this._hiDpi; }
    set enableHiDpi(value) {
        const normalized = normalizeBooleanSetting(value, false);
        if (normalized !== this._hiDpi) {
            this._hiDpi = normalized;
            this._pendingApplyResolutionChange = true;
            this._display.applyServerResolution(0, 0, 0);
        }
    }

    get threading() { return this._threading; }
    set threading(value) {
        if (value !== this._threading) {
            this._threading = value;
            this._display.threading = value;
        }
    }

    get touchMode() { return this._touchMode; }
    set touchMode(value) {
        if (value !== this._touchMode) {
            this._touchMode = value;
            this._textInputFocusGate.reset();
            this._iosKeyboard?.reset();
            this._updateGestureHandler();
        }
    }

    // True only when the user asked for native touch AND the server accepts it.
    get nativeTouchActive() {
        return this._touchMode === 'native' && this._serverSupportsTouch;
    }

    get hwEncoderProfile() { return this._hwEncoderProfile; }
    set hwEncoderProfile(value) {
        if (value !== this._hwEncoderProfile) {
            this._hwEncoderProfile = value;
            this._pendingApplyEncodingChanges = true
        }
    }

    get gop() { return this._gop; }
    set gop(value) {
        if (value !== this._gop) {
            this._gop = value;
            this._pendingApplyEncodingChanges = true
        }
    }

    get videoStreamQuality() {
        return this._videoStreamQuality;
    }

    set videoStreamQuality(value) {
        if (value !== this._videoStreamQuality) {
            this._videoStreamQuality = value;
            this._pendingApplyEncodingChanges = true;
            this._pendingVideoQualityRefresh = true;
        }
    }

    get qualityPreset() { return this._qualityPreset; }
    set qualityPreset(value) {
        if (value !== this._qualityPreset) {
            this._qualityPreset = value;
            this._pendingApplyEncodingChanges = true;
        }
    }

    get streamMode() { return this._streamMode; }
    set streamMode(value) {
        if (value !== this._streamMode) {
            this._streamMode = value;
            this._pendingApplyEncodingChanges = true;
            if (this._display) {
                this._display.preferSoftwareDecode = value === encodings.pseudoEncodingStreamingModeAVCNVENC;
            }
            this._webrtc._applyWebRTCMediaState('streamMode');
        }
    }

    // ===== PUBLIC METHODS =====

    refreshSecondaryDisplays() {
        //send secondary displays new settings
        if (this._display.screens.length > 1) {
            this._proxyRFBMessage('applySettings', [
                this._hiDpi,
                this._clipViewport,
                this._scaleViewport,
                this._resizeSession,
                this._videoQuality,
                this._forcedResolutionX,
                this._forcedResolutionY,
                this.antiAliasing
            ]);
        }
    }

    attachSecondaryDisplay(details) {
        this._updateConnectionState('connecting');
        const screen = this._registerSecondaryDisplay(false, details);
        this._updateConnectionState('connected');
        return screen
    }

    reattachSecondaryDisplay(screen, details) {
        this._updateConnectionState('connecting');
        const attached = this._registerSecondaryDisplay(screen, details);
        this._updateConnectionState('connected');
        return attached;
    }


    applyScreenPlan(screenPlan) {
        if (this._isPrimaryDisplay) {
            if (!screenPlan || !Array.isArray(screenPlan.screens)) {
                throw new Error("Screen plan invalid, missing screens array.");
            }
            let fullPlan = this._screenSize(undefined, this._resizeSession);

            //check plan for validity
            let minX = Number.MAX_SAFE_INTEGER, minY = Number.MAX_SAFE_INTEGER;
            let maxX = 0, maxY = 0;
            const seenIds = new Set();
            const fullById = new Map(fullPlan.screens.map(fs => [fs.screenID, fs]));
            const plannedRects = [];

            for (let i = 0; i < screenPlan.screens.length; i++) {
                const s = screenPlan.screens[i];
                if (!s || !Number.isInteger(s.x) || !Number.isInteger(s.y) ||
                    s.x < 0 || s.y < 0 || s.x > 65535 || s.y > 65535) {
                    throw new Error("Screen plan invalid, improper coordinates provided.");
                }
                const fs = fullById.get(s.screenID);
                if (!fs) {
                    throw new Error("Screen plan contained unregistered screen.");
                }
                if (seenIds.has(s.screenID)) {
                    throw new Error("Screen plan contained duplicate screens.");
                }
                seenIds.add(s.screenID);
                const w = Number.isInteger(s.serverWidth) && s.serverWidth > 0 ? s.serverWidth : fs.serverWidth;
                const h = Number.isInteger(s.serverHeight) && s.serverHeight > 0 ? s.serverHeight : fs.serverHeight;
                for (let j = 0; j < plannedRects.length; j++) {
                    const other = plannedRects[j];
                    if (s.x < other.x + other.w && s.x + w > other.x &&
                        s.y < other.y + other.h && s.y + h > other.y) {
                        throw new Error("Screen plan invalid, screens overlap.");
                    }
                }
                plannedRects.push({ x: s.x, y: s.y, w, h });
                minX = Math.min(minX, s.x);
                minY = Math.min(minY, s.y);
                maxX = Math.max(maxX, s.x + w);
                maxY = Math.max(maxY, s.y + h);
            }
            if (minX !== 0 || minY !== 0) {
                throw new Error("Screen plan invalid, improper coordinates provided.");
            }
            if (maxX > MAX_FB_DIMENSION || maxY > MAX_FB_DIMENSION) {
                throw new Error("Screen plan exceeds maximum framebuffer dimensions.");
            }
            if (screenPlan.screens.length > fullPlan.screens.length) {
                throw new Error("Screen plan contained more screens then there are registered.")
            } else if (seenIds.size < fullPlan.screens.length) {
                throw new Error("Screen plan contained fewer screens then there are registered.")
            }

            //apply screen plan on primary display
            let changes = this._display.applyScreenPlan(screenPlan);

            if (changes) {
                //send updates to secondary screens
                for (let i = 0; i < screenPlan.screens.length; i++) {
                    for (let z = 1; z < fullPlan.screens.length; z++) {
                        if (screenPlan.screens[i].screenID === fullPlan.screens[z].screenID) {
                            this._proxyRFBMessage('applyScreenPlan', [
                                fullPlan.screens[z].screenID,
                                fullPlan.screens[z].screenIndex,
                                screenPlan.screens[i].width ?? fullPlan.screens[z].width,
                                screenPlan.screens[i].height ?? fullPlan.screens[z].height,
                                screenPlan.screens[i].x,
                                screenPlan.screens[i].y
                            ]);
                        }
                    }
                }

                this._pendingApplyResolutionChange = true;
                if (this._resizeSession || (this._forcedResolutionX && this._forcedResolutionY)) {
                    this._scheduleRemoteResize();
                }
            } else {
                Log.Debug("Screen plan did not apply, no changes detected.");
            }

            return changes;
        }
    }

    getScreenPlan() {
        let fullPlan = this._screenSize(undefined, this._resizeSession);
        let sanitizedPlan = {
            screens: [],
            serverWidth: fullPlan.serverWidth,
            serverHeight: fullPlan.serverHeight
        };

        for (let i=0; i < fullPlan.screens.length; i++) {
            sanitizedPlan.screens.push(
                {
                    screenID: fullPlan.screens[i].screenID,
                    serverWidth: fullPlan.screens[i].serverWidth,
                    serverHeight: fullPlan.screens[i].serverHeight,
                    x: fullPlan.screens[i].x,
                    y: fullPlan.screens[i].y,
                    pixelRatio: fullPlan.screens[i].pixelRatio
                }
            )
        }

        return sanitizedPlan;
    }

    /*
    This function must be called after changing any properties that effect rendering quality
    */
    updateConnectionSettings() {
        if (this.isConnected && this._isPrimaryDisplay) {

            if (this._pendingApplyVideoRes) {
                RFB.messages.setMaxVideoResolution(this._sock, this._maxVideoResolutionX, this._maxVideoResolutionY);
            }

            if (this._pendingApplyResolutionChange) {
                this._screenSize();
                // Scaling trumps clipping, so we may need to adjust
                // clipping when enabling or disabling scaling
                if (this._scaleViewport && this._clipViewport) {
                    this._updateClip();
                }
                this._updateScale();
                if (!this._scaleViewport && this._clipViewport) {
                    this._updateClip();
                }

                if (this._display.screens.length > 1) {
                    this.refreshSecondaryDisplays();
                }

                if (this._resizeSession || (this._forcedResolutionX && this._forcedResolutionY)) {
                    this.dispatchEvent(new CustomEvent("screenregistered", {}));
                    this._scheduleRemoteResize();
                }
            }

            if (this._pendingApplyEncodingChanges) {
                this._sendEncodings();

                if (this._pendingVideoQualityRefresh) {
                    this._requestFullRefresh();
                    this._pendingVideoQualityRefresh = false;
                }
            }

            if (this._pendingSecondarySettingsSync && !this._pendingApplyResolutionChange &&
                this._display.screens.length > 1) {
                this.refreshSecondaryDisplays();
            }

            this._pendingApplyVideoRes = false;
            this._pendingApplyEncodingChanges = false;
            this._pendingApplyResolutionChange = false;
            this._pendingSecondarySettingsSync = false;
        } else if (!this._isPrimaryDisplay) {
            const prevScreenW = this._display.screens[0]?.serverWidth || 0;
            const prevScreenH = this._display.screens[0]?.serverHeight || 0;
            if (this._pendingApplyResolutionChange) {
                this._screenSize();
                if (this._scaleViewport && this._clipViewport) {
                    this._updateClip();
                }
                this._updateScale();
                if (!this._scaleViewport && this._clipViewport) {
                    this._updateClip();
                }
            }
            const curScreenW = this._display.screens[0]?.serverWidth || 0;
            const curScreenH = this._display.screens[0]?.serverHeight || 0;
            const resolutionChanged = this._pendingApplyResolutionChange ||
                curScreenW !== prevScreenW || curScreenH !== prevScreenH ||
                (curScreenW > 0 && curScreenH > 0 &&
                 (this._display.width !== curScreenW || this._display.height !== curScreenH));
            this._pendingApplyResolutionChange = false;
            this._pendingSecondarySettingsSync = false;

            if (resolutionChanged && (this._resizeSession || (this._forcedResolutionX && this._forcedResolutionY))) {
                this._requestRemoteResize();
            }
        }

    }

    disconnect(notifyPrimary = true) {
        if (this._rfbConnectionState === 'disconnected' || this._rfbConnectionState === 'disconnecting') {
            return;
        }
        if (this._rfbConnectionState === '') {
            clearTimeout(this._connectTimer);
            this._connectTimer = null;
            this._disconnect();
            this._rfbConnectionState = 'disconnected';
            return;
        }
        if (this._isPrimaryDisplay) {
            this._updateConnectionState('disconnecting');
            this._sock.off('error');
            this._sock.off('message');
            this._sock.off('open');
        } else {
            if (notifyPrimary) {
                this._unregisterSecondaryDisplay();
            }
            this._updateConnectionState('disconnecting');
            this._updateConnectionState('disconnected');
        }
    }

    terminate() {
        if (this._isPrimaryDisplay) {
            //close secondary display windows before _disconnect() closes _controlChannel
            this._proxyRFBMessage('terminate');
            //disconnect the rfb connection
            this._updateConnectionState('disconnecting');
            this._sock.off('error');
            this._sock.off('message');
            this._sock.off('open');
        }
    }

    sendCtrlAltDel() {
        if (this._rfbConnectionState !== 'connected' || this._viewOnly) { return; }
        Log.Info("Sending Ctrl-Alt-Del");

        this.sendKey(KeyTable.XK_Control_L, "ControlLeft", true);
        this.sendKey(KeyTable.XK_Alt_L, "AltLeft", true);
        this.sendKey(KeyTable.XK_Delete, "Delete", true);
        this.sendKey(KeyTable.XK_Delete, "Delete", false);
        this.sendKey(KeyTable.XK_Alt_L, "AltLeft", false);
        this.sendKey(KeyTable.XK_Control_L, "ControlLeft", false);
    }

    machineShutdown() {
        this._xvpOp(1, 2);
    }

    machineReboot() {
        this._xvpOp(1, 3);
    }

    machineReset() {
        this._xvpOp(1, 4);
    }

    // Send a key press. If 'down' is not specified then send a down key
    // followed by an up key.
    sendKey(keysym, code, down) {
        if (this._rfbConnectionState !== 'connected' || this._viewOnly) { return; }

        if (code !== null) {
            this._setLastActive();
        }

        if (down === undefined) {
            this.sendKey(keysym, code, true);
            this.sendKey(keysym, code, false);
            return;
        }

        if (down && this._inputLatencyEnabled) {
            this._trackInputEvent('keydown', 0, 0);
        }

        const scancode = XtScancode[code];

        if (this._qemuExtKeyEventSupported && scancode) {
            // 0 is NoSymbol
            keysym = keysym || 0;

            Log.Info("Sending key (" + (down ? "down" : "up") + "): keysym " + keysym + ", scancode " + scancode);

            if (this._isPrimaryDisplay) {
                RFB.messages.QEMUExtendedKeyEvent(this._sock, keysym, down, scancode);
            } else {
                this._proxyRFBMessage('QEMUExtendedKeyEvent', [ keysym, down, scancode ])
            }
        } else {
            if (!keysym) {
                return;
            }
            if (this._isPrimaryDisplay) {
                RFB.messages.keyEvent(this._sock, keysym, down ? 1 : 0);
            } else {
                this._proxyRFBMessage('keyEvent', [ keysym, down ? 1 : 0 ])
            }
        }
    }

    sendKeepAlive() {
        if (this._rfbConnectionState !== 'connected') { return; }

        if (this._isPrimaryDisplay) {
            RFB.messages.keepAlive(this._sock);
        } else {
            this._proxyRFBMessage('keepAlive', []);
        }
    }

    focus(options = {}) {
        this._keyboard.focus(options);
    }

    blur() {
        this._keyboard.blur();
    }

    isLocalEditableFocused() {
        const el = document.activeElement;
        if (!el || el.id === 'noVNC_keyboardinput')
            return false;

        return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    }

    checkLocalClipboard() {
        if (this.clipboardUp && this.clipboardSeamless && this._resendClipboardNextUserDrivenEvent) {
            this._resendClipboardNextUserDrivenEvent = false;
            if (this.clipboardBinary) {
                navigator.clipboard.read().then((data) => {
                    this.clipboardPasteDataFrom(data);
                }, (err) => {
                    Log.Debug("No data in clipboard: " + err);
                });
            } else {
                if (navigator.clipboard && navigator.clipboard.readText) {
                    navigator.clipboard.readText().then(function (text) {
                        this.clipboardPasteFrom(text);
                    }.bind(this)).catch(function () {
                        return Log.Debug("Failed to read system clipboard");
                    });
                }
            }
        }
    }

    clipboardPasteFrom(text) {
        if (this._rfbConnectionState !== 'connected' || this._viewOnly) { return; }
        if (!(typeof text === 'string' && text.length > 0)) { return; }

        let data = new TextEncoder().encode(text);

        let h = hashUInt8Array(data);
        // avoid resending the same data if larger than 64k
        if (h === this._clipHash) {
            Log.Debug('No clipboard changes');
            return;
        } else {
            this._clipHash = h;
        }

        let dataset = [];
        let mimes = [ 'text/plain' ];
        dataset.push(data);

        if (this._isPrimaryDisplay) {
            RFB.messages.sendBinaryClipboard(this._sock, dataset, mimes);
        } else {
            this._proxyRFBMessage('sendBinaryClipboard', [ dataset, mimes ]);
        }

    }

    async clipboardPasteDataFrom(clipdata) {
        if (this._rfbConnectionState !== 'connected' || this._viewOnly) { return; }

        let dataset = [];
        let mimes = [];
        let h = 0;
        for (let i = 0; i < clipdata.length; i++) {
            for (let ti = 0; ti < clipdata[i].types.length; ti++) {
                let mime = clipdata[i].types[ti];

                switch (mime) {
                    case 'image/png':
                    case 'text/plain':
                    case 'text/html':
                        let blob = await clipdata[i].getType(mime);
                        if (!blob) {
                            continue;
                        }
                        let buff = await blob.arrayBuffer();
                        let data = new Uint8Array(buff);

                        if (!h) {
                            h = hashUInt8Array(data);
                            // avoid resending the same data if larger than 64k
                            if (h === this._clipHash) {
                                Log.Debug('No clipboard changes');
                                return;
                            } else {
                                this._clipHash = h;
                            }
                        }

                        if (mimes.includes(mime)) {
                            continue;
                        }

                        mimes.push(mime);
                        dataset.push(data);
                        Log.Debug('Sending mime type: ' + mime);
                        break;
                    default:
                        Log.Info('skipping clip send mime type: ' + mime)
                }

            }
        }

        //if png is present and  text/plain is not, remove other variations of images to save bandwidth
        //if png is present with text/plain, then remove png. Word will put in a png of copied text
        if (mimes.includes('image/png') && !mimes.includes('text/plain')) {
            let i = mimes.indexOf('image/png');
            mimes = mimes.slice(i, i+1);
            dataset = dataset.slice(i, i+1);
        } else if (mimes.includes('image/png') && mimes.includes('text/plain')) {
            let i = mimes.indexOf('image/png');
            mimes.splice(i, 1);
            dataset.splice(i, 1);
        }


        if (dataset.length > 0) {
            if (this._isPrimaryDisplay) {
                RFB.messages.sendBinaryClipboard(this._sock, dataset, mimes);
            } else {
                this._proxyRFBMessage('sendBinaryClipboard', [ dataset, mimes ]);
            }
        }

    }

    requestBottleneckStats() {
        if (this._isPrimaryDisplay) {
            RFB.messages.requestStats(this._sock, messages.msgTypeRequestStats);
            RFB.messages.requestStats(this._sock, messages.msgTypeNetworkStats);
            RFB.messages.requestStats(this._sock, messages.msgTypeSystemStats);
        }
    }

    subscribeUnixRelay(name, processRelayFn) {
        if (this._isPrimaryDisplay){
            this._unixRelays = this._unixRelays || {};
            this._unixRelays[name] = processRelayFn;
            RFB.messages.sendSubscribeUnixRelay(this._sock, name);
        }
    }

    sendUnixRelayData(name, payload) {
        if (this._isPrimaryDisplay) {
            RFB.messages.sendUnixRelay(this._sock, name, payload);
        }
    }

    // ===== PRIVATE METHODS =====

    _setLastActive() {
        this.lastActiveAt = Date.now();
        this.dispatchEvent(new CustomEvent("activity", {
            detail: { lastActiveAt: this.lastActiveAt },
        }));
    }

    _setupWebSocket() {
        this._sock = new Websock();
        this._sock.on('message', () => {
            this._handleMessage();
        });
        this._sock.on('open', () => {
            if ((this.isConnecting) &&
                (this._rfbInitState === '')) {
                this._rfbInitState = 'ProtocolVersion';
                Log.Debug("Starting VNC handshake");
            } else {
                this._fail("Unexpected server connection while " +
                    this._rfbConnectionState);
            }
        });
        this._sock.on('close', (e) => {
            Log.Debug("WebSocket on-close event");
            let msg = "";
            if (e.code) {
                msg = "(code: " + e.code;
                if (e.reason) {
                    msg += ", reason: " + e.reason;
                }
                msg += ")";
            }
            if (typeof e.code === 'number') {
                this._disconnectCode = e.code;
            }

            if (e.reason) {
                this._disconnectReason = e.reason;
            }

            if (this._serverDisconnectNotice) {
                const notice = this._serverDisconnectNotice;
                if (notice.reason && !this._disconnectReason) {
                    this._disconnectReason = notice.reason;
                }
                this._rfbCleanDisconnect = !!notice.graceful;
                this._lastServerDisconnectNotice = notice;
                this._serverDisconnectNotice = null;
            } else if (e.wasClean === false || e.code === 1006) {
                this._rfbCleanDisconnect = false;
            }
            switch (this._rfbConnectionState) {
                case 'connecting':
                    this._fail("Connection closed " + msg);
                    break;
                case 'connected':
                    // Handle disconnects that were initiated server-side
                    this._updateConnectionState('disconnecting');
                    this._updateConnectionState('disconnected');
                    break;
                case 'disconnecting':
                    // Normal disconnection path
                    this._updateConnectionState('disconnected');
                    break;
                case 'disconnected':
                    this._fail("Unexpected server disconnect " +
                        "when already disconnected " + msg);
                    break;
                default:
                    this._fail("Unexpected server disconnect before connecting " +
                        msg);
                    break;
            }
            this._sock.off('close');
            // Delete reference to raw channel to allow cleanup.
            this._rawChannel = null;
        });
        this._sock.on('error', e => Log.Warn("WebSocket on-error event"));

        // Slight delay of the actual connection so that the caller has
        // time to set up callbacks
        this._connectTimer = setTimeout(() => {
            this._connectTimer = null;
            this._updateConnectionState('connecting');
        });
    }

    _connect() {
        Log.Debug(">> RFB.connect");

        this._serverSupportsTouch = false;

        if (this._url && this._isPrimaryDisplay) {
            try {
                Log.Info(`connecting to ${this._url}`);
                this._sock.open(this._url, this._wsProtocols);
                if (!this._preserveLastActiveAtOnConnect) {
                    this._setLastActive();
                }
            } catch (e) {
                if (e.name === 'SyntaxError') {
                    this._fail("Invalid host or port (" + e + ")");
                } else {
                    this._fail("Error when opening socket (" + e + ")");
                }
            }
        } else if (this._isPrimaryDisplay) {
            try {
                Log.Info(`attaching ${this._rawChannel} to Websock`);
                this._sock.attach(this._rawChannel);
            } catch (e) {
                this._fail("Error attaching channel (" + e + ")");
            }
        }

        // Make our elements part of the page
        this._target.appendChild(this._screen);

        this._updateGestureHandler();

        this._cursor.attach(this._canvas);
        this._refreshCursor();

        // Monitor size changes of the screen
        // FIXME: Use ResizeObserver, or hidden overflow
        window.addEventListener('resize', this._eventHandlers.windowResize);

        // Always grab focus on some kind of click event
        this._canvas.addEventListener("mousedown", this._eventHandlers.focusCanvas);
        this._canvas.addEventListener("touchstart", this._eventHandlers.focusCanvas);
        this._canvas.addEventListener("focus", this._eventHandlers.handleFocusChange);
        window.addEventListener("focus", this._eventHandlers.handleFocusChange);
        window.addEventListener("blur", this._eventHandlers.handleFocusChange);
        document.addEventListener("visibilitychange", this._eventHandlers.handleVisibilityChange);

        //User cursor moves outside of the window
        window.addEventListener("mouseover", this._eventHandlers.handleMouseOut);

        // In order for the keyboard to not occlude the input being edited
        // we move the hidden input we use for triggering the keyboard to the last click
        // position which should trigger a page being moved down enough
        // to show the input. On Android the whole website gets resized so we don't
        // have to do anything.
        if (isIOS()) {
            this._canvas.addEventListener("touchend", this._eventHandlers.updateHiddenKeyboard);
            this._iosKeyboard.attach();
        }

        // Mouse events
        this._canvas.addEventListener('mousedown', this._eventHandlers.handleMouse);
        this._canvas.addEventListener('mouseup', this._eventHandlers.handleMouse);
        this._canvas.addEventListener('mousemove', this._eventHandlers.handleMouse);
        // Prevent middle-click pasting (see handler for why we bind to document)
        this._canvas.addEventListener('click', this._eventHandlers.handleMouse);
        // preventDefault() on mousedown doesn't stop this event for some
        // reason so we have to explicitly block it
        this._canvas.addEventListener('contextmenu', this._eventHandlers.handleMouse);

        // Pointer Lock listeners need to be installed in document instead of the canvas.
        if (document.onpointerlockchange !== undefined) {
            document.addEventListener('pointerlockchange', this._eventHandlers.handlePointerLockChange, false);
            document.addEventListener('pointerlockerror', this._eventHandlers.handlePointerLockError, false);
        } else if (document.onmozpointerlockchange !== undefined) {
            document.addEventListener('mozpointerlockchange', this._eventHandlers.handlePointerLockChange, false);
            document.addEventListener('mozpointerlockerror', this._eventHandlers.handlePointerLockError, false);
        }

        // Wheel events
        this._canvas.addEventListener("wheel", this._eventHandlers.handleWheel);

        // Gesture events
        this._canvas.addEventListener("gesturestart", this._eventHandlers.handleGesture);
        this._canvas.addEventListener("gesturemove", this._eventHandlers.handleGesture);
        this._canvas.addEventListener("gestureend", this._eventHandlers.handleGesture);

        this._canvas.addEventListener("touchstart", this._eventHandlers.handleNativeTouch, true);
        this._canvas.addEventListener("touchmove", this._eventHandlers.handleNativeTouch, true);
        this._canvas.addEventListener("touchend", this._eventHandlers.handleNativeTouch, true);
        this._canvas.addEventListener("touchcancel", this._eventHandlers.handleNativeTouch, true);

        this._resendClipboardNextUserDrivenEvent = true;

        this._webrtcTimer = setTimeout(() => { this._webrtc._applyWebRTCMediaState('connect'); }, 3000);

        Log.Debug("<< RFB.connect");
    }

    _disconnect() {
        Log.Debug(">> RFB.disconnect");
        this._cursor.detach();
        this._canvas.removeEventListener("gesturestart", this._eventHandlers.handleGesture);
        this._canvas.removeEventListener("gesturemove", this._eventHandlers.handleGesture);
        this._canvas.removeEventListener("gestureend", this._eventHandlers.handleGesture);
        this._canvas.removeEventListener("touchstart", this._eventHandlers.handleNativeTouch, true);
        this._canvas.removeEventListener("touchmove", this._eventHandlers.handleNativeTouch, true);
        this._canvas.removeEventListener("touchend", this._eventHandlers.handleNativeTouch, true);
        this._canvas.removeEventListener("touchcancel", this._eventHandlers.handleNativeTouch, true);
        this._canvas.removeEventListener("wheel", this._eventHandlers.handleWheel);
        this._iosKeyboard?.detach();
        this._canvas.removeEventListener('mousedown', this._eventHandlers.handleMouse);
        this._canvas.removeEventListener('mouseup', this._eventHandlers.handleMouse);
        this._canvas.removeEventListener('mousemove', this._eventHandlers.handleMouse);
        this._canvas.removeEventListener('click', this._eventHandlers.handleMouse);
        this._canvas.removeEventListener('contextmenu', this._eventHandlers.handleMouse);
        if (document.onpointerlockchange !== undefined) {
            document.removeEventListener('pointerlockchange', this._eventHandlers.handlePointerLockChange);
            document.removeEventListener('pointerlockerror', this._eventHandlers.handlePointerLockError);
        } else if (document.onmozpointerlockchange !== undefined) {
            document.removeEventListener('mozpointerlockchange', this._eventHandlers.handlePointerLockChange);
            document.removeEventListener('mozpointerlockerror', this._eventHandlers.handlePointerLockError);
        }
        this._canvas.removeEventListener("mousedown", this._eventHandlers.focusCanvas);
        this._canvas.removeEventListener("touchstart", this._eventHandlers.focusCanvas);
        this._canvas.removeEventListener("focus", this._eventHandlers.handleFocusChange);
        window.removeEventListener('resize', this._eventHandlers.windowResize);
        window.removeEventListener('focus', this._eventHandlers.handleFocusChange);
        window.removeEventListener('blur', this._eventHandlers.handleFocusChange);
        window.removeEventListener('mouseover', this._eventHandlers.handleMouseOut);
        document.removeEventListener('visibilitychange', this._eventHandlers.handleVisibilityChange);

        this._keyboard.ungrab();
        this._gestures.detach();
        this._webrtc._stopImageChannel(false);
        this._webrtc._teardownAllWebRTCScreens();
        if (this._isPrimaryDisplay) {
            this._sock.close();
        }

        try {
            this._target.removeChild(this._screen);
        } catch (e) {
            if (e.name === 'NotFoundError') {
                // Some cases where the initial connection fails
                // can disconnect before the _screen is created
            } else {
                throw e;
            }
        }
        this._decoders[encodings.encodingKasmVideo]?.dispose?.();
        this._display.dispose();
        if (this._controlChannel) {
            if (this._boundHandleControlMessage) {
                this._controlChannel.removeEventListener?.('message', this._boundHandleControlMessage);
            }
            this._controlChannel.close?.();
            this._controlChannel = null;
        }
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
        clearTimeout(this._webrtcTimer);
        this._webrtcTimer = null;
        clearTimeout(this._forceFullFrameUpdateTimeout);
        this._forceFullFrameUpdateTimeout = null;
        clearTimeout(this._resizeTimeout);
        this._resizeTimeout = null;
        clearTimeout(this._mouseMoveTimer);
        this._mouseMoveTimer = null;
        window.localStorage.removeItem('lastWindow')
        Log.Debug("<< RFB.disconnect");
    }

    _updateHiddenKeyboard(event) {
        // On iOS 15 the navigation bar is at the bottom so we need to account for it
        const input = document.getElementById('noVNC_keyboardinput');
        const y = Math.max(0, event.pageY - 50);
        input.style.top = `${y}px`;
        input.style.left = `${event.pageX}px`;

        requestAnimationFrame(() => {
            input.style.pointerEvents = 'none';
        });
    }

    _handleFocusChange(event) {
        this._resendClipboardNextUserDrivenEvent = true;
        if (event.type == 'focus' && event.currentTarget instanceof Window) {

            if (this._lastVisibilityState === 'visible') {
                const lastWindow = window.localStorage.getItem('lastWindow')
                Log.Debug("Window focused while user switched between windows.");
                // added for multi-montiors
                // as user moves from window to window, focus change loses a click, this marks the next mouse
                // move to simulate a left click. We wait for the next mouse move because we need accurate x,y coords
                if (lastWindow != event.currentTarget.name) {
                    this._sendLeftClickonNextMove = true;
                    window.localStorage.setItem('lastWindow', event.currentTarget.name)
                }
            } else {
                Log.Debug("Window focused while user switched between tabs.");
            }

            if (this._keyboard.enableIME && this.focusOnClick && !this._viewOnly && (WebUtil.isInsideKasmVDI() || !this.isLocalEditableFocused()))
                this.focus();
        }

        if (document.visibilityState === "visible" && this._lastVisibilityState === "hidden") {
            Log.Debug("Window is now visible.");
            this._lastVisibilityState = document.visibilityState;
        }
    }

    _handleVisibilityChange(event) {
        if (document.visibilityState === "hidden") {
            this._lastVisibilityState = document.visibilityState;
            Log.Debug("Window is not visible.")
        }
    }

    _focusCanvas(event) {
        // Do not let the touch-generated mousedown focus the IME before click.
        if (this._iosKeyboard?.ownsMouse && this.nativeTouchActive &&
            event.type === 'mousedown') return;
        // Hack:
        // On most mobile phones it's possible to play audio
        // only if it's triggered by user action. It's also
        // impossible to listen for touch events on child frames (on mobile phones)
        // so we catch those events here but forward the audio unlocking to the parent window
        window.parent.postMessage({
            action: "enable_audio",
            value: null
        }, "*");

        // Re-enable pointerLock if relative cursor is enabled
        // pointerLock must come from user initiated event
        if (!this._pointerLock && this._directMouseEnabled) {
            this.pointerLock = true;
        }

        if (this._resendClipboardNextUserDrivenEvent) {
            this.checkLocalClipboard();
        }

        if (!this.focusOnClick) {
            return;
        }

        const deferToTouchEnd = isIOS() && this.nativeTouchActive &&
                                event.type === 'touchstart';

        this.focus({virtualKeyboard: !deferToTouchEnd});
    }

    _setDesktopName(name) {
        this._fbName = name;
        this.dispatchEvent(new CustomEvent(
            "desktopname",
            { detail: { name: this._fbName } }));
    }

    _windowResize(event) {
        // If the window resized then our screen element might have
        // as well. Update the viewport dimensions.
        window.requestAnimationFrame(() => {
            this._screenSize();
            this._updateClip();
            this._updateScale();
        });

        this.dispatchEvent(new CustomEvent("screenregistered", { }));

        if (this._resizeSession) {
            // Request changing the resolution of the remote display to
            // the size of the local browser viewport.

            // In order to not send multiple requests before the browser-resize
            // is finished we wait 0.5 seconds before sending the request.
            this._scheduleRemoteResize();
        }
    }

    // Update state of clipping in Display object, and make sure the
    // configured viewport matches the current screen size
    _updateClip() {
        const curClip = this._display.clipViewport;
        let newClip = this._clipViewport;

        if (this._scaleViewport) {
            // Disable viewport clipping if we are scaling
            newClip = false;
        }

        if (curClip !== newClip) {
            this._display.clipViewport = newClip;
        }

        if (newClip) {
            // When clipping is enabled, the screen is limited to
            // the size of the container.
            const size = this._screenSize();
            this._display.viewportChangeSize(size.screens[0].serverWidth, size.screens[0].serverHeight);
            this._fixScrollbars();
        }
    }

    _updateScale() {
        if (!this._scaleViewport) {
            this._display.scale = 1.0;
        } else {
            const vp = this._display.screens[0];
            const awaitingSecondaryReattach = this._expectedSecondaryScreens > 0 &&
                (this._display.screens.length - 1) < this._expectedSecondaryScreens;
            const preserveReported = awaitingSecondaryReattach && vp &&
                vp.serverReportedWidth > 0 && vp.serverReportedHeight > 0 &&
                vp.serverWidth === vp.serverReportedWidth &&
                vp.serverHeight === vp.serverReportedHeight;
            const size = this._screenSize();
            if (preserveReported) {
                const containerW = size.screens[0].containerWidth || size.screens[0].width || vp.serverReportedWidth;
                const containerH = size.screens[0].containerHeight || size.screens[0].height || vp.serverReportedHeight;
                const repW = vp.serverReportedWidth;
                const repH = vp.serverReportedHeight;
                vp.serverWidth = repW;
                vp.serverHeight = repH;
                vp.x2 = (vp.x || 0) + repW;
                vp.y2 = (vp.y || 0) + repH;
                const fitScale = (containerW > 0 && containerH > 0)
                    ? Math.min(containerW / repW, containerH / repH)
                    : size.screens[0].scale;
                vp.scale = fitScale;
                this._display.autoscale(containerW, containerH, fitScale);
            } else {
                this._display.autoscale(size.screens[0].width, size.screens[0].height, size.screens[0].scale);
            }
        }
        this._fixScrollbars();
    }

    _assignServerScreenIds(size) {
        const rects = this._serverScreenRects || [];
        const knownIds = this._knownServerScreenIds || [];
        const usedRectIdx = new Set();
        const usedIds = new Set();
        const assignedIds = new Array(size.screens.length).fill(null);
        const assignedFlags = new Array(size.screens.length).fill(null);

        if (size.screens.length > 0) {
            if (isValidVideoScreenId(this._primaryServerScreenId)) {
                const pId = this._primaryServerScreenId >>> 0;
                assignedIds[0] = pId;
                usedIds.add(pId);
                const pRectIdx = rects.findIndex(r => typeof r.id === 'number' && (r.id >>> 0) === pId);
                if (pRectIdx >= 0) {
                    usedRectIdx.add(pRectIdx);
                    assignedFlags[0] = typeof rects[pRectIdx].flags === 'number' ? (rects[pRectIdx].flags >>> 0) : null;
                }
            } else if (rects.length > 0 && isValidVideoScreenId(rects[0].id)) {
                assignedIds[0] = rects[0].id >>> 0;
                assignedFlags[0] = typeof rects[0].flags === 'number' ? (rects[0].flags >>> 0) : null;
                usedRectIdx.add(0);
                usedIds.add(assignedIds[0]);
            }
        }

        for (let i = 1; i < size.screens.length; i++) {
            const s = size.screens[i];
            if (isValidVideoScreenId(s.serverScreenId)) {
                const existingId = s.serverScreenId >>> 0;
                const knownOrPresent = knownIds.includes(existingId) ||
                    rects.some(r => typeof r.id === 'number' && (r.id >>> 0) === existingId);
                if (!usedIds.has(existingId) && knownOrPresent) {
                    assignedIds[i] = existingId;
                    usedIds.add(existingId);
                    const rIdx = rects.findIndex(r => typeof r.id === 'number' && (r.id >>> 0) === existingId);
                    if (rIdx >= 0) {
                        usedRectIdx.add(rIdx);
                        assignedFlags[i] = typeof rects[rIdx].flags === 'number' ? (rects[rIdx].flags >>> 0) : null;
                    }
                }
            }
        }

        for (let i = 1; i < size.screens.length; i++) {
            if (assignedIds[i] !== null) continue;
            const s = size.screens[i];
            for (let r = 0; r < rects.length; r++) {
                if (usedRectIdx.has(r) || !isValidVideoScreenId(rects[r].id)) continue;
                const rId = rects[r].id >>> 0;
                if (usedIds.has(rId)) continue;
                if (rects[r].x === s.x && rects[r].y === s.y) {
                    assignedIds[i] = rId;
                    assignedFlags[i] = typeof rects[r].flags === 'number' ? (rects[r].flags >>> 0) : null;
                    usedRectIdx.add(r);
                    usedIds.add(rId);
                    break;
                }
            }
        }

        for (let i = 1; i < size.screens.length; i++) {
            if (assignedIds[i] !== null) continue;
            for (let r = 0; r < rects.length; r++) {
                if (usedRectIdx.has(r) || !isValidVideoScreenId(rects[r].id)) continue;
                const rId = rects[r].id >>> 0;
                if (usedIds.has(rId)) continue;
                assignedIds[i] = rId;
                assignedFlags[i] = typeof rects[r].flags === 'number' ? (rects[r].flags >>> 0) : null;
                usedRectIdx.add(r);
                usedIds.add(rId);
                break;
            }
        }

        for (let i = 1; i < size.screens.length; i++) {
            if (assignedIds[i] !== null) continue;
            for (const kId of knownIds) {
                if (!isValidVideoScreenId(kId)) continue;
                const id = kId >>> 0;
                if (!usedIds.has(id)) {
                    assignedIds[i] = id;
                    usedIds.add(id);
                    break;
                }
            }
        }

        let nextFallbackId = 0;
        for (let i = 0; i < size.screens.length; i++) {
            if (assignedIds[i] === null) {
                while (usedIds.has(nextFallbackId)) {
                    nextFallbackId++;
                }
                assignedIds[i] = nextFallbackId;
                usedIds.add(nextFallbackId);
            }
            size.screens[i].serverScreenId = assignedIds[i];
            if (assignedFlags[i] !== null) {
                size.screens[i].serverScreenFlags = assignedFlags[i];
            }
        }
    }

    _serverLayoutMatches(size) {
        const rects = this._serverScreenRects || [];
        if (this._fbWidth !== size.serverWidth || this._fbHeight !== size.serverHeight) {
            return false;
        }
        if (rects.length !== size.screens.length) {
            return false;
        }
        for (let i = 0; i < size.screens.length; i++) {
            const s = size.screens[i];
            const r = rects[i];
            if (!r ||
                !isValidVideoScreenId(r.id) ||
                !isValidVideoScreenId(s.serverScreenId) ||
                (r.id >>> 0) !== (s.serverScreenId >>> 0) ||
                r.x !== s.x ||
                r.y !== s.y ||
                r.width !== s.serverWidth ||
                r.height !== s.serverHeight) {
                return false;
            }
        }
        return true;
    }

    _restoreSingleScreenFallback() {
        if (this._display.screens.length === 1 && this._fbWidth > 0 && this._fbHeight > 0) {
            if (!this._clipViewport) {
                this._display.applyServerResolution(this._fbWidth, this._fbHeight, 0);
                this._display.viewportChangeSize(this._fbWidth, this._fbHeight);
            }
            this._updateClip();
            this._updateScale();
        }
    }

    _scheduleRemoteResize() {
        const stillAwaitingReattach = this._expectedSecondaryScreens > 0 &&
            (this._display.screens.length - 1) < this._expectedSecondaryScreens;
        if (!stillAwaitingReattach && this._expectedSecondaryScreens > 0) {
            this._expectedSecondaryScreens = 0;
            this._reattachWindowDone = true;
            this.dispatchEvent(new CustomEvent("reattachwindowcomplete", {}));
        }
        const delay = stillAwaitingReattach ? 1500 : 500;
        clearTimeout(this._resizeTimeout);
        this._resizeTimeout = setTimeout(this._requestRemoteResize.bind(this), delay);
    }

    // Requests a change of remote desktop size. This message is an extension
    // and may only be sent if we have received an ExtendedDesktopSize message
    _requestRemoteResize() {
        clearTimeout(this._resizeTimeout);
        this._resizeTimeout = null;

        if (this._isPrimaryDisplay) {
            if (this._rfbConnectionState !== 'connected') {
                return;
            }
            if (this._expectedSecondaryScreens > 0) {
                this._expectedSecondaryScreens = 0;
                this._reattachWindowDone = true;
                this.dispatchEvent(new CustomEvent("reattachwindowcomplete", {}));
                this._restoreSingleScreenFallback();
            }
            if (
                (this._viewOnly || !this._supportsSetDesktopSize) ||
                (!this._resizeSession && !this._forcedResolutionX && !this._forcedResolutionY)
            ) {
                return;
            }

            const screensBefore = this._display.snapshotScreens();
            const candidate = this._screenSize(undefined, true);

            if (!this._validateDimensions(candidate.serverWidth, candidate.serverHeight)) {
                Log.Warn("Not requesting remote resize to " + candidate.serverWidth + "x" + candidate.serverHeight + " (max " + MAX_FB_DIMENSION + ")");
                this._display.restoreScreens(screensBefore);

                return;
            }

            //zero out the server reported resolution
            for (let i=0; i < this._display.screens.length; i++) {
                this._display.applyServerResolution(0, 0, this._display.screens[i].screenIndex);
            }

            const size = this._screenSize(undefined, this._resizeSession);
            this._assignServerScreenIds(size);
            if (!validateDesktopLayout(size, MAX_FB_DIMENSION)) {
                Log.Warn("Not requesting remote resize due to invalid desktop layout.");
                this._display.restoreScreens(screensBefore);
                return;
            }
            if (this._serverLayoutMatches(size)) {
                for (let i = 0; i < this._serverScreenRects.length; i++) {
                    this._display.applyServerResolution(
                        this._serverScreenRects[i].width,
                        this._serverScreenRects[i].height,
                        i
                    );
                }
                this._resize(this._fbWidth, this._fbHeight);
                if (this._webrtc && typeof this._webrtc.requestOffersForSecondaryScreens === 'function') {
                    this._webrtc.requestOffersForSecondaryScreens();
                }
                this._requestFullRefresh();
                Log.Debug('Server screen layout already matches ' +
                    size.serverWidth + 'x' + size.serverHeight + '; skipping SetDesktopSize');
                return;
            }

            this._forceFullFrameUpdateAfterResize = true;
            RFB.messages.setDesktopSize(this._sock, size, this._screenFlags);

            Log.Debug('Requested new desktop size: ' +
                size.serverWidth + 'x' + size.serverHeight);
        } else if (this._display.screenIndex > 0) {
            //re-register the secondary display with new resolution
            let details = null
            const initialAutoPlacementValue = window.localStorage.getItem('autoPlacement')
            if (initialAutoPlacementValue === null) {
                details = {
                    left: window.screenLeft,
                    top: window.screenTop
                }
            }

            this._registerSecondaryDisplay(this._display.screens[0], details);
        } else if (!this._isPrimaryDisplay) {
            this._pendingSecondaryResizeOnConfirm = true;
        }
    }

    _requestFullRefresh() {
        RFB.messages.fbUpdateRequest(this._sock, false, 0, 0, this._fbWidth, this._fbHeight);
    }

    // Gets the the size of the available screen
    _screenSize (limited, ignoreServerReported) {
        return this._display.getScreenSize(this.videoQuality, this.forcedResolutionX, this.forcedResolutionY, this._hiDpi, limited, !this._resizeSession, this._streamMode, ignoreServerReported);
    }

    _fixScrollbars() {
        // This is a hack because Chrome screws up the calculation
        // for when scrollbars are needed. So to fix it we temporarily
        // toggle them off and on.
        const orig = this._screen.style.overflow;
        this._screen.style.overflow = 'hidden';
        // Force Chrome to recalculate the layout by asking for
        // an element's dimensions
        this._screen.getBoundingClientRect();
        this._screen.style.overflow = orig;
    }

    /*
     * Connection states:
     *   connecting
     *   connected
     *   disconnecting
     *   disconnected - permanent state
     */
    _updateConnectionState(state) {
        const oldstate = this._rfbConnectionState;

        if (state === oldstate) {
            Log.Debug("Already in state '" + state + "', ignoring");
            return;
        }

        // The 'disconnected' state is permanent for each RFB object
        if (oldstate === 'disconnected') {
            Log.Error("Tried changing state of a disconnected RFB object");
            return;
        }

        // Ensure proper transitions before doing anything
        switch (state) {
            case 'connected':
                if (oldstate !== 'connecting') {
                    Log.Error("Bad transition to connected state, " +
                        "previous connection state: " + oldstate);
                    return;
                }
                break;

            case 'disconnected':
                if (oldstate !== 'disconnecting') {
                    Log.Error("Bad transition to disconnected state, " +
                        "previous connection state: " + oldstate);
                    return;
                }
                break;

            case 'connecting':
                if (oldstate !== '') {
                    Log.Error("Bad transition to connecting state, " +
                        "previous connection state: " + oldstate);
                    return;
                }
                break;

            case 'disconnecting':
                if (oldstate !== 'connected' && oldstate !== 'connecting') {
                    Log.Error("Bad transition to disconnecting state, " +
                        "previous connection state: " + oldstate);
                    return;
                }
                break;

            case 'proxied':
                //secondary display that needs to proxy messages through the broadcast channel
                break;

            default:
                Log.Error("Unknown connection state: " + state);
                return;
        }

        // State change actions

        this._rfbConnectionState = state;

        Log.Debug("New state '" + state + "', was '" + oldstate + "'.");

        if (state === 'connecting') {
            this._disconnectReason = null;
            this._disconnectCode = null;
            this._serverDisconnectNotice = null;
            this._lastServerDisconnectNotice = null;
            this._rfbCleanDisconnect = true;
        }

        if (this._disconnTimer && state !== 'disconnecting') {
            Log.Debug("Clearing disconnect timer");
            clearTimeout(this._disconnTimer);
            this._disconnTimer = null;

            // make sure we don't get a double event
            if (this._isPrimaryDisplay) {
                this._sock.off('close');
            }
        }

        switch (state) {
            case 'connecting':
                this._connect();
                break;

            case 'connected':
                this.dispatchEvent(new CustomEvent("connect", { detail: {} }));
                if (this._isPrimaryDisplay) {
                    this._proxyRFBMessage('primaryconnected');
                }
                break;

            case 'disconnecting':
                if (this._isPrimaryDisplay) {
                    this._proxyRFBMessage('secondarydisconnected');
                }
                this._disconnect();

                this._disconnTimer = setTimeout(() => {
                    Log.Error("Disconnection timed out.");
                    this._updateConnectionState('disconnected');
                }, DISCONNECT_TIMEOUT * 1000);
                break;

            case 'disconnected':
                this.dispatchEvent(new CustomEvent(
                    "disconnect", { detail:
                            { clean: this._rfbCleanDisconnect,
                                reason: this._disconnectReason,
                                code: this._disconnectCode,
                                serverNotice: this._lastServerDisconnectNotice } }));
                this._disconnectReason = null;
                this._disconnectCode = null;
                this._lastServerDisconnectNotice = null;
                break;
        }
    }

    /* Print errors and disconnect
     *
     * The parameter 'details' is used for information that
     * should be logged but not sent to the user interface.
     */
    _fail(details) {
        switch (this._rfbConnectionState) {
            case 'disconnecting':
                Log.Error("Failed when disconnecting: " + details);
                break;
            case 'connected':
                Log.Error("Failed while connected: " + details);
                break;
            case 'connecting':
                Log.Error("Failed when connecting: " + details);
                break;
            default:
                Log.Error("RFB failure: " + details);
                break;
        }
        this._disconnectReason = details;
        this._disconnectCode = null;
        this._serverDisconnectNotice = null;
        this._rfbCleanDisconnect = false; //This is sent to the UI

        // Transition to disconnected without waiting for socket to close
        this._updateConnectionState('disconnecting');
        this._updateConnectionState('disconnected');

        return false;
    }

    _setCapability(cap, val) {
        this._capabilities[cap] = val;
        this.dispatchEvent(new CustomEvent("capabilities",
            { detail: { capabilities: this._capabilities } }));
    }

    _matchesSessionScope(incomingScope) {
        return !this._sessionScope || !incomingScope || this._sessionScope === incomingScope;
    }

    _proxyRFBMessage(messageType, data) {
        if (!this._controlChannel) { return; }
        let message = {
            eventType: messageType,
            args: data,
            screenID: this._display.screenID,
            screenIndex: this._display.screenIndex,
            mouseLastScreenIndex: this._mouseLastScreenIndex,
            sessionScope: this._sessionScope,
        }
        this._controlChannel.postMessage(message);
    }

    _handleControlMessage(event) {
        if (!event || !event.data || typeof event.data !== 'object') {
            return;
        }
        if (this._matchesSessionScope && !this._matchesSessionScope(event.data.sessionScope)) {
            return;
        }
        if (this._isPrimaryDisplay) {
            if (this._rfbConnectionState !== 'connected') {
                return;
            }
            // Secondary to Primary screen message
            let coords;
            switch (event.data.eventType) {
                case 'register': {
                    if (typeof event.data.screenID !== 'string' || !event.data.screenID) {
                        break;
                    }
                    const details = {
                        ...(event.data.details && typeof event.data.details === 'object' ? event.data.details : {}),
                        screenID: event.data.screenID,
                        windowId: event.data.windowId || null
                    };
                    const regResult = this._display.addScreen(event.data.screenID, event.data.width, event.data.height, event.data.pixelRatio, event.data.containerHeight, event.data.containerWidth, event.data.scale, event.data.serverWidth, event.data.serverHeight, event.data.x, event.data.y, event.data.windowId);
                    if (regResult === false) {
                        break;
                    }
                    const regIndex = this._display.screens.findIndex(s => s.screenID === event.data.screenID);
                    if (regIndex > 0) {
                        this._proxyRFBMessage('screenRegistrationConfirmed', [
                            this._display.screens[regIndex].screenID,
                            regIndex,
                            this._display.screens[regIndex].x,
                            this._display.screens[regIndex].y
                        ]);
                        this.refreshSecondaryDisplays();
                    }
                    this._sendEncodings();
                    this._scheduleRemoteResize();
                    this.dispatchEvent(new CustomEvent("screenregistered", { detail: details }));
                    Log.Info(`Secondary monitor (${event.data.screenID}) has been registered.`);
                    break;
                }
                case 'reattach': {
                    if (typeof event.data.screenID !== 'string' || !event.data.screenID) {
                        break;
                    }
                    const existed = this._display.screens.some(s => s.screenID === event.data.screenID);
                    const result = this._display.addScreen(event.data.screenID, event.data.width, event.data.height, event.data.pixelRatio, event.data.containerHeight, event.data.containerWidth, event.data.scale, event.data.serverWidth, event.data.serverHeight, event.data.x, event.data.y, event.data.windowId, !existed);
                    const reattachIndex = this._display.screens.findIndex(s => s.screenID === event.data.screenID);
                    if (reattachIndex <= 0) {
                        break;
                    }
                    this._proxyRFBMessage('screenRegistrationConfirmed', [
                        this._display.screens[reattachIndex].screenID,
                        reattachIndex,
                        this._display.screens[reattachIndex].x,
                        this._display.screens[reattachIndex].y
                    ]);
                    this.refreshSecondaryDisplays();
                    if (!existed) {
                        this._sendEncodings();
                    }
                    if (!existed || result) {
                        this._scheduleRemoteResize();
                        this.dispatchEvent(new CustomEvent("screenregistered", {
                            detail: {
                                screenID: event.data.screenID,
                                windowId: event.data.windowId,
                                reattach: !existed
                            }
                        }));
                    }
                    Log.Info(`Secondary monitor (${event.data.screenID}) has been reattached.`);
                    break;
                }
                case 'unregister':
                    if (this._display.removeScreen(event.data.screenID)) {
                        Log.Info(`Secondary monitor (${event.data.screenID}) has been removed.`);
                        this.dispatchEvent(new CustomEvent("screenregistered", { detail: { unregistered: true } }));
                        clearTimeout(this._resizeTimeout);
                        this._resizeTimeout = null;
                        if (!this._viewOnly && this._supportsSetDesktopSize &&
                            (this._resizeSession || (this._forcedResolutionX && this._forcedResolutionY))) {
                            const size = this._screenSize(undefined, this._resizeSession);
                            this._assignServerScreenIds(size);
                            if (validateDesktopLayout(size, MAX_FB_DIMENSION)) {
                                RFB.messages.setDesktopSize(this._sock, size, this._screenFlags);
                            } else {
                                Log.Warn("Not requesting remote resize to " + size.serverWidth + "x" + size.serverHeight + " (max " + MAX_FB_DIMENSION + ")");
                            }
                        } else {
                            this._restoreSingleScreenFallback();
                        }
                        this._sendEncodings();
                        this._updateContinuousUpdates();
                    } else {
                        Log.Info(`Secondary monitor (${event.data.screenID}) not found.`);
                    }
                    break;
                case 'mousemove':
                    coords = this._display.getServerRelativeCoordinates(event.data.screenIndex, event.data.args[0], event.data.args[1]);
                    this._mouseLastScreenIndex = event.data.screenIndex;
                    this._mousePos = { 'x': coords[0], 'y': coords[1] };
                    if (this._mouseButtonMask !== 0 && !event.data.args[2]) {
                        this._mouseButtonMask = 0;
                    }
                    RFB.messages.pointerEventClamped(this._sock, this._mousePos.x, this._mousePos.y, this._mouseButtonMask);

                    //simulate a left click
                    if (event.data.args[3]) {
                        this._mouseButtonMask |= 0x1;
                        RFB.messages.pointerEventClamped(this._sock, this._mousePos.x, this._mousePos.y, this._mouseButtonMask);
                        this._mouseButtonMask &= ~0x1;
                        RFB.messages.pointerEventClamped(this._sock, this._mousePos.x, this._mousePos.y, this._mouseButtonMask);
                        Log.Debug('Simulated Left Click on secondary display.');
                    }

                    this._setLastActive();
                    break;
                case 'mousedown':
                    coords = this._display.getServerRelativeCoordinates(event.data.screenIndex, event.data.args[0], event.data.args[1]);
                    this._mouseLastScreenIndex = event.data.screenIndex;
                    this._mousePos = { 'x': coords[0], 'y': coords[1] };
                    this._mouseButtonMask |= event.data.args[2];
                    RFB.messages.pointerEventClamped(this._sock, this._mousePos.x, this._mousePos.y, this._mouseButtonMask);
                    this._setLastActive();
                    break;
                case 'mouseup':
                    coords = this._display.getServerRelativeCoordinates(event.data.screenIndex, event.data.args[0], event.data.args[1]);
                    this._mouseLastScreenIndex = event.data.screenIndex;
                    this._mousePos = { 'x': coords[0], 'y': coords[1] };
                    this._mouseButtonMask &= ~event.data.args[2];
                    RFB.messages.pointerEventClamped(this._sock, this._mousePos.x, this._mousePos.y, this._mouseButtonMask);
                    this._setLastActive();
                    break;
                case 'scroll':
                    coords = this._display.getServerRelativeCoordinates(event.data.screenIndex, event.data.args[0], event.data.args[1]);
                    this._mouseLastScreenIndex = event.data.screenIndex;
                    this._mousePos = { 'x': coords[0], 'y': coords[1] };
                    RFB.messages.pointerEventClamped(this._sock, this._mousePos.x, this._mousePos.y, 0, event.data.args[2], event.data.args[3]);
                    this._setLastActive();
                    break;
                case 'keepAlive':
                    RFB.messages.keepAlive(this._sock);
                    break;
                case 'keyEvent':
                    RFB.messages.keyEvent(this._sock, ...event.data.args);
                    this._setLastActive();
                    break;
                case 'sendBinaryClipboard':
                    RFB.messages.sendBinaryClipboard(this._sock, ...event.data.args);
                    break;
                // The following are primary to secondary messages that should be ignored on the primary
                case 'updateCursor':
                    break;
            }
        } else {
            // Primary to secondary screen message
            if (event.data.eventType !== 'screenRegistrationConfirmed' &&
                this._boundPrimaryScreenID &&
                event.data.screenID &&
                event.data.screenID !== this._boundPrimaryScreenID) {
                return;
            }
            switch (event.data.eventType) {
                case 'updateCursor':
                    this._updateCursor(...event.data.args);
                    this._mouseLastScreenIndex = event.data.mouseLastScreenIndex;
                    break;
                case 'receivedClipboard':
                    if (event.data.mouseLastScreenIndex === this._display.screenIndex) {
                        this._write_binary_clipboard(...event.data.args);
                    }
                    break;
                case 'disconnect':
                    this.disconnect(false);
                    break;
                case 'terminate':
                    this.disconnect(false);
                    window.close();
                    break;
                case 'applySettings':
                    if (!this._isPrimaryDisplay && Array.isArray(event.data.args)) {
                        const prevHiDpi = this._hiDpi;
                        const prevClip = this._clipViewport;
                        const prevScale = this._scaleViewport;
                        const prevResize = this._resizeSession;
                        this.enableHiDpi = normalizeBooleanSetting(event.data.args[0], false);
                        this.clipViewport = normalizeBooleanSetting(event.data.args[1], false);
                        const nextScaleViewport = normalizeBooleanSetting(event.data.args[2], false);
                        const nextResizeSession = normalizeBooleanSetting(event.data.args[3], false);
                        this.resizeSession = nextResizeSession;
                        this.scaleViewport = nextScaleViewport;
                        if (event.data.args.length > 4) {
                            this.videoQuality = event.data.args[4];
                        }
                        if (event.data.args.length > 7) {
                            this.antiAliasing = normalizeAntiAliasing(event.data.args[7], 0);
                        }
                        if (this._hiDpi === prevHiDpi &&
                            this._clipViewport === prevClip &&
                            this._scaleViewport === prevScale &&
                            this._resizeSession === prevResize) {
                            this._pendingApplyResolutionChange = false;
                        }
                        this.updateConnectionSettings();
                    }

                    break;
                case 'applyScreenPlan':
                    if (Array.isArray(event.data.args) && event.data.args[0] === this._display.screenID) {
                        this._display.screens[0].screenIndex = event.data.args[1];
                        let sizeChanged = false;
                        if (typeof event.data.args[2] === 'number' && event.data.args[2] !== this._display.screens[0].width) {
                            this._display.screens[0].width = event.data.args[2];
                            sizeChanged = true;
                        }
                        if (typeof event.data.args[3] === 'number' && event.data.args[3] !== this._display.screens[0].height) {
                            this._display.screens[0].height = event.data.args[3];
                            sizeChanged = true;
                        }
                        if (typeof event.data.args[4] === 'number') {
                            this._display.screens[0].x = event.data.args[4];
                        }
                        if (typeof event.data.args[5] === 'number') {
                            this._display.screens[0].y = event.data.args[5];
                        }
                        if (sizeChanged) {
                            if (this._scaleViewport && this._clipViewport) {
                                this._updateClip();
                            }
                            this._updateScale();
                            if (!this._scaleViewport && this._clipViewport) {
                                this._updateClip();
                            }
                        }
                    }
                    break;
                case 'screenRegistrationConfirmed':
                    if (Array.isArray(event.data.args) && event.data.args[0] === this._display.screenID) {
                        this._boundPrimaryScreenID = event.data.screenID || null;
                        this._display.screens[0].screenIndex = event.data.args[1];
                        if (typeof event.data.args[2] === 'number') {
                            this._display.screens[0].x = event.data.args[2];
                        }
                        if (typeof event.data.args[3] === 'number') {
                            this._display.screens[0].y = event.data.args[3];
                        }
                        if (this._pendingSecondaryResizeOnConfirm) {
                            this._pendingSecondaryResizeOnConfirm = false;
                            if (this._resizeSession || (this._forcedResolutionX && this._forcedResolutionY)) {
                                this._requestRemoteResize();
                            }
                        }
                    }
                    break;
            }
        }
    }

    _unregisterSecondaryDisplay() {
        if (!this._isPrimaryDisplay && this._controlChannel) {
            let message = {
                eventType: 'unregister',
                screenID: this._display.screenID,
                sessionScope: this._sessionScope,
            }
            this._controlChannel.postMessage(message);
        }
    }

    _registerSecondaryDisplay(currentScreen = false, details = null) {
        if (!this._isPrimaryDisplay && this._controlChannel) {
            const registerType = (currentScreen) ? 'reattach' : 'register'

            let size = this._screenSize();
            this._display.resize(size.screens[0].serverWidth, size.screens[0].serverHeight);
            this._display.autoscale(size.screens[0].serverWidth, size.screens[0].serverHeight, size.screens[0].scale);
            this._webrtc._layoutWebRTCVideos();

            let screen = size.screens[0];
            const windowId = new URLSearchParams(document.location.search).get('windowId');

            let message = {
                eventType: registerType,
                screenID: screen.screenID,
                windowId,
                width: screen.width,
                height: screen.height,
                x: currentScreen.x || 0,
                y: currentScreen.y || 0,
                pixelRatio: screen.pixelRatio,
                scale: screen.scale,
                serverWidth: screen.serverWidth,
                serverHeight: screen.serverHeight,
                containerWidth: screen.containerWidth,
                containerHeight: screen.containerHeight,
                channel: null,
                sessionScope: this._sessionScope,
                details
            }
            this._controlChannel.postMessage(message);

            if (!this._viewOnly) { this._keyboard.grab(); }
            // return screen.screenID
            return screen
        }
    }

    identify(screens) {
        // _controlChannel only exists when multi-monitor support is available
        // (e.g. not on Chrome for Android, which lacks SharedWorker). Guard so
        // the resize-triggered identify path doesn't throw there.
        if (!this._controlChannel) { return; }
        let message = {
            eventType: 'identify',
            screenID: this._display.screenID,
            sessionScope: this._sessionScope,
            screens
        }
        this._controlChannel.postMessage(message);
    }

    _handleSecondaryDisplayMessage(event) {
        if (this._isPrimaryDisplay) {

        }
    }

    _handleMessage() {
        if (this._sock.rQlen === 0) {
            Log.Warn("handleMessage called on an empty receive queue");
            return;
        }

        switch (this._rfbConnectionState) {
            case 'disconnected':
                Log.Error("Got data while disconnected");
                break;
            case 'connected':
                while (true) {
                    if (this._flushing) {
                        break;
                    }
                    if (!this._normalMsg()) {
                        break;
                    }
                    if (this._sock.rQlen === 0) {
                        break;
                    }
                }
                break;
            default:
                this._initMsg();
                break;
        }
    }

    _handleKeyEvent(keysym, code, down) {
        this._iosKeyboard?.reset();
        this.sendKey(keysym, code, down);
    }

    _handleMouseOut(ev) {
        if (ev.toElement !== null && ev.relatedTarget === null && ev.fromElement === null) {
            //mouse was outside of the window and just came in, this is our chance to do things
            //Ensure the window was not moved to a different screen with a different pixel ratio
            if (this._display.screens[0].pixelRatio !== window.devicePixelRatio) {
                Log.Debug("Window moved to another screen with different pixel ratio, sending resize request.");
                if (this._isPrimaryDisplay && this._display.screens.length > 1) {
                    //this.refreshSecondaryDisplays();
                    this.dispatchEvent(new CustomEvent("screenregistered", {}));
                } else {
                    this._requestRemoteResize();
                }
            }
        }
    }

    _handleMouse(ev) {
        if (this._iosKeyboard && this.nativeTouchActive && this._iosKeyboard.handleMouse(ev)) {
            return;
        }
        /*
         * We don't check connection status or viewOnly here as the
         * mouse events might be used to control the viewport
         */

        if (ev.type === 'click') {
            /*
             * Note: This is only needed for the 'click' event as it fails
             *       to fire properly for the target element so we have
             *       to listen on the document element instead.
             */
            if (ev.target !== this._canvas) {
                return;
            }
        }

        // FIXME: if we're in view-only and not dragging,
        //        should we stop events?
        ev.stopPropagation();

        if ((ev.type === 'click') || (ev.type === 'contextmenu')) {
            ev.preventDefault();
            return;
        }

        let pos;
        if (this._pointerLock) {
            let max_w = ((this._display.scale === 1) ? this._fbWidth : (this._fbWidth * this._display.scale));
            let max_h = ((this._display.scale === 1) ? this._fbHeight : (this._fbHeight * this._display.scale));
            pos = {
                x: this._mousePos.x + ev.movementX,
                y: this._mousePos.y + ev.movementY,
            };
            if (pos.x < 0) {
                pos.x = 0;
            } else if (pos.x > max_w) {
                pos.x = max_w;
            }
            if (pos.y < 0) {
                pos.y = 0;
            } else if (pos.y > max_h) {
                pos.y = max_h;
            }
            this._cursor.move(pos.x, pos.y);
        } else {
            pos = clientToElement(ev.clientX, ev.clientY,
                this._canvas);
        }

        this._mouseLastScreenIndex = this._display.screenIndex;
        this._setLastActive();
        const mappedButton = this.mouseButtonMapper.get(ev.button);
        switch (ev.type) {
            case 'mousedown':
                if (this._display.screens.length === 0 || window.self === window.top || this._keyboard.enableIME) {
                	ev.preventDefault();
                }
                setCapture(this._canvas);

                // Translate CMD+Click into CTRL+click on MacOs
                if (
                    isMac() &&
                    ev.metaKey &&
                    (this._keyboard._keyDownList["MetaLeft"] || this._keyboard._keyDownList["MetaRight"])
                ) {
                    this._keyboard._sendKeyEvent(this._keyboard._keyDownList["MetaLeft"], "MetaLeft", false);
                    this._keyboard._sendKeyEvent(this._keyboard._keyDownList["MetaRight"], "MetaRight", false);
                    this._keyboard._sendKeyEvent(KeyTable.XK_Control_L, "ControlLeft", true);
                }

                // Ensure keys down are synced between client and server
                this._keyboard.clearKeysDown(ev);

                if (this._isPrimaryDisplay) {
                    this._handleMouseButton(pos.x, pos.y, true, xvncButtonToMask(mappedButton));
                } else {
                    this._proxyRFBMessage('mousedown', [ pos.x, pos.y, xvncButtonToMask(mappedButton) ]);
                }

                Log.Debug('Mouse Down');
                break;
            case 'mouseup':
                ev.preventDefault();
                if (this._isPrimaryDisplay) {
                    this._handleMouseButton(pos.x, pos.y, false, xvncButtonToMask(mappedButton));
                } else {
                    this._proxyRFBMessage('mouseup', [ pos.x, pos.y, xvncButtonToMask(mappedButton) ]);
                }

                Log.Debug('Mouse Up');
                break;
            case 'mousemove':
                ev.preventDefault();
                if (this._isPrimaryDisplay && this._pointerLock && this._directMouseEnabled) {
                    // Direct drive: convert display-pixel deltas to server-pixel
                    // deltas by dividing by the viewport scale factor.  Accumulate
                    // the sub-pixel remainder so there is no drift at non-1x scales.
                    const scale = this._display.scale || 1;
                    this._directMouseRemainder.x += ev.movementX / scale;
                    this._directMouseRemainder.y += ev.movementY / scale;
                    const serverDX = Math.trunc(this._directMouseRemainder.x);
                    const serverDY = Math.trunc(this._directMouseRemainder.y);
                    this._directMouseRemainder.x -= serverDX;
                    this._directMouseRemainder.y -= serverDY;
                    if (serverDX !== 0 || serverDY !== 0) {
                        this._sendDirectMouse(serverDX, serverDY, this._mouseButtonMask, 0, 0);
                    }
                    // Track cursor position in canvas-relative pixels for clamping,
                    // then convert to client (viewport) coordinates for cursor.move().
                    // The VNC canvas is CSS-centered in the window (pillarbox/letterbox),
                    // so canvas-relative coords differ from client coords by the canvas
                    // offset.  cursor.move() uses position:fixed and expects client coords.
                    const max_w = (scale === 1) ? this._fbWidth : (this._fbWidth * scale);
                    const max_h = (scale === 1) ? this._fbHeight : (this._fbHeight * scale);
                    const newX = Math.max(0, Math.min(max_w, this._mousePos.x + ev.movementX));
                    const newY = Math.max(0, Math.min(max_h, this._mousePos.y + ev.movementY));
                    this._mousePos = { x: newX, y: newY };
                    const canvasBounds = this._canvas.getBoundingClientRect();
                    this._cursor.move(newX + canvasBounds.left, newY + canvasBounds.top);
                } else if (this._isPrimaryDisplay) {
                    this._handleMouseMove(pos.x, pos.y, (ev.buttons > 0));
                } else {
                    this._proxyRFBMessage('mousemove', [ pos.x, pos.y, (ev.buttons > 0), this._sendLeftClickonNextMove ]);
                    this._sendLeftClickonNextMove = false;
                }
                break;
            default:
                ev.preventDefault();
                break;
        }
    }

    _handleMouseButton(x, y, down, bmask) {
        if (this.dragViewport) {
            if (down && !this._viewportDragging) {
                this._viewportDragging = true;
                this._viewportDragPos = {'x': x, 'y': y};
                this._viewportHasMoved = false;

                // Skip sending mouse events
                return;
            } else {
                this._viewportDragging = false;

                // If we actually performed a drag then we are done
                // here and should not send any mouse events
                if (this._viewportHasMoved) {
                    return;
                }

                // Otherwise we treat this as a mouse click event.
                // Send the button down event here, as the button up
                // event is sent at the end of this function.
                this._sendMouse(x, y, bmask);
            }
        }

        // Flush waiting move event first
        if (this._mouseMoveTimer !== null) {
            clearTimeout(this._mouseMoveTimer);
            this._mouseMoveTimer = null;
            this._sendMouse(x, y, this._mouseButtonMask);
        }

        if (down) {
            this._mouseButtonMask |= bmask;

            // Track input for latency measurement (client-side only)
            if (this._inputLatencyEnabled) {
                this._trackInputEvent('mousedown', x, y);
            }
        } else {
            this._mouseButtonMask &= ~bmask;
        }

        this._sendMouse(x, y, this._mouseButtonMask);

        //marked true on canvas going into focus
        this._sendLeftClickonNextMove = false;
    }

    _handleMouseMove(x, y, down, simulated=false) {
        if (this._viewportDragging) {
            const deltaX = this._viewportDragPos.x - x;
            const deltaY = this._viewportDragPos.y - y;

            if (this._viewportHasMoved || (Math.abs(deltaX) > dragThreshold ||
                Math.abs(deltaY) > dragThreshold)) {
                this._viewportHasMoved = true;

                this._viewportDragPos = {'x': x, 'y': y};
                this._display.viewportChangePos(deltaX, deltaY);
                this._webrtc._layoutWebRTCVideos();
            }

            // Skip sending mouse events
            return;
        }

        // With multiple displays, it is possible to end up in a state where we lost the mouseup event
        // If a mouse move indicates no buttons are down but the current state shows something down, lets clear the plate
        if (this._display.screens.length > 1 && this._mouseButtonMask !== 0 && !down && !simulated && isDesktop()) {
            this._mouseButtonMask = 0;
            Log.Debug('Mouse event button down mismatch with current mask, resetting mask to 0.')
        }

        this._mousePos = { 'x': x, 'y': y };

        // Limit many mouse move events to one every MOUSE_MOVE_DELAY ms
        if (this._mouseMoveTimer == null) {

            const timeSinceLastMove = Date.now() - this._mouseLastMoveTime;
            if (timeSinceLastMove > MOUSE_MOVE_DELAY) {
                this._sendMouse(x, y, this._mouseButtonMask);
                this._mouseLastMoveTime = Date.now();
            } else {
                // Too soon since the latest move, wait the remaining time
                this._mouseMoveTimer = setTimeout(() => {
                    this._handleDelayedMouseMove();
                }, MOUSE_MOVE_DELAY - timeSinceLastMove);
            }
        }

        //Simulate a left click on focus change
        //this was added to aid multi-display, not requiring two clicks when switching between displays
        if (this._sendLeftClickonNextMove && this._display.screens.length > 1) {
            this._sendLeftClickonNextMove = false;
            this._handleMouseButton(this._mousePos.x, this._mousePos.y, true, 0x1);
            this._handleMouseButton(this._mousePos.x, this._mousePos.y, false, 0x1);
        }
    }

    _handleDelayedMouseMove() {
        this._mouseMoveTimer = null;
        this._sendMouse(this._mousePos.x, this._mousePos.y,
            this._mouseButtonMask);
        this._mouseLastMoveTime = Date.now();
    }

    _handlePointerLockChange(env) {
        if (
            document.pointerLockElement === this._canvas ||
            document.mozPointerLockElement === this._canvas
        ) {
            this._pointerLock = true;
            this._cursor.setEmulateCursor(true);
        } else {
            this._pointerLock = false;
            this._cursor.setEmulateCursor(false);
        }
        this.dispatchEvent(new CustomEvent(
            "inputlock",
            { detail: { pointer: this._pointerLock }, }));
    }

    _handlePointerLockError() {
        this._pointerLockChanging = false;
        this.dispatchEvent(new CustomEvent(
            "inputlockerror",
            { detail: { pointer: this._pointerLock }, }));
    }

    _sendMouse(x, y, mask) {
        if (!this.isConnected || this._viewOnly || !this._isPrimaryDisplay)
            return;

        if (this._pointerLock && this._directMouseEnabled) {
            // Direct drive: button state changes only (movement is sent raw from _handleMouse)
            this._sendDirectMouse(0, 0, mask, 0, 0);
        } else {
            RFB.messages.pointerEventClamped(this._sock, this._display.absX(x), this._display.absY(y), mask);
        }

    }

    _sendScroll(x, y, dX, dY) {
        if (!this.isConnected || this._viewOnly)  // View only, skip mouse events
            return;

        if (this._pointerLock && this._directMouseEnabled) {
            this._sendDirectMouse(0, 0, this._mouseButtonMask, dX, dY);
        } else if (this._isPrimaryDisplay) {
            RFB.messages.pointerEventClamped(this._sock, this._display.absX(x), this._display.absY(y), 0, dX, dY);
        } else {
            this._proxyRFBMessage('scroll', [ x, y, dX, dY ]);
        }
    }

    _sendDirectMouse(dx, dy, buttonMask, scrollDX, scrollDY) {
        if (!this.isConnected || this._viewOnly || !this._isPrimaryDisplay)
            return;

        RFB.messages.directMouseEvent(this._sock, dx, dy, buttonMask, scrollDX, scrollDY);
    }

    _trackInputEvent(eventType, x, y) {
        const now = performance.now();
        const measurementId = this._nextMeasurementId++;

        if (this._nextMeasurementId > 0xFFFFFFFF) {
            this._nextMeasurementId = 1;
        }

        // Drop entries older than 2 seconds — they will never be matched
        while (this._pendingInputs.length > 0 &&
               (now - this._pendingInputs[0].timestamp) > 2000) {
            this._pendingInputs.shift();
        }

        this._pendingInputs.push({
            timestamp: now,
            type: eventType,
            x: x,
            y: y,
            measurementId: measurementId
        });

        // Only send one measurement request at a time. If a previous
        // request is still in flight, skip sending — the server uses a
        // single slot so it would overwrite the old ID anyway, and the
        // near-instant response for an ID that arrived mid-frame-update
        // produces false low-latency readings.
        if (this._rfbConnectionState === 'connected' &&
            this._inflightMeasurementId === null) {
            this._inflightMeasurementId = measurementId;
            RFB.messages.latencyMeasurementRequest(this._sock, measurementId);
        }
    }

    _recordLatencyMeasurement(measurement) {
        this._latencyStats.push(measurement);

        // Keep only last 50 measurements for responsive averages
        while (this._latencyStats.length > 50) {
            this._latencyStats.shift();
        }

        // Calculate and emit statistics
        if (this._latencyStats.length >= 3) {
            const totalStats = this._calculateStats(this._latencyStats.map(m => m.totalLatency));
            const networkStats = this._calculateStats(this._latencyStats.map(m => m.networkLatency));
            const renderStats = this._calculateStats(this._latencyStats.map(m => m.clientRenderTime));

            Log.Debug(`[latency stats] samples=${this._latencyStats.length} total avg=${totalStats.avg.toFixed(1)}ms p50=${totalStats.p50.toFixed(1)}ms p95=${totalStats.p95.toFixed(1)}ms network avg=${networkStats.avg.toFixed(1)}ms render avg=${renderStats.avg.toFixed(1)}ms`);

            // Emit event for UI
            this.dispatchEvent(new CustomEvent('inputlatency', {
                detail: {
                    latest: measurement.totalLatency,
                    average: totalStats.avg,
                    min: totalStats.min,
                    max: totalStats.max,
                    p50: totalStats.p50,
                    p95: totalStats.p95,
                    p99: totalStats.p99,
                    networkAvg: networkStats.avg,
                    networkP95: networkStats.p95,
                    renderAvg: renderStats.avg,
                    renderP95: renderStats.p95,
                    samples: this._latencyStats.length
                }
            }));

            // Log periodically
            if (this._latencyStats.length % 100 === 0)
                Log.Info(`Input latency: total avg=${totalStats.avg.toFixed(1)}ms p95=${totalStats.p95.toFixed(1)}ms network avg=${networkStats.avg.toFixed(1)}ms render avg=${renderStats.avg.toFixed(1)}ms (${this._latencyStats.length} samples)`);
        }
    }

    _calculateStats(values) {
        const sorted = [...values].sort((a, b) => a - b);
        const sum = values.reduce((a, b) => a + b, 0);
        const n = sorted.length;
        const percentile = (p) => sorted[Math.min(Math.ceil(n * p) - 1, n - 1)];

        return {
            avg: sum / n,
            min: sorted[0],
            max: sorted[n - 1],
            p50: percentile(0.50),
            p95: percentile(0.95),
            p99: percentile(0.99)
        };
    }

    // Public API for enabling/disabling latency measurement
    enableInputLatencyMeasurement(enabled) {
        this._inputLatencyEnabled = enabled;

        if (!enabled) {
            this._pendingInputs = [];
            this._pendingLatencyRender = null;
            this._inflightMeasurementId = null;
        }

        Log.Info(`Input latency measurement ${enabled ? 'enabled' : 'disabled'}`);
    }

    getInputLatencyStats() {
        if (this._latencyStats.length === 0) {
            return null;
        }

        const latencies = this._latencyStats.map(m => m.latency);
        return this._calculateStats(latencies);
    }

    _handleWheel(ev) {
        this._iosKeyboard?.reset();
        if (!this.isConnected || this._viewOnly)  // View only, skip mouse events
            return;

        ev.stopPropagation();
        ev.preventDefault();

        // Ensure keys down are synced between client and server
        this._keyboard.clearKeysDown(ev);

        // On MacOs we need to translate zooming CMD+wheel to CTRL+wheel
        if (isMac() && (this._keyboard._keyDownList["MetaLeft"] || this._keyboard._keyDownList["MetaRight"])) {
            this._keyboard._sendKeyEvent(this._keyboard._keyDownList["MetaLeft"], "MetaLeft", false);
            this._keyboard._sendKeyEvent(this._keyboard._keyDownList["MetaRight"], "MetaRight", false);
            this._keyboard._sendKeyEvent(KeyTable.XK_Control_L, "ControlLeft", true);
        }

        // In a pinch and zoom gesture we're sending only a wheel event so we need
        // to make sure a CTRL press event is sent alongside it if we want to trigger zooming.
        // Moreover, we don't have a way to know that the gesture has stopped so we
        // need to check manually every now and then and "unpress" the CTRL key when it ends.
        if (ev.ctrlKey && !this._keyboard._keyDownList["ControlLeft"]) {
            this._keyboard._sendKeyEvent(KeyTable.XK_Control_L, "ControlLeft", true);

            this._watchForPinchAndZoom = this._watchForPinchAndZoom || setInterval(() => {
                const timeSinceLastPinchAndZoom = +new Date() - this._mouseLastPinchAndZoomTime;
                if (timeSinceLastPinchAndZoom > 250) {
                    clearInterval(this._watchForPinchAndZoom);
                    this._keyboard._sendKeyEvent(KeyTable.XK_Control_L, "ControlLeft", false);
                    this._watchForPinchAndZoom = null;
                    this._mouseLastPinchAndZoomTime = 0;
                }
            }, 10);
        }

        if (this._watchForPinchAndZoom) {
            this._mouseLastPinchAndZoomTime = +new Date();
        }

        // Pixel units unless it's non-zero.
        // Note that if deltamode is line or page won't matter since we aren't
        // sending the mouse wheel delta to the server anyway.
        // The difference between pixel and line can be important however since
        // we have a threshold that can be smaller than the line height.
        let dX = ev.deltaX;
        let dY = ev.deltaY;

        if (ev.deltaMode !== 0) {
            dX *= WHEEL_LINE_HEIGHT;
            dY *= WHEEL_LINE_HEIGHT;
        }

        const pointer = clientToElement(ev.clientX, ev.clientY, this._canvas);
        this._sendScroll(pointer.x, pointer.y, dX, dY);
    }

    _handleNativeTouch(ev) {
        if (!this.nativeTouchActive) {
            return;
        }

        if (!this.isConnected || this._viewOnly || !this._isPrimaryDisplay)
            return;

        Log.Debug(`Native touch event: ${ev.type}, touches: ${ev.changedTouches.length}, target: ${ev.target.tagName}`);

        // A tap that may open the iOS keyboard is left uncancelled.
        if (!this._iosKeyboard?.handleTouch(ev))
            ev.preventDefault();

        const changed = ev.changedTouches;
        for (let i = 0; i < changed.length; i++) {
            const touch = changed[i];
            const pos = clientToElement(touch.clientX, touch.clientY, this._canvas);
            const x = this._display.absX(pos.x);
            const y = this._display.absY(pos.y);
            // Browser touch identifiers can be large or negative; coerce to an
            // unsigned 32-bit value to match the wire format.
            const id = touch.identifier >>> 0;

            let state;
            if (ev.type === 'touchstart') {
                state = 0; // begin
            } else if (ev.type === 'touchmove') {
                state = 1; // update
            } else {
                // touchend / touchcancel
                state = 2; // end
            }

            this._sendTouch(id, state, x, y);
        }

        this._textInputFocusGate.handleTouch(ev);
    }

    _sendTouch(id, state, x, y) {
        RFB.messages.touchEvent(this._sock, id, state, x, y);
    }

    _updateGestureHandler() {
        if (this.nativeTouchActive) {
            this._gestures.detach();
        } else {
            this._gestures.attach(this._canvas);
        }

        this._cursor.nativeTouch = this.nativeTouchActive;
    }

    _fakeMouseMove(ev, elementX, elementY) {
        if (this._isPrimaryDisplay) {
            this._handleMouseMove(elementX, elementY, false, true);
            this._cursor.move(ev.detail.clientX, ev.detail.clientY);
        } else {
            this._proxyRFBMessage('mousemove', [ elementX, elementY, true, false ]);
            this._cursor.move(ev.detail.clientX, ev.detail.clientY);

        }
    }

    _handleTapEvent(ev, bmask) {
        let pos = clientToElement(ev.detail.clientX, ev.detail.clientY,
            this._canvas);

        // If the user quickly taps multiple times we assume they meant to
        // hit the same spot, so slightly adjust coordinates

        if ((this._gestureLastTapTime !== null) &&
            ((Date.now() - this._gestureLastTapTime) < DOUBLE_TAP_TIMEOUT) &&
            (this._gestureFirstDoubleTapEv.detail.type === ev.detail.type)) {
            let dx = this._gestureFirstDoubleTapEv.detail.clientX - ev.detail.clientX;
            let dy = this._gestureFirstDoubleTapEv.detail.clientY - ev.detail.clientY;
            let distance = Math.hypot(dx, dy);

            if (distance < DOUBLE_TAP_THRESHOLD) {
                pos = clientToElement(this._gestureFirstDoubleTapEv.detail.clientX,
                    this._gestureFirstDoubleTapEv.detail.clientY,
                    this._canvas);
            } else {
                this._gestureFirstDoubleTapEv = ev;
            }
        } else {
            this._gestureFirstDoubleTapEv = ev;
        }
        this._gestureLastTapTime = Date.now();

        this._fakeMouseMove(this._gestureFirstDoubleTapEv, pos.x, pos.y);
        this._fakeMouseButton(pos.x, pos.y, true, bmask);
        this._fakeMouseButton(pos.x, pos.y, false, bmask);
    }

    _fakeMouseButton(x, y, down, mask) {
        if (this._isPrimaryDisplay) {
            this._handleMouseButton(x, y, down, mask);
        } else {
            if (down) {
                this._proxyRFBMessage('mousedown', [ x, y, mask ]);
            } else {
                this._proxyRFBMessage('mouseup', [ x, y, mask ]);
            }
        }
    }

    _handleGesture(ev) {
        if (this.nativeTouchActive) {
            return;
        }

        let magnitude;

        let pos = clientToElement(ev.detail.clientX, ev.detail.clientY,
            this._canvas);
        switch (ev.type) {
            case 'gesturestart':
                switch (ev.detail.type) {
                    case 'onetap':
                        this._handleTapEvent(ev, 0x1);
                        break;
                    case 'twotap':
                        this._handleTapEvent(ev, 0x4);
                        break;
                    case 'threetap':
                        this._handleTapEvent(ev, 0x2);
                        break;
                    case 'drag':
                        this._fakeMouseMove(ev, pos.x, pos.y);

                        this._fakeMouseButton(pos.x, pos.y, true, 0x1);
                        break;
                    case 'longpress':
                        this._fakeMouseMove(ev, pos.x, pos.y);
                        this._fakeMouseButton(pos.x, pos.y, true, 0x4);
                        break;

                    case 'twodrag':
                        this._gestureLastMagnitudeX = ev.detail.magnitudeX;
                        this._gestureLastMagnitudeY = ev.detail.magnitudeY;
                        this._fakeMouseMove(ev, pos.x, pos.y);
                        break;
                    case 'pinch':
                        this._gestureLastMagnitudeX = Math.hypot(ev.detail.magnitudeX,
                            ev.detail.magnitudeY);
                        this._fakeMouseMove(ev, pos.x, pos.y);
                        break;
                }
                break;

            case 'gesturemove':
                switch (ev.detail.type) {
                    case 'onetap':
                    case 'twotap':
                    case 'threetap':
                        break;
                    case 'drag':
                    case 'longpress':
                        this._fakeMouseMove(ev, pos.x, pos.y);
                        break;
                    case 'twodrag':
                        // Always scroll in the same position.
                        // We don't know if the mouse was moved so we need to move it
                        // every update.
                        this._fakeMouseMove(ev, pos.x, pos.y);
                        while ((ev.detail.magnitudeY - this._gestureLastMagnitudeY) > GESTURE_SCRLSENS) {
                            this._fakeMouseButton(pos.x, pos.y, true, 0x8);
                            this._fakeMouseButton(pos.x, pos.y, false, 0x8);
                            this._gestureLastMagnitudeY += GESTURE_SCRLSENS;
                        }
                        while ((ev.detail.magnitudeY - this._gestureLastMagnitudeY) < -GESTURE_SCRLSENS) {
                            this._fakeMouseButton(pos.x, pos.y, true, 0x10);
                            this._fakeMouseButton(pos.x, pos.y, false, 0x10);
                            this._gestureLastMagnitudeY -= GESTURE_SCRLSENS;
                        }
                        while ((ev.detail.magnitudeX - this._gestureLastMagnitudeX) > GESTURE_SCRLSENS) {
                            this._fakeMouseButton(pos.x, pos.y, true, 0x20);
                            this._fakeMouseButton(pos.x, pos.y, false, 0x20);
                            this._gestureLastMagnitudeX += GESTURE_SCRLSENS;
                        }
                        while ((ev.detail.magnitudeX - this._gestureLastMagnitudeX) < -GESTURE_SCRLSENS) {
                            this._fakeMouseButton(pos.x, pos.y, true, 0x40);
                            this._fakeMouseButton(pos.x, pos.y, false, 0x40);
                            this._gestureLastMagnitudeX -= GESTURE_SCRLSENS;
                        }
                        break;
                    case 'pinch':
                        // Always scroll in the same position.
                        // We don't know if the mouse was moved so we need to move it
                        // every update.
                        this._fakeMouseMove(ev, pos.x, pos.y);
                        magnitude = Math.hypot(ev.detail.magnitudeX, ev.detail.magnitudeY);
                        if (Math.abs(magnitude - this._gestureLastMagnitudeX) > GESTURE_ZOOMSENS) {
                            this._handleKeyEvent(KeyTable.XK_Control_L, "ControlLeft", true);
                            while ((magnitude - this._gestureLastMagnitudeX) > GESTURE_ZOOMSENS) {
                                this._fakeMouseButton(pos.x, pos.y, true, 0x8);
                                this._fakeMouseButton(pos.x, pos.y, false, 0x8);
                                this._gestureLastMagnitudeX += GESTURE_ZOOMSENS;
                            }
                            while ((magnitude -  this._gestureLastMagnitudeX) < -GESTURE_ZOOMSENS) {
                                this._fakeMouseButton(pos.x, pos.y, true, 0x10);
                                this._fakeMouseButton(pos.x, pos.y, false, 0x10);
                                this._gestureLastMagnitudeX -= GESTURE_ZOOMSENS;
                            }
                        }
                        this._handleKeyEvent(KeyTable.XK_Control_L, "ControlLeft", false);
                        break;
                }
                break;

            case 'gestureend':
                switch (ev.detail.type) {
                    case 'onetap':
                    case 'twotap':
                    case 'threetap':
                    case 'pinch':
                    case 'twodrag':
                        break;
                    case 'drag':
                        this._fakeMouseMove(ev, pos.x, pos.y);
                        this._fakeMouseButton(pos.x, pos.y, false, 0x1);
                        break;
                    case 'longpress':
                        this._fakeMouseMove(ev, pos.x, pos.y);
                        this._fakeMouseButton(pos.x, pos.y, false, 0x4);
                        break;
                }
                break;
        }
    }

    // Message Handlers

    _negotiateProtocolVersion() {
        if (this._sock.rQwait("version", 12)) {
            return false;
        }

        const sversion = this._sock.rQshiftStr(12).substr(4, 7);
        Log.Info("Server ProtocolVersion: " + sversion);
        let isRepeater = 0;
        switch (sversion) {
            case "000.000":  // UltraVNC repeater
                isRepeater = 1;
                break;
            case "003.003":
            case "003.006":  // UltraVNC
            case "003.889":  // Apple Remote Desktop
                this._rfbVersion = 3.3;
                break;
            case "003.007":
                this._rfbVersion = 3.7;
                break;
            case "003.008":
            case "004.000":  // Intel AMT KVM
            case "004.001":  // RealVNC 4.6
            case "005.000":  // RealVNC 5.3
                this._rfbVersion = 3.8;
                break;
            default:
                return this._fail("Invalid server version " + sversion);
        }

        if (isRepeater) {
            let repeaterID = "ID:" + this._repeaterID;
            while (repeaterID.length < 250) {
                repeaterID += "\0";
            }
            this._sock.sendString(repeaterID);
            return true;
        }

        if (this._rfbVersion > this._rfbMaxVersion) {
            this._rfbVersion = this._rfbMaxVersion;
        }

        const cversion = "00" + parseInt(this._rfbVersion, 10) +
            ".00" + ((this._rfbVersion * 10) % 10);
        this._sock.sendString("RFB " + cversion + "\n");
        Log.Debug('Sent ProtocolVersion: ' + cversion);

        this._rfbInitState = 'Security';
    }

    _negotiateSecurity() {
        if (this._rfbVersion >= 3.7) {
            // Server sends supported list, client decides
            const numTypes = this._sock.rQshift8();
            if (this._sock.rQwait("security type", numTypes, 1)) { return false; }

            if (numTypes === 0) {
                this._rfbInitState = "SecurityReason";
                this._securityContext = "no security types";
                this._securityStatus = 1;
                return this._initMsg();
            }

            const types = this._sock.rQshiftBytes(numTypes);
            Log.Debug("Server security types: " + types);

            // Look for each auth in preferred order
            if (types.includes(1)) {
                this._rfbAuthScheme = 1; // None
            } else if (types.includes(22)) {
                this._rfbAuthScheme = 22; // XVP
            } else if (types.includes(16)) {
                this._rfbAuthScheme = 16; // Tight
            } else if (types.includes(2)) {
                this._rfbAuthScheme = 2; // VNC Auth
            } else if (types.includes(19)) {
                this._rfbAuthScheme = 19; // VeNCrypt Auth
            } else {
                return this._fail("Unsupported security types (types: " + types + ")");
            }

            this._sock.send([this._rfbAuthScheme]);
        } else {
            // Server decides
            if (this._sock.rQwait("security scheme", 4)) { return false; }
            this._rfbAuthScheme = this._sock.rQshift32();

            if (this._rfbAuthScheme == 0) {
                this._rfbInitState = "SecurityReason";
                this._securityContext = "authentication scheme";
                this._securityStatus = 1;
                return this._initMsg();
            }
        }

        this._rfbInitState = 'Authentication';
        Log.Debug('Authenticating using scheme: ' + this._rfbAuthScheme);

        return this._initMsg(); // jump to authentication
    }

    _handleSecurityReason() {
        if (this._sock.rQwait("reason length", 4)) {
            return false;
        }
        const strlen = this._sock.rQshift32();
        let reason = "";

        if (strlen > 0) {
            if (this._sock.rQwait("reason", strlen, 4)) { return false; }
            reason = this._sock.rQshiftStr(strlen);
        }

        if (reason !== "") {
            this.dispatchEvent(new CustomEvent(
                "securityfailure",
                { detail: { status: this._securityStatus,
                        reason: reason } }));

            return this._fail("Security negotiation failed on " +
                this._securityContext +
                " (reason: " + reason + ")");
        } else {
            this.dispatchEvent(new CustomEvent(
                "securityfailure",
                { detail: { status: this._securityStatus } }));

            return this._fail("Security negotiation failed on " +
                this._securityContext);
        }
    }

    // authentication
    _negotiateXvpAuth() {
        if (this._rfbCredentials.username === undefined ||
            this._rfbCredentials.password === undefined ||
            this._rfbCredentials.target === undefined) {
            this.dispatchEvent(new CustomEvent(
                "credentialsrequired",
                { detail: { types: ["username", "password", "target"] } }));
            return false;
        }

        const xvpAuthStr = String.fromCharCode(this._rfbCredentials.username.length) +
            String.fromCharCode(this._rfbCredentials.target.length) +
            this._rfbCredentials.username +
            this._rfbCredentials.target;
        this._sock.sendString(xvpAuthStr);
        this._rfbAuthScheme = 2;
        return this._negotiateAuthentication();
    }

    // VeNCrypt authentication, currently only supports version 0.2 and only Plain subtype
    _negotiateVeNCryptAuth() {

        // waiting for VeNCrypt version
        if (this._rfbVeNCryptState == 0) {
            if (this._sock.rQwait("vencrypt version", 2)) { return false; }

            const major = this._sock.rQshift8();
            const minor = this._sock.rQshift8();

            if (!(major == 0 && minor == 2)) {
                return this._fail("Unsupported VeNCrypt version " + major + "." + minor);
            }

            this._sock.send([0, 2]);
            this._rfbVeNCryptState = 1;
        }

        // waiting for ACK
        if (this._rfbVeNCryptState == 1) {
            if (this._sock.rQwait("vencrypt ack", 1)) { return false; }

            const res = this._sock.rQshift8();

            if (res != 0) {
                return this._fail("VeNCrypt failure " + res);
            }

            this._rfbVeNCryptState = 2;
        }
        // must fall through here (i.e. no "else if"), beacause we may have already received
        // the subtypes length and won't be called again

        if (this._rfbVeNCryptState == 2) { // waiting for subtypes length
            if (this._sock.rQwait("vencrypt subtypes length", 1)) { return false; }

            const subtypesLength = this._sock.rQshift8();
            if (subtypesLength < 1) {
                return this._fail("VeNCrypt subtypes empty");
            }

            this._rfbVeNCryptSubtypesLength = subtypesLength;
            this._rfbVeNCryptState = 3;
        }

        // waiting for subtypes list
        if (this._rfbVeNCryptState == 3) {
            if (this._sock.rQwait("vencrypt subtypes", 4 * this._rfbVeNCryptSubtypesLength)) { return false; }

            const subtypes = [];
            for (let i = 0; i < this._rfbVeNCryptSubtypesLength; i++) {
                subtypes.push(this._sock.rQshift32());
            }

            // 256 = Plain subtype
            if (subtypes.indexOf(256) != -1) {
                // 0x100 = 256
                this._sock.send([0, 0, 1, 0]);
                this._rfbVeNCryptState = 4;
            } else {
                return this._fail("VeNCrypt Plain subtype not offered by server");
            }
        }

        // negotiated Plain subtype, server waits for password
        if (this._rfbVeNCryptState == 4) {
            if (this._rfbCredentials.username === undefined ||
                this._rfbCredentials.password === undefined) {
                this.dispatchEvent(new CustomEvent(
                    "credentialsrequired",
                    { detail: { types: ["username", "password"] } }));
                return false;
            }

            const user = encodeUTF8(this._rfbCredentials.username);
            const pass = encodeUTF8(this._rfbCredentials.password);

            this._sock.send([
                (user.length >> 24) & 0xFF,
                (user.length >> 16) & 0xFF,
                (user.length >> 8) & 0xFF,
                user.length & 0xFF
            ]);
            this._sock.send([
                (pass.length >> 24) & 0xFF,
                (pass.length >> 16) & 0xFF,
                (pass.length >> 8) & 0xFF,
                pass.length & 0xFF
            ]);
            this._sock.sendString(user);
            this._sock.sendString(pass);

            this._rfbInitState = "SecurityResult";
            return true;
        }
    }

    _negotiateStdVNCAuth() {
        if (this._sock.rQwait("auth challenge", 16)) { return false; }

        // KasmVNC uses basic Auth, clear the VNC password, which is not used
        this._rfbCredentials.password = "";

        // TODO(directxman12): make genDES not require an Array
        const challenge = Array.prototype.slice.call(this._sock.rQshiftBytes(16));
        const response = RFB.genDES(this._rfbCredentials.password, challenge);
        this._sock.send(response);
        this._rfbInitState = "SecurityResult";
        return true;
    }

    _negotiateTightUnixAuth() {
        if (this._rfbCredentials.username === undefined ||
            this._rfbCredentials.password === undefined) {
            this.dispatchEvent(new CustomEvent(
                "credentialsrequired",
                { detail: { types: ["username", "password"] } }));
            return false;
        }

        this._sock.send([0, 0, 0, this._rfbCredentials.username.length]);
        this._sock.send([0, 0, 0, this._rfbCredentials.password.length]);
        this._sock.sendString(this._rfbCredentials.username);
        this._sock.sendString(this._rfbCredentials.password);
        this._rfbInitState = "SecurityResult";
        return true;
    }

    _negotiateTightTunnels(numTunnels) {
        const clientSupportedTunnelTypes = {
            0: { vendor: 'TGHT', signature: 'NOTUNNEL' }
        };
        const serverSupportedTunnelTypes = {};
        // receive tunnel capabilities
        for (let i = 0; i < numTunnels; i++) {
            const capCode = this._sock.rQshift32();
            const capVendor = this._sock.rQshiftStr(4);
            const capSignature = this._sock.rQshiftStr(8);
            serverSupportedTunnelTypes[capCode] = { vendor: capVendor, signature: capSignature };
        }

        Log.Debug("Server Tight tunnel types: " + serverSupportedTunnelTypes);

        // Siemens touch panels have a VNC server that supports NOTUNNEL,
        // but forgets to advertise it. Try to detect such servers by
        // looking for their custom tunnel type.
        if (serverSupportedTunnelTypes[1] &&
            (serverSupportedTunnelTypes[1].vendor === "SICR") &&
            (serverSupportedTunnelTypes[1].signature === "SCHANNEL")) {
            Log.Debug("Detected Siemens server. Assuming NOTUNNEL support.");
            serverSupportedTunnelTypes[0] = { vendor: 'TGHT', signature: 'NOTUNNEL' };
        }

        // choose the notunnel type
        if (serverSupportedTunnelTypes[0]) {
            if (serverSupportedTunnelTypes[0].vendor != clientSupportedTunnelTypes[0].vendor ||
                serverSupportedTunnelTypes[0].signature != clientSupportedTunnelTypes[0].signature) {
                return this._fail("Client's tunnel type had the incorrect " +
                    "vendor or signature");
            }
            Log.Debug("Selected tunnel type: " + clientSupportedTunnelTypes[0]);
            this._sock.send([0, 0, 0, 0]);  // use NOTUNNEL
            return false; // wait until we receive the sub auth count to continue
        } else {
            return this._fail("Server wanted tunnels, but doesn't support " +
                "the notunnel type");
        }
    }

    _negotiateTightAuth() {
        if (!this._rfbTightVNC) {  // first pass, do the tunnel negotiation
            if (this._sock.rQwait("num tunnels", 4)) { return false; }
            const numTunnels = this._sock.rQshift32();
            if (numTunnels > 0 && this._sock.rQwait("tunnel capabilities", 16 * numTunnels, 4)) { return false; }

            this._rfbTightVNC = true;

            if (numTunnels > 0) {
                this._negotiateTightTunnels(numTunnels);
                return false;  // wait until we receive the sub auth to continue
            }
        }

        // second pass, do the sub-auth negotiation
        if (this._sock.rQwait("sub auth count", 4)) { return false; }
        const subAuthCount = this._sock.rQshift32();
        if (subAuthCount === 0) {  // empty sub-auth list received means 'no auth' subtype selected
            this._rfbInitState = 'SecurityResult';
            return true;
        }

        if (this._sock.rQwait("sub auth capabilities", 16 * subAuthCount, 4)) { return false; }

        const clientSupportedTypes = {
            'STDVNOAUTH__': 1,
            'STDVVNCAUTH_': 2,
            'TGHTULGNAUTH': 129
        };

        const serverSupportedTypes = [];

        for (let i = 0; i < subAuthCount; i++) {
            this._sock.rQshift32(); // capNum
            const capabilities = this._sock.rQshiftStr(12);
            serverSupportedTypes.push(capabilities);
        }

        Log.Debug("Server Tight authentication types: " + serverSupportedTypes);

        for (let authType in clientSupportedTypes) {
            if (serverSupportedTypes.indexOf(authType) != -1) {
                this._sock.send([0, 0, 0, clientSupportedTypes[authType]]);
                Log.Debug("Selected authentication type: " + authType);

                switch (authType) {
                    case 'STDVNOAUTH__':  // no auth
                        this._rfbInitState = 'SecurityResult';
                        return true;
                    case 'STDVVNCAUTH_': // VNC auth
                        this._rfbAuthScheme = 2;
                        return this._initMsg();
                    case 'TGHTULGNAUTH': // UNIX auth
                        this._rfbAuthScheme = 129;
                        return this._initMsg();
                    default:
                        return this._fail("Unsupported tiny auth scheme " +
                            "(scheme: " + authType + ")");
                }
            }
        }

        return this._fail("No supported sub-auth types!");
    }

    _negotiateAuthentication() {
        switch (this._rfbAuthScheme) {
            case 1:  // no auth
                if (this._rfbVersion >= 3.8) {
                    this._rfbInitState = 'SecurityResult';
                    return true;
                }
                this._rfbInitState = 'ClientInitialisation';
                return this._initMsg();

            case 22:  // XVP auth
                return this._negotiateXvpAuth();

            case 2:  // VNC authentication
                return this._negotiateStdVNCAuth();

            case 16:  // TightVNC Security Type
                return this._negotiateTightAuth();

            case 19:  // VeNCrypt Security Type
                return this._negotiateVeNCryptAuth();

            case 129:  // TightVNC UNIX Security Type
                return this._negotiateTightUnixAuth();

            default:
                return this._fail("Unsupported auth scheme (scheme: " +
                    this._rfbAuthScheme + ")");
        }
    }

    _handleSecurityResult() {
        if (this._sock.rQwait('VNC auth response ', 4)) { return false; }

        const status = this._sock.rQshift32();

        if (status === 0) { // OK
            this._rfbInitState = 'ClientInitialisation';
            Log.Debug('Authentication OK');
            return this._initMsg();
        } else {
            if (this._rfbVersion >= 3.8) {
                this._rfbInitState = "SecurityReason";
                this._securityContext = "security result";
                this._securityStatus = status;
                return this._initMsg();
            } else {
                this.dispatchEvent(new CustomEvent(
                    "securityfailure",
                    { detail: { status: status } }));

                return this._fail("Security handshake failed");
            }
        }
    }

    _negotiateServerInit() {
        if (this._sock.rQwait("server initialization", 24)) { return false; }

        /* Screen size */
        const width = this._sock.rQshift16();
        const height = this._sock.rQshift16();

        /* PIXEL_FORMAT */
        const bpp         = this._sock.rQshift8();
        const depth       = this._sock.rQshift8();
        const bigEndian  = this._sock.rQshift8();
        const trueColor  = this._sock.rQshift8();

        const redMax     = this._sock.rQshift16();
        const greenMax   = this._sock.rQshift16();
        const blueMax    = this._sock.rQshift16();
        const redShift   = this._sock.rQshift8();
        const greenShift = this._sock.rQshift8();
        const blueShift  = this._sock.rQshift8();
        this._sock.rQskipBytes(3);  // padding

        // NB(directxman12): we don't want to call any callbacks or print messages until
        //                   *after* we're past the point where we could backtrack

        /* Connection name/title */
        const nameLength = this._sock.rQshift32();
        if (this._sock.rQwait('server init name', nameLength, 24)) { return false; }
        let name = this._sock.rQshiftStr(nameLength);
        name = decodeUTF8(name, true);

        if (this._rfbTightVNC) {
            if (this._sock.rQwait('TightVNC extended server init header', 8, 24 + nameLength)) { return false; }
            // In TightVNC mode, ServerInit message is extended
            const numServerMessages = this._sock.rQshift16();
            const numClientMessages = this._sock.rQshift16();
            const numEncodings = this._sock.rQshift16();
            this._sock.rQskipBytes(2);  // padding

            const totalMessagesLength = (numServerMessages + numClientMessages + numEncodings) * 16;
            if (this._sock.rQwait('TightVNC extended server init header', totalMessagesLength, 32 + nameLength)) { return false; }

            // we don't actually do anything with the capability information that TIGHT sends,
            // so we just skip the all of this.

            // TIGHT server message capabilities
            this._sock.rQskipBytes(16 * numServerMessages);

            // TIGHT client message capabilities
            this._sock.rQskipBytes(16 * numClientMessages);

            // TIGHT encoding capabilities
            this._sock.rQskipBytes(16 * numEncodings);
        }

        // NB(directxman12): these are down here so that we don't run them multiple times
        //                   if we backtrack
        Log.Info("Screen: " + width + "x" + height +
            ", bpp: " + bpp + ", depth: " + depth +
            ", bigEndian: " + bigEndian +
            ", trueColor: " + trueColor +
            ", redMax: " + redMax +
            ", greenMax: " + greenMax +
            ", blueMax: " + blueMax +
            ", redShift: " + redShift +
            ", greenShift: " + greenShift +
            ", blueShift: " + blueShift);

        // we're past the point where we could backtrack, so it's safe to call this
        this._setDesktopName(name);

        if (!this._resize(width, height)) {
            return this._fail("Server sent unsupported framebuffer size: " +
                width + "x" + height +
                " (max " + MAX_FB_DIMENSION + ")");
        }

        if (!this._viewOnly) { this._keyboard.grab(); }

        this._fbDepth = 24;

        if (this._fbName === "Intel(r) AMT KVM") {
            Log.Warn("Intel AMT KVM only supports 8/16 bit depths. Using low color mode.");
            this._fbDepth = 8;
        }

        RFB.messages.pixelFormat(this._sock, this._fbDepth, true);
        RFB.messages.videoEncodersRequest(this._sock, this.videoCodecs);
        this._sendEncodings();
        RFB.messages.fbUpdateRequest(this._sock, false, 0, 0, this._fbWidth, this._fbHeight);

        this._updateConnectionState('connected');
        if (this._expectedSecondaryScreens > 0 &&
            (this._display.screens.length - 1) < this._expectedSecondaryScreens) {
            this._scheduleRemoteResize();
        }

        //Register pipe based extensions
        initializePrinterRelay(this);
        initializeSmartcardRelay(this);
        initializeFido2Relay(this);
        initializeSshAgentRelay(this);

        return true;
    }

    _hasWebp() {
        /*
        return new Promise(res => {
            const webP = new Image();
            webP.src = 'data:image/webp;base64,UklGRjoAAABXRUJQVlA4IC4AAACyAgCdASoCAAIALmk0mk0iIiIiIgBoSygABc6WWgAA/veff/0PP8bA//LwYAAA';
            webP.onload = webP.onerror = function () {
                res(webP.height === 2);
            };
        })
        */
        if (!this.enableWebP)
            return false;
        // It's not possible to check for webp synchronously, and hacking promises
        // into everything would be too time-consuming. So test for FF and Chrome.
        var uagent = navigator.userAgent.toLowerCase();
        var match = uagent.match(/firefox\/([0-9]+)\./);
        if (match && parseInt(match[1]) >= 65)
            return true;
        match = uagent.match(/chrome\/([0-9]+)\./);
        if (match && parseInt(match[1]) >= 23)
            return true;
        return false;
    }

    _sendEncodings() {
        const encs = [];

        // In preference order
        // Disable copyrect when using multiple displays
        if (this._display.screens.length === 1) {
            encs.push(encodings.encodingCopyRect);
        } else {
            Log.Debug("Multiple displays detected, disabling copyrect encoding.");
        }
        // Only supported with full depth support
        if (this._fbDepth === 24) {
            encs.push(encodings.encodingTight);
            encs.push(encodings.encodingTightPNG);
            encs.push(encodings.encodingHextile);
            encs.push(encodings.encodingRRE);
        }
        encs.push(encodings.encodingRaw);

        // Psuedo-encoding settings
        encs.push(encodings.pseudoEncodingQualityLevel0 + this._qualityLevel);
        encs.push(encodings.pseudoEncodingCompressLevel0 + this._compressionLevel);
        encs.push(encodings.pseudoEncodingDesktopSize);
        encs.push(encodings.pseudoEncodingLastRect);
        encs.push(encodings.pseudoEncodingQEMUExtendedKeyEvent);
        encs.push(encodings.pseudoEncodingExtendedDesktopSize);
        encs.push(encodings.pseudoEncodingXvp);
        encs.push(encodings.pseudoEncodingFence);
        encs.push(encodings.pseudoEncodingContinuousUpdates);
        encs.push(encodings.pseudoEncodingDesktopName);
        encs.push(encodings.pseudoEncodingExtendedClipboard);
        encs.push(encodings.pseudoEncodingKasmDisconnectNotify);
        encs.push(encodings.pseudoEncodingDirectMouse);
        if (isTouchDevice)
            encs.push(encodings.pseudoEncodingTouch);
        if (this._hasWebp())
            encs.push(encodings.pseudoEncodingWEBP);
        if (this._enableQOI)
            encs.push(encodings.pseudoEncodingQOI);

        // kasm settings; the server may be configured to ignore these
        encs.push(encodings.pseudoEncodingJpegVideoQualityLevel0 + this.jpegVideoQuality);
        encs.push(encodings.pseudoEncodingWebpVideoQualityLevel0 + this.webpVideoQuality);
        encs.push(encodings.pseudoEncodingTreatLosslessLevel0 + this.treatLossless);
        encs.push(encodings.pseudoEncodingDynamicQualityMinLevel0 + this.dynamicQualityMin);
        encs.push(encodings.pseudoEncodingDynamicQualityMaxLevel0 + this.dynamicQualityMax);
        encs.push(encodings.pseudoEncodingVideoAreaLevel1 + this.videoArea - 1);
        encs.push(encodings.pseudoEncodingVideoTimeLevel0 + this.videoTime);
        encs.push(encodings.pseudoEncodingVideoOutTimeLevel1 + this.videoOutTime - 1);
        encs.push(encodings.pseudoEncodingVideoScalingLevel0 + this.videoScaling);
        encs.push(frameRateToPseudoEncoding(this.frameRate));
        encs.push(encodings.pseudoEncodingMaxVideoResolution);

        // Order is important: first options, then streaming mode
        // encs.push(encodings.pseudoEncodingHardwareProfile0 + this.hwEncoderProfile);
        encs.push(encodings.pseudoEncodingGOP1 + this.gop);
        encs.push(encodings.pseudoEncodingStreamingVideoQualityLevel0 + this.videoStreamQuality);

        encs.push(this.streamMode);

        // preferBandwidth choses preset settings. Since we expose all the settings, let's not pass this
        if (this.preferBandwidth) // must be last - server processes in reverse order
            encs.push(encodings.pseudoEncodingPreferBandwidth);

        if (this._fbDepth === 24) {
            encs.push(encodings.pseudoEncodingVMwareCursor);
            encs.push(encodings.pseudoEncodingCursor);
        }
        encs.push(encodings.pseudoEncodingVMwareCursorPosition);

        RFB.messages.clientEncodings(this._sock, encs);
    }

    /* RFB protocol initialization states:
     *   ProtocolVersion
     *   Security
     *   Authentication
     *   SecurityResult
     *   ClientInitialization - not triggered by server message
     *   ServerInitialization
     */
    _initMsg() {
        switch (this._rfbInitState) {
            case 'ProtocolVersion':
                return this._negotiateProtocolVersion();

            case 'Security':
                return this._negotiateSecurity();

            case 'Authentication':
                return this._negotiateAuthentication();

            case 'SecurityResult':
                return this._handleSecurityResult();

            case 'SecurityReason':
                return this._handleSecurityReason();

            case 'ClientInitialisation':
                this._sock.send([this._shared ? 1 : 0]); // ClientInitialisation
                this._rfbInitState = 'ServerInitialisation';
                return true;

            case 'ServerInitialisation':
                return this._negotiateServerInit();

            default:
                return this._fail("Unknown init state (state: " +
                    this._rfbInitState + ")");
        }
    }

    _handleSetColourMapMsg() {
        Log.Debug("SetColorMapEntries");

        return this._fail("Unexpected SetColorMapEntries message");
    }

    _handleServerCutText() {
        Log.Debug("ServerCutText");

        if (this._sock.rQwait("ServerCutText header", 7, 1)) { return false; }

        this._sock.rQskipBytes(3);  // Padding

        let length = this._sock.rQshift32();
        length = toSigned32bit(length);

        if (this._sock.rQwait("ServerCutText content", Math.abs(length), 8)) { return false; }

        if (length >= 0) {
            //Standard msg
            const text = this._sock.rQshiftStr(length);
            if (this._viewOnly) {
                return true;
            }

            this.dispatchEvent(new CustomEvent(
                "clipboard",
                { detail: { text: text } })
            );

            this._clipHash = 0;

        } else {
            //Extended msg.
            length = Math.abs(length);
            const flags = this._sock.rQshift32();
            let formats = flags & 0x0000FFFF;
            let actions = flags & 0xFF000000;

            let isCaps = (!!(actions & extendedClipboardActionCaps));
            if (isCaps) {
                this._clipboardServerCapabilitiesFormats = {};
                this._clipboardServerCapabilitiesActions = {};

                // Update our server capabilities for Formats
                for (let i = 0; i <= 15; i++) {
                    let index = 1 << i;

                    // Check if format flag is set.
                    if ((formats & index)) {
                        this._clipboardServerCapabilitiesFormats[index] = true;
                        // We don't send unsolicited clipboard, so we
                        // ignore the size
                        this._sock.rQshift32();
                    }
                }

                // Update our server capabilities for Actions
                for (let i = 24; i <= 31; i++) {
                    let index = 1 << i;
                    this._clipboardServerCapabilitiesActions[index] = !!(actions & index);
                }

                /*  Caps handling done, send caps with the clients
                    capabilities set as a response */
                let clientActions = [
                    extendedClipboardActionCaps,
                    extendedClipboardActionRequest,
                    extendedClipboardActionPeek,
                    extendedClipboardActionNotify,
                    extendedClipboardActionProvide
                ];
                RFB.messages.extendedClipboardCaps(this._sock, clientActions, {extendedClipboardFormatText: 0});

            } else if (actions === extendedClipboardActionRequest) {
                if (this._viewOnly) {
                    return true;
                }

                // Check if server has told us it can handle Provide and there is clipboard data to send.
                if (this._clipboardText != null &&
                    this._clipboardServerCapabilitiesActions[extendedClipboardActionProvide]) {

                    if (formats & extendedClipboardFormatText) {
                        RFB.messages.extendedClipboardProvide(this._sock, [extendedClipboardFormatText], [this._clipboardText]);
                    }
                }

            } else if (actions === extendedClipboardActionPeek) {
                if (this._viewOnly) {
                    return true;
                }

                if (this._clipboardServerCapabilitiesActions[extendedClipboardActionNotify]) {

                    if (this._clipboardText != null) {
                        RFB.messages.extendedClipboardNotify(this._sock, [extendedClipboardFormatText]);
                    } else {
                        RFB.messages.extendedClipboardNotify(this._sock, []);
                    }
                }

            } else if (actions === extendedClipboardActionNotify) {
                if (this._viewOnly) {
                    return true;
                }

                if (this._clipboardServerCapabilitiesActions[extendedClipboardActionRequest]) {

                    if (formats & extendedClipboardFormatText) {
                        RFB.messages.extendedClipboardRequest(this._sock, [extendedClipboardFormatText]);
                    }
                }

            } else if (actions === extendedClipboardActionProvide) {
                if (this._viewOnly) {
                    return true;
                }

                if (!(formats & extendedClipboardFormatText)) {
                    return true;
                }
                // Ignore what we had in our clipboard client side.
                this._clipboardText = null;

                // FIXME: Should probably verify that this data was actually requested
                let zlibStream = this._sock.rQshiftBytes(length - 4);
                let streamInflator = new Inflator();
                let textData = null;

                try {
                    streamInflator.setInput(zlibStream);
                    for (let i = 0; i <= 15; i++) {
                        let format = 1 << i;

                        if (formats & format) {

                            let size = 0x00;
                            let sizeArray = streamInflator.inflate(4);

                            size |= (sizeArray[0] << 24);
                            size |= (sizeArray[1] << 16);
                            size |= (sizeArray[2] << 8);
                            size |= (sizeArray[3]);
                            let chunk = streamInflator.inflate(size);

                            if (format === extendedClipboardFormatText) {
                                textData = chunk;
                            }
                        }
                    }
                    streamInflator.setInput(null);
                } catch (err) {
                    streamInflator.setInput(null);
                    return this._fail("Error decoding data: " + err);
                }

                if (textData !== null) {
                    let tmpText = "";
                    for (let i = 0; i < textData.length; i++) {
                        tmpText += String.fromCharCode(textData[i]);
                    }
                    textData = tmpText;

                    textData = decodeUTF8(textData);
                    if ((textData.length > 0) && "\0" === textData.charAt(textData.length - 1)) {
                        textData = textData.slice(0, -1);
                    }

                    textData = textData.replace("\r\n", "\n");

                    this.dispatchEvent(new CustomEvent(
                        "clipboard",
                        { detail: { text: textData } }));
                }
            } else {
                return this._fail("Unexpected action in extended clipboard message: " + actions);
            }
        }
        return true;
    }

    _handleBinaryClipboard() {
        Log.Debug("HandleBinaryClipboard");

        if (this._sock.rQwait("Binary Clipboard header", 2, 1)) { return false; }

        let num = this._sock.rQshift8(); // how many different mime types
        let mimes = [];
        let clipItemData = {};
        let buffByteLen = 2;
        let textdata = '';
        Log.Info(num + ' Clipboard items recieved.');
        Log.Debug('Started clipbooard processing with Client sockjs buffer size ' + this._sock.rQlen);



        for (let i = 0; i < num; i++) {
            if (this._sock.rQwait("Binary Clipboard op id", 4, buffByteLen)) { return false; }
            buffByteLen += 4;
            let clipid = this._sock.rQshift32();

            if (this._sock.rQwait("Binary Clipboard mimelen", 1, buffByteLen)) { return false; }
            buffByteLen++;
            let mimelen = this._sock.rQshift8();

            if (this._sock.rQwait("Binary Clipboard mime", Math.abs(mimelen), buffByteLen)) { return false; }
            buffByteLen+=mimelen;
            let mime = this._sock.rQshiftStr(mimelen);

            if (this._sock.rQwait("Binary Clipboard data len", 4, buffByteLen)) { return false; }
            buffByteLen+=4;
            let len = this._sock.rQshift32();

            if (this._sock.rQwait("Binary Clipboard data", Math.abs(len), buffByteLen)) { return false; }
            let data = this._sock.rQshiftBytes(len);
            buffByteLen+=len;

            switch(mime) {
                case "image/png":
                case "text/html":
                case "text/plain":
                    mimes.push(mime);

                    if (mime == "text/plain") {
                        textdata = new TextDecoder().decode(data);

                        if ((textdata.length > 0) && "\0" === textdata.charAt(textdata.length - 1)) {
                            textdata = textdata.slice(0, -1);
                        }

                        Log.Debug("Plain text clipboard recieved and placed in text element, size: " + textdata.length);
                        this.dispatchEvent(new CustomEvent(
                            "clipboard",
                            { detail: { text: textdata } })
                        );
                    }

                    Log.Info("Processed binary clipboard (ID: " + clipid + ")  of MIME " + mime + " of length " + len);

                    if (!this.clipboardBinary) { continue; }

                    clipItemData[mime] = new Blob([data], { type: mime });
                    break;
                default:
                    Log.Debug('Mime type skipped: ' + mime);
                    break;
            }
        }

        Log.Debug('Finished processing binary clipboard with client sockjs buffer size ' + this._sock.rQlen);

        if (Object.keys(clipItemData).length > 0) {
            if (this.clipboardBinary) {
                this._clipHash = 0;

                if (this._mouseLastScreenIndex === 0) {
                    this._write_binary_clipboard(clipItemData, textdata)
                } else {
                    this._proxyRFBMessage('receivedClipboard', [ clipItemData, textdata ]);
                }
            }
        }

        return true;
    }

    _write_binary_clipboard(clipItemData, textdata) {
        navigator.clipboard.write([new ClipboardItem(clipItemData)]).then(
            () => {
                if (textdata) {
                    this._clipHash = hashUInt8Array(textdata);
                }
            },
            (err) => {
                Log.Error("Error writing to client clipboard: " + err);
                // Lets try writeText
                if (textdata.length > 0) {
                    navigator.clipboard.writeText(textdata).then(
                        () => {
                            this._clipHash = hashUInt8Array(textdata);
                        },
                        (err) => {
                            Log.Error("Error writing text to client clipboard: " + err);
                        }
                    );
                }
            }
        );
    }

    _handleServerStatsMsg(stats) {
        this._sock.rQskipBytes(3);  // Padding
        const length = this._sock.rQshift32();
        if (this._sock.rQwait("KASM " + stats, length, 8)) {
            return false;
        }

        const text = this._sock.rQshiftStr(length);

        Log.Debug("Received KASM '" + stats + "':");
        // Log.Debug(text);
        this.dispatchEvent(new CustomEvent(
            stats,
            {detail: {text: text}}));

        return true;
    }

    _handleServerFenceMsg() {
        if (this._sock.rQwait("ServerFence header", 8, 1)) { return false; }
        this._sock.rQskipBytes(3); // Padding
        let flags = this._sock.rQshift32();
        let length = this._sock.rQshift8();

        if (this._sock.rQwait("ServerFence payload", length, 9)) { return false; }

        if (length > 64) {
            Log.Warn("Bad payload length (" + length + ") in fence response");
            length = 64;
        }

        const payload = this._sock.rQshiftStr(length);

        this._supportsFence = true;

        /*
         * Fence flags
         *
         *  (1<<0)  - BlockBefore
         *  (1<<1)  - BlockAfter
         *  (1<<2)  - SyncNext
         *  (1<<31) - Request
         */

        if (!(flags & (1<<31))) {
            return this._fail("Unexpected fence response");
        }

        // Filter out unsupported flags
        // FIXME: support syncNext
        flags &= (1<<0) | (1<<1);

        // BlockBefore and BlockAfter are automatically handled by
        // the fact that we process each incoming message
        // synchronuosly.
        RFB.messages.clientFence(this._sock, flags, payload);

        return true;
    }

    _handleXvpMsg() {
        if (this._sock.rQwait("XVP version and message", 3, 1)) { return false; }
        this._sock.rQskipBytes(1);  // Padding
        const xvpVer = this._sock.rQshift8();
        const xvpMsg = this._sock.rQshift8();

        switch (xvpMsg) {
            case 0:  // XVP_FAIL
                Log.Error("XVP Operation Failed");
                break;
            case 1:  // XVP_INIT
                this._rfbXvpVer = xvpVer;
                Log.Info("XVP extensions enabled (version " + this._rfbXvpVer + ")");
                this._setCapability("power", true);
                break;
            default:
                this._fail("Illegal server XVP message (msg: " + xvpMsg + ")");
                break;
        }

        return true;
    }

    _handleUserJoin() {
        const length = this._sock.rQshift32();
        if (this._sock.rQwait("KASM Shared Session Join", length, 32)) { return false; }

        const text = this._sock.rQshiftStr(length);
        this.dispatchEvent(new CustomEvent(
            "sharedSessionUserJoin",
            { detail: text }));
        return true;
    }

    _handleUserLeft() {
        const length = this._sock.rQshift32();
        if (this._sock.rQwait("KASM Shared Session Left", length, 32)) { return false; }

        const text = this._sock.rQshiftStr(length);
        this.dispatchEvent(new CustomEvent(
            "sharedSessionUserLeft",
            { detail: text }));
        return true;
    }

    _handleLatencyMeasurementResponse() {
        if (this._sock.rQwait("LatencyMeasurement", 7, 1))
            return false;

        this._sock.rQskipBytes(3);
        const measurementId = this._sock.rQshift32();

        // Clear in-flight tracker so the next input can send a new request
        if (this._inflightMeasurementId === measurementId) {
            this._inflightMeasurementId = null;
        }

        const idx = this._pendingInputs.findIndex(
            input => input.measurementId === measurementId
        );

        if (idx !== -1) {
            const entry = this._pendingInputs[idx];
            // Remove the matched entry and all older unmatched entries
            this._pendingInputs.splice(0, idx + 1);

            this._pendingLatencyRender = {
                inputTimestamp: entry.timestamp,
                echoTimestamp: performance.now(),
                type: entry.type,
                measurementId: measurementId
            };
        }

        return true;
    }

    _onFrameRendered() {
        if (!this._pendingLatencyRender)
            return;

        const now = performance.now();
        const pending = this._pendingLatencyRender;
        this._pendingLatencyRender = null;

        if (now - pending.echoTimestamp > 1000)
            return;

        const totalLatency = now - pending.inputTimestamp;
        const clientRenderTime = now - pending.echoTimestamp;
        const networkLatency = totalLatency - clientRenderTime;

        Log.Debug(`[latency] id=${pending.measurementId} type=${pending.type} total=${totalLatency.toFixed(1)}ms network=${networkLatency.toFixed(1)}ms render=${clientRenderTime.toFixed(1)}ms`);
        this._recordLatencyMeasurement({
            totalLatency,
            clientRenderTime,
            networkLatency,
            type: pending.type,
            timestamp: now,
            measurementId: pending.measurementId
        });
    }

    _normalMsg() {
        let msgType;
        if (this._FBU.rects > 0) {
            msgType = 0;
        } else {
            msgType = this._sock.rQshift8();
        }

        let first, ret;
        switch (msgType) {
            case 0:  // FramebufferUpdate
                this._display.renderMs = 0;
                ret = this._framebufferUpdate();
                if (ret && !this._enabledContinuousUpdates) {
                    RFB.messages.fbUpdateRequest(this._sock, true, 0, 0,
                        this._fbWidth, this._fbHeight);
                }
                if (this._trackFrameStats) {
                    RFB.messages.sendFrameStats(this._sock, this._display.fps, this._display.renderMs);
                    this._trackFrameStats = false;
                }

                return ret;

            case 1:  // SetColorMapEntries
                return this._handleSetColourMapMsg();

            case 2:  // Bell
                Log.Debug("Bell");
                this.dispatchEvent(new CustomEvent(
                    "bell",
                    { detail: {} }));
                return true;

            case 3:  // ServerCutText
                return this._handleServerCutText();

            case 150: // EndOfContinuousUpdates
                first = !this._supportsContinuousUpdates;
                this._supportsContinuousUpdates = true;
                this._enabledContinuousUpdates = false;
                if (first) {
                    this._enabledContinuousUpdates = true;
                    this._updateContinuousUpdates();
                    Log.Info("Enabling continuous updates.");
                } else {
                    // FIXME: We need to send a framebufferupdaterequest here
                    // if we add support for turning off continuous updates
                }
                return true;

            case messages.msgTypeRequestStats: // KASM bottleneck stats
                return this._handleServerStatsMsg("bottleneck_stats");

            case messages.msgTypeFrameStats: // KASM requesting frame stats
                this._trackFrameStats = true;
                return true;
            case messages.msgTypeNetworkStats:
                return this._handleServerStatsMsg("network_stats");
            case messages.msgTypeSystemStats:
                return this._handleServerStatsMsg("system_stats");
            case 180: // KASM binary clipboard
                return this._handleBinaryClipboard();

            case 182: // KASM unix relay subscription
                return this._handleSubscribeUnixRelay();

            case 183: // KASM unix relay data
                return this._handleUnixRelay();

            case messages.msgTypeWebrtc:
                return this._handleWebRTCSignal();
            case messages.msgTypeServerDisconnect: // KASM disconnect notice
                return this._handleDisconnectNotify();

            case messages.msgTypeForceGameMode:
                return this._handleForceGameMode();

            case messages.msgTypeLatencyMeasurement:
                return this._handleLatencyMeasurementResponse();

            case messages.msgTypeTouchSupported:
                return this._handleTouchSupported();

            case messages.msgTypeTextInputFocus:
                return this._handleTextInputFocus();

            case messages.msgTypeTextInputFields:
                return this._handleTextInputFields();

            case messages.msgTypeVideoEncoders:
                return this._handleServerVideoEncoders();

            case 248: // ServerFence
                return this._handleServerFenceMsg();

            case 250:  // XVP
                return this._handleXvpMsg();

            case messages.msgTypeUserAddedToSession: // KASM user joined a shared sessionAdd commentMore actions
                return this._handleUserJoin();

            case messages.msgTypeUserRemovedFromSession: // KASM user left a shared session
                return this._handleUserLeft();

            default:
                this._fail("Unexpected server message (type " + msgType + ")");
                Log.Debug("sock.rQslice(0, 30): " + this._sock.rQslice(0, 30));
                return true;
        }
    }

    _onFlush() {
        this._flushing = false;
        // Resume processing
        if (this._sock.rQlen > 0) {
            this._handleMessage();
        }
    }

    _handleUdpRect(data, frame_id) {
        if (data.length < 12) {
            Log.Warn('Image channel message too short (' + data.length + ' bytes)');
            return false;
        }

        const frame = {
            x: (data[0] << 8) + data[1],
            y: (data[2] << 8) + data[3],
            width: (data[4] << 8) + data[5],
            height: (data[6] << 8) + data[7],
            encoding: parseInt((data[8] << 24) + (data[9] << 16) +
                               (data[10] << 8) + data[11], 10)
        };

        if (frame.encoding === encodings.pseudoEncodingImageChannelMarker) {
            return true;
        }
        if (!this._imageRectsSeen) {
            this._imageRectsSeen = true;
            this._display.clear();
        }

        switch (frame.encoding) {
            case encodings.pseudoEncodingLastRect:
                this._display.flip(frame_id, frame.x + 1);
                if (this._display.pending())
                    this._display.flush(false);
                break;
            case encodings.encodingTight:
                try {
                    this._decoders[encodings.encodingUDP].decodeRect(
                        frame.x, frame.y, frame.width, frame.height,
                        data, this._display, this._fbDepth, frame_id);
                } catch (err) {
                    this._fail("Error decoding rect: " + err);
                    return false;
                }
                break;
            case encodings.encodingCopyRect: {
                if (data.length < 16) {
                    Log.Error('CopyRect image-channel rect too short (' + data.length + ' bytes)');
                    return false;
                }
                const srcX = (data[12] << 8) | data[13];
                const srcY = (data[14] << 8) | data[15];
                this._display.copyImage(srcX, srcY,
                    frame.x, frame.y, frame.width, frame.height, frame_id);
                break;
            }
            default:
                Log.Error('Invalid rect encoding via image channel: ' + frame.encoding);
                return false;
        }
        return true;
    }

    _handleWebRTCSignal() {
        if (this._sock.rQwait('WebRTC sig header', 4, 1)) { return false; }
        const kind     = this._sock.rQshift8();
        const screenId = this._sock.rQshift8();
        const len      = this._sock.rQshift16();
        if (this._sock.rQwait('WebRTC sig payload', len, 5)) { return false; }
        const payload = len ? this._sock.rQshiftStr(len) : '';

        this._webrtc._dispatchWebRTCSignal(kind, screenId, payload);
        return true;
    }

    _handleSubscribeUnixRelay() {
        if (this._sock.rQwait("SubscribeUnixRelay header", 2, 1)) { return false; }
        let status = this._sock.rQshift8();
        let len = this._sock.rQshift8();
        if (this._sock.rQwait("SubscribeUnixRelay message", len, 3)) { return false; }

        const payload = this._sock.rQshiftStr(len);

        if (status) {
            Log.Info("Unix relay subscription succeeded");
        } else {
            Log.Warn("Unix relay subscription failed, " + payload);
        }
    }

    _handleUnixRelay() {
        if (this._sock.rQwait("UnixRelay header", 1, 1)) { return false; }
        let namelen = this._sock.rQshift8();
        if (this._sock.rQwait("UnixRelay name", namelen, 2)) { return false; }
        const name = this._sock.rQshiftStr(namelen);

        if (this._sock.rQwait("UnixRelay len", 4, 2 + namelen)) { return false; }
        let len = this._sock.rQshift32();
        if (this._sock.rQwait("UnixRelay data", len, 6 + namelen)) { return false; }

        const payload = this._sock.rQshiftBytes(len);
        const processRelay = this._unixRelays[name];
        processRelay && processRelay(payload);
    }

    _handleServerVideoEncoders() {
        if (this._sock.rQwait("VideoEncoders header", 1, 1))
            return false;

        let num = this._sock.rQshift8();

        // Each encoder has variable length data:
        // codec(4) + minQuality(4) + maxQuality(4) + numPresets(1) + presets(4*n)
        // Minimum is 13 bytes per encoder
        if (this._sock.rQwait("VideoEncoders data", num * 13, 1))
            return false;

        let serverSupportedEncoders = [];
        let codecConfigurations = {};

        for (let i = 0; i < num; i++) {
            const codec = this._sock.rQshift32();

            const minQuality = this._sock.rQshift32();
            const maxQuality = this._sock.rQshift32();

            const numPresets = this._sock.rQshift8();
            if (numPresets > 0) {
                if (this._sock.rQwait("VideoEncoders presets", numPresets * 4)) {
                    return false;
                }
            }

            const presets = [];
            for (let j = 0; j < numPresets; j++) {
                presets.push(this._sock.rQshift32());
            }

            serverSupportedEncoders.push(codec);
            codecConfigurations[codec] = {
                minQuality,
                maxQuality,
                presets
            };
        }

        this.videoCodecs = serverSupportedEncoders;
        this.videoCodecConfigurations = codecConfigurations;

        this.dispatchEvent(new CustomEvent("videocodecschange", {
            detail: {
                codecs: serverSupportedEncoders,
                configurations: codecConfigurations
            }
        }));

        return true;
    }

    _handleForceGameMode() {
        // No payload — the server is requesting that this client enter game mode.
        // Fire an event so the UI layer can engage pointer lock on the next user gesture.
        this.dispatchEvent(new CustomEvent("gamemodeforced"));
        return true;
    }

    _handleTouchSupported() {
        this._serverSupportsTouch = true;
        if (isTouchDevice)
            Log.Info("Server supports touch; " +
                (this._touchMode === 'native' ? "using native touch events."
                    : "touch mode setting keeps gesture emulation."));
        this._updateGestureHandler();
        return true;
    }

    remoteToClientPos(x, y) {
        if (!this._display || !this._canvas)
            return null;

        const rect = this._canvas.getBoundingClientRect();
        return {
            x: rect.left + this._display.clientX(x),
            y: rect.top + this._display.clientY(y)
        };
    }

    _handleTextInputFocus() {
        if (this._sock.rQwait("TextInputFocus", 21, 1))
            return false;

        const flags = this._sock.rQshift8();
        const focused = (flags & 1) !== 0;
        const tapped = (flags & 2) !== 0;
        const probe = (flags & 4) !== 0;
        const touchId = this._sock.rQshift32() >>> 0;
        const caret = {
            x: this._sock.rQshift16(),
            y: this._sock.rQshift16(),
            w: this._sock.rQshift16(),
            h: this._sock.rQshift16()
        };
        const field = {
            x: this._sock.rQshift16(),
            y: this._sock.rQshift16(),
            w: this._sock.rQshift16(),
            h: this._sock.rQshift16()
        };

        Log.Debug("Text input focus " + (focused ? "gained" : "lost") +
            (tapped ? " (tapped)" : "") + (probe ? " (probe)" : "") +
            (touchId !== 0 ? " touch=" + touchId : ""));

        if (probe) {
            return true;
        }

        this._iosKeyboard?.textInputFocus(focused, tapped, touchId, field);
        this._textInputFocusGate.textInputFocus({focused, tapped, caret, field});

        return true;
    }

    _handleTextInputFields() {
        if (this._sock.rQwait("TextInputFields", 2, 1))
            return false;

        const count = this._sock.rQshift16();

        // rewind the msg type (1) + count (2) if the field rects are not all in yet
        if (count > 0 && this._sock.rQwait("TextInputFields", count * 8, 3))
            return false;

        const fields = [];
        for (let i = 0; i < count; i++) {
            fields.push({
                x: this._sock.rQshift16(),
                y: this._sock.rQshift16(),
                w: this._sock.rQshift16(),
                h: this._sock.rQshift16()
            });
        }

        Log.Debug("Text input fields: " + count);

        this._iosKeyboard?.textInputFields?.(fields);
        this._textInputFocusGate.textInputFields(fields);
        return true;
    }

    _handleDisconnectNotify() {
        if (this._sock.rQwait("DisconnectNotify header", 8, 1)) { return false; }
        const flags = this._sock.rQshift8();
        this._sock.rQskipBytes(3);
        const reasonLength = this._sock.rQshift32();
        if (reasonLength > 0 && this._sock.rQwait("DisconnectNotify reason", reasonLength, 8)) { return false; }

        let reason = null;
        if (reasonLength > 0) {
            reason = this._sock.rQshiftStr(reasonLength);
        }

        const graceful = (flags & 0x1) !== 0;
        this._serverDisconnectNotice = { flags, reason, graceful };

        if (reason !== null) {
            this._disconnectReason = reason;
        }

        if (graceful) {
            this._rfbCleanDisconnect = true;
        }

        return true;
    }

    _framebufferUpdate() {
        if (this._FBU.rects === 0) {
            if (this._sock.rQwait("FBU header", 3, 1)) { return false; }
            this._sock.rQskipBytes(1);  // Padding
            this._FBU.rects = this._sock.rQshift16();

            this._FBU.frame_id++;
            this._FBU.rect_total = 0;

            // Make sure the previous frame is fully rendered first
            // to avoid building up an excessive queue
            if (this._display.pending()) {
                this._flushing = true;
                this._display.flush();
                return false;
            }
        }

        while (this._FBU.rects > 0) {
            if (this._FBU.encoding === null) {
                if (this._sock.rQwait("rect header", 12)) { return false; }
                /* New FramebufferUpdate */

                const hdr = this._sock.rQshiftBytes(12);
                this._FBU.x        = (hdr[0] << 8) + hdr[1];
                this._FBU.y        = (hdr[2] << 8) + hdr[3];
                this._FBU.width    = (hdr[4] << 8) + hdr[5];
                this._FBU.height   = (hdr[6] << 8) + hdr[7];
                this._FBU.encoding = parseInt((hdr[8] << 24) + (hdr[9] << 16) +
                    (hdr[10] << 8) + hdr[11], 10);
            }

            if (!this._handleRect()) {
                return false;
            }

            this._FBU.rects--;
            this._FBU.encoding = null;
        }

        if (this._FBU.rect_total > 1) {
            this._display.flip(this._FBU.frame_id, this._FBU.rect_total);
        }

        return true;  // We finished this FBU
    }

    _handleRect() {
        switch (this._FBU.encoding) {
            case encodings.pseudoEncodingLastRect:
                this._FBU.rect_total++; //only track rendered rects and last rect
                this._FBU.rects = 1; // Will be decreased when we return
                return true;

            case encodings.pseudoEncodingVMwareCursor:
                return this._handleVMwareCursor();

            case encodings.pseudoEncodingVMwareCursorPosition:
                return this._handleVMwareCursorPosition();

            case encodings.pseudoEncodingCursor:
                return this._handleCursor();

            case encodings.pseudoEncodingQEMUExtendedKeyEvent:
                this._qemuExtKeyEventSupported = true;
                return true;

            case encodings.pseudoEncodingDesktopName:
                return this._handleDesktopName();

            case encodings.pseudoEncodingDesktopSize:
                this._resize(this._FBU.width, this._FBU.height);
                return true;

            case encodings.pseudoEncodingExtendedDesktopSize:
                return this._handleExtendedDesktopSize();

            default:
                if (this._handleDataRect()) {
                    this._FBU.rect_total++; //only track rendered rects and last rect
                    return true;
                }
                return false;
        }
    }

    _handleVMwareCursor() {
        const hotx = this._FBU.x;  // hotspot-x
        const hoty = this._FBU.y;  // hotspot-y
        const w = this._FBU.width;
        const h = this._FBU.height;
        if (this._sock.rQwait("VMware cursor encoding", 1)) {
            return false;
        }

        const cursorType = this._sock.rQshift8();

        this._sock.rQshift8(); //Padding

        let rgba;
        const bytesPerPixel = 4;

        //Classic cursor
        if (cursorType == 0) {
            //Used to filter away unimportant bits.
            //OR is used for correct conversion in js.
            const PIXEL_MASK = 0xffffff00 | 0;
            rgba = new Array(w * h * bytesPerPixel);

            if (this._sock.rQwait("VMware cursor classic encoding",
                (w * h * bytesPerPixel) * 2, 2)) {
                return false;
            }

            let andMask = new Array(w * h);
            for (let pixel = 0; pixel < (w * h); pixel++) {
                andMask[pixel] = this._sock.rQshift32();
            }

            let xorMask = new Array(w * h);
            for (let pixel = 0; pixel < (w * h); pixel++) {
                xorMask[pixel] = this._sock.rQshift32();
            }

            for (let pixel = 0; pixel < (w * h); pixel++) {
                if (andMask[pixel] == 0) {
                    //Fully opaque pixel
                    let bgr = xorMask[pixel];
                    let r   = bgr >> 8  & 0xff;
                    let g   = bgr >> 16 & 0xff;
                    let b   = bgr >> 24 & 0xff;

                    rgba[(pixel * bytesPerPixel)     ] = r;    //r
                    rgba[(pixel * bytesPerPixel) + 1 ] = g;    //g
                    rgba[(pixel * bytesPerPixel) + 2 ] = b;    //b
                    rgba[(pixel * bytesPerPixel) + 3 ] = 0xff; //a

                } else if ((andMask[pixel] & PIXEL_MASK) ==
                    PIXEL_MASK) {
                    //Only screen value matters, no mouse colouring
                    if (xorMask[pixel] == 0) {
                        //Transparent pixel
                        rgba[(pixel * bytesPerPixel)     ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 1 ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 2 ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 3 ] = 0x00;

                    } else if ((xorMask[pixel] & PIXEL_MASK) ==
                        PIXEL_MASK) {
                        //Inverted pixel, not supported in browsers.
                        //Fully opaque instead.
                        rgba[(pixel * bytesPerPixel)     ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 1 ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 2 ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 3 ] = 0xff;

                    } else {
                        //Unhandled xorMask
                        rgba[(pixel * bytesPerPixel)     ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 1 ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 2 ] = 0x00;
                        rgba[(pixel * bytesPerPixel) + 3 ] = 0xff;
                    }

                } else {
                    //Unhandled andMask
                    rgba[(pixel * bytesPerPixel)     ] = 0x00;
                    rgba[(pixel * bytesPerPixel) + 1 ] = 0x00;
                    rgba[(pixel * bytesPerPixel) + 2 ] = 0x00;
                    rgba[(pixel * bytesPerPixel) + 3 ] = 0xff;
                }
            }

            //Alpha cursor.
        } else if (cursorType == 1) {
            if (this._sock.rQwait("VMware cursor alpha encoding",
                (w * h * 4), 2)) {
                return false;
            }

            rgba = new Array(w * h * bytesPerPixel);

            for (let pixel = 0; pixel < (w * h); pixel++) {
                let data = this._sock.rQshift32();

                rgba[(pixel * 4)     ] = data >> 24 & 0xff; //r
                rgba[(pixel * 4) + 1 ] = data >> 16 & 0xff; //g
                rgba[(pixel * 4) + 2 ] = data >> 8 & 0xff;  //b
                rgba[(pixel * 4) + 3 ] = data & 0xff;       //a
            }

        } else {
            Log.Warn("The given cursor type is not supported: "
                + cursorType + " given.");
            return false;
        }

        this._updateCursor(rgba, hotx, hoty, w, h);

        return true;
    }

    _handleVMwareCursorPosition() {
        const x = this._FBU.x;
        const y = this._FBU.y;

        if (this._pointerLock) {
            // Only attempt to match the server's pointer position if we are in
            // pointer lock mode.
            if (this._directMouseEnabled) {
                // Direct drive mode: _mousePos must be in canvas-relative CSS
                // pixels.  x/y from the wire are server framebuffer pixels, so
                // multiply by the viewport scale to convert.
                const scale = this._display.scale || 1;
                this._mousePos = { x: x * scale, y: y * scale };
                // Also update the visual cursor so it tracks the server position.
                const canvasBounds = this._canvas.getBoundingClientRect();
                this._cursor.move(x * scale + canvasBounds.left,
                    y * scale + canvasBounds.top);
            } else {
                this._mousePos = { x: x, y: y };
            }
        }

        return true;
    }

    _handleCursor() {
        const hotx = this._FBU.x;  // hotspot-x
        const hoty = this._FBU.y;  // hotspot-y
        const w = this._FBU.width;
        const h = this._FBU.height;

        const pixelslength = w * h * 4;
        const masklength = Math.ceil(w / 8) * h;

        let bytes = pixelslength + masklength;
        if (this._sock.rQwait("cursor encoding", bytes)) {
            return false;
        }

        // Decode from BGRX pixels + bit mask to RGBA
        const pixels = this._sock.rQshiftBytes(pixelslength);
        const mask = this._sock.rQshiftBytes(masklength);
        let rgba = new Uint8Array(w * h * 4);

        let pixIdx = 0;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                let maskIdx = y * Math.ceil(w / 8) + Math.floor(x / 8);
                let alpha = (mask[maskIdx] << (x % 8)) & 0x80 ? 255 : 0;
                rgba[pixIdx    ] = pixels[pixIdx + 2];
                rgba[pixIdx + 1] = pixels[pixIdx + 1];
                rgba[pixIdx + 2] = pixels[pixIdx];
                rgba[pixIdx + 3] = alpha;
                pixIdx += 4;
            }
        }

        this._updateCursor(rgba, hotx, hoty, w, h);

        return true;
    }

    _handleDesktopName() {
        if (this._sock.rQwait("DesktopName", 4)) {
            return false;
        }

        let length = this._sock.rQshift32();

        if (this._sock.rQwait("DesktopName", length, 4)) {
            return false;
        }

        let name = this._sock.rQshiftStr(length);
        name = decodeUTF8(name, true);

        this._setDesktopName(name);

        return true;
    }

    _handleExtendedDesktopSize() {
        if (this._sock.rQwait("ExtendedDesktopSize", 4)) {
            return false;
        }

        const numberOfScreens = this._sock.rQpeek8();

        let bytes = 4 + (numberOfScreens * 16);
        if (this._sock.rQwait("ExtendedDesktopSize", bytes)) {
            return false;
        }

        const firstUpdate = !this._supportsSetDesktopSize;
        this._supportsSetDesktopSize = true;

        this._sock.rQskipBytes(1);  // number-of-screens
        this._sock.rQskipBytes(3);  // padding

        const screenRects = [];
        for (let i = 0; i < numberOfScreens; i += 1) {
            const sI = this._sock.rQshift32() >>> 0;    // id
            const x = this._sock.rQshift16();           // x position
            const y = this._sock.rQshift16();           // y position
            const w = this._sock.rQshift16();           // width
            const h = this._sock.rQshift16();           // height
            const flags = this._sock.rQshift32() >>> 0; // flags
            screenRects.push({ id: sI, flags, x, y, width: w, height: h });
            Log.Debug(`Server reported screen ${sI} with resolution ${w}x${h} at ${x}x${y}`);
        }
        this._serverScreenRects = screenRects;
        if (this._seededServerScreenIds && screenRects.length > 0) {
            const sharesAnyId = screenRects.some(r =>
                isValidVideoScreenId(r.id) &&
                ((this._primaryServerScreenId !== null && r.id === this._primaryServerScreenId) ||
                this._knownServerScreenIds.includes(r.id))
            );
            if (!sharesAnyId) {
                this._primaryServerScreenId = normalizeServerScreenId(screenRects[0].id);
                this._knownServerScreenIds = [];
            }
            this._seededServerScreenIds = false;
        }
        for (let i = 0; i < screenRects.length; i++) {
            const validId = normalizeServerScreenId(screenRects[i].id);
            if (validId !== null && !this._knownServerScreenIds.includes(validId)) {
                this._knownServerScreenIds.push(validId);
            }
        }
        if (this._primaryServerScreenId === null && screenRects.length > 0) {
            this._primaryServerScreenId = normalizeServerScreenId(screenRects[0].id);
        }
        const primaryScreen = this._display && this._display.screens && this._display.screens[0];
        // On Xvnc, screenRects[0] identifies the primary output even when shifted right
        // (left-of-primary layouts place secondary at (0, 0)); only fall back geometrically
        // across multi-screen lists when no stored/first ID applies.
        const primaryRect = (typeof this._primaryServerScreenId === 'number' &&
            screenRects.find(r => r.id === this._primaryServerScreenId)) ||
            (this._display && this._display.screens && this._display.screens.length === 1 && screenRects[0]) ||
            (primaryScreen && screenRects.find(r => r.x === primaryScreen.x && r.y === primaryScreen.y)) ||
            screenRects[0] ||
            null;
        if (this._primaryServerScreenId === null && primaryRect) {
            this._primaryServerScreenId = normalizeServerScreenId(primaryRect.id);
        }
        if (primaryRect) {
            this._screenIndex = 0;
            this._screenFlags = primaryRect.flags;
        }
        this.dispatchEvent(new CustomEvent("serverscreenschanged", {
            detail: {
                primaryServerScreenId: this._primaryServerScreenId,
                knownServerScreenIds: this._knownServerScreenIds.slice()
            }
        }));
        this._display.applyServerScreenRects(screenRects);

        // Normally we only apply the current resize mode after a
        // window resize event. However there is no such trigger on the
        // initial connect. And we don't know if the server supports
        // resizing until we've gotten here.
        if (firstUpdate) {
            const awaitingReattach = this._expectedSecondaryScreens > 0 &&
                (this._display.screens.length - 1) < this._expectedSecondaryScreens;
            if (awaitingReattach) {
                // Defer remote resize while open secondary displays reattach so we do not
                // briefly tear down secondary RandR outputs and evacuate windows to primary.
                this._scheduleRemoteResize();
            } else {
                this._requestRemoteResize();
            }

            RFB.messages.setMaxVideoResolution(this._sock,
                this._maxVideoResolutionX,
                this._maxVideoResolutionY);
        }

        if (!this._clipViewport && this._display.screens.length === 1 &&
            !(this._expectedSecondaryScreens > 0) &&
            this._FBU.width > 0 && this._FBU.height > 0) {
            this._display.applyServerResolution(this._FBU.width, this._FBU.height, 0);
        } else {
            if (primaryRect) {
                this._display.applyServerResolution(primaryRect.width, primaryRect.height, 0);
            }
            const usedSecIndices = new Set();
            const unmatchedRects = [];
            for (let i = 0; i < screenRects.length; i += 1) {
                if (screenRects[i] === primaryRect) {
                    continue;
                }
                const targetIdx = this._display.screens.findIndex((s, idx) =>
                    idx > 0 && !usedSecIndices.has(idx) &&
                    isValidVideoScreenId(screenRects[i].id) &&
                    s.serverScreenId === (screenRects[i].id >>> 0));
                if (targetIdx > 0) {
                    usedSecIndices.add(targetIdx);
                    this._display.applyServerResolution(screenRects[i].width, screenRects[i].height, targetIdx);
                } else {
                    unmatchedRects.push(screenRects[i]);
                }
            }
            let fallbackSecIdx = 1;
            for (let u = 0; u < unmatchedRects.length; u += 1) {
                const rect = unmatchedRects[u];
                let idx = this._display.screens.findIndex((s, sIdx) =>
                    sIdx > 0 && !usedSecIndices.has(sIdx) && s.x === rect.x && s.y === rect.y);
                if (idx <= 0) {
                    while (usedSecIndices.has(fallbackSecIdx) && fallbackSecIdx < this._display.screens.length) {
                        fallbackSecIdx++;
                    }
                    idx = fallbackSecIdx++;
                }
                if (idx > 0 && idx < this._display.screens.length) {
                    usedSecIndices.add(idx);
                    this._display.applyServerResolution(rect.width, rect.height, idx);
                }
            }
        }

        /*
         * The x-position indicates the reason for the change:
         *
         *  0 - server resized on its own
         *  1 - this client requested the resize
         *  2 - another client requested the resize
         */

        // We need to handle errors when we requested the resize.
        if (this._FBU.x === 1 && this._FBU.y !== 0) {
            let msg = "";
            // The y-position indicates the status code from the server
            switch (this._FBU.y) {
                case 1:
                    msg = "Resize is administratively prohibited";
                    this._resizeSession = false;
                    this._clipViewport = false;
                    this._scaleViewport = false;
                    this.updateConnectionSettings();
                    break;
                case 2:
                    msg = "Out of resources";
                    break;
                case 3:
                    msg = "Invalid screen layout";
                    break;
                default:
                    msg = "Unknown reason";
                    break;
            }
            Log.Warn("Server did not accept the resize request: "
                + msg);
        } else {
            this._resize(this._FBU.width, this._FBU.height);
            if (!this._resizeSession && !this._clipViewport &&
                this._display.screens.length > 1 && primaryRect &&
                primaryRect.width > 0 && primaryRect.height > 0 &&
                (this._canvas.width !== primaryRect.width ||
                 this._canvas.height !== primaryRect.height ||
                 this._display.screens[0].serverWidth !== primaryRect.width ||
                 this._display.screens[0].serverHeight !== primaryRect.height)) {
                this._display.viewportChangeSize(primaryRect.width, primaryRect.height);
                this._updateScale();
            }
            const hasInvalidVideoScreenId = screenRects.some(r => !isValidVideoScreenId(r.id));
            if (!firstUpdate &&
                this._isPrimaryDisplay &&
                this._resizeSession &&
                !this._viewOnly &&
                (this._FBU.x === 0 || this._FBU.x === 2) &&
                (screenRects.length !== this._display.screens.length || hasInvalidVideoScreenId) &&
                !(this._expectedSecondaryScreens > 0 && (this._display.screens.length - 1) < this._expectedSecondaryScreens)) {
                const now = Date.now();
                if (now - this._serverResizeReassertWindowStart > 5000) {
                    this._serverResizeReassertWindowStart = now;
                    this._serverResizeReassertCount = 0;
                }
                if (this._serverResizeReassertCount < 2) {
                    this._serverResizeReassertCount++;
                    Log.Debug(`Server screen count (${screenRects.length}) diverged from client (${this._display.screens.length}); re-requesting remote resize`);
                    this._scheduleRemoteResize();
                }
            }
        }

        // There are certain conditions with multi-monitor that warrent forcing a full frame update after a delay
        if (this._display.screens.length > 1 && this._forceFullFrameUpdateAfterResize) {
            this._forceFullFrameUpdateAfterResize = false;
            clearTimeout(this._forceFullFrameUpdateTimeout);
            this._forceFullFrameUpdateTimeout = setTimeout(function(){
                RFB.messages.fbUpdateRequest(this._sock, false, 0, 0, this._fbWidth, this._fbHeight)
            }.bind(this), 500);
        }

        return true;
    }

    _handleDataRect() {
        const decoder = this._decoders[this._FBU.encoding];
        if (!decoder) {
            Log.Error("Unsupported encoding (encoding: " + this._FBU.encoding + ")");
            this.dispatchEvent(new CustomEvent("badencoding"));
            return false;
        }

        try {
            return decoder.decodeRect(this._FBU.x, this._FBU.y,
                this._FBU.width, this._FBU.height,
                this._sock, this._display,
                this._fbDepth, this._FBU.frame_id);
        } catch (err) {
            this._fail("Error decoding rect: " + err);
            return false;
        }
    }

    _updateContinuousUpdates() {
        if (!this._enabledContinuousUpdates) { return; }

        RFB.messages.enableContinuousUpdates(this._sock, true, 0, 0,
            this._fbWidth, this._fbHeight);
    }

    _validateDimensions(width, height) {
        return width > 0 && width <= MAX_FB_DIMENSION &&
            height > 0 && height <= MAX_FB_DIMENSION;
    }

    _resize(width, height) {
        if (!this._validateDimensions(width, height)) {
            Log.Warn("Rejecting resize to " + width + "x" + height +
                " (max " + MAX_FB_DIMENSION + ")");
            return false;
        }

        this._fbWidth = width;
        this._fbHeight = height;

        if (!this._supportsSetDesktopSize && !this._clipViewport &&
            this._display.screens.length === 1 && !(this._expectedSecondaryScreens > 0)) {
            this._display.applyServerResolution(this._fbWidth, this._fbHeight, 0);
        }

        this._display.resize(this._fbWidth, this._fbHeight);

        // Adjust the visible viewport based on the new dimensions
        this._updateClip();
        this._updateScale();
        this._webrtc._layoutWebRTCVideos();

        this._updateContinuousUpdates();

        return true;
    }

    _xvpOp(ver, op) {
        if (this._rfbXvpVer < ver) { return; }
        Log.Info("Sending XVP operation " + op + " (version " + ver + ")");
        RFB.messages.xvpOp(this._sock, ver, op);
    }

    _updateCursor(rgba, hotx, hoty, w, h) {
        this._cursorImage = {
            rgbaPixels: rgba,
            hotx: hotx, hoty: hoty, w: w, h: h,
        };

        this._refreshCursor();

        if (this._isPrimaryDisplay) {
            this._proxyRFBMessage('updateCursor', [ rgba, hotx, hoty, w, h ]);
        }
    }

    _shouldShowDotCursor() {
        // Called when this._cursorImage is updated
        if (!this._showDotCursor) {
            // User does not want to see the dot, so...
            return false;
        }

        // The dot should not be shown if the cursor is already visible,
        // i.e. contains at least one not-fully-transparent pixel.
        // So iterate through all alpha bytes in rgba and stop at the
        // first non-zero.
        for (let i = 3; i < this._cursorImage.rgbaPixels.length; i += 4) {
            if (this._cursorImage.rgbaPixels[i]) {
                return false;
            }
        }

        // At this point, we know that the cursor is fully transparent, and
        // the user wants to see the dot instead of this.
        return true;
    }

    _refreshCursor() {
        if (this._rfbConnectionState !== "connecting" &&
            this._rfbConnectionState !== "connected") {
            return;
        }
        const image = this._shouldShowDotCursor() ? RFB.cursors.dot : this._cursorImage;
        this._cursor.change(image.rgbaPixels,
            image.hotx, image.hoty,
            image.w, image.h
        );
    }

    static genDES(password, challenge) {
        const passwordChars = password.split('').map(c => c.charCodeAt(0));
        return (new DES(passwordChars)).encrypt(challenge);
    }
}

// Class Methods
RFB.messages = {
    keyEvent(sock, keysym, down) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 4;  // msg-type
        buff[offset + 1] = down;

        buff[offset + 2] = 0;
        buff[offset + 3] = 0;

        buff[offset + 4] = (keysym >> 24);
        buff[offset + 5] = (keysym >> 16);
        buff[offset + 6] = (keysym >> 8);
        buff[offset + 7] = keysym;

        sock._sQlen += 8;
        sock.flush();
    },

    QEMUExtendedKeyEvent(sock, keysym, down, keycode) {
        function getRFBkeycode(xtScanCode) {
            const upperByte = (keycode >> 8);
            const lowerByte = (keycode & 0x00ff);
            if (upperByte === 0xe0 && lowerByte < 0x7f) {
                return lowerByte | 0x80;
            }
            return xtScanCode;
        }

        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 255; // msg-type
        buff[offset + 1] = 0; // sub msg-type

        buff[offset + 2] = (down >> 8);
        buff[offset + 3] = down;

        buff[offset + 4] = (keysym >> 24);
        buff[offset + 5] = (keysym >> 16);
        buff[offset + 6] = (keysym >> 8);
        buff[offset + 7] = keysym;

        const RFBkeycode = getRFBkeycode(keycode);

        buff[offset + 8] = (RFBkeycode >> 24);
        buff[offset + 9] = (RFBkeycode >> 16);
        buff[offset + 10] = (RFBkeycode >> 8);
        buff[offset + 11] = RFBkeycode;

        sock._sQlen += 12;
        sock.flush();
    },

    pointerEvent(sock, x, y, mask, dX = 0, dY = 0) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 5; // msg-type

        buff[offset + 1] = mask >> 8;
        buff[offset + 2] = mask;

        buff[offset + 3] = x >> 8;
        buff[offset + 4] = x;

        buff[offset + 5] = y >> 8;
        buff[offset + 6] = y;

        buff[offset + 7] = dX >> 8;
        buff[offset + 8] = dX;

        buff[offset + 9] = dY >> 8;
        buff[offset + 10] = dY;

        sock._sQlen += 11;
        sock.flush();
    },

    pointerEventClamped(sock, x, y, mask, dX = 0, dY = 0) {
        this.pointerEvent(sock, Math.max(0, x), Math.max(0, y), mask, dX, dY);
    },

    directMouseEvent(sock, dx, dy, buttonMask, scrollDX, scrollDY) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset]     = messages.msgTypeDirectMouseEvent;
        buff[offset + 1] = buttonMask & 0xff;
        buff[offset + 2] = (dx >> 8) & 0xff;
        buff[offset + 3] = dx & 0xff;
        buff[offset + 4] = (dy >> 8) & 0xff;
        buff[offset + 5] = dy & 0xff;
        buff[offset + 6] = (scrollDX >> 8) & 0xff;
        buff[offset + 7] = scrollDX & 0xff;
        buff[offset + 8] = (scrollDY >> 8) & 0xff;
        buff[offset + 9] = scrollDY & 0xff;

        sock._sQlen += 10;
        sock.flush();
    },

    touchEvent(sock, id, type, x, y) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        // Wire format: type(1) + id(4, BE) + x(2, BE) + y(2, BE)
        buff[offset]     = messages.msgTypeTouchEvent;
        buff[offset + 1] = type & 0xff;
        buff[offset + 2] = (id >>> 24) & 0xff;
        buff[offset + 3] = (id >>> 16) & 0xff;
        buff[offset + 4] = (id >>> 8) & 0xff;
        buff[offset + 5] = id & 0xff;
        buff[offset + 6] = (x >> 8) & 0xff;
        buff[offset + 7] = x & 0xff;
        buff[offset + 8] = (y >> 8) & 0xff;
        buff[offset + 9] = y & 0xff;

        sock._sQlen += 10;
        sock.flush();
    },

    keepAlive(sock) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = messages.msgTypeKeepAlive;

        sock._sQlen += 1;
        sock.flush();
    },

    latencyMeasurementRequest(sock, measurementId) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = messages.msgTypeLatencyMeasurement;
        buff[offset + 1] = 0;
        buff[offset + 2] = 0;
        buff[offset + 3] = 0;

        buff[offset + 4] = (measurementId >> 24) & 0xff;
        buff[offset + 5] = (measurementId >> 16) & 0xff;
        buff[offset + 6] = (measurementId >> 8) & 0xff;
        buff[offset + 7] = measurementId & 0xff;

        sock._sQlen += 8;
        sock.flush();
    },

    // Used to build Notify and Request data.
    _buildExtendedClipboardFlags(actions, formats) {
        let data = new Uint8Array(4);
        let formatFlag = 0x00000000;
        let actionFlag = 0x00000000;

        for (let i = 0; i < actions.length; i++) {
            actionFlag |= actions[i];
        }

        for (let i = 0; i < formats.length; i++) {
            formatFlag |= formats[i];
        }

        data[0] = actionFlag >> 24; // Actions
        data[1] = 0x00;             // Reserved
        data[2] = 0x00;             // Reserved
        data[3] = formatFlag;       // Formats

        return data;
    },

    extendedClipboardProvide(sock, formats, inData) {
        // Deflate incomming data and their sizes
        let deflator = new Deflator();
        let dataToDeflate = [];

        for (let i = 0; i < formats.length; i++) {
            // We only support the format Text at this time
            if (formats[i] != extendedClipboardFormatText) {
                throw new Error("Unsupported extended clipboard format for Provide message.");
            }

            // Change lone \r or \n into \r\n as defined in rfbproto
            inData[i] = inData[i].replace(/\r\n|\r|\n/gm, "\r\n");

            // Check if it already has \0
            let text = encodeUTF8(inData[i] + "\0");

            dataToDeflate.push( (text.length >> 24) & 0xFF,
                (text.length >> 16) & 0xFF,
                (text.length >>  8) & 0xFF,
                (text.length & 0xFF));

            for (let j = 0; j < text.length; j++) {
                dataToDeflate.push(text.charCodeAt(j));
            }
        }

        let deflatedData = deflator.deflate(new Uint8Array(dataToDeflate));

        // Build data  to send
        let data = new Uint8Array(4 + deflatedData.length);
        data.set(RFB.messages._buildExtendedClipboardFlags([extendedClipboardActionProvide],
            formats));
        data.set(deflatedData, 4);

        RFB.messages.clientCutText(sock, data, true);
    },

    extendedClipboardNotify(sock, formats) {
        let flags = RFB.messages._buildExtendedClipboardFlags([extendedClipboardActionNotify],
            formats);
        RFB.messages.clientCutText(sock, flags, true);
    },

    extendedClipboardRequest(sock, formats) {
        let flags = RFB.messages._buildExtendedClipboardFlags([extendedClipboardActionRequest],
            formats);
        RFB.messages.clientCutText(sock, flags, true);
    },

    extendedClipboardCaps(sock, actions, formats) {
        let formatKeys = Object.keys(formats);
        let data  = new Uint8Array(4 + (4 * formatKeys.length));

        formatKeys.map(x => parseInt(x));
        formatKeys.sort((a, b) =>  a - b);

        data.set(RFB.messages._buildExtendedClipboardFlags(actions, []));

        let loopOffset = 4;
        for (let i = 0; i < formatKeys.length; i++) {
            data[loopOffset]     = formats[formatKeys[i]] >> 24;
            data[loopOffset + 1] = formats[formatKeys[i]] >> 16;
            data[loopOffset + 2] = formats[formatKeys[i]] >> 8;
            data[loopOffset + 3] = formats[formatKeys[i]] >> 0;

            loopOffset += 4;
            data[3] |= (1 << formatKeys[i]); // Update our format flags
        }

        RFB.messages.clientCutText(sock, data, true);
    },

    clientCutText(sock, data, extended = false) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 6; // msg-type

        buff[offset + 1] = 0; // padding
        buff[offset + 2] = 0; // padding
        buff[offset + 3] = 0; // padding

        let length;
        if (extended) {
            length = toUnsigned32bit(-data.length);
        } else {
            length = data.length;
        }

        buff[offset + 4] = length >> 24;
        buff[offset + 5] = length >> 16;
        buff[offset + 6] = length >> 8;
        buff[offset + 7] = length;

        sock._sQlen += 8;

        // We have to keep track of from where in the data we begin creating the
        // buffer for the flush in the next iteration.
        let dataOffset = 0;

        let remaining = data.length;
        while (remaining > 0) {

            let flushSize = Math.min(remaining, (sock._sQbufferSize - sock._sQlen));
            for (let i = 0; i < flushSize; i++) {
                buff[sock._sQlen + i] = data[dataOffset + i];
            }

            sock._sQlen += flushSize;
            sock.flush();

            remaining -= flushSize;
            dataOffset += flushSize;
        }

    },

    sendBinaryClipboard(sock, dataset, mimes) {


        const buff = sock._sQ;
        let offset = sock._sQlen;

        buff[offset] = 180; // msg-type
        buff[offset + 1] = dataset.length; // how many mime types
        sock._sQlen += 2;
        offset += 2;

        for (let i=0; i < dataset.length; i++) {
            let mime = mimes[i];
            let data = dataset[i];

            buff[offset++] = mime.length;

            for (let i = 0; i < mime.length; i++) {
                buff[offset++] = mime.charCodeAt(i); // change to [] if not a string
            }

            let length = data.length;

            Log.Info('Clipboard data sent mime type ' + mime + ' len ' + length);

            buff[offset++] = length >> 24;
            buff[offset++] = length >> 16;
            buff[offset++] = length >> 8;
            buff[offset++] = length;

            sock._sQlen += 1 + mime.length + 4;

            // We have to keep track of from where in the data we begin creating the
            // buffer for the flush in the next iteration.
            let dataOffset = 0;

            let remaining = data.length;
            while (remaining > 0) {

                let flushSize = Math.min(remaining, (sock._sQbufferSize - sock._sQlen));
                for (let i = 0; i < flushSize; i++) {
                    buff[sock._sQlen + i] = data[dataOffset + i];
                }

                sock._sQlen += flushSize;
                sock.flush();

                remaining -= flushSize;
                dataOffset += flushSize;
            }

            offset = sock._sQlen;
        }
    },

    sendSubscribeUnixRelay(sock, name) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 182;              // msg-type
        buff[offset + 1] = name.length;  // len
        for (let i = 0; i < name.length; i++) {
            buff[offset + 2 + i] = name.charCodeAt(i);
        }

        sock._sQlen += 2 + name.length;
        sock.flush();
    },

    sendUnixRelay(sock, name, data) {
        const buff = sock._sQ;
        let offset = sock._sQlen;

        buff[offset++] = 183;              // msg-type
        buff[offset++] = name.length;  // len
        for (let i = 0; i < name.length; i++) {
            buff[offset++] = name.charCodeAt(i);
        }

        let length = data.length;

        Log.Info('Sent unix relay data len ' + length);

        buff[offset++] = length >> 24;
        buff[offset++] = length >> 16;
        buff[offset++] = length >> 8;
        buff[offset++] = length;

        sock._sQlen += 2 + name.length + 4;

        // We have to keep track of from where in the data we begin creating the
        // buffer for the flush in the next iteration.
        let dataOffset = 0;

        let remaining = data.length;
        while (remaining > 0) {

            let flushSize = Math.min(remaining, (sock._sQbufferSize - sock._sQlen));
            for (let i = 0; i < flushSize; i++) {
                buff[sock._sQlen + i] = data[dataOffset + i];
            }

            sock._sQlen += flushSize;
            sock.flush();

            remaining -= flushSize;
            dataOffset += flushSize;
        }
    },

    setDesktopSize(sock, size, flags) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 251;              // msg-type
        buff[offset + 1] = 0;            // padding
        buff[offset + 2] = size.serverWidth >> 8;   // width
        buff[offset + 3] = size.serverWidth;
        buff[offset + 4] = size.serverHeight >> 8;  // height
        buff[offset + 5] = size.serverHeight;

        buff[offset + 6] = size.screens.length;            // number-of-screens
        buff[offset + 7] = 0;            // padding

        let i = 8;
        for (let iS = 0; iS < size.screens.length; iS++) {
            const screenId = typeof size.screens[iS].serverScreenId === 'number'
                ? (size.screens[iS].serverScreenId >>> 0)
                : iS;
            const screenFlags = typeof size.screens[iS].serverScreenFlags === 'number'
                ? (size.screens[iS].serverScreenFlags >>> 0)
                : (typeof flags === 'number' ? (flags >>> 0) : 0);
            //screen id
            buff[offset + i++] = (screenId >>> 24) & 0xff;
            buff[offset + i++] = (screenId >>> 16) & 0xff;
            buff[offset + i++] = (screenId >>> 8) & 0xff;
            buff[offset + i++] = screenId & 0xff;
            //screen x position
            buff[offset + i++] = (size.screens[iS].x >> 8) & 0xff;
            buff[offset + i++] = size.screens[iS].x & 0xff;
            //screen y position
            buff[offset + i++] = (size.screens[iS].y >> 8) & 0xff;
            buff[offset + i++] = size.screens[iS].y & 0xff;
            //screen width
            buff[offset + i++] = (size.screens[iS].serverWidth >> 8) & 0xff;
            buff[offset + i++] = size.screens[iS].serverWidth & 0xff;
            //screen height
            buff[offset + i++] = (size.screens[iS].serverHeight >> 8) & 0xff;
            buff[offset + i++] = size.screens[iS].serverHeight & 0xff;
            //flags
            buff[offset + i++] = (screenFlags >>> 24) & 0xff;
            buff[offset + i++] = (screenFlags >>> 16) & 0xff;
            buff[offset + i++] = (screenFlags >>> 8) & 0xff;
            buff[offset + i++] = screenFlags & 0xff;
        }

        sock._sQlen += i;
        sock.flush();

    },

    setMaxVideoResolution(sock, width, height) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 252;              // msg-type
        buff[offset + 1] = width >> 8;   // width
        buff[offset + 2] = width;
        buff[offset + 3] = height >> 8;  // height
        buff[offset + 4] = height;

        sock._sQlen += 5;
        sock.flush();
    },

    clientFence(sock, flags, payload) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 248; // msg-type

        buff[offset + 1] = 0; // padding
        buff[offset + 2] = 0; // padding
        buff[offset + 3] = 0; // padding

        buff[offset + 4] = flags >> 24; // flags
        buff[offset + 5] = flags >> 16;
        buff[offset + 6] = flags >> 8;
        buff[offset + 7] = flags;

        const n = payload.length;

        buff[offset + 8] = n; // length

        for (let i = 0; i < n; i++) {
            buff[offset + 9 + i] = payload.charCodeAt(i);
        }

        sock._sQlen += 9 + n;
        sock.flush();
    },

    requestStats(sock, msgType) {
        const buff = sock._sQ;
        if (buff == null) return;

        const offset = sock._sQlen;
        buff[offset] = msgType; // msg-type

        buff[offset + 1] = 0; // padding
        buff[offset + 2] = 0; // padding
        buff[offset + 3] = 0; // padding

        sock._sQlen += 4;
        sock.flush();
    },

    sendFrameStats(sock, allMs, renderMs) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        if (buff == null) { return; }

        buff[offset] = 179; // msg-type

        buff[offset + 1] = 0; // padding
        buff[offset + 2] = 0; // padding
        buff[offset + 3] = 0; // padding

        buff[offset + 4] = allMs >> 24;
        buff[offset + 5] = allMs >> 16;
        buff[offset + 6] = allMs >> 8;
        buff[offset + 7] = allMs;

        buff[offset + 8] = renderMs >> 24;
        buff[offset + 9] = renderMs >> 16;
        buff[offset + 10] = renderMs >> 8;
        buff[offset + 11] = renderMs;

        sock._sQlen += 12;
        sock.flush();
    },


    enableContinuousUpdates(sock, enable, x, y, width, height) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 150;             // msg-type
        buff[offset + 1] = enable;      // enable-flag

        buff[offset + 2] = x >> 8;      // x
        buff[offset + 3] = x;
        buff[offset + 4] = y >> 8;      // y
        buff[offset + 5] = y;
        buff[offset + 6] = width >> 8;  // width
        buff[offset + 7] = width;
        buff[offset + 8] = height >> 8; // height
        buff[offset + 9] = height;

        sock._sQlen += 10;
        sock.flush();
    },

    pixelFormat(sock, depth, trueColor) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        let bpp;

        if (depth > 16) {
            bpp = 32;
        } else if (depth > 8) {
            bpp = 16;
        } else {
            bpp = 8;
        }

        const bits = Math.floor(depth/3);

        buff[offset] = 0;  // msg-type

        buff[offset + 1] = 0; // padding
        buff[offset + 2] = 0; // padding
        buff[offset + 3] = 0; // padding

        buff[offset + 4] = bpp;                 // bits-per-pixel
        buff[offset + 5] = depth;               // depth
        buff[offset + 6] = 0;                   // little-endian
        buff[offset + 7] = trueColor ? 1 : 0;  // true-color

        buff[offset + 8] = 0;    // red-max
        buff[offset + 9] = (1 << bits) - 1;  // red-max

        buff[offset + 10] = 0;   // green-max
        buff[offset + 11] = (1 << bits) - 1; // green-max

        buff[offset + 12] = 0;   // blue-max
        buff[offset + 13] = (1 << bits) - 1; // blue-max

        buff[offset + 14] = bits * 0; // red-shift
        buff[offset + 15] = bits * 1; // green-shift
        buff[offset + 16] = bits * 2; // blue-shift

        buff[offset + 17] = 0;   // padding
        buff[offset + 18] = 0;   // padding
        buff[offset + 19] = 0;   // padding

        sock._sQlen += 20;
        sock.flush();
    },

    clientEncodings(sock, encodings) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 2; // msg-type
        buff[offset + 1] = 0; // padding

        buff[offset + 2] = encodings.length >> 8;
        buff[offset + 3] = encodings.length;

        let j = offset + 4;
        for (let i = 0; i < encodings.length; i++) {
            const enc = encodings[i];
            buff[j] = enc >> 24;
            buff[j + 1] = enc >> 16;
            buff[j + 2] = enc >> 8;
            buff[j + 3] = enc;

            j += 4;
        }

        sock._sQlen += j - offset;
        sock.flush();
    },

    videoEncodersRequest(sock, codecs) {
        if (codecs == null)
            codecs = [];

        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = messages.msgTypeVideoEncoders; // msg-type
        buff[offset + 1] = codecs.length;

        let j = offset + 2;
        for (let i = 0; i < codecs.length; i++) {
            const enc = codecs[i];
            buff[j] = enc >> 24;
            buff[j + 1] = enc >> 16;
            buff[j + 2] = enc >> 8;
            buff[j + 3] = enc;

            j += 4;
        }

        sock._sQlen += j - offset;
        sock.flush();
    },

    fbUpdateRequest(sock, incremental, x, y, w, h) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        if (typeof(x) === "undefined") { x = 0; }
        if (typeof(y) === "undefined") { y = 0; }

        buff[offset] = 3;  // msg-type
        buff[offset + 1] = incremental ? 1 : 0;

        buff[offset + 2] = (x >> 8) & 0xFF;
        buff[offset + 3] = x & 0xFF;

        buff[offset + 4] = (y >> 8) & 0xFF;
        buff[offset + 5] = y & 0xFF;

        buff[offset + 6] = (w >> 8) & 0xFF;
        buff[offset + 7] = w & 0xFF;

        buff[offset + 8] = (h >> 8) & 0xFF;
        buff[offset + 9] = h & 0xFF;

        sock._sQlen += 10;
        sock.flush();
    },

    xvpOp(sock, ver, op) {
        const buff = sock._sQ;
        const offset = sock._sQlen;

        buff[offset] = 250; // msg-type
        buff[offset + 1] = 0; // padding

        buff[offset + 2] = ver;
        buff[offset + 3] = op;

        sock._sQlen += 4;
        sock.flush();
    }
};

RFB.cursors = {
    none: {
        rgbaPixels: new Uint8Array(),
        w: 0, h: 0,
        hotx: 0, hoty: 0,
    },

    dot: {
        /* eslint-disable indent */
        rgbaPixels: new Uint8Array([
            255, 255, 255, 255,   0,   0,   0, 255, 255, 255, 255, 255,
            0,   0,   0, 255,   0,   0,   0,   0,   0,   0,  0,  255,
            255, 255, 255, 255,   0,   0,   0, 255, 255, 255, 255, 255,
        ]),
        /* eslint-enable indent */
        w: 3, h: 3,
        hotx: 1, hoty: 1,
    }
};