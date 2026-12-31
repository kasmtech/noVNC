/*
 * KasmVNC: WebRTC session controller
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * Owns the WebRTC media state for an RFB connection: capability
 * advertisement, per-screen video transports, and the shared image
 * DataChannel. The RFB instance is passed in and its members are read
 * directly, matching the other transports and decoders.
 */

import * as Log from '../util/logging.js';
import { DEFAULT_ICE_CONFIG, parseIceConfig } from '../transport/ice_config.js';
import { encodings } from '../encodings.js';
import { placeOverCanvas, positionHost } from '../util/element.js';
import WebRTCVideoTransport from '../transport/webrtc_video.js';
import WebRTCImageTransport from '../transport/webrtc_image.js';
import WebRTCAudioTransport from '../transport/webrtc_audio.js';
import WebRTCSignaling, {
    WEBRTC_SESSION_SCREEN, WEBRTC_IMAGE_SCREEN, WEBRTC_AUDIO_SCREEN,
    WEBRTC_AUDIO_WANT_OUTPUT, WEBRTC_AUDIO_WANT_MICROPHONE,
    WebRTCSignalKind, writeWebRTCFrame,
} from '../transport/webrtc_signaling.js';

const WEBRTC_RECOVERABLE_FALLBACKS = new Set([
    'ice-timeout', 'offer-timeout', 'connect-timeout', 'handshake-timeout',
]);

const IMAGE_CHANNEL_MAX_FAILURES = 3;
const IMAGE_CHANNEL_OFFER_TIMEOUT_MS = 10000;
const IMAGE_CHANNEL_REFRESH_COOLDOWN_MS = 500;

const AUDIO_MAX_RETRIES = 3;
const AUDIO_RETRY_MS = 5000;
// Server refusals that a retry cannot change.
const AUDIO_FINAL_REASONS = new Set([
    'server-audio-disabled', 'server-audio-unavailable', 'server-access-revoked',
    'no-rtcpeerconnection',
]);

export default class WebRTCController {
    constructor(rfb) {
        this._rfb = rfb;

        this._useUdp = true;
        this._webrtcScreens = new Map();
        this._pendingWebRTCOfferRequest = null;
        this._webrtcSessionActive = false;
        this._webrtcSessionCodec = null;
        this._webrtcIceConfig = DEFAULT_ICE_CONFIG;
        this._webrtcIceServersRaw = '';

        this._imageChannel = null;
        this._imageChannelActive = false;
        this._imageChannelFailures = 0;
        this._imageOfferTimer = null;
        this._imageLastRefresh = 0;
        this._imageRefreshTimer = null;

        this._webrtcLayer = null;
        this._webrtcLayerObserver = null;

        // Audio peer connection (FOUND-131).
        this._audio = null;
        this._audioRetries = 0;
        this._audioRetryTimer = null;
        this._audioState = { open: false, microphoneAvailable: false,
                             microphone: 'off', playbackBlocked: false };
    }

    // ---- Audio ---------------------------------------------------------

    get audioState() { return { ...this._audioState }; }

    _setAudioState(changes) {
        Object.assign(this._audioState, changes);
        this._rfb.dispatchEvent(new CustomEvent('audiostate', { detail: this.audioState }));
    }

    _startAudio(reason) {
        if (!this._rfb._isPrimaryDisplay || !this._rfb.isConnected) return;
        if (typeof RTCPeerConnection === 'undefined') return;
        if (this._audio || this._audioRetryTimer) return;
        Log.Info('Requesting audio (reason=' + reason + ')');
        const signaling = new WebRTCSignaling(WEBRTC_AUDIO_SCREEN,
            (k, sid, p) => this._sendWebRTCFrame(k, sid, p));
        const audio = new WebRTCAudioTransport(signaling, this._webrtcIceConfig, {
            onOpen: () => {
                this._audioRetries = 0;
                this._setAudioState({ open: true });
            },
            onFail: (why) => this._onAudioFail(audio, why),
            onMicrophoneAvailable: (available) =>
                this._setAudioState({ microphoneAvailable: available }),
            onStatus: (text) => {
                const m = /^mic:(\w+)$/.exec(text || '');
                if (m) this._setAudioState({ microphone: m[1] });
            },
            onPlaybackBlocked: (blocked) => this._setAudioState({ playbackBlocked: blocked }),
        });
        this._audio = audio;
        try {
            // Ask for the microphone direction too: the server offers it only
            // when its policy allows, and nothing is sent until the user
            // switches the microphone on.
            this._sendWebRTCFrame(WebRTCSignalKind.AudioRequest, WEBRTC_AUDIO_SCREEN,
                new Uint8Array([WEBRTC_AUDIO_WANT_OUTPUT | WEBRTC_AUDIO_WANT_MICROPHONE]));
        } catch (e) {
            Log.Error('Audio request failed: ' + e);
            audio.stop();
            this._audio = null;
        }
    }

