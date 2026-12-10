/*
 * KasmVNC: HTML5 VNC client
 * Copyright (C) 2020 Kasm Technologies
 * Copyright (C) 2019 The noVNC Authors
 * (c) 2012 Michael Tinglof, Joe Balaz, Les Piech (Mercuri.ca)
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * See README.md for usage and integration instructions.
 *
 */

import * as Log from '../util/logging.js';
import {perfLogger} from '../util/performance-logger.js';
import {VIDEO_CODEC_NAMES} from "../codecs";
import {encodings} from "../encodings.js";

//avc1.4d002a - main
/// avc1.42001E - baseline

const STALL_TIMEOUT_MS = 1500;
const MAX_STALL_TIMEOUT_MS = 12000;
const MAX_DECODE_QUEUE_SIZE = 16;
const HEALTHY_FRAMES_TO_RESET_STALL = 10;
const FULL_REFRESH_THROTTLE_MS = 250;

export function closeVideoDecoder(decoder, contextLabel = 'video decoder') {
    if (decoder && decoder.state !== 'closed') {
        try {
            decoder.close();
        } catch (e) {
            Log.Debug(`Ignoring closed ${contextLabel} cleanup error:`, e);
        }
    }
}

export default class KasmVideoDecoder {
    constructor(rfb, display) {
        this._len = 0;
        this._keyFrame = 0;
        this._screenId = null;
        this._ctl = null;
        this._codecTypeId = 0;
        this._rfb = rfb;
        this._display = display;

        this._timestamp = 0;
        this._timestampMap = new Map();
        this._decoders = new Map();
        this._watchdogTimer = null;
        this._watchdogDeadline = Infinity;
        this._lastFullRefreshTime = -Infinity;
        this._disposed = false;
    }

    // ===== Public Methods =====
    reset() {
        if (this._disposed) {
            return;
        }
        this._clearAllDecoders(this._display, { drainPlaceholders: true, hideVideoLayer: true });
    }
    decodeRect(x, y, width, height, sock, display, depth, frameId) {
        if (this._disposed) {
            return true;
        }
        if (this._ctl === null) {
            if (sock.rQwait("KasmVideo screen and compression-control", 2)) {
                return false;
            }

            this._screenId = sock.rQshift8();
            this._ctl = sock.rQshift8();

            // Figure out the filter
            this._ctl >>= 4;
        }

        let ret;

        if (this._ctl === 0x00) {
            ret = this._skipRect(x, y, width, height, sock, display, depth, frameId);
        } else if ((this._ctl === 0x01) || (this._ctl === 0x02) || (this._ctl === 0x03)) {
            ret = this._processVideoFrameRect(this._screenId, this._ctl, x, y, width, height, sock, display, depth, frameId);
        } else {
            throw new Error("Illegal KasmVideo compression received (ctl: " + this._ctl + ")");
        }

        if (ret) {
            this._ctl = null;
            this._screenId = null;
        }

        return ret;
    }

    // ===== Private Methods =====
    _enqueuePlaceholderRect(display, frameId, x, y, width, height, onlyIfQueued = false) {
        if (this._disposed || frameId === undefined || frameId === null) {
            return;
        }
        const targetDisplay = display || this._display;
        targetDisplay?.dummyRect?.(x, y, width, height, frameId, onlyIfQueued);
    }

    _closeDecoderSafe(decoder) {
        closeVideoDecoder(decoder, 'KasmVideoDecoder');
    }

    _resetScreenStallState(screen) {
        screen.preferSoftware = false;
        screen.softwareStallCount = 0;
        screen.healthyFramesSinceStall = 0;
    }

