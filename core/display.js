/*
 * KasmVNC: HTML5 VNC client
 * Copyright (C) 2020 Kasm Technologies
 * Copyright (C) 2019 The noVNC Authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * See README.md for usage and integration instructions.
 */

import * as Log from './util/logging.js';
import Base64 from "./base64.js";
import { toSigned32bit } from './util/int.js';
import { isWindows } from './util/browser.js';
import { uuidv4 } from './util/strings.js';
import UI from '../app/ui.js';
import { encodings } from "./encodings.js";
import {Canvas2DRenderer} from "./renderers/Canvas2DRenderer";
import {WebGLRenderer} from "./renderers/WebGLRenderer";
import { perfLogger } from './util/performance-logger.js';
import {
    clampNativeCoordinate,
    computeScreenLayout,
    extractDevicePixelSize,
    isNativeSurfaceActive,
    normalizePixelRatio,
    resolveConfirmedPrimaryScreenSize,
    resolveObservedDevicePixelSize
} from './util/display-scaling.js';

export const MAX_FB_DIMENSION = 8192;

export function clampDimension(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) {
        return 0;
    }
    return Math.min(Math.max(0, Math.floor(num)), MAX_FB_DIMENSION);
}

export default class Display {
    constructor(target, rfb, isPrimaryDisplay, videoRenderingMode = 'canvas2d') {
        Log.Debug(">> Display.constructor");

        /*
        For performance reasons we use a multi dimensional array
        1st Dimension of Array Represents Frames, each element is a Frame
        2nd Dimension is the contents of a frame and meta data, contains 4 elements
            0 - int, FrameID
            1 - int, Rect Count
            2 - Array of Rect objects
            3 - bool, is the frame complete
            4 - int, index of current rect (post-processing)
            5 - int, number of times requestAnimationFrame called _pushAsyncFrame and the frame had all rects, however, the frame was not marked complete
        */
        this._asyncFrameQueue = [];
        this._maxAsyncFrameQueue = 3;
        this._clearAsyncQueue();
        this._syncFrameQueue = [];
        this._lastTransparentRectId = "";

        this._flushing = false;

        // the full frame buffer (logical canvas) size
        this._fbWidth = 0;
        this._fbHeight = 0;

        // Desktop rectangle of each server screen, by screen index, as
        // reported in ExtendedDesktopSize. Unlike _screens[0], pan and clip
        // don't change these.
        this._serverScreenRects = [];
        this._lastServerScreenCount = 0;

        this._renderMs = 0;
        this._backbuffer = document.createElement('canvas');
        this._target = target;
        this._container = target.parentNode || null;
        this._devicePixelWidth = 0;
        this._devicePixelHeight = 0;
        this._devicePixelObserverDpr = 0;
        this._nativeSurfaceEligible = false;
        this._nativeSurfaceActive = false;
        this._nativePaddingBgColor = 'rgb(40, 40, 40)';
        this._devicePixelObserver = null;

        const canvas2DRenderer = new Canvas2DRenderer(target, this._backbuffer);

        // Initialize renderer based on video rendering mode setting
        if (videoRenderingMode === 'webgl') {
            const webglCanvas = document.createElement('canvas');
            const gl = webglCanvas.getContext('webgl2', {
                alpha: false,
                antialias: false,
                depth: false,
                stencil: false,
                powerPreference: 'high-performance',
                desynchronized: true,
                preserveDrawingBuffer: false
            }) || webglCanvas.getContext('webgl', {
                alpha: false,
                antialias: false,
                depth: false,
                stencil: false,
                powerPreference: 'high-performance',
                desynchronized: true,
                preserveDrawingBuffer: false
            });

            if (gl) {
                // Initialize WebGL canvas with zero size - will be resized on first frame
                webglCanvas.width = 0;
                webglCanvas.height = 0;

                // Setup WebGL canvas to overlay the 2D canvas
                webglCanvas.style.position = 'absolute';
                webglCanvas.style.left = '0';
                webglCanvas.style.top = '0';
                webglCanvas.style.pointerEvents = 'none';
                webglCanvas.style.zIndex = '1';
                webglCanvas.style.width = '0px';
                webglCanvas.style.height = '0px';

                // Add WebGL canvas to DOM as a sibling of the target canvas
                if (target.parentNode) {
                    target.parentNode.appendChild(webglCanvas);
                }

                this._renderer = new WebGLRenderer(canvas2DRenderer, gl, webglCanvas);
                Log.Info("WebGL renderer initialized.");
            } else {
                this._renderer = canvas2DRenderer;
                Log.Info("WebGL unavailable, falling back to Canvas2DRenderer.");
            }
        } else {
            this._renderer = canvas2DRenderer;
            Log.Info("Canvas2D renderer initialized.");
        }

        Log.Debug("User Agent: " + navigator.userAgent);

        // performance metrics
        this._flipCnt = 0;
        this._lastFlip = Date.now();
        this._droppedFrames = 0; // total count
        this._droppedFramesRate = 0; //frames dropped per second
        this._droppedFramesCnt = 0; //dropper frames temp counter
        this._droppedRects = 0;
        this._forcedFrameCnt = 0;
        this._missingFlipRect = 0;
        this._lateFlipRect = 0;
        this._frameStatsInterval = setInterval(function() {
            let delta = Date.now() - this._lastFlip;
            if (delta > 0) {
                this._fps = (this._flipCnt / (delta / 1000)).toFixed(2);
                if (this._droppedFrames > this._droppedFramesCnt) {
                    let droppedFrames = this._droppedFrames - this._droppedFramesCnt;
                    this._droppedFramesRate = (droppedFrames / (delta / 1000)).toFixed(2);
                } else {
                    this._droppedFramesRate = 0;
                }
                this._droppedFramesCnt = this._droppedFrames;
            }
            Log.Debug('Dropped Frames: ' + this._droppedFrames + ' Dropped Rects: ' + this._droppedRects + ' Forced Frames: ' + this._forcedFrameCnt + ' Missing Flips: ' + this._missingFlipRect + ' Late Flips: ' + this._lateFlipRect);

            this._flipCnt = 0;
            this._lastFlip = Date.now();
        }.bind(this), 5000);

        // ===== PROPERTIES =====

        this._maxScreens = 4;
        this._scale = 1.0;
        this._clipViewport = false;
        this._fps = 0;
        this._isPrimaryDisplay = isPrimaryDisplay;
        this._screenID = uuidv4();
        this._screens = [{
            screenID: this._screenID,
            screenIndex: 0,
            width: this._target.width, //client
            height: this._target.height, //client
            serverWidth: 0, //calculated
            serverHeight: 0, //calculated
            serverReportedWidth: 0,
            serverReportedHeight: 0,
            x: 0,
            y: 0,
            scale: 1,
            relativePosition: 0, //left, right, up, down relative to primary display
            relativePositionX: 0, //offset relative to primary monitor, always 0 for primary
            relativePositionY: 0, //offset relative to primary monitor, always 0 for primary
            pixelRatio: window.devicePixelRatio,
            containerHeight: this._target.parentNode.offsetHeight,
            containerWidth: this._target.parentNode.offsetWidth,
            channel: null,
            x2: 0,
            y2: 0
        }];
        this._threading = true;
        this._primaryChannel = null;
        this._portRelayWorker = null;      // SharedWorker instance (primary only)
        this._encodedFramePort = null;     // MessagePort from primary (secondary only)
        this._webrtcRelayQueue = new Map();
        this._localDecoder = null;         // VideoDecoder on secondary
        this._localDecoderCodec = null;
        this._localDecoderW = 0;
        this._localDecoderH = 0;
        this._localDecoderStreamMode = null;
        this._localDecoderNeedKey = false;
        this._localDecoderMeta = new Map(); // timestamp → {x, y, width, height, frameId}
        this._localDecoderTs = 0;
        this._rfb = rfb;
        this._initDevicePixelObserver();

        this._damageBounds = { left: 0, top: 0, right: this._backbuffer.width, bottom: this._backbuffer.height };

        // ===== EVENT HANDLERS =====

        this.onflush = () => {  }; // A flush request has finished
        this.onFrameRendered = () => {};  // A frame has been painted to canvas

        this._broadcastChannel = new BroadcastChannel(`channel_${this.screenID}`);
        if (!this._isPrimaryDisplay) {
            this._broadcastChannel.addEventListener('message', this._handleSecondaryDisplayMessage.bind(this));
        }

        Log.Debug("<< Display.constructor");
    }

    // ===== PROPERTIES =====

    get enableCanvasBuffer() { return this._renderer.enableCanvasBuffer; }
    set enableCanvasBuffer(value) {
        this._renderer.enableCanvasBuffer = value;
    }

    get screens() { return this._screens; }
    get screenID() { return this._screenID; }
    get screenIndex() {
        // A secondary screen should not have a screen index of 0, but it will be 0 until registration is complete
        // returning a -1 lets the caller know the screen has not been registered yet
        if (!this._isPrimaryDisplay && this._screens[0].screenIndex == 0) {
            return -1;
        }
        return this._screens[0].screenIndex;
    }

    get antiAliasing() { return this._renderer.antiAliasing; }
    set antiAliasing(value) {
        this._renderer.antiAliasing = value;
        this._rescale(this._scale);
    }

    get scale() { return this._scale; }
    set scale(scale) {
        this._rescale(scale);
    }

    get threading() { return this._threading; }
    set threading(bool) {
        this._threading = bool;
    }

    get clipViewport() { return this._clipViewport; }
    set clipViewport(viewport) {
        this._clipViewport = viewport;
        // May need to readjust the viewport dimensions
        const vp = this._screens[0];
        this.viewportChangeSize(vp.width, vp.height);
        this.viewportChangePos(0, 0);
    }

    get width() {
        return this._fbWidth;
    }

    get height() {
        return this._fbHeight;
    }

    get renderMs() {
        return this._renderMs;
    }
    set renderMs(val) {
        this._renderMs = val;
    }

    get fps() { return this._fps; }
    get droppedFps() { return this._droppedFramesRate; }

    // ===== PUBLIC METHODS =====

    /*
    Returns the screen index and relative coordinates given globally scoped coordinates
    */
    getClientRelativeCoordinates(x, y) {
        for (let i = 0; i < this._screens.length; i++) {
            if (
                (x >= this._screens[i].x && x <= this._screens[i].x + this._screens[i].serverWidth) &&
                (y >= this._screens[i].y && y <= this._screens[i].y + this._screens[i].serverHeight)
                )
                {
                    return {
                        "screenIndex": i,
                        "x": x - this._screens[i].x,
                        "y": y - this._screens[i].y
                    }
                }
        }
    }