    _stopAudio(notifyServer) {
        if (this._audioRetryTimer) {
            clearTimeout(this._audioRetryTimer);
            this._audioRetryTimer = null;
        }
        if (!this._audio) return;
        const audio = this._audio;
        this._audio = null;
        audio.stop();
        if (notifyServer && this._rfb.isConnected) {
            try {
                this._sendWebRTCFrame(WebRTCSignalKind.Fallback, WEBRTC_AUDIO_SCREEN, 'client-stop');
            } catch (e) {
                Log.Warn('Audio stop notice failed: ' + e);
            }
        }
        this._setAudioState({ open: false, microphoneAvailable: false, microphone: 'off',
                              playbackBlocked: false });
    }

    _onAudioFail(audio, reason) {
        if (audio !== this._audio) return;
        this._audio = null;
        Log.Warn('Audio connection lost (' + reason + ')');
        this._setAudioState({ open: false, microphoneAvailable: false, microphone: 'off',
                              playbackBlocked: false });
        if (AUDIO_FINAL_REASONS.has(reason) || this._audioRetries >= AUDIO_MAX_RETRIES) return;
        this._audioRetries++;
        this._audioRetryTimer = setTimeout(() => {
            this._audioRetryTimer = null;
            this._startAudio('retry');
        }, AUDIO_RETRY_MS);
    }

    _handleAudioSignal(kind, payload) {
        if (!this._audio) {
            if (kind === WebRTCSignalKind.SdpOffer) {
                try {
                    this._sendWebRTCFrame(WebRTCSignalKind.Fallback, WEBRTC_AUDIO_SCREEN, 'client-stop');
                } catch (e) {
                    Log.Warn('Audio stop notice failed: ' + e);
                }
            }
            return;
        }
        if (kind === WebRTCSignalKind.SdpOffer) this._audio.setIceConfig(this._webrtcIceConfig);
        this._audio.signaling.deliver(kind, payload);
    }

    // Resolves to whether the microphone track is attached; the server's
    // answer arrives as an 'audiostate' event (microphone: 'on', 'busy', ...).
    async setMicrophone(on) {
        if (!this._audio) return false;
        if (!on) {
            this._audio.stopMicrophone();
            this._setAudioState({ microphone: 'off' });
            return false;
        }
        const ok = await this._audio.startMicrophone();
        if (!ok) this._setAudioState({ microphone: 'unavailable' });
        return ok;
    }

    _streamModeToWebRTCCodecs(mode) {
        const E = encodings;
        switch (mode) {
            case E.pseudoEncodingStreamingModeAVC:
            case E.pseudoEncodingStreamingModeAVCSW:
            case E.pseudoEncodingStreamingModeAVCVAAPI:
            case E.pseudoEncodingStreamingModeAVCNVENC:
            case E.pseudoEncodingStreamingModeAVCQSV:
                return ['H264'];
            case E.pseudoEncodingStreamingModeHEVC:
            case E.pseudoEncodingStreamingModeHEVCSW:
            case E.pseudoEncodingStreamingModeHEVCVAAPI:
            case E.pseudoEncodingStreamingModeHEVCNVENC:
            case E.pseudoEncodingStreamingModeHEVCQSV:
                return ['H265', 'H264'];
            case E.pseudoEncodingStreamingModeAV1:
            case E.pseudoEncodingStreamingModeAV1SW:
            case E.pseudoEncodingStreamingModeAV1VAAPI:
            case E.pseudoEncodingStreamingModeAV1NVENC:
            case E.pseudoEncodingStreamingModeAV1QSV:
                return ['AV1', 'H264'];
            default:
                return null;
        }
    }