    _drainScreenTimestamps(screenIdx, display, activeFrameId = null) {
        const inProgressFrameId = activeFrameId ??
            (this._rfb?._FBU?.rects > 0 ? this._rfb._FBU.frame_id : null);
        for (const [ts, meta] of this._timestampMap.entries()) {
            if (screenIdx === null || meta.screenId === screenIdx) {
                this._timestampMap.delete(ts);
                const onlyIfQueued = meta.frameId !== inProgressFrameId;
                this._enqueuePlaceholderRect(display, meta.frameId, meta.x, meta.y, meta.width, meta.height, onlyIfQueued);
            }
        }
        if (this._timestampMap.size === 0) {
            this._stopWatchdog();
        }
    }

    _stopWatchdog() {
        if (this._watchdogTimer !== null) {
            clearTimeout(this._watchdogTimer);
            this._watchdogTimer = null;
        }
        this._watchdogDeadline = Infinity;
    }

    _getScreenStallTimeout(screen) {
        const stalls = screen?.softwareStallCount || 0;
        return Math.min(MAX_STALL_TIMEOUT_MS, STALL_TIMEOUT_MS * (2 ** stalls));
    }

    _scheduleWatchdog() {
        if (this._disposed || this._timestampMap.size === 0) {
            return;
        }
        const now = performance.now();
        let minDelay = Infinity;
        for (const meta of this._timestampMap.values()) {
            const timeoutMs = this._getScreenStallTimeout(this._decoders.get(meta.screenId));
            const remaining = timeoutMs - (now - meta.enqueuedAt);
            if (remaining < minDelay) {
                minDelay = remaining;
            }
        }
        const delay = Math.max(0, Number.isFinite(minDelay) ? minDelay : STALL_TIMEOUT_MS);
        const targetDeadline = now + delay;
        if (this._watchdogTimer !== null) {
            if (targetDeadline >= this._watchdogDeadline) {
                return;
            }
            clearTimeout(this._watchdogTimer);
            this._watchdogTimer = null;
        }
        this._watchdogDeadline = targetDeadline;
        this._watchdogTimer = setTimeout(() => {
            this._watchdogTimer = null;
            this._watchdogDeadline = Infinity;
            if (this._disposed) {
                return;
            }
            this._checkStalledDecoders();
            this._scheduleWatchdog();
        }, delay);
    }

    _requestFullRefreshNow() {
        if (this._disposed) {
            return;
        }
        this._lastFullRefreshTime = performance.now();
        this._rfb?._requestFullRefresh?.();
    }

    _requestFullRefreshThrottled() {
        if (this._disposed) {
            return;
        }
        const now = performance.now();
        if (now - this._lastFullRefreshTime < FULL_REFRESH_THROTTLE_MS) {
            return;
        }
        this._requestFullRefreshNow();
    }

    _createVideoDecoder(screen, display) {
        const decoder = new VideoDecoder({
            output: (frame) => {
                if (this._disposed || this._decoders.get(screen.id)?.decoder !== decoder) {
                    frame.close();
                    return;
                }
                try {
                    this._handleProcessVideoChunk(frame);
                } catch (e) {
                    Log.Error(`Error in _handleProcessVideoChunk: `, e);
                    frame.close();
                }
            },
            error: (e) => {
                if (this._disposed || this._decoders.get(screen.id)?.decoder !== decoder) {
                    return;
                }
                Log.Error('FATAL VideoDecoder error:', {
                    message: e.message,
                    name: e.name,
                    decoderState: decoder.state
                });
                this._handleDecoderError(display);
            }
        });
        return decoder;
    }

    _isScreenStalled(screen, now) {
        if (screen.decoder && screen.decoder.decodeQueueSize > MAX_DECODE_QUEUE_SIZE) {
            return true;
        }
        const timeoutMs = this._getScreenStallTimeout(screen);
        for (const meta of this._timestampMap.values()) {
            if (meta.screenId === screen.id && now - meta.enqueuedAt >= timeoutMs) {
                return true;
            }
        }
        return false;
    }

    _shouldPreferSoftware(screen, codecTypeId) {
        return Boolean(screen.preferSoftware ||
            codecTypeId === encodings.pseudoEncodingStreamingModeAVCNVENC);
    }