    /*
    Returns coordinates that are server relative when multiple monitors are in use
    */
    getServerRelativeCoordinates(screenIndex, x, y) {
        if (screenIndex >= 0 && screenIndex < this._screens.length) {
            x = toSigned32bit(x / this._screens[screenIndex].scale + this._screens[screenIndex].x);
            y = toSigned32bit(y / this._screens[screenIndex].scale + this._screens[screenIndex].y);
        }

        return [x, y];
    }

    getScreenSize(resolutionQuality, maxWidth, maxHeight, hiDpi, disableLimit, disableScaling, streamMode, ignoreServerReported = false) {
        const data = {
            screens: null,
            serverWidth: 0,
            serverHeight: 0
        };

        const container = this._container || this._target.parentNode;
        const parentNodeSize = container
            ? container.getBoundingClientRect()
            : { width: 0, height: 0 };
        const screen = this._screens[0];
        const computed = computeScreenLayout({
            parentWidth: parentNodeSize.width,
            parentHeight: parentNodeSize.height,
            devicePixelWidth: this._devicePixelWidth,
            devicePixelHeight: this._devicePixelHeight,
            devicePixelObserverDpr: this._devicePixelObserverDpr,
            devicePixelRatio: window.devicePixelRatio,
            resolutionQuality,
            maxWidth,
            maxHeight,
            hiDpi,
            disableLimit,
            disableScaling,
            clipViewport: this._clipViewport,
            streamMode,
            ignoreServerReported,
            serverReportedWidth: screen.serverReportedWidth,
            serverReportedHeight: screen.serverReportedHeight,
            currentServerWidth: screen.serverWidth,
            currentServerHeight: screen.serverHeight,
            screenCount: this._screens.length,
            antiAliasing: this._renderer?.antiAliasing
        });

        if (computed.smallDeviceAutoScale) {
            const { reportedWidth, reportedHeight, scaleRatio } = computed.smallDeviceAutoScale;
            Log.Info('Device Pixel ratio: ' + computed.pixelRatio + ' Reported Resolution: ' + reportedWidth + 'x' + reportedHeight);
            Log.Info('Small device with hDPI screen detected, auto scaling at ' + scaleRatio + ' to ' + computed.serverWidth + 'x' + computed.serverHeight);
        }

        this._nativeSurfaceEligible = computed.nativeEligible;
        screen.containerHeight = computed.containerHeight;
        screen.containerWidth = computed.containerWidth;
        screen.pixelRatio = computed.pixelRatio;
        screen.height = computed.height;
        screen.width = computed.width;
        screen.serverWidth = computed.serverWidth;
        screen.serverHeight = computed.serverHeight;
        screen.scale = computed.scale;

        for (let i = 0; i < this._screens.length; i++) {
            this._screens[i].x2 = this._screens[i].x + this._screens[i].serverWidth;
            this._screens[i].y2 = this._screens[i].y + this._screens[i].serverHeight;
            data.serverWidth = Math.max(data.serverWidth, this._screens[i].x + this._screens[i].serverWidth);
            data.serverHeight = Math.max(data.serverHeight, this._screens[i].y + this._screens[i].serverHeight);
        }

        data.screens = this._screens;

        return data;
    }

    snapshotScreens() {
        const snapshot = this._screens.map(screen => ({
            screenID: screen.screenID,
            width: screen.width,
            height: screen.height,
            containerWidth: screen.containerWidth,
            containerHeight: screen.containerHeight,
            pixelRatio: screen.pixelRatio,
            serverWidth: screen.serverWidth,
            serverHeight: screen.serverHeight,
            scale: screen.scale,
            x2: screen.x2,
            y2: screen.y2
        }));
        snapshot._nativeSurfaceEligible = this._nativeSurfaceEligible;
        return snapshot;
    }

    restoreScreens(snapshot) {
        if (snapshot && typeof snapshot._nativeSurfaceEligible === 'boolean') {
            this._nativeSurfaceEligible = snapshot._nativeSurfaceEligible;
        }
        for (let i = 0; i < snapshot.length; i++) {
            const screen = this._screens.find(s => s.screenID === snapshot[i].screenID);
            if (screen) {
                Object.assign(screen, snapshot[i]);
            }
        }
    }

    applyServerScreenRects(rects, clientConfirmed = false) {
        const prevCount = this._lastServerScreenCount || 0;
        this._serverScreenRects = Array.isArray(rects) ? rects : [];
        this._lastServerScreenCount = this._serverScreenRects.length;
        if (this._screens.length === 0) {
            return;
        }
        if (this._serverScreenRects.length === 0) {
            for (let z = 0; z < this._screens.length; z++) {
                this._screens[z].serverScreenRect = null;
            }
            return;
        }
        if (this._screens.length === 1 && this._serverScreenRects.length === 1) {
            const singleRect = this._serverScreenRects[0];
            if (singleRect) {
                this._screens[0].serverScreenRect = { ...singleRect };
                if (typeof singleRect.id === 'number') {
                    const rid = singleRect.id >>> 0;
                    if (this._rfb && this._rfb._primaryServerScreenId == null) {
                        this._rfb._primaryServerScreenId = rid;
                    }
                    if (!this._rfb || this._rfb._primaryServerScreenId == null ||
                        this._rfb._primaryServerScreenId === rid) {
                        this._screens[0].serverScreenId = rid;
                    }
                }
                this.applyServerResolution(singleRect.width, singleRect.height, this._screens[0].screenIndex);
            }
            return;
        }
        const idCounts = new Map();
        for (let i = 0; i < this._serverScreenRects.length; i++) {
            const r = this._serverScreenRects[i];
            if (r && typeof r.id === 'number') {
                const rid = r.id >>> 0;
                idCounts.set(rid, (idCounts.get(rid) || 0) + 1);
            }
        }
        const sameCount = this._serverScreenRects.length === this._screens.length;
        let layoutAligned = sameCount && this._screens.length > 1;
        if (layoutAligned) {
            const usedOrigins = new Set();
            for (let z = 0; z < this._screens.length; z++) {
                const s = this._screens[z];
                const idx = this._serverScreenRects.findIndex(
                    (r, i) => !usedOrigins.has(i) && r && r.x === s.x && r.y === s.y
                );
                if (idx < 0) {
                    layoutAligned = false;
                    break;
                }
                usedOrigins.add(idx);
            }
            if (layoutAligned && !clientConfirmed) {
                const hasAllPrev = this._screens.every(
                    s => s.serverScreenRect && typeof s.serverScreenId === 'number'
                );
                const anyMovedFromPrev = hasAllPrev && this._screens.some(
                    s => s.x !== s.serverScreenRect.x || s.y !== s.serverScreenRect.y
                );
                const allPrevUnchanged = anyMovedFromPrev && this._screens.every(
                    s => this._serverScreenRects.some(
                        r => r && typeof r.id === 'number' &&
                            (r.id >>> 0) === (s.serverScreenId >>> 0) &&
                            r.x === s.serverScreenRect.x && r.y === s.serverScreenRect.y &&
                            r.width === s.serverScreenRect.width && r.height === s.serverScreenRect.height
                    )
                );
                if (allPrevUnchanged) {
                    layoutAligned = false;
                }
            }
        }
        const claimed = new Set();
        const assignedIds = new Set();
        for (let z = 0; z < this._screens.length; z++) {
            const screen = this._screens[z];
            const expectedId = typeof screen.screenIndex === 'number' ? screen.screenIndex : z;
            let matchIdx = -1;
            const knownId = typeof screen.serverScreenId === 'number'
                ? screen.serverScreenId
                : (z === 0 && typeof this._rfb?._primaryServerScreenId === 'number'
                    ? this._rfb._primaryServerScreenId
                    : null);
            const trustKnownId = !layoutAligned &&
                knownId !== null &&
                idCounts.get(knownId >>> 0) === 1 &&
                (prevCount > 1 || this._serverScreenRects.length <= 1);
            if (trustKnownId) {
                for (let i = 0; i < this._serverScreenRects.length; i++) {
                    const r = this._serverScreenRects[i];
                    if (!claimed.has(i) && r && typeof r.id === 'number' &&
                        (r.id >>> 0) === (knownId >>> 0)) {
                        matchIdx = i;
                        break;
                    }
                }
            }
            if (matchIdx < 0) {
                for (let i = 0; i < this._serverScreenRects.length; i++) {
                    const r = this._serverScreenRects[i];
                    if (!claimed.has(i) && r && r.x === screen.x && r.y === screen.y) {
                        matchIdx = i;
                        break;
                    }
                }
            }
            if (matchIdx < 0) {
                let bestArea = 0;
                for (let i = 0; i < this._serverScreenRects.length; i++) {
                    const r = this._serverScreenRects[i];
                    if (!claimed.has(i) && r) {
                        const area = this._rectScreenOverlapArea(screen, r.x, r.y, r.width, r.height);
                        if (area > bestArea) {
                            bestArea = area;
                            matchIdx = i;
                        }
                    }
                }
            }
            if (matchIdx < 0 && idCounts.get(expectedId >>> 0) === 1) {
                for (let i = 0; i < this._serverScreenRects.length; i++) {
                    const r = this._serverScreenRects[i];
                    if (!claimed.has(i) && r && typeof r.id === 'number' && (r.id >>> 0) === (expectedId >>> 0)) {
                        matchIdx = i;
                        break;
                    }
                }
            }
            if (matchIdx < 0) {
                if (z < this._serverScreenRects.length && !claimed.has(z)) {
                    matchIdx = z;
                } else {
                    for (let i = 0; i < this._serverScreenRects.length; i++) {
                        if (!claimed.has(i) && this._serverScreenRects[i]) {
                            matchIdx = i;
                            break;
                        }
                    }
                }
            }
            if (matchIdx >= 0) {
                claimed.add(matchIdx);
                const matched = this._serverScreenRects[matchIdx];
                if (matched) {
                    screen.serverScreenRect = { ...matched };
                    if (typeof matched.id === 'number') {
                        const matchedId = matched.id >>> 0;
                        const canAssign = sameCount
                            ? !assignedIds.has(matchedId)
                            : (typeof screen.serverScreenId !== 'number' &&
                                !this._screens.some((other, idx) => idx !== z &&
                                    typeof other.serverScreenId === 'number' &&
                                    (other.serverScreenId >>> 0) === matchedId));
                        if (canAssign) {
                            screen.serverScreenId = matchedId;
                            assignedIds.add(matchedId);
                            if (z === 0 && this._rfb && this._rfb._primaryServerScreenId == null) {
                                this._rfb._primaryServerScreenId = screen.serverScreenId;
                            }
                        }
                    }
                    this.applyServerResolution(matched.width, matched.height, screen.screenIndex);
                } else {
                    screen.serverScreenRect = null;
                }
            } else {
                screen.serverScreenRect = null;
            }
        }
    }