    _applyWebRTCMediaState(reason) {
        if (!this._rfb._isPrimaryDisplay) return;
        if (typeof RTCPeerConnection === 'undefined') return;

        const wantCodecs = this._useUdp
            ? this._streamModeToWebRTCCodecs(this._rfb._streamMode)
            : null;
        const wantOn  = !!wantCodecs;
        const codecKey = wantCodecs ? wantCodecs.join(',') : '';

        if (wantOn) this._stopImageChannel(true);

        if (wantOn && this._rfb.isConnected) {
            if (!this._webrtcSessionActive || this._webrtcSessionCodec !== codecKey) {
                Log.Info('Advertising WebRTC capability (codecs=' + codecKey +
                    ', reason=' + reason + ')');
                this._webRTCMediaCodecs = wantCodecs;
                try {
                    this._sendWebRTCFrame(WebRTCSignalKind.ClientCapabilities,
                        WEBRTC_SESSION_SCREEN, codecKey);
                    this._webrtcSessionActive = true;
                    this._webrtcSessionCodec = codecKey;
                } catch (e) {
                    Log.Error('WebRTC capability advertisement failed: ' + e);
                    this._webrtcSessionActive = false;
                    this._webrtcSessionCodec = null;
                }
            }
            return;
        }

        if (!wantOn && this._webrtcSessionActive) {
            Log.Info('Disabling WebRTC media (reason=' + reason + ')');
            this._freezeFrameWebRTC();
            try {
                this._sendWebRTCFrame(WebRTCSignalKind.Fallback,
                    WEBRTC_SESSION_SCREEN, 'unsubscribe');
            } catch (e) {
                Log.Warn('WebRTC unsubscribe send failed: ' + e);
            }
            this._teardownAllWebRTCScreens();
            this._webrtcSessionActive = false;
            this._webrtcSessionCodec = null;
        }

        if (!wantOn) {
            if (this._useUdp && this._rfb.isConnected) {
                this._startImageChannel(reason);
            } else {
                this._stopImageChannel(true);
            }
        }
    }

    _sendWebRTCFrame(kind, screenId, payload) {
        writeWebRTCFrame(this._rfb._sock, kind, screenId, payload);
    }

    _makeLocalSignaling(screenId) {
        return new WebRTCSignaling(screenId,
            (k, sid, p) => this._sendWebRTCFrame(k, sid, p));
    }

    _teardownAllWebRTCScreens() {
        for (const slot of this._webrtcScreens.values()) {
            if (slot.pending) { try { slot.pending.stop(); } catch (e) {} }
            if (slot.live)    { try { slot.live.stop(); }    catch (e) {} }
        }
        this._webrtcScreens.clear();
    }

    _teardownStaleSecondaryWebRTC(keepScreenId) {
        let toreDown = false;
        for (const [sid, slot] of Array.from(this._webrtcScreens)) {
            if (sid === keepScreenId) continue;
            if (slot.pending) { try { slot.pending.stop(); } catch (e) {} }
            if (slot.live)    { try { slot.live.stop(); }    catch (e) {} }
            this._webrtcScreens.delete(sid);
            toreDown = true;
        }
        if (toreDown && !this._webrtcScreens.has(keepScreenId)) {
            this._pendingWebRTCOfferRequest = keepScreenId;
        }
    }

    _maybeRequestPendingWebRTCOffer() {
        const sid = this._pendingWebRTCOfferRequest;
        if (sid == null) return;
        this._pendingWebRTCOfferRequest = null;
        if (this._webrtcScreens.has(sid)) return;
        if (this._rfb._display && typeof this._rfb._display.relayWebRTCSignalUp === 'function') {
            this._rfb._display.relayWebRTCSignalUp(WebRTCSignalKind.RequestOffer, sid, '');
        }
    }