    _clearAllDecoders(display = this._display, { drainPlaceholders = true, hideVideoLayer = false, activeFrameId = null } = {}) {
        for (const screen of this._decoders.values()) {
            this._closeDecoderSafe(screen.decoder);
        }
        this._decoders.clear();
        if (drainPlaceholders) {
            this._drainScreenTimestamps(null, display, activeFrameId);
        } else {
            this._timestampMap.clear();
        }
        this._stopWatchdog();
        if (hideVideoLayer) {
            const targetDisplay = display || this._display;
            targetDisplay?.hideVideoLayer?.();
            const screens = targetDisplay?._screens;
            if (screens) {
                for (let i = 1; i < screens.length; i++) {
                    const port = screens[i]?.encodedFramePort;
                    if (port) {
                        try {
                            port.postMessage({ type: 'hide_video_layer' });
                        } catch (e) {
                            Log.Debug('Ignoring secondary hide_video_layer post error:', e);
                        }
                    }
                }
            }
        }
    }

    _resetScreenDecoder(screenId, display, activeFrameId = null) {
        const screen = this._decoders.get(screenId);
        if (screen) {
            this._closeDecoderSafe(screen.decoder);
            this._decoders.delete(screenId);
        }
        this._drainScreenTimestamps(screenId, display, activeFrameId);
    }

    _recoverStalledScreen(screen, display, activeFrameId = null) {
        if (this._disposed) {
            return;
        }
        const targetDisplay = display || this._display;
        const wasSoftware = this._shouldPreferSoftware(screen, screen.codecTypeId);

        if (wasSoftware) {
            screen.softwareStallCount = (screen.softwareStallCount || 0) + 1;
        } else {
            screen.preferSoftware = true;
            screen.softwareStallCount = 0;
        }

        screen.healthyFramesSinceStall = 0;

        Log.Warn(`VideoDecoder stall detected for screen ${screen.id}; resetting decoder (prefer-software, next timeout ${this._getScreenStallTimeout(screen)} ms) and requesting keyframe`);

        this._closeDecoderSafe(screen.decoder);
        this._drainScreenTimestamps(screen.id, targetDisplay, activeFrameId);

        screen.needKeyFrame = true;
        screen.decoder = this._createVideoDecoder(screen, targetDisplay);

        if (screen.codec !== undefined &&
            !this._configureDecoder(screen, screen.codec, screen.codecTypeId, targetDisplay, activeFrameId)) {
            return;
        }

        this._requestFullRefreshNow();
    }

    _isWebRTCSlotActive(slot) {
        return Boolean(slot && [slot.live, slot.pending].some(
            t => t && t.state !== 'closed' && t.state !== 'fallback'
        ));
    }

    _isWebRTCActiveForScreen(screenId) {
        const screens = this._rfb?._webrtc?._webrtcScreens;
        if (!screens) {
            return false;
        }
        if (screenId === undefined || screenId === null) {
            for (const slot of screens.values()) {
                if (this._isWebRTCSlotActive(slot)) {
                    return true;
                }
            }
            return false;
        }
        return this._isWebRTCSlotActive(screens.get(screenId));
    }

    _checkStalledDecoders(display = this._display) {
        if (this._disposed) {
            return;
        }
        if (this._rfb?.streamMode === encodings.pseudoEncodingStreamingModeJpegWebp) {
            this._clearAllDecoders(display, { drainPlaceholders: true, hideVideoLayer: true });
            return;
        }
        const now = performance.now();
        for (const [screenId, screen] of Array.from(this._decoders.entries())) {
            if (this._isWebRTCActiveForScreen(screenId)) {
                this._resetScreenDecoder(screenId, display);
                continue;
            }
            if (this._isScreenStalled(screen, now)) {
                this._recoverStalledScreen(screen, display);
                if (!this._decoders.has(screenId)) {
                    break;
                }
            }
        }
        for (const meta of Array.from(this._timestampMap.values())) {
            if (!this._decoders.has(meta.screenId) &&
                (this._isWebRTCActiveForScreen(meta.screenId) || now - meta.enqueuedAt >= STALL_TIMEOUT_MS)) {
                this._drainScreenTimestamps(meta.screenId, display);
            }
        }
    }