    serverScreenRect(screenIndex) {
        return this._screens[screenIndex]?.serverScreenRect || this._serverScreenRects[screenIndex] || null;
    }

    applyServerResolution(width, height, screenIndex) {
        const clear = width === 0 && height === 0;
        if (!clear && !(width > 0 && width <= MAX_FB_DIMENSION && height > 0 && height <= MAX_FB_DIMENSION)) {
            Log.Warn("Ignoring server resolution " + width + "x" + height + " for screen " + screenIndex + " (max " + MAX_FB_DIMENSION + ")");
            return false;
        }

        for (let z = 0; z < this._screens.length; z++) {
            if (screenIndex === this._screens[z].screenIndex) {
                this._screens[z].serverReportedWidth = width;
                this._screens[z].serverReportedHeight = height;
            }
        }
        return true;
    }

    applyScreenPlan(screenPlan) {
        //check all screens for any changes, but only apply changes to primary screen, secondary screens will individually be updated and report back with their new settings
        let changes = false;
        for (let i = 0; i < screenPlan.screens.length; i++) {
            for (let z = 0; z < this._screens.length; z++) {
                if (screenPlan.screens[i].screenID === this._screens[z].screenID) {
                    if (this._screens[z].x !== screenPlan.screens[i].x || this._screens[z].y !== screenPlan.screens[i].y) {
                        if (z == 0) {
                            this._screens[z].x = screenPlan.screens[i].x;
                            this._screens[z].y = screenPlan.screens[i].y;
                        }
                        changes = true;
                    }
                    if (this._screens[z].x2 !== this._screens[z].x + this._screens[z].serverWidth || this._screens[z].y2 !== this._screens[z].y + this._screens[z].serverHeight) {
                        if (z == 0) {
                            this._screens[z].x2 = this._screens[z].x + this._screens[z].serverWidth
                            this._screens[z].y2 = this._screens[z].y + this._screens[z].serverHeight

                        }
                        changes = true;
                    }
                }
            }
        }
        return changes;
    }

    addScreen(screenID, width, height, pixelRatio, containerHeight, containerWidth, scale, serverWidth, serverHeight, x, y, windowId) {
        if (!this._isPrimaryDisplay) {
            throw new Error("Cannot add a screen to a secondary display.");
        }
        else if (containerHeight === 0 || containerWidth === 0 || pixelRatio === 0) {
            Log.Warn("Invalid screen configuration.");
        }
        // A new or reattached screen has not received the current watermark yet
        this._lastTransparentRectId = "";
        let screenIdx = -1;

        //Does the screen already exist?
        for (let i = 0; i < this._screens.length; i++) {
            if (this._screens[i].screenID === screenID) {
                screenIdx = i;
            }
        }

        if (screenIdx > 0) {
            //existing screen, update
            const existing_screen = this._screens[screenIdx];
            if (existing_screen.serverHeight !== serverHeight || existing_screen.serverWidth !== serverWidth || existing_screen.width !== width || existing_screen.height !== height
                || existing_screen.containerHeight !== containerHeight || existing_screen.containerWidth !== containerWidth || existing_screen.scale !== scale || existing_screen.pixelRatio !== pixelRatio ||
                existing_screen.x !== x || existing_screen.y !== y) {
                existing_screen.width = width;
                existing_screen.height = height;
                existing_screen.containerHeight = containerHeight;
                existing_screen.containerWidth = containerWidth;
                existing_screen.pixelRatio = pixelRatio;
                existing_screen.scale = scale;
                existing_screen.serverWidth = serverWidth;
                existing_screen.serverHeight = serverHeight;
                existing_screen.x = x;
                existing_screen.y = y;
                existing_screen.x2 = existing_screen.x + existing_screen.serverWidth;
                existing_screen.y2 = existing_screen.y + existing_screen.serverHeight;
                return true;
            }
        } else {
            //New Screen, add to far right until user repositions it
            for (let i = 0; i < this._screens.length; i++) {
                x = Math.max(x, this._screens[i].x + this._screens[i].serverWidth);
            }

            const new_screen = {
                screenID: screenID,
                screenIndex: this.screens.length,
                width: width, //client
                height: height, //client
                serverWidth: serverWidth,
                serverHeight: serverHeight,
                serverReportedWidth: 0,
                serverReportedHeight: 0,
                x: x,
                y: 0,
                pixelRatio: pixelRatio,
                containerHeight: containerHeight,
                containerWidth: containerWidth,
                channel: new BroadcastChannel(`channel_${screenID}`),
                encodedFramePort: null,
                scale: scale,
                x2: x + serverWidth,
                y2: serverHeight
            };

            this._screens.push(new_screen);
            if (new_screen.channel) {
                UI.registeredWindows.set(screenID, windowId);
                new_screen.channel.postMessage({eventType: "registered", screenIndex: new_screen.screenIndex});
            } else
                Log.Debug(`Channel not found for screenId ${screenID}`);

            // Set up SharedWorker port relay for encoded-frame fast path
            if (!this._portRelayWorker) {
                this._portRelayWorker = new SharedWorker(
                    new URL('../app/port-relay-worker.js', import.meta.url));
                this._portRelayWorker.port.start();
                this._portRelayWorker.port.onmessage = (e) => {
                    if (e.data.type === 'port') {
                        const idx = e.data.screenIndex;
                        const screen = this._screens[idx];
                        if (screen) {
                            screen.encodedFramePort = e.data.port;
                            screen.encodedFramePort.onmessage = (ev) => {
                                const w = ev.data && ev.data.webrtc;
                                if (w && this._rfb && this._rfb._webrtc &&
                                    typeof this._rfb._webrtc._forwardRelayedWebRTCToServer === 'function') {
                                    this._rfb._webrtc._forwardRelayedWebRTCToServer(w.kind, w.screenId, w.payload);
                                }
                            };
                            screen.encodedFramePort.start();
                            Log.Info(`[PRIMARY] encodedFramePort established for screen ${idx}`);
                            this._flushWebRTCRelayQueue(idx);
                        }
                    }
                };
            }
            this._portRelayWorker.port.postMessage({
                type: 'primary_ready',
                screenIndex: new_screen.screenIndex
            });

            return new_screen.screenIndex;
        }

        return false;
    }

    removeScreen(screenID) {
        let removed = false;
        if (this._isPrimaryDisplay) {
            let removedIdx = -1;
            for (let i = 1; i < this._screens.length; i++) {
                if (this._screens[i].screenID == screenID) {
                    //flush all rects on target screen
                    this._flushRectsScreen(i);
                    this._rfb?._decoders?.[encodings.encodingKasmVideo]?.removeScreenDecoder?.(i, this);
                    const windowId = UI.registeredWindows.get(screenID);
                    if (windowId) {
                        UI.registeredWindows.delete(screenID);
                        UI.displayWindows.delete(windowId);
                    }
                    this._screens.splice(i, 1);
                    removedIdx = i;
                    removed = true;
                    break;
                }
            }
            //recalculate indexes and update secondary displays
            for (let i = 1; i < this._screens.length; i++) {
                if (removed && i >= removedIdx) {
                    delete this._screens[i].serverScreenId;
                }
                this.screens[i].screenIndex = i;
                if (i > 0) {
                    this._screens[i].channel?.postMessage({ eventType: "registered", screenIndex: i });
                    this._portRelayWorker?.port.postMessage({ type: 'primary_ready', screenIndex: i });
                }
            }
            return removed;
        } else {
            throw new Error("Secondary screens only allowed on primary display.");
        }
    }

    viewportChangePos(deltaX, deltaY) {
        const vp = this._screens[0];
        deltaX = Math.floor(deltaX);
        deltaY = Math.floor(deltaY);

        if (!this._clipViewport) {
            deltaX = -vp.width;  // clamped later of out of bounds
            deltaY = -vp.height;
        }

        const vx2 = vp.x + vp.width - 1;
        const vy2 = vp.y + vp.height - 1;

        // Position change

        if (deltaX < 0 && vp.x + deltaX < 0) {
            deltaX = -vp.x;
        }
        if (vx2 + deltaX >= this._fbWidth) {
            deltaX -= vx2 + deltaX - this._fbWidth + 1;
        }

        if (vp.y + deltaY < 0) {
            deltaY = -vp.y;
        }
        if (vy2 + deltaY >= this._fbHeight) {
            deltaY -= (vy2 + deltaY - this._fbHeight + 1);
        }

        if (deltaX === 0 && deltaY === 0) {
            return;
        }
        Log.Debug("viewportChange deltaX: " + deltaX + ", deltaY: " + deltaY);
    }

    viewportChangeSize(width, height) {

        const singleUnclipped = this._isPrimaryDisplay !== false &&
            !this._clipViewport &&
            this._screens.length === 1 &&
            (!Array.isArray(this._serverScreenRects) || this._serverScreenRects.length <= 1);
        if (singleUnclipped ||
            typeof(width) === "undefined" ||
            typeof(height) === "undefined") {

            Log.Debug("Setting viewport to full display region");
            width = this._fbWidth;
            height = this._fbHeight;
        }

        width = Math.floor(width);
        height = Math.floor(height);

        if (width > this._fbWidth) {
            width = this._fbWidth;
        }
        if (height > this._fbHeight) {
            height = this._fbHeight;
        }

        if (this._renderer?.viewportChangeSize(width, height)) {
            const vp = this._screens[0];
            vp.serverWidth = width;
            vp.serverHeight = height;

            // The position might need to be updated if we've grown
            this.viewportChangePos(0, 0);

            // Update the visible size of the target canvas
            this._rescale(this._scale);
        }
    }

    absX(x) {
        if (this._scale === 0) {
            return 0;
        }
        const screen0 = this._screens[0];
        const coord = toSigned32bit(x / this._scale + screen0.x);
        return (this._nativeSurfaceActive && this._screens.length <= 1)
            ? clampNativeCoordinate(coord, screen0.x, screen0.serverWidth)
            : coord;
    }