    _freezeFrameWebRTC() {
        try {
            let video = null;
            for (const slot of this._webrtcScreens.values()) {
                if (slot.live && slot.live.video && slot.live.video.videoWidth) {
                    video = slot.live.video; break;
                }
            }
            if (!video || !video.videoHeight) return;
            const canvas = this._rfb._display && this._rfb._display._target;
            if (!canvas || !canvas.getContext) return;
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        } catch (e) {
            Log.Warn('Freeze-frame capture failed: ' + e);
        }
    }

    _abandonPendingWebRTCScreen(screenId, reason) {
        const slot = this._webrtcScreens.get(screenId);
        if (!slot || !slot.pending) return;
        Log.Info('Abandoning pending WebRTC (screen ' + screenId + '): ' + reason);
        try { slot.pending.stop(); } catch (e) {}
        slot.pending = null;
    }

    _makeImageSignaling() {
        return new WebRTCSignaling(WEBRTC_IMAGE_SCREEN,
            (k, sid, p) => this._sendWebRTCFrame(k, sid, p));
    }

    _startImageChannel(reason) {
        if (this._imageChannel || this._imageChannelFailures >= IMAGE_CHANNEL_MAX_FAILURES) return;
        Log.Info('Requesting image DataChannel (reason=' + reason + ')');
        this._imageChannel = new WebRTCImageTransport(
            this, this._makeImageSignaling(), this._webrtcIceConfig,
            (data, frameId) => this._rfb._handleUdpRect(data, frameId),
            () => this._onImageChannelLoss());
        this._imageOfferTimer = setTimeout(() => {
            this._imageOfferTimer = null;
            if (this._imageChannel && !this._imageChannel.isOpen) {
                this._imageChannel._fail('offer-timeout');
            }
        }, IMAGE_CHANNEL_OFFER_TIMEOUT_MS);
        try {
            this._sendWebRTCFrame(WebRTCSignalKind.ImageRequest,
                WEBRTC_IMAGE_SCREEN, '');
        } catch (e) {
            Log.Error('Image channel request failed: ' + e);
            this._imageChannel._fail('request-failed', true);
        }
    }

    _stopImageChannel(notifyServer) {
        if (this._imageOfferTimer) {
            clearTimeout(this._imageOfferTimer);
            this._imageOfferTimer = null;
        }
        this._cancelImageRefresh();
        if (!this._imageChannel) return;
        const wasActive = this._imageChannelActive;
        try { this._imageChannel.stop(); } catch (e) {}
        this._imageChannel = null;
        this._imageChannelActive = false;
        this._rfb._imageRectsSeen = false;
        if (notifyServer && this._rfb.isConnected) {
            try {
                this._sendWebRTCFrame(WebRTCSignalKind.Fallback,
                    WEBRTC_IMAGE_SCREEN, 'client-stop');
            } catch (e) {
                Log.Warn('Image channel stop notice failed: ' + e);
            }
        }
        if (wasActive) this._rfb._display.clear();
    }

    _handleImageSignal(kind, payload) {
        if (!this._imageChannel) {
            if (kind === WebRTCSignalKind.SdpOffer) {
                try {
                    this._sendWebRTCFrame(WebRTCSignalKind.Fallback,
                        WEBRTC_IMAGE_SCREEN, 'client-stop');
                } catch (e) {
                    Log.Warn('Image channel stop notice failed: ' + e);
                }
            }
            return;
        }
        if (kind === WebRTCSignalKind.SdpOffer) {
            if (this._imageOfferTimer) {
                clearTimeout(this._imageOfferTimer);
                this._imageOfferTimer = null;
            }
            this._imageChannel.setIceConfig(this._webrtcIceConfig);
        }
        this._imageChannel.signaling.deliver(kind, payload);
    }

    _onImageChannelOpen() {
        Log.Info('Image DataChannel established');
        this._imageChannelActive = true;
        this._imageChannelFailures = 0;
    }