    _configureDecoder(screen, codec, codecTypeId, display, activeFrameId = null) {
        screen.codec = codec;
        screen.codecTypeId = codecTypeId;
        screen.needKeyFrame = true;

        Log.Debug('Configuring decoder for screen: ', screen.id, ' codec: ', VIDEO_CODEC_NAMES[codec], ' width: ', screen.width, ' height: ', screen.height);

        const useSoftware = this._shouldPreferSoftware(screen, codecTypeId);
        const config = {
            codec: VIDEO_CODEC_NAMES[codec],
            displayAspectWidth: screen.width,
            displayAspectHeight: screen.height,
            optimizeForLatency: true,
            hardwareAcceleration: useSoftware ? 'prefer-software' : 'no-preference',
        };

        Log.Debug('Applying decoder config: ', config);

        try {
            screen.decoder.configure(config);
            return true;
        } catch (e) {
            Log.Error('Failed to configure decoder: ', e, 'config:', config);
            this._handleDecoderError(display, activeFrameId);
            return false;
        }
    }

    _updateSize(screen, width, height) {
        Log.Debug('Updated size: ', {width, height});

        screen.width = width;
        screen.height = height;
    }

    _skipRect(x, y, width, height, _sock, display, _depth, frameId) {
        const targetDisplay = display || this._display;
        const webrtcActive = this._isWebRTCActiveForScreen(this._screenId);
        if (!webrtcActive) {
            targetDisplay?.clearRect?.(x, y, width, height, 0, frameId, false);
        } else {
            this._enqueuePlaceholderRect(targetDisplay, frameId, x, y, width, height);
        }
        return true;
    }

    _handleProcessVideoChunk(frame) {
        // End video decode timing
        const decodeTime = performance.now() - this._decodingStartedTime;
        perfLogger.end('videoDecode', this._decodingStartedTime);

        Log.Debug('Frame ', frame, ' - Video frame processing time: ', decodeTime);
        const metadata = this._timestampMap.get(frame.timestamp);
        if (!metadata) {
            Log.Warn('No metadata found for timestamp: ', frame.timestamp);
            frame.close();
            return;
        }
        this._timestampMap.delete(frame.timestamp);
        if (this._timestampMap.size === 0) {
            this._stopWatchdog();
        }
        const {screenId, frameId, x, y, width, height} = metadata;
        const screen = this._decoders.get(screenId);
        if (screen) {
            screen.healthyFramesSinceStall = (screen.healthyFramesSinceStall || 0) + 1;
            if (screen.softwareStallCount > 0 && screen.healthyFramesSinceStall >= HEALTHY_FRAMES_TO_RESET_STALL) {
                screen.softwareStallCount = 0;
                if (this._timestampMap.size > 0) {
                    this._scheduleWatchdog();
                }
            }
        }
        Log.Debug('frameId: ', frameId, 'x: ', x, 'y: ', y, 'coded width: ', frame.codedWidth, 'coded height: ', frame.codedHeight);
        if (!this._display) {
            frame.close();
            return;
        }
        this._display.videoFrameRect(screenId, frame, frameId, x, y, width, height);
    }

    _handleDecoderError(display = this._display, activeFrameId = null) {
        if (this._disposed) {
            return;
        }
        Log.Error('Decoder error triggered - clearing all decoders and switching to image mode');
        // We need to reset the decoders
        this._clearAllDecoders(display, { drainPlaceholders: true, hideVideoLayer: true, activeFrameId });
        this._rfb?.dispatchEvent?.(new CustomEvent('imagemode'));
    }