    absY(y) {
        if (this._scale === 0) {
            return 0;
        }
        const screen0 = this._screens[0];
        const coord = toSigned32bit(y / this._scale + screen0.y);
        return (this._nativeSurfaceActive && this._screens.length <= 1)
            ? clampNativeCoordinate(coord, screen0.y, screen0.serverHeight)
            : coord;
    }

    clientX(x) {
        return (x - this._screens[0].x) * this._scale;
    }

    clientY(y) {
        return (y - this._screens[0].y) * this._scale;
    }

    resize(width, height) {
        width = clampDimension(width);
        height = clampDimension(height);

        this._fbWidth = width;
        this._fbHeight = height;

        this._renderer?.resize(width, height, this._screens);

        // Readjust the viewport as it may be incorrectly sized
        // and positioned
        const vp = this._screens[0];
        this.viewportChangeSize(vp.serverWidth, vp.serverHeight);
        this.viewportChangePos(0, 0);
    }

    /*
    * Mark the specified frame with a rect count
    * @param {number} frame_id - The frame ID of the target frame
    * @param {number} rect_cnt - The number of rects in the target frame
    */
    flip(frame_id, rect_cnt) {
        this._asyncRenderQPush({
            'type': 'flip',
            'frame_id': frame_id,
            'rect_cnt': rect_cnt,
            'screenLocations': [ { screenIndex: 0, x: 0, y: 0 } ]
        });
    }

    /*
    * Is the frame queue full
    * @returns {bool} is the queue full
    */
    pending() {
        //is the slot in the queue for the newest frame in use
        return this._asyncFrameQueue[this._maxAsyncFrameQueue - 1][0] > 0;
    }

    /*
    * Force the oldest frame in the queue to render, whether ready or not.
    * @param {bool} onflush_message - The caller wants an onflush event triggered once complete. This is
    *   useful for TCP, allowing the websocket to block until we are ready to process the next frame.
    *   UDP cannot block and thus no need to notify the caller when complete.
    */
    flush(onflush_message=true) {
        //force oldest frame to render
        this._asyncFrameComplete(0, true);

        if (onflush_message)
            this.onflush();
    }

    /*
    * Clears the buffer of anything that has not yet been displayed.
    * This must be called when switching between transit modes tcp/udp
    */
    clear() {
        this._clearAsyncQueue();
    }

    /*
    * Cleans up resources, should be called on a disconnect
    */
    dispose() {
        if (this._devicePixelObserver) {
            this._devicePixelObserver.disconnect();
            this._devicePixelObserver = null;
        }
        if (this._frameStatsInterval) {
            clearInterval(this._frameStatsInterval);
            this._frameStatsInterval = null;
        }
        if (this._localDecoder) {
            if (this._localDecoder.state !== 'closed') {
                try {
                    this._localDecoder.close();
                } catch (e) {
                    Log.Debug('Ignoring closed secondary localDecoder cleanup error:', e);
                }
            }
            this._localDecoder = null;
        }
        this._localDecoderMeta?.clear();
        this.clear();

        if (this._renderer) {
            this._renderer.dispose();
            this._renderer = null;
        }
    }

    fillRect(x, y, width, height, color, frame_id, fromQueue) {
        if (!fromQueue) {
            let rect = {
                type: 'fill',
                x: x,
                y: y,
                width: width,
                height: height,
                color: color,
                frame_id: frame_id
            }
            this._processRectScreens(rect);
            this._asyncRenderQPush(rect);
        } else {
            this._renderer?.fillRect(x, y, width, height, color);
        }
    }

    copyImage(oldX, oldY, newX, newY, w, h, frame_id, fromQueue) {
        if (!fromQueue) {
            let rect = {
                'type': 'copy',
                'oldX': oldX,
                'oldY': oldY,
                'x': newX,
                'y': newY,
                'width': w,
                'height': h,
                'frame_id': frame_id
            }
            this._processRectScreens(rect);
            this._asyncRenderQPush(rect);
        } else {
            this._renderer?.copyImage(oldX, oldY, newX, newY, w, h);
        }
    }

    _handleVidChunk(data, chunk) {
        let rect = data[0];
        let that = data[1];
        let imageDecoder = data[2];
        imageDecoder.close();
        rect.img = chunk.image;
        that._asyncRenderQPush(rect);
    }

    imageRect(x, y, width, height, mime, arr, frame_id) {
        /* The internal logic cannot handle empty images, so bail early */
        if ((width === 0) || (height === 0)) {
            return;
        }

        let rect = {
                'type': 'img',
                'img': null,
                'x': x,
                'y': y,
                'width': width,
                'height': height,
                'frame_id': frame_id,
                'mime': mime
        };

        this._processRectScreens(rect);

        // Use threaded image decoder
        if (!rect.inSecondary) {
            if ((typeof ImageDecoder !== 'undefined') && (this._threading)) {
                let imageDecoder = new ImageDecoder({data: arr, type: mime});
                rect.type = 'vid'
                imageDecoder.decode().then(this._handleVidChunk.bind(null, [rect, this, imageDecoder]));
            } else {
                const blob = new Blob([arr], {type: mime});

                createImageBitmap(blob).then((bitmapImg) => {
                    rect.type = 'bitmap';
                    rect.img = bitmapImg;
                    this._asyncRenderQPush(rect);
                });
            }
        } else {
            let src = "data: " + mime + ";base64," + Base64.encode(arr);

            if (rect.inPrimary) {
                const img = new Image();
                rect.img = img;
                rect.type = 'img';
                img.src = src;
            } else {
                rect.type = "_img";
            }

            if (rect.inSecondary) {
                rect.src = src;
            }

            this._asyncRenderQPush(rect);
        }
    }

    _screenExtentWidth(screen) {
        if (!screen) {
            return 0;
        }
        const sx = screen.x || 0;
        return (screen.serverWidth > 0 ? screen.serverWidth : 0) ||
            (screen.serverReportedWidth > 0 ? screen.serverReportedWidth : 0) ||
            (screen.x2 > sx ? screen.x2 - sx : 0);
    }

    _screenExtentHeight(screen) {
        if (!screen) {
            return 0;
        }
        const sy = screen.y || 0;
        return (screen.serverHeight > 0 ? screen.serverHeight : 0) ||
            (screen.serverReportedHeight > 0 ? screen.serverReportedHeight : 0) ||
            (screen.y2 > sy ? screen.y2 - sy : 0);
    }

    _rectScreenOverlapArea(screen, x, y, width, height) {
        if (!screen) {
            return 0;
        }
        const sx = screen.x || 0;
        const sy = screen.y || 0;
        const sw = this._screenExtentWidth(screen);
        const sh = this._screenExtentHeight(screen);
        if (sw <= 0 || sh <= 0 || width <= 0 || height <= 0) {
            return 0;
        }
        const ix = Math.max(0, Math.min(sx + sw, x + width) - Math.max(sx, x));
        const iy = Math.max(0, Math.min(sy + sh, y + height) - Math.max(sy, y));
        return ix * iy;
    }

    /**
     * Resolve the client _screens[] index for a KasmVideo rectangle.
     * Selects the screen with maximum geometric overlap (using server-confirmed
     * bounds when available), breaking exact ties via screenId so swapped or
     * collapsed server IDs still route video frames to the owning monitor.
     */
    _resolveVideoScreenIndex(screenId, x, y, width, height) {
        if (this._screens.length === 0) {
            return -1;
        }
        let bestIdx = -1;
        let bestArea = 0;
        let hasSizedScreen = false;
        let zeroExtentOriginMatch = -1;
        for (let i = 0; i < this._screens.length; i++) {
            const screen = this._screens[i];
            const srvRect = screen.serverScreenRect;
            let boundsScreen;
            if (srvRect && srvRect.width > 0 && srvRect.height > 0) {
                boundsScreen = {
                    x: srvRect.x || 0,
                    y: srvRect.y || 0,
                    serverWidth: srvRect.width,
                    serverHeight: srvRect.height
                };
            } else {
                let sw = this._screenExtentWidth(screen);
                let sh = this._screenExtentHeight(screen);
                if (sw <= 0 && this._screens.length === 1 && i === 0 && this._fbWidth > 0) {
                    sw = this._fbWidth;
                }
                if (sh <= 0 && this._screens.length === 1 && i === 0 && this._fbHeight > 0) {
                    sh = this._fbHeight;
                }
                boundsScreen = {
                    x: screen.x || 0,
                    y: screen.y || 0,
                    serverWidth: sw,
                    serverHeight: sh
                };
            }
            if (boundsScreen.serverWidth > 0 && boundsScreen.serverHeight > 0) {
                hasSizedScreen = true;
            } else if (zeroExtentOriginMatch < 0 && boundsScreen.x === x && boundsScreen.y === y) {
                zeroExtentOriginMatch = i;
            }
            const area = this._rectScreenOverlapArea(boundsScreen, x, y, width, height);
            if (area > bestArea || (area > 0 && area === bestArea && i === screenId)) {
                bestArea = area;
                bestIdx = i;
            }
        }
        if (bestIdx >= 0) {
            return bestIdx;
        }
        if (zeroExtentOriginMatch >= 0) {
            return zeroExtentOriginMatch;
        }
        if (hasSizedScreen && width > 0 && height > 0) {
            return -1;
        }
        if (this._screens.length === 1) {
            return 0;
        }
        return (screenId >= 0 && screenId < this._screens.length) ? screenId : -1;
    }

    // Push a placeholder rect for a secondary video frame that was already forwarded
    // via encodedFramePort (or dropped after secondary screen removal). The rect has a
    // null frame so _pushAsyncFrame skips rendering, while keeping expected rect_cnt in sync.
    enqueueVideoFrameRect(screenId, frameId, x, y, width, height) {
        const targetIdx = screenId < 0 ? -1 : this._resolveVideoScreenIndex(screenId, x, y, width, height);
        const rect = {
            type: 'video_frame',
            screenId: targetIdx,
            frame: null,
            x, y, width, height,
            'frame_id': frameId,
            screenLocations: []
        };
        if (targetIdx >= 0 && targetIdx < this._screens.length) {
            this._processRectScreens(rect);
        }
        this._asyncRenderQPush(rect);
    }