    _onImageChannelFallback(transport, reason) {
        if (transport !== this._imageChannel) return;
        Log.Warn('Image DataChannel fallback (' + reason +
            ') — rects now stream over the WebSocket');
        if (this._imageOfferTimer) {
            clearTimeout(this._imageOfferTimer);
            this._imageOfferTimer = null;
        }
        this._cancelImageRefresh();
        const wasActive = this._imageChannelActive;
        this._imageChannel = null;
        this._imageChannelActive = false;
        this._rfb._imageRectsSeen = false;
        if (reason !== 'server-video-active') this._imageChannelFailures++;
        if (wasActive) {
            this._rfb._display.clear();
            this._rfb._requestFullRefresh();
        }
    }

    _onImageChannelLoss() {
        const now = Date.now();
        const wait = this._imageLastRefresh + IMAGE_CHANNEL_REFRESH_COOLDOWN_MS - now;
        if (wait > 0) {
            if (!this._imageRefreshTimer) {
                this._imageRefreshTimer = setTimeout(() => {
                    this._imageRefreshTimer = null;
                    this._onImageChannelLoss();
                }, wait);
            }
            return;
        }
        this._imageLastRefresh = now;
        Log.Warn('Image DataChannel lost a message; requesting full refresh');
        this._rfb._requestFullRefresh();
    }

    _cancelImageRefresh() {
        if (this._imageRefreshTimer) {
            clearTimeout(this._imageRefreshTimer);
            this._imageRefreshTimer = null;
        }
    }

    _dispatchWebRTCSignal(kind, screenId, payload) {
        if (screenId === WEBRTC_IMAGE_SCREEN) {
            this._handleImageSignal(kind, payload);
            return;
        }
        if (screenId === WEBRTC_AUDIO_SCREEN) {
            this._handleAudioSignal(kind, payload);
            return;
        }
        switch (kind) {
            case WebRTCSignalKind.IceServers:
                this._storeWebRTCIceServers(payload);
                return;
            case WebRTCSignalKind.Fallback:
                if (screenId === WEBRTC_SESSION_SCREEN) {
                    this._onWebRTCSessionFallback(payload);
                    return;
                }
                break;
            case WebRTCSignalKind.SdpOffer:
                if (!this._useUdp || !this._webrtcSessionActive) {
                    Log.Info('Ignoring WebRTC offer for screen ' + screenId +
                        ' (WebRTC disabled)');
                    try {
                        this._sendWebRTCFrame(WebRTCSignalKind.Fallback,
                            WEBRTC_SESSION_SCREEN, 'unsubscribe');
                    } catch (e) {
                        Log.Warn('WebRTC unsubscribe send failed: ' + e);
                    }
                    return;
                }
                break;
        }
        if (this._webrtcScreenIsLocal(screenId)) {
            this._routeWebRTCSignal(kind, screenId, payload,
                (sid) => this._makeLocalSignaling(sid));
        } else {
            this._relayWebRTCSignalToScreen(screenId, kind, payload);
        }
    }

    _storeWebRTCIceServers(payload) {
        this._webrtcIceServersRaw = payload || '';
        this._webrtcIceConfig = parseIceConfig(this._webrtcIceServersRaw);
        Log.Debug('WebRTC ICE servers (' + this._webrtcIceConfig.iceTransportPolicy + '): ' +
            JSON.stringify(this._webrtcIceConfig.iceServers.map(s => s.urls)));
    }

    _localWebRTCScreenId() {
        if (this._rfb._isPrimaryDisplay) return 0;
        return (this._rfb._display && this._rfb._display.screenIndex) || 0;
    }

    _webrtcScreenIsLocal(screenId) {
        return screenId === this._localWebRTCScreenId();
    }