    _processVideoFrameRect(screenId, codec, x, y, width, height, sock, display, depth, frameId) {
        let [keyFrame, codecTypeId, dataArr] = this._readData(sock);
        Log.Debug('Screen: ', screenId, ' key_frame: ', keyFrame);
        if (dataArr === null) {
            return false;
        }
        if (this._disposed) {
            return true;
        }

        if (this._rfb?.streamMode === encodings.pseudoEncodingStreamingModeJpegWebp) {
            this._clearAllDecoders(display, { drainPlaceholders: true, hideVideoLayer: true, activeFrameId: frameId });
            this._enqueuePlaceholderRect(display, frameId, x, y, width, height);
            return true;
        }

        // Fast path: secondary screen with a direct MessagePort.
        // Transfer the raw encoded bytes (zero-copy ArrayBuffer) and skip local decode entirely.
        if (screenId !== 0) {
            const screens = display?._screens || this._display?._screens;
            const targetScreen = screens?.[screenId];
            if (targetScreen?.encodedFramePort) {
                if (this._decoders.has(screenId)) {
                    this._resetScreenDecoder(screenId, display, frameId);
                }
                const buffer = dataArr.buffer.slice(
                    dataArr.byteOffset, dataArr.byteOffset + dataArr.byteLength);
                // Translate from global VNC framebuffer coordinates to screen-local coordinates.
                const localX = x - targetScreen.x;
                const localY = y - targetScreen.y;
                targetScreen.encodedFramePort.postMessage({
                    type: 'encoded_frame',
                    codec: VIDEO_CODEC_NAMES[codec],
                    keyFrame: !!keyFrame,
                    streamMode: codecTypeId,
                    data: buffer,
                    x: localX, y: localY, width, height, frameId
                }, [buffer]);
                // Push a null-frame placeholder so the primary's async queue rect count
                // stays correct. Without this the primary frame never reaches its expected
                // rect count and stalls, showing characters one keystroke late.
                (display || this._display)?.enqueueVideoFrameRect?.(screenId, frameId, x, y, width, height);
                return true;
            }
        }

        let screen;
        if (this._decoders.has(screenId)) {
            screen = this._decoders.get(screenId);
            if (screen.decoder.state === 'closed' || this._isScreenStalled(screen, performance.now())) {
                const hasNewStreamConfig = keyFrame &&
                    (width !== screen.width || height !== screen.height ||
                     codec !== screen.codec || codecTypeId !== screen.codecTypeId);
                if (hasNewStreamConfig) {
                    this._closeDecoderSafe(screen.decoder);
                    this._drainScreenTimestamps(screen.id, display, frameId);
                    screen.needKeyFrame = true;
                    screen.decoder = this._createVideoDecoder(screen, display);
                } else {
                    this._recoverStalledScreen(screen, display, frameId);
                    if (this._disposed) {
                        return true;
                    }
                    if (!this._decoders.has(screenId) || !keyFrame) {
                        this._enqueuePlaceholderRect(display, frameId, x, y, width, height);
                        return true;
                    }
                }
            }
        } else {
            screen = {
                id: screenId,
                width: width,
                height: height,
                needKeyFrame: true,
                decoder: null,
            };
            this._resetScreenStallState(screen);
            screen.decoder = this._createVideoDecoder(screen, display);
            Log.Debug('Created new decoder for screen: ', screenId);
            this._decoders.set(screenId, screen);
        }

        const sizeChanged = width !== screen.width || height !== screen.height;
        const codecParamsChanged = codec !== screen.codec || codecTypeId !== screen.codecTypeId;
        const codecChanged = codecParamsChanged ||
            (this._rfb?.streamMode !== undefined && screen.codecTypeId !== this._rfb.streamMode);
        if (sizeChanged || codecChanged) {
            if (!keyFrame) {
                this._requestFullRefreshThrottled();
                this._enqueuePlaceholderRect(display, frameId, x, y, width, height);
                return true;
            }
            if (codecParamsChanged && screen.codec !== undefined) {
                this._drainScreenTimestamps(screen.id, display, frameId);
                this._resetScreenStallState(screen);
            }
            if (sizeChanged) {
                this._updateSize(screen, width, height);
            }
            if (!this._configureDecoder(screen, codec, codecTypeId, display, frameId)) {
                this._enqueuePlaceholderRect(display, frameId, x, y, width, height);
                return true;
            }
        }

        if (screen.needKeyFrame) {
            if (!keyFrame) {
                this._requestFullRefreshThrottled();
                this._enqueuePlaceholderRect(display, frameId, x, y, width, height);
                return true;
            }
            screen.needKeyFrame = false;
        }

        const ts = ++this._timestamp;
        const vidChunk = new EncodedVideoChunk({
            type: keyFrame ? 'key' : 'delta',
            data: dataArr,
            timestamp: ts,
        });

        Log.Debug('Type ', vidChunk.type, ' timestamp: ', vidChunk.timestamp, ' bytelength ', vidChunk.byteLength);

        this._timestampMap.set(ts, {
            screenId,
            frameId,
            x,
            y,
            width,
            height,
            enqueuedAt: performance.now(),
        });
        this._scheduleWatchdog();

        try {
            // Start video decode timing
            this._decodingStartedTime = perfLogger.start('videoDecode');
            screen.decoder.decode(vidChunk);

            if (!this._disposed &&
                this._decoders.get(screenId) === screen &&
                screen.decoder.decodeQueueSize > MAX_DECODE_QUEUE_SIZE) {
                const hadTs = this._timestampMap.delete(ts);
                this._recoverStalledScreen(screen, display, frameId);
                if (hadTs && !this._disposed) {
                    this._enqueuePlaceholderRect(display, frameId, x, y, width, height);
                }
            }
        } catch (e) {
            Log.Error('DECODE FAILURE - Screen: ', screenId,
                      'Key frame ', keyFrame, ' frame_id: ', frameId,
                      ' x: ', x, ' y: ', y, ' width: ', width, ' height: ', height,
                      ' codec: ', codec, ' codec_string: ', VIDEO_CODEC_NAMES[codec],
                      ' decoder_state: ', screen.decoder.state,
                      ' error: ', e);

            const hadTs = this._timestampMap.delete(ts);
            this._handleDecoderError(display, frameId);
            if (hadTs && !this._disposed) {
                this._enqueuePlaceholderRect(display, frameId, x, y, width, height);
            }
        }
        return true;
    }