    videoFrameRect(screenId, frame, frameId, x, y, width, height) {
        const startTime = perfLogger.start('videoFrameRender');

        if (frame.displayWidth === 0 || frame.displayHeight === 0 || frame.codedWidth === 0 || frame.codedHeight === 0) {
            frame.close();
            this.enqueueVideoFrameRect(-1, frameId, x, y, width, height);
            perfLogger.end('videoFrameRender', startTime);
            return false;
        }

        const targetIdx = this._resolveVideoScreenIndex(screenId, x, y, width, height);
        const rect = {
            type: 'video_frame',
            screenId: targetIdx,
            frame,
            x,
            y,
            width,
            height,
            'frame_id': frameId,
            screenLocations: []
        };

        if (rect.screenId >= 0 && rect.screenId < this._screens.length) {
            const routeStart = perfLogger.start('screenRouting');
            this._processRectScreens(rect);
            perfLogger.end('screenRouting', routeStart);

            const queueStart = perfLogger.start('asyncQueuePush');
            this._asyncRenderQPush(rect);
            perfLogger.end('asyncQueuePush', queueStart);
        } else {
            frame.close();
            rect.frame = null;
            this._asyncRenderQPush(rect);
            Log.Debug(`ScreenId ${screenId} not found in display list`);
        }

        perfLogger.end('videoFrameRender', startTime);
    }

    transparentRect(x, y, width, height, img, frame_id, hashId) {
        /* The internal logic cannot handle empty images, so bail early */
        if ((width === 0) || (height === 0)) {
            return;
        }

        const rect = {
            'type': 'transparent',
            'img': null,
            'x': x,
            'y': y,
            'width': width,
            'height': height,
            'frame_id': frame_id,
            'arr': img,
            'hash_id': hashId
        };
        this._processRectScreens(rect);

        // The watermark covers the whole framebuffer, so offset it to the viewport
        const primaryLocation = rect.screenLocations.find((loc) => loc.screenIndex === 0);
        if (primaryLocation) {
            rect.x = primaryLocation.x;
            rect.y = primaryLocation.y;
        }

        if (rect.inPrimary) {
            let imageBmpPromise = createImageBitmap(img);
            imageBmpPromise.then( function(bitmap) {
                this._renderer.transparentOverlayImg = bitmap;
            }.bind(this) );
        }

        this._renderer.transparentOverlayRect = rect;
        this._asyncRenderQPush(rect);
    }

    dummyRect(x, y, width, height, frame_id) {
        let rect = {
            'type': 'dummy',
            'img': null,
            'x': x,
            'y': y,
            'width': width,
            'height': height,
            'frame_id': frame_id
        }
        this._processRectScreens(rect);
        this._asyncRenderQPush(rect);
    }

    blitImage(x, y, width, height, arr, offset, frame_id, fromQueue) {
        if (!fromQueue) {
            let buf;
            if (!ArrayBuffer.isView(arr)) {
                buf = arr;
            } else {
                buf = arr.buffer;
            }
            // NB(directxman12): it's technically more performant here to use preallocated arrays,
            // but it's a lot of extra work for not a lot of payoff -- if we're using the render queue,
            // this probably isn't getting called *nearly* as much
            const newArr = new Uint8Array(width * height * 4);
            newArr.set(new Uint8Array(buf, 0, newArr.length));
            let rect = {
                'type': 'blit',
                'data': newArr,
                'x': x,
                'y': y,
                'width': width,
                'height': height,
                'frame_id': frame_id
            }
            this._processRectScreens(rect);
            this._asyncRenderQPush(rect);
        } else {
            this._renderer?.blitImage(x, y, width, height, arr, offset);
        }
    }

    blitQoi(x, y, width, height, arr, offset, frame_id, fromQueue) {
        if (!fromQueue) {
            let rect = {
                'type': 'blitQ',
                'data': arr,
                'x': x,
                'y': y,
                'width': width,
                'height': height,
                'frame_id': frame_id
            }
            this._processRectScreens(rect);
            this._asyncRenderQPush(rect);
        } else {
            this._renderer?.blitQoi(arr, x, y);
        }
    }

    drawImage(img, x, y, w, h) {
        try {
            this._renderer?.drawImage(img, x, y, w, h);
        } catch (error) {
            Log.Error('Invalid image received.'); //KASM-2090
        }
    }

    drawVideoFrame(videoFrame, x, y, width, height) {
        if (!videoFrame) {
            return;
        }
        if (!this._renderer) {
            videoFrame.close();
            return;
        }
        try {
            this._renderer.drawVideoFrame(videoFrame, x, y, width, height);
        } catch (error) {
            Log.Error('Invalid video frame received. ', error);
            try {
                videoFrame.close();
            } catch (closeErr) {
                // Already closed by renderer
            }
        }
    }

    putImage(img, x, y) {
        try {
            this._renderer?.putImage(img, x, y);
            img = null;
        } catch (error) {
            Log.Error('Invalid image received.');
            img = null;
        }
    }

    clearRect(x, y, width, height, offset, frame_id, fromQueue) {
        if (!fromQueue) {
            let rect = {
                'type': 'clear',
                'x': x,
                'y': y,
                'width': width,
                'height': height,
                'frame_id': frame_id
            }
            this._processRectScreens(rect);
            this._asyncRenderQPush(rect);
        } else {
            this._renderer?.clearRect(x, y, width, height);
        }
    }

    autoscale(containerWidth, containerHeight, scaleRatio=0) {
        if (containerWidth === 0 || containerHeight === 0) {
            scaleRatio = 0;

        } else if (scaleRatio === 0) {

            const vp = this._screens[0];
            const targetAspectRatio = containerWidth / containerHeight;
            const fbAspectRatio = vp.width / vp.height;

            if (fbAspectRatio >= targetAspectRatio) {
                scaleRatio = containerWidth / vp.serverWidth;
            } else {
                scaleRatio = containerHeight / vp.serverHeight;
            }
        }

        this._rescale(scaleRatio);
    }

    // ===== PRIVATE METHODS =====
    _handleSecondaryDisplayMessage(event) {
        if (this._isPrimaryDisplay || !event.data)
            return;

        switch (event.data.eventType) {
            case 'rect':
                let rect = event.data.rect;
                //overwrite screen locations when received on the secondary display
                rect.screenLocations = [rect.screenLocations[event.data.screenLocationIndex]]
                rect.screenLocations[0].screenIndex = 0;
                switch (rect.type) {
                    case 'img':
                    case '_img':
                        rect.img = new Image();
                        rect.img.src = rect.src;
                        rect.type = 'img';
                        break;
                    case 'transparent':
                        rect.x = rect.screenLocations[0].x;
                        rect.y = rect.screenLocations[0].y;
                        this._renderer.transparentOverlayRect = rect;
                        let imageBmpPromise = createImageBitmap(rect.arr);
                        imageBmpPromise.then(function (img) {
                            this._renderer.transparentOverlayImg = img;
                            this._renderer.drawTransparentOverlayImg();
                        }.bind(this));
                        break;
                }
                this._syncFrameQueue.push(rect);

                //if the secondary display is not in focus, the browser may not call requestAnimationFrame, thus we need to limit our buffer
                if (this._syncFrameQueue.length > 5000) {
                    this._syncFrameQueue.shift();
                    this._droppedRects++;
                }
                break;
            case 'frameComplete':
                window.requestAnimationFrame(() => {
                    this._pushSyncRects();
                });
                break;
            case 'registered':
                if (!this._isPrimaryDisplay) {
                    const screenIndex = event.data.screenIndex;
                    const prevScreenIndex = this._screens[0].screenIndex;
                    this._screens[0].screenIndex = screenIndex;
                    if (typeof prevScreenIndex === 'number' &&
                        prevScreenIndex !== screenIndex &&
                        this._rfb &&
                        this._rfb._webrtc &&
                        typeof this._rfb._webrtc._teardownStaleSecondaryWebRTC === 'function') {
                        this._rfb._webrtc._teardownStaleSecondaryWebRTC(screenIndex);
                    }
                    Log.Info(`Screen with index (${screenIndex}) successfully registered with the primary display.`);
                    if (this._screens.length > 0) {
                        this.resize(this._screens[0].serverWidth, this._screens[0].serverHeight);
                    }
                    // Connect to SharedWorker to receive direct MessagePort from primary
                    const relayWorker = new SharedWorker(
                        new URL('../app/port-relay-worker.js', import.meta.url));
                    relayWorker.port.start();
                    relayWorker.port.onmessage = (e) => {
                        if (e.data.type === 'port') {
                            this._encodedFramePort = e.data.port;
                            this._encodedFramePort.start();
                            this._encodedFramePort.onmessage = this._handleEncodedFrame.bind(this);
                            Log.Info(`[SECONDARY] encodedFramePort established`);
                            if (this._rfb &&
                                this._rfb._webrtc &&
                                typeof this._rfb._webrtc._maybeRequestPendingWebRTCOffer === 'function') {
                                this._rfb._webrtc._maybeRequestPendingWebRTCOffer();
                            }
                        }
                    };
                    relayWorker.port.postMessage({type: 'secondary_ready', screenIndex});
                }
                break;

        }
    }

    _pushSyncRects() {
        let drawRectCnt = 0;
        whileLoop:
        while (this._syncFrameQueue.length > 0) {
            const a = this._syncFrameQueue[0];
            const pos = a.screenLocations[0];
            switch (a.type) {
                case 'copy':
                    this.copyImage(pos.oldX, pos.oldY, pos.x, pos.y, a.width, a.height, a.frame_id, true);
                    break;
                case 'fill':
                    this.fillRect(pos.x, pos.y, a.width, a.height, a.color, a.frame_id, true);
                    break;
                case 'blit':
                    this.blitImage(pos.x, pos.y, a.width, a.height, a.data, 0, a.frame_id, true);
                    break;
                case 'blitQ':
                    this.blitQoi(pos.x, pos.y, a.width, a.height, a.data, 0, a.frame_id, true);
                    break;
                case 'img':
                    if (a.img.complete) {
                        this.drawImage(a.img, pos.x, pos.y, a.width, a.height);
                    } else {
                        if (this._syncFrameQueue.length > 5000) {
                            this._syncFrameQueue.shift();
                            this._droppedRects++;
                        } else {
                            break whileLoop;
                        }
                    }
                    break;
                case 'vid':
                    this.drawImage(a.img, pos.x, pos.y, a.width, a.height);
                    a.img.close();
                    break;
                case 'bitmap':
                    this.drawImage(a.img, pos.x, pos.y, a.width, a.height);
                    a.img.close();
                    break;
                case 'video_frame':
                    this.drawVideoFrame(a.frame, pos.x, pos.y, a.width, a.height);
                    break;
                default:
                    this._syncFrameQueue.shift();
                    continue;
            }
            drawRectCnt++;
            this._syncFrameQueue.shift();
        }

        if (this._renderer?.enableCanvasBuffer && drawRectCnt > 0) {
            this._renderer?._writeCtxBuffer();
            this._renderer?.drawTransparentOverlayImg();
        }
        if (drawRectCnt > 0) {
            this._repaintNativePaddingIfNeeded?.();
        }

        if (this._syncFrameQueue.length > 0) {
            window.requestAnimationFrame( () => { this._pushSyncRects(); });
        }
    }