    _routeWebRTCSignal(kind, screenId, payload, makeSignaling) {
        if (typeof RTCPeerConnection === 'undefined') {
            if (kind === WebRTCSignalKind.SdpOffer) {
                Log.Warn('RTCPeerConnection unsupported; declining screen ' + screenId);
                const sig = makeSignaling(screenId);
                try { sig.send(WebRTCSignalKind.Fallback, 'no-rtcpeerconnection'); } catch (e) {
                    Log.Warn('No-RTCPeerConnection fallback send failed: ' + e);
                }
            }
            return;
        }
        let slot = this._webrtcScreens.get(screenId);
        if (kind === WebRTCSignalKind.SdpOffer) {
            if (!slot) { slot = { live: null, pending: null }; this._webrtcScreens.set(screenId, slot); }
            const pending = !!slot.live;
            const sig = makeSignaling(screenId);
            const transport = new WebRTCVideoTransport(this, screenId, sig,
                { pending, iceConfig: this._webrtcIceConfig });
            if (pending) {
                if (slot.pending) { try { slot.pending.stop(); } catch (e) {} }
                slot.pending = transport;
            } else {
                slot.live = transport;
            }
            sig.deliver(kind, payload);
            return;
        }
        if (!slot) return;
        if (kind === WebRTCSignalKind.Fallback &&
            typeof payload === 'string' && payload.startsWith('renegotiate-') &&
            !slot.pending) {
            Log.Info('Ignoring late ' + payload + ' for screen ' + screenId +
                ' (no pending transport)');
            return;
        }
        if (kind === WebRTCSignalKind.Close) {
            if (slot.pending) slot.pending.signaling.deliver(kind, payload);
            if (slot.live)    slot.live.signaling.deliver(kind, payload);
            return;
        }
        const target = slot.pending || slot.live;
        if (target) target.signaling.deliver(kind, payload);
    }

    _relayWebRTCSignalToScreen(screenId, kind, payload) {
        if (!this._rfb._display || typeof this._rfb._display.relayWebRTCSignal !== 'function') return;
        if (kind === WebRTCSignalKind.SdpOffer) {
            this._rfb._display.relayWebRTCSignal(screenId, WebRTCSignalKind.IceServers,
                WEBRTC_SESSION_SCREEN,
                this._webrtcIceServersRaw || '');
        }
        this._rfb._display.relayWebRTCSignal(screenId, kind, screenId, payload);
    }

    _forwardRelayedWebRTCToServer(kind, screenId, payload) {
        try { this._sendWebRTCFrame(kind, screenId, payload); } catch (e) {
            Log.Warn('Forwarding relayed WebRTC signal to server failed: ' + e);
        }
    }

    _onRelayedWebRTCSignal(kind, screenId, payload) {
        if (kind === WebRTCSignalKind.IceServers) {
            this._storeWebRTCIceServers(payload);
            return;
        }
        this._routeWebRTCSignal(kind, screenId, payload,
            (sid) => this._makeRelaySignaling(sid));
    }

    _makeRelaySignaling(screenId) {
        return new WebRTCSignaling(screenId,
            (k, sid, p) => {
                if (this._rfb._display && typeof this._rfb._display.relayWebRTCSignalUp === 'function')
                    this._rfb._display.relayWebRTCSignalUp(k, sid, p);
            });
    }

    _onWebRTCVideoReady(video, transport) {
        const screenId = transport.screenId;
        const slot = this._webrtcScreens.get(screenId);
        const pending = !!(slot && transport === slot.pending);
        try {
            video.style.position = 'absolute';
            video.dataset.screenId = screenId;
            video.style.zIndex = pending ? '2' : '1';
            video.style.pointerEvents = 'none';
            video.style.opacity = '0';
            video.addEventListener('playing', () => {
                video.style.opacity = '1';
                if (pending) this._promotePendingWebRTCScreen(screenId, transport);
            }, { once: true });
            const host = this._rfb._screen || this._rfb._target;
            if (host && host.appendChild) {
                this._ensureWebRTCLayer(host).appendChild(video);
                this._layoutWebRTCVideos();
            }
        } catch (e) {
            Log.Warn('Failed to mount WebRTC <video> (screen ' + screenId + '): ' + e);
        }
    }

    // The layer sits over the visible canvas and clips the video to it. The
    // video is the whole desktop, so the clip keeps it from overflowing the
    // host and growing its scroll area.
    _ensureWebRTCLayer(host) {
        if (this._webrtcLayer) return this._webrtcLayer;
        positionHost(host);
        const layer = document.createElement('div');
        layer.style.position = 'absolute';
        layer.style.overflow = 'hidden';
        layer.style.pointerEvents = 'none';
        layer.style.zIndex = '1';
        host.appendChild(layer);
        this._webrtcLayer = layer;
        this._webrtcLayerObserver = new ResizeObserver(() => this._layoutWebRTCVideos());
        this._webrtcLayerObserver.observe(host);
        this._webrtcLayerObserver.observe(this._rfb._canvas);
        return layer;
    }