    _readCompact(sock) {
        let byte = sock.rQshift8();
        let length = byte & 0x7f;
        if (byte & 0x80) {
            byte = sock.rQshift8();
            length |= (byte & 0x7f) << 7;
            if (byte & 0x80) {
                byte = sock.rQshift8();
                length |= byte << 14;
            }
        }
        return length;
    }

    _readData(sock) {
        if (this._len === 0) {
            if (sock.rQwait("KasmVideo", 5)) {
                return [0, 0, null];
            }
            // Start frame read timing
            this._readTime = perfLogger.start('frameRead');

            this._codecTypeId = encodings.pseudoEncodingStreamingModeJpegWebp - sock.rQshift8();
            this._keyFrame = sock.rQshift8();
            this._len = this._readCompact(sock);
        }

        if (sock.rQwait("KasmVideo", this._len)) {
            return [0, 0, null];
        }

        const data = sock.rQshiftBytes(this._len);
        const keyFrame = this._keyFrame;
        const codecTypeId = this._codecTypeId;

        this._len = 0;
        this._keyFrame = 0;
        this._codecTypeId = 0;

        // End frame read timing
        perfLogger.end('frameRead', this._readTime);
        this._readTime = 0;
        return [keyFrame, codecTypeId, data];
    }

    dispose() {
        this._disposed = true;
        this._clearAllDecoders(this._display, { drainPlaceholders: false });
    }
}