    _flushRectsScreen(screenIndex) {
        for (let i = 0; i < this._asyncFrameQueue.length; i++) {
            const frame = this._asyncFrameQueue[i];
            for (let x = 0; x < frame[2].length; x++) {
                const rect = frame[2][x];
                for (let y = rect.screenLocations.length - 1; y >= 0; y--) {
                    if (rect.screenLocations[y].screenIndex === screenIndex) {
                        rect.screenLocations.splice(y, 1);
                    } else if (rect.screenLocations[y].screenIndex > screenIndex) {
                        rect.screenLocations[y].screenIndex -= 1;
                    }
                }
                if (rect.type === 'video_frame' && rect.frame && rect.screenLocations.length === 0) {
                    rect.frame.close();
                    rect.frame = null;
                }
            }
        }
    }

    /*
    Process incoming rects into a frame buffer, assume rects are out of order due to either UDP or parallel processing of decoding
    */
    _asyncRenderQPush(rect) {
        let frameIx = -1;
        let oldestFrameID = Number.MAX_SAFE_INTEGER;
        let newestFrameID = 0;
        for (let i=0; i<this._asyncFrameQueue.length; i++) {
            if (rect.frame_id == this._asyncFrameQueue[i][0]) {
                this._asyncFrameQueue[i][2].push(rect);
                frameIx = i;
                break;
            } else if (this._asyncFrameQueue[i][0] == 0) {
                let rect_cnt = ((rect.type == "flip") ? rect.rect_cnt : 0);
                this._asyncFrameQueue[i][0] = rect.frame_id;
                this._asyncFrameQueue[i][2].push(rect);
                this._asyncFrameQueue[i][3] = (rect_cnt == 1);
                frameIx = i;
                break;
            }
            oldestFrameID = Math.min(oldestFrameID, this._asyncFrameQueue[i][0]);
            newestFrameID = Math.max(newestFrameID, this._asyncFrameQueue[i][0]);
        }

        if (!this._firstRect) { //TODO: Remove this
            this._firstRect = true;
            Log.Info("First rect received.");
        }

        if (frameIx >= 0) {
            if (rect.type == "flip") {
                //flip rect contains the rect count for the frame
                if (this._asyncFrameQueue[frameIx][1] !== 0) {
                    Log.Warn("Redundant flip rect, current rect_cnt: " + this._asyncFrameQueue[frameIx][1] + ", new rect_cnt: " + rect.rect_cnt );
                }
                this._asyncFrameQueue[frameIx][1] += rect.rect_cnt;
                if (rect.rect_cnt == 0) {
                    Log.Warn("Invalid rect count");
                }
            }

            if (this._asyncFrameQueue[frameIx][1] > 0 && this._asyncFrameQueue[frameIx][2].length >= this._asyncFrameQueue[frameIx][1]) {
                //frame is complete
                this._asyncFrameComplete(frameIx);
            }
        } else {
            if (rect.frame_id < oldestFrameID) {
                //rect is older than any frame in the queue, drop it
                this._droppedRects++;
                switch (rect.type) {
                    case 'video_frame':
                        rect.frame?.close();
                        break;
                    case 'flip':
                        this._lateFlipRect++;
                        break;
                }

                return;
            } else if (rect.frame_id > newestFrameID) {
                //frame is newer than any frame in the queue, drop old frame
                if (this._asyncFrameQueue[0][3] == true) {
                    Log.Warn("Forced frame to canvas");
                    this._pushAsyncFrame(true);
                    this._droppedFrames += (rect.frame_id - (newestFrameID + 1));
                    this._forcedFrameCnt++;
                } else {
                    Log.Warn("Old frame dropped");

                    // Close VideoFrames in the frame being dropped
                    const droppedFrame = this._asyncFrameQueue[0];
                    for (const droppedRect of droppedFrame[2]) {
                        if (droppedRect.type === 'video_frame') {
                            droppedRect.frame?.close();
                        }
                    }

                    this._asyncFrameQueue.shift();
                    this._droppedFrames += (rect.frame_id - newestFrameID);
                }

                let rect_cnt = ((rect.type == "flip") ? rect.rect_cnt : 0);
                this._asyncFrameQueue.push([ rect.frame_id, rect_cnt, [ rect ], (rect_cnt == 1), 0, 0 ]);

            }
        }
    }

    /*
    Clear the async frame buffer
    */
    _clearAsyncQueue() {
        // Close all VideoFrames in the queue before dropping
        for (const frame of this._asyncFrameQueue) {
            for (const rect of frame[2])
                if (rect.type === 'video_frame')
                    rect.frame?.close();
        }

        this._droppedFrames += this._asyncFrameQueue.length;

        this._asyncFrameQueue = [];
        for (let i=0; i<this._maxAsyncFrameQueue; i++) {
            this._asyncFrameQueue.push([ 0, 0, [], false, 0, 0 ])
        }
    }

    /*
    Pre-processing required before displaying a finished frame
    If marked force, unloaded images will be skipped and the frame will be marked complete and ready for rendering
    */
    _asyncFrameComplete(frameIx, force=false) {
        if (frameIx >= this._asyncFrameQueue.length) {
            return;
        }

        let currentFrameRectIx = this._asyncFrameQueue[frameIx][4];

        if (force) {
            if (this._asyncFrameQueue[frameIx][1] == 0) {
                this._missingFlipRect++; //at minimum the flip rect is missing
            } else if (this._asyncFrameQueue[frameIx][1] !== this._asyncFrameQueue[frameIx][2].length) {
                this._droppedRects += (this._asyncFrameQueue[frameIx][1] - this._asyncFrameQueue[frameIx][2].length);
                if (this._asyncFrameQueue[frameIx][2].length > this._asyncFrameQueue[frameIx][1]) {
                    Log.Warn("Frame has more rects than the reported rect_cnt.");
                }
            }
            while (currentFrameRectIx < this._asyncFrameQueue[frameIx][2].length) {
                if (this._asyncFrameQueue[frameIx][2][currentFrameRectIx].type == 'img') {
                    if (this._asyncFrameQueue[frameIx][2][currentFrameRectIx].img && !this._asyncFrameQueue[frameIx][2][currentFrameRectIx].img.complete) {
                        this._asyncFrameQueue[frameIx][2][currentFrameRectIx].type = 'skip';
                        this._droppedRects++;
                    }
                }

                currentFrameRectIx++;
            }
        } else {
            while (currentFrameRectIx < this._asyncFrameQueue[frameIx][2].length) {
                if (this._asyncFrameQueue[frameIx][2][currentFrameRectIx].type == 'img' && !this._asyncFrameQueue[frameIx][2][currentFrameRectIx].img.complete) {
                    this._asyncFrameQueue[frameIx][2][currentFrameRectIx].img.addEventListener('load', () => { this._asyncFrameComplete(frameIx); });
                    this._asyncFrameQueue[frameIx][4] = currentFrameRectIx;
                    return;
                }

                currentFrameRectIx++;
            }
        }
        this._asyncFrameQueue[frameIx][4] = currentFrameRectIx;
        this._asyncFrameQueue[frameIx][3] = true;

        if (force && frameIx == 0) {
            this._pushAsyncFrame(true);
        } else {
            window.requestAnimationFrame( () => { this._pushAsyncFrame(); });
        }
    }