    // The canvas shows the viewport (screens[0]) at display.scale. Each video
    // covers one server screen, so it is offset by that screen's position
    // relative to the viewport origin and scaled to the screen's size. Called
    // on canvas/host resize, viewport pan, and desktop resize.
    _layoutWebRTCVideos() {
        const layer = this._webrtcLayer;
        const display = this._rfb._display;
        const canvas = this._rfb._canvas;
        if (!layer || !layer.parentNode || !display || !canvas || !display.screens.length) return;

        const host = layer.parentNode;
        const vp = display.screens[0];
        const scale = display.scale;
        placeOverCanvas(layer, canvas, host);

        for (const video of layer.querySelectorAll('video')) {
            const rect = this._webrtcScreenRect(Number(video.dataset.screenId));
            video.style.left = (rect.x - vp.x) * scale + 'px';
            video.style.top = (rect.y - vp.y) * scale + 'px';
            video.style.width = rect.width * scale + 'px';
            video.style.height = rect.height * scale + 'px';
        }
    }

    // Desktop rectangle of the screen a video covers. A secondary window shows
    // its own screen, so its video starts at the canvas origin. The primary
    // uses the server's rectangle, which pan and clipping don't move.
    _webrtcScreenRect(screenId) {
        const display = this._rfb._display;
        if (!this._rfb._isPrimaryDisplay) {
            return { x: display.screens[0].x, y: display.screens[0].y,
                width: display.width, height: display.height };
        }
        return display.serverScreenRect(screenId) ||
            { x: 0, y: 0, width: display.width, height: display.height };
    }

    _promotePendingWebRTCScreen(screenId, transport) {
        const slot = this._webrtcScreens.get(screenId);
        if (!slot || transport !== slot.pending) return;
        Log.Info('Pending WebRTC media (screen ' + screenId + ') is playing — promoting');
        const oldLive  = slot.live;
        const oldVideo = oldLive && oldLive.video;
        if (oldLive) { try { oldLive.stop(); } catch (e) {} }
        if (oldVideo && oldVideo.parentNode) {
            oldVideo.parentNode.removeChild(oldVideo);
        }
        slot.live = slot.pending;
        slot.pending = null;
        try { if (slot.live.video) slot.live.video.style.zIndex = '1'; } catch (e) {}
    }

    _onWebRTCScreenFallback(screenId, reason) {
        Log.Warn('WebRTC screen ' + screenId + ' fallback (' + reason +
            ') — this screen now streams over the WebSocket');
        const slot = this._webrtcScreens.get(screenId);
        if (!slot) return;
        this._freezeFrameWebRTC();
        if (slot.pending) { try { slot.pending.stop(); } catch (e) {} }
        if (slot.live)    { try { slot.live.stop(); }    catch (e) {} }
        this._webrtcScreens.delete(screenId);
    }

    _onWebRTCSessionFallback(reason) {
        Log.Warn('WebRTC session fallback (' + reason + ') — image mode taking over');
        this._freezeFrameWebRTC();
        this._teardownAllWebRTCScreens();
        this._relaySessionFallbackToSecondaries(reason);
        if (WEBRTC_RECOVERABLE_FALLBACKS.has(String(reason))) return;
        this._webrtcSessionActive = false;
        this._webrtcSessionCodec = null;
    }

    _relaySessionFallbackToSecondaries(reason) {
        if (!this._rfb._display || typeof this._rfb._display.relayWebRTCSignal !== 'function') return;
        const n = this._rfb._display.screens ? this._rfb._display.screens.length : 0;
        for (let idx = 1; idx < n; idx++) {
            if (idx === this._localWebRTCScreenId()) continue;
            this._rfb._display.relayWebRTCSignal(idx, WebRTCSignalKind.Fallback, idx,
                'session-' + reason);
        }
    }
}