    /*
    Push the oldest frame in the buffer to the canvas if it is marked ready
    */
    _pushAsyncFrame(force=false) {
        // Record frame-to-frame interval
        perfLogger.recordFrameInterval();

        if (this._asyncFrameQueue[0][3] || force) {
            const frameStart = perfLogger.start('frameProcessing');

            let frame = this._asyncFrameQueue[0][2];
            let frameId = this._asyncFrameQueue.shift()[0];
            if (this._asyncFrameQueue.length < this._maxAsyncFrameQueue) {
                this._asyncFrameQueue.push([ 0, 0, [], false, 0, 0 ]);
            }

            let secondaryScreenRects = 0;
            let primaryScreenRects = 0;

            //render the selected frame
            for (let i = 0; i < frame.length; i++) {
                const a = frame[i];

                for (let sI = 0; sI < a.screenLocations.length; sI++) {
                    let screenLocation = a.screenLocations[sI];
                    if (screenLocation.screenIndex === 0) {
                        switch (a.type) {
                            case 'copy':
                                this.copyImage(screenLocation.oldX, screenLocation.oldY, screenLocation.x, screenLocation.y, a.width, a.height, a.frame_id, true);
                                break;
                            case 'fill':
                                this.fillRect(screenLocation.x, screenLocation.y, a.width, a.height, a.color, a.frame_id, true);
                                break;
                            case 'blit':
                                this.blitImage(screenLocation.x, screenLocation.y, a.width, a.height, a.data, 0, a.frame_id, true);
                                break;
                            case 'blitQ':
                                this.blitQoi(screenLocation.x, screenLocation.y, a.width, a.height, a.data, 0, a.frame_id, true);
                                break;
                            case 'img':
                                this.drawImage(a.img, screenLocation.x, screenLocation.y, a.width, a.height);
                                break;
                            case 'clear':
                                this.clearRect(screenLocation.x, screenLocation.y, a.width, a.height, 0, a.frame_id, true);
                                break;
                            case 'vid':
                                this.drawImage(a.img, screenLocation.x, screenLocation.y, a.width, a.height);
                                break;
                            case 'bitmap':
                                this.drawImage(a.img, screenLocation.x, screenLocation.y, a.width, a.height);
                                break;
                            case 'video_frame':
                                if (!a.frame) {
                                    continue;
                                }
                                this.drawVideoFrame(a.frame, screenLocation.x, screenLocation.y, a.width, a.height);
                                a.frame = null;
                                break;
                            default:
                                continue;
                        }
                        primaryScreenRects++;
                    } else {
                        if (!this._screens[screenLocation.screenIndex]) {
                            if (a.type === 'video_frame' && a.frame && sI === a.screenLocations.length - 1) {
                                a.frame.close();
                                a.frame = null;
                            }
                            continue;
                        }

                        switch (a.type) {
                            case 'dummy':
                            case 'transparent':
                            case 'flip':
                                break;
                            case 'vid':
                                secondaryScreenRects++;
                                if (this._screens[screenLocation.screenIndex]?.channel) {
                                    this._screens[screenLocation.screenIndex].channel.postMessage({
                                        eventType: 'rect',
                                        rect: {
                                           'type': 'vid',
                                           'img': a.img,
                                           'x': a.x,
                                           'y': a.y,
                                           'width': a.width,
                                           'height': a.height,
                                           'frame_id': a.frame_id,
                                           'screenLocations': a.screenLocations
                                        },
                                        screenLocationIndex: sI
                                    }, [a.img]);
                                }
                                break;
                            case 'bitmap':
                                secondaryScreenRects++;
                                if (this._screens[screenLocation.screenIndex].channel) {
                                    this._screens[screenLocation.screenIndex].channel.postMessage({
                                        eventType: 'rect',
                                        rect: {
                                           'type': 'bitmap',
                                           'img': a.img,
                                           'x': a.x,
                                           'y': a.y,
                                           'width': a.width,
                                           'height': a.height,
                                           'frame_id': a.frame_id,
                                           'screenLocations': a.screenLocations
                                        },
                                        screenLocationIndex: sI
                                    }, [a.img]);
                                }
                                break;
                            case 'blit':
                                secondaryScreenRects++;
                                let buf = a.data.buffer;
                                if (this._screens[screenLocation.screenIndex].channel) {
                                    this._screens[screenLocation.screenIndex].channel.postMessage({
                                        eventType: 'rect',
                                        rect: {
                                           'type': 'blit',
                                           'img': null,
                                           'data': buf,
                                           'x': a.x,
                                           'y': a.y,
                                           'width': a.width,
                                           'height': a.height,
                                           'frame_id': a.frame_id,
                                           'screenLocations': a.screenLocations
                                        },
                                        screenLocationIndex: sI
                                    }, [buf]);
                                }
                                break;
                            case 'video_frame':
                                if (!a.frame) {
                                    continue;
                                }
                                if (a.frame.format !== null) {
                                    const frameToBitmap = a.frame;
                                    a.frame = null;
                                    const targetScreen = this._screens[screenLocation.screenIndex];
                                    const locSnapshot = { ...screenLocation };
                                    if (targetScreen?.channel) {
                                        Log.Debug(`[PRIMARY] Converting VideoFrame to ImageBitmap`);
                                        const bitmapStart = perfLogger.start('imageBitmapCreate');
                                        createImageBitmap(frameToBitmap).then((bitmap) => {
                                            perfLogger.end('imageBitmapCreate', bitmapStart);
                                            if (!this._screens.includes(targetScreen) || !targetScreen.channel) {
                                                bitmap.close();
                                                return;
                                            }
                                            const broadcastStart = perfLogger.start('broadcastChannelSend');
                                            targetScreen.channel.postMessage({
                                                eventType: 'rect',
                                                rect: {
                                                    type: 'bitmap',
                                                    img: bitmap,
                                                    x: a.x,
                                                    y: a.y,
                                                    width: a.width,
                                                    height: a.height,
                                                    'frame_id': a.frame_id,
                                                    screenLocations: [locSnapshot]
                                                },
                                                screenLocationIndex: 0
                                            }, [bitmap]); // Transfer ImageBitmap
                                            targetScreen.channel.postMessage({
                                                eventType: 'frameComplete',
                                                frameId: a.frame_id,
                                                rectCnt: 1
                                            });
                                            perfLogger.end('broadcastChannelSend', broadcastStart);

                                            Log.Debug(`[PRIMARY] ImageBitmap posted to secondary screen ${targetScreen.screenIndex}`);
                                        }).catch((error) => {
                                            perfLogger.end('imageBitmapCreate', bitmapStart);
                                            Log.Error(`[PRIMARY] Failed to create ImageBitmap from VideoFrame: ${error.message}`);
                                        }).finally(() => {
                                            frameToBitmap.close();
                                        });
                                    } else {
                                        frameToBitmap.close();
                                    }
                                } else {
                                    Log.Warn(`[PRIMARY] VideoFrame has null format, skipping`);
                                    a.frame.close();
                                    a.frame = null;
                                }
                                break;
                            case 'img':
                            case '_img':
                                secondaryScreenRects++;
                                if (this._screens[screenLocation.screenIndex].channel) {
                                    this._screens[screenLocation.screenIndex].channel.postMessage({
                                        eventType: 'rect',
                                        rect: {
                                           'type': 'img',
                                           'img': null,
                                           'x': a.x,
                                           'y': a.y,
                                           'width': a.width,
                                           'height': a.height,
                                           'frame_id': a.frame_id,
                                           'screenLocations': a.screenLocations,
                                           'src' : a.src
                                        },
                                        screenLocationIndex: sI
                                    });
                                }
                                break;
                            default:
                                secondaryScreenRects++;
                                if (a instanceof HTMLImageElement || a?.img instanceof HTMLImageElement) {
                                    Log.Warn("Wrong rect type: " + a.type);
                                } else {
                                    if (this._screens[screenLocation.screenIndex].channel) {
                                        try {
                                            this._screens[screenLocation.screenIndex].channel.postMessage({
                                                eventType: 'rect',
                                                rect: a,
                                                screenLocationIndex: sI
                                            });

                                        } catch (e) {
                                            Log.Error(`Failed to post rect: ${e.message}, rect type: ${a.type}`);
                                        }
                                    }
                                }
                        }
                    }
                }
            }

            if (this._renderer?.enableCanvasBuffer) {
                if (primaryScreenRects > 0) {
                    this._renderer?._writeCtxBuffer();
                }

                if (this._renderer?.transparentOverlayImg) {
                    if (primaryScreenRects > 0) {
                        this._renderer?.drawTransparentOverlayImg();
                    }
                    const transparentOverlayRect = this._renderer?.transparentOverlayRect;
                    // Every secondary gets each new watermark, even on frames without secondary
                    // rects. The cached screenLocations go stale when removeScreen shifts the
                    // screen indexes, so locate each secondary from the current screen list.
                    if (this._lastTransparentRectId !== transparentOverlayRect.hash_id) {
                        for (let i = 1; i < this._screens.length; i++) {
                            const screen = this._screens[i];
                            if (screen.channel) {
                                const screenRect = {
                                    ...transparentOverlayRect,
                                    screenLocations: [{ screenIndex: 0, x: -screen.x, y: -screen.y }]
                                };
                                screen.channel.postMessage({ eventType: 'rect', rect: screenRect, screenLocationIndex: 0 });
                            }
                        }
                        this._lastTransparentRectId = transparentOverlayRect.hash_id;
                    }
                }
            }
            if (primaryScreenRects > 0) {
                this._repaintNativePaddingIfNeeded?.();
            }

            if (secondaryScreenRects > 0) {
                for (let i = 1; i < this.screens.length; i++) {
                    if (this._screens[i].channel) {
                        this._screens[i].channel.postMessage({ eventType: 'frameComplete', frameId: frameId, rectCnt: secondaryScreenRects });
                    }
                }
            }

            this._flipCnt += 1;

            if (this._flushing) {
                this._flushing = false;
                this.onflush();
            }

            perfLogger.end('frameProcessing', frameStart);

            this.onFrameRendered();

            // if there is more data in queue, then keep checking
            if (this._asyncFrameQueue[0][2].length > 0) {
                window.requestAnimationFrame( () => { this._pushAsyncFrame(); });
            }
        } else if (this._asyncFrameQueue[0][1] > 0 && this._asyncFrameQueue[0][1] === this._asyncFrameQueue[0][2].length) {
            //how many times has _pushAsyncFrame been called when the frame had all rects but has not been drawn
            this._asyncFrameQueue[0][5] += 1;
            //force the frame to be drawn if it has been here too long
            if (this._asyncFrameQueue[0][5] > 5) {
                this._pushAsyncFrame(true);
            }
        }
    }

    _configureLocalDecoder(codec, width, height, streamMode) {
        this._localDecoder.configure({
            codec,
            displayAspectWidth: width,
            displayAspectHeight: height,
            optimizeForLatency: true,
            // Chrome WebCodecs bug with NVENC h264
            hardwareAcceleration: streamMode === encodings.pseudoEncodingStreamingModeAVCNVENC
                ? 'prefer-software' : 'no-preference',
        });
    }

    relayWebRTCSignal(screenIndex, kind, screenId, payload) {
        const screen = this._screens[screenIndex];
        const msg = { webrtc: { kind, screenId, payload } };
        if (screen && screen.encodedFramePort) {
            try { screen.encodedFramePort.postMessage(msg); } catch (e) {
                Log.Warn('relayWebRTCSignal post failed: ' + e);
            }
            return;
        }
        let q = this._webrtcRelayQueue.get(screenIndex);
        if (!q) { q = []; this._webrtcRelayQueue.set(screenIndex, q); }
        q.push(msg);
    }

    _flushWebRTCRelayQueue(screenIndex) {
        const q = this._webrtcRelayQueue.get(screenIndex);
        const screen = this._screens[screenIndex];
        if (!q || !screen || !screen.encodedFramePort) return;
        for (const msg of q) {
            try { screen.encodedFramePort.postMessage(msg); } catch (e) {
                Log.Warn('relayWebRTCSignal flush failed: ' + e);
            }
        }
        this._webrtcRelayQueue.delete(screenIndex);
    }

    relayWebRTCSignalUp(kind, screenId, payload) {
        if (!this._encodedFramePort) {
            Log.Warn('relayWebRTCSignalUp: no encodedFramePort yet (screen ' +
                screenId + ')');
            return;
        }
        try {
            this._encodedFramePort.postMessage({ webrtc: { kind, screenId, payload } });
        } catch (e) {
            Log.Warn('relayWebRTCSignalUp post failed: ' + e);
        }
    }

    _handleEncodedFrame(e) {
        if (e.data && e.data.webrtc) {
            const w = e.data.webrtc;
            if (this._rfb &&
                this._rfb._webrtc &&
                typeof this._rfb._webrtc._onRelayedWebRTCSignal === 'function') {
                this._rfb._webrtc._onRelayedWebRTCSignal(w.kind, w.screenId, w.payload);
            }
            return;
        }
        const { codec, keyFrame, streamMode, data, x, y, width, height, frameId } = e.data;

        // Reconfigure decoder on first use or when codec/dimensions/streaming mode change
        if (!this._localDecoder || this._localDecoderCodec !== codec ||
            this._localDecoderW !== width || this._localDecoderH !== height ||
            (keyFrame && this._localDecoderStreamMode !== streamMode)) {
            if (!keyFrame)
                return;

            if (this._localDecoder) {
                this._localDecoder.close();
                this._localDecoderMeta.clear();
            }
            this._localDecoder = new VideoDecoder({
                output: (frame) => {
                    const meta = this._localDecoderMeta.get(frame.timestamp);
                    this._localDecoderMeta.delete(frame.timestamp);
                    if (meta) {
                        // drawVideoFrame delegates to the renderer which closes the frame internally.
                        this.drawVideoFrame(frame, meta.x, meta.y, meta.width, meta.height);
                        // Flush back-buffer to visible canvas if double-buffering is active.
                        if (this._renderer?.enableCanvasBuffer) {
                            this._renderer._writeCtxBuffer();
                            this._renderer.drawTransparentOverlayImg();
                        }
                        this._repaintNativePaddingIfNeeded?.();
                    } else {
                        frame.close();
                    }
                },
                error: (err) => {
                    Log.Error('Secondary VideoDecoder error:', err);
                    this._localDecoder = null;
                }
            });
            this._localDecoderCodec = codec;
            this._localDecoderW = width;
            this._localDecoderH = height;
            this._localDecoderStreamMode = streamMode;
            this._configureLocalDecoder(codec, width, height, streamMode);
            this._localDecoderNeedKey = true;
        }

        if (this._localDecoderNeedKey) {
            if (!keyFrame) return;
            this._localDecoderNeedKey = false;
        }

        const ts = ++this._localDecoderTs;
        this._localDecoderMeta.set(ts, { x, y, width, height, frameId });
        this._localDecoder.decode(new EncodedVideoChunk({
            type: keyFrame ? 'key' : 'delta',
            data,
            timestamp: ts,
        }));
    }

    _processRectScreens(rect) {
        //find which screen this rect belongs to and adjust its x and y to be relative to the destination
        let indexes = [];
        if (rect.type === 'video_frame') {
            const targetIdx = this._resolveVideoScreenIndex(rect.screenId, rect.x, rect.y, rect.width, rect.height);
            const screen = targetIdx >= 0 ? this._screens[targetIdx] : null;
            if (!screen) {
                rect.screenLocations = [];
                return;
            }
            const srvRect = screen.serverScreenRect;
            const hasSrvRect = srvRect && srvRect.width > 0 && srvRect.height > 0;
            const originX = (hasSrvRect ? srvRect.x : screen.x) || 0;
            const originY = (hasSrvRect ? srvRect.y : screen.y) || 0;
            indexes.push({
                x: rect.x - originX,
                y: rect.y - originY,
                screenIndex: targetIdx
            });
        } else {
            rect.inPrimary = false;
            rect.inSecondary = false;
            for (let i = 0; i < this._screens.length; i++) {
                let screen = this._screens[i];

                if (
                    !((rect.x > screen.x2 || screen.x > (rect.x + rect.width)) && (rect.y > screen.y2 || screen.y > (rect.y + rect.height)))
                ) {
                    let screenPosition = {
                        x: 0 - (screen.x - rect.x), //rect.x - screen.x,
                        y: 0 - (screen.y - rect.y), //rect.y - screen.y,
                        screenIndex: i
                    }
                    if (rect.type === 'copy') {
                        screenPosition.oldX = 0 - (screen.x - rect.oldX); //rect.oldX - screen.x;
                        screenPosition.oldY = 0 - (screen.y - rect.oldY); //rect.oldY - screen.y;
                    }
                    indexes.push(screenPosition);
                    if (i === 0) {
                        rect.inPrimary = true;
                    } else {
                        rect.inSecondary = true;
                    }
                }
            }
        }

        rect.screenLocations = indexes;
    }

    _initDevicePixelObserver() {
        const container = this._container;
        if (!container || typeof ResizeObserver !== 'function') {
            return;
        }
        this._devicePixelObserver = new ResizeObserver((entries) => {
            if (!Array.isArray(entries)) {
                return;
            }
            for (const entry of entries) {
                const currentDpr = normalizePixelRatio(window.devicePixelRatio);
                const size = extractDevicePixelSize(entry, currentDpr);
                if (size.width > 0 && size.height > 0) {
                    const changed = size.width !== this._devicePixelWidth ||
                        size.height !== this._devicePixelHeight ||
                        this._devicePixelObserverDpr !== currentDpr;
                    this._devicePixelWidth = size.width;
                    this._devicePixelHeight = size.height;
                    this._devicePixelObserverDpr = currentDpr;
                    if (changed && this._rfb?.isConnected && typeof this._rfb._windowResize === 'function') {
                        this._rfb._windowResize();
                    }
                }
            }
        });
        try {
            this._devicePixelObserver.observe(container, { box: 'device-pixel-content-box' });
        } catch (err) {
            this._devicePixelObserver.observe(container);
        }
    }

    _fillNativePaddingStrip(pw, ph, serverWidth, serverHeight, refreshBg = true) {
        if (!this._target || (pw <= serverWidth && ph <= serverHeight)) {
            return;
        }
        const ctx = this._renderer?._visibleCtx ||
            this._renderer?._canvas2D?._visibleCtx ||
            this._target.getContext('2d');
        if (!ctx) {
            return;
        }
        let bgColor = this._nativePaddingBgColor || 'rgb(40, 40, 40)';
        if (refreshBg) {
            bgColor = 'rgb(40, 40, 40)';
            const container = this._container || this._target.parentNode;
            if (container && typeof getComputedStyle === 'function') {
                try {
                    const computedBg = getComputedStyle(container).backgroundColor;
                    if (computedBg && computedBg !== 'rgba(0, 0, 0, 0)' && computedBg !== 'transparent') {
                        bgColor = computedBg;
                    }
                } catch (err) {
                    // Fall back to default background color
                }
            }
            this._nativePaddingBgColor = bgColor;
        }
        // Save/restore so Canvas2DRenderer._prevDrawStyle stays in sync with ctx.fillStyle
        ctx.save();
        ctx.fillStyle = bgColor;
        if (pw > serverWidth) {
            ctx.fillRect(serverWidth, 0, pw - serverWidth, ph);
        }
        if (ph > serverHeight) {
            ctx.fillRect(0, serverHeight, pw, ph - serverHeight);
        }
        ctx.restore();
    }

    _repaintNativePaddingIfNeeded() {
        const vp = this._screens?.[0];
        if (!this._nativeSurfaceActive || !this._target || !vp) {
            return;
        }
        if (this._target.width > vp.serverWidth || this._target.height > vp.serverHeight) {
            this._fillNativePaddingStrip(
                this._target.width,
                this._target.height,
                vp.serverWidth,
                vp.serverHeight,
                false
            );
        }
    }

    _rescale(factor) {
        this._scale = factor;
        const vp = this._screens[0];
        const container = this._container || this._target?.parentNode || null;
        const dpr = normalizePixelRatio(window.devicePixelRatio);
        const rect = container
            ? container.getBoundingClientRect()
            : { width: 0, height: 0 };
        const physicalSize = resolveObservedDevicePixelSize(
            this._devicePixelWidth,
            this._devicePixelHeight,
            this._devicePixelObserverDpr,
            dpr,
            rect.width,
            rect.height
        );
        const pw = physicalSize.width;
        const ph = physicalSize.height;
        const confirmedSize = resolveConfirmedPrimaryScreenSize({
            screens: this._screens,
            fbWidth: this._fbWidth,
            fbHeight: this._fbHeight,
            serverScreenRects: this._serverScreenRects,
            primaryServerScreenId: this._rfb?._primaryServerScreenId
        });

        const nativeActive = isNativeSurfaceActive({
            nativeEligible: this._nativeSurfaceEligible,
            hasContainer: Boolean(container),
            hasTarget: Boolean(this._target),
            screenCount: this._screens.length,
            clipViewport: this._clipViewport,
            scale: factor,
            devicePixelRatio: dpr,
            serverWidth: vp.serverWidth,
            serverHeight: vp.serverHeight,
            fbWidth: confirmedSize.width,
            fbHeight: confirmedSize.height,
            devicePixelWidth: pw,
            devicePixelHeight: ph
        });
        this._nativeSurfaceActive = nativeActive;

        if (nativeActive) {
            if (this._target.style.margin !== '0' && this._target.style.margin !== '0px') {
                this._target.style.margin = '0';
            }
            this._renderer?.rescale(factor, '100%', '100%', vp.serverWidth, vp.serverHeight, vp.width);
            this._renderer?.viewportChangeSize(pw, ph);
            this._fillNativePaddingStrip(pw, ph, vp.serverWidth, vp.serverHeight, true);
        } else {
            if (this._target && (this._target.style.margin === '0px' || this._target.style.margin === '0')) {
                this._target.style.margin = 'auto';
            }
            const singleUnclipped = this._isPrimaryDisplay !== false &&
                !this._clipViewport &&
                this._screens.length === 1 &&
                (!Array.isArray(this._serverScreenRects) || this._serverScreenRects.length <= 1);
            const backingW = (singleUnclipped && this._fbWidth > 0) ? this._fbWidth : vp.serverWidth;
            const backingH = (singleUnclipped && this._fbHeight > 0) ? this._fbHeight : vp.serverHeight;
            if (this._renderer && backingW > 0 && backingH > 0 &&
                (this._target.width !== backingW || this._target.height !== backingH)) {
                this._renderer.viewportChangeSize(backingW, backingH);
            }

            // NB(directxman12): If you set the width directly, or set the
            //                   style width to a number, the canvas is cleared.
            //                   However, if you set the style width to a string
            //                   ('NNNpx'), the canvas is scaled without clearing.
            const width = factor * vp.serverWidth + 'px';
            const height = factor * vp.serverHeight + 'px';

            this._renderer?.rescale(factor, width, height, vp.serverWidth, vp.serverHeight, vp.width);
        }

        requestAnimationFrame( () => { this._pushAsyncFrame(); });
    }
}
