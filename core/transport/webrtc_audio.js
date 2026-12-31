/*
 * KasmVNC audio transport — browser side (FOUND-131).
 *
 * One audio-only RTCPeerConnection, separate from the video and image
 * connections so sound survives their fallbacks. The server offers one Opus
 * m-line:
 *   - sendonly: the desktop's sound only;
 *   - sendrecv: the server also accepts this browser's microphone.
 * The microphone track is attached only after the user switches it on, and
 * the server forwards it only after its AudioMicrophone request is granted
 * (AudioStatus "mic:on").
 *
 * Signaling uses WEBRTC_AUDIO_SCREEN.
 *
 * Licensed under MPL 2.0.
 */

import * as Log from '../util/logging.js';
import { WebRTCSignalKind } from './webrtc_signaling.js';
import { DEFAULT_ICE_CONFIG } from './ice_config.js';

const FALLBACK_GRACE_MS = 5000;

export default class WebRTCAudioTransport {
    // callbacks: { onOpen(), onFail(reason), onMicrophoneAvailable(bool),
    //              onStatus(text), onPlaybackBlocked(bool) }
    constructor(signaling, iceConfig, callbacks) {
        this._signaling = signaling;
        this._signaling.onMessage((kind, payload) => this._onSignal(kind, payload));
        this._iceConfig = iceConfig || DEFAULT_ICE_CONFIG;
        this._cb = callbacks || {};

        this._pc = null;
        this._audio = null;
        this._transceiver = null;
        this._micStream = null;
        this._micAvailable = false;
        this._failureTimer = null;
        this._closed = false;
        this._open = false;
        this._remoteDescriptionSet = false;
        this._pendingRemoteCandidates = [];
        this._unlockHandler = null;
    }

    get isOpen() { return this._open; }
    get signaling() { return this._signaling; }
    get microphoneAvailable() { return this._micAvailable; }
    get microphoneActive() { return !!this._micStream; }

    setIceConfig(iceConfig) { this._iceConfig = iceConfig || DEFAULT_ICE_CONFIG; }

    stop() {
        this._closed = true;
        this._open = false;
        if (this._failureTimer) { clearTimeout(this._failureTimer); this._failureTimer = null; }
        this._removeUnlockHandler();
        this._stopMicStream();
        if (this._audio) {
            this._audio.pause();
            this._audio.srcObject = null;
            this._audio.remove();
            this._audio = null;
        }
        if (this._pc) {
            try { this._pc.close(); } catch (e) {}
            this._pc = null;
        }
        this._transceiver = null;
    }

    // Asks for the microphone and attaches it. Resolves to true when the
    // track is attached; the server still has to grant it ("mic:on").
    async startMicrophone() {
        if (!this._micAvailable || !this._transceiver || this._closed) return false;
        if (this._micStream) return true;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            Log.Warn('Microphone not available: getUserMedia is missing (an insecure page?)');
            return false;
        }
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                },
            });
        } catch (e) {
            Log.Warn('Microphone permission refused or no microphone: ' + e);
            return false;
        }
        if (this._closed || !this._transceiver) {
            stream.getTracks().forEach(t => t.stop());
            return false;
        }
        try {
            await this._transceiver.sender.replaceTrack(stream.getAudioTracks()[0] || null);
        } catch (e) {
            Log.Error('Attaching the microphone failed: ' + e);
            stream.getTracks().forEach(t => t.stop());
            return false;
        }
        this._micStream = stream;
        this._signaling.send(WebRTCSignalKind.AudioMicrophone, new Uint8Array([1]));
        return true;
    }

    stopMicrophone(notifyServer = true) {
        const had = !!this._micStream;
        this._stopMicStream();
        if (had && notifyServer && !this._closed) {
            try {
                this._signaling.send(WebRTCSignalKind.AudioMicrophone, new Uint8Array([0]));
            } catch (e) {
                Log.Warn('Microphone off notice failed: ' + e);
            }
        }
    }

    _stopMicStream() {
        if (this._transceiver) {
            this._transceiver.sender.replaceTrack(null).catch(() => {});
        }
        if (this._micStream) {
            this._micStream.getTracks().forEach(t => t.stop());
            this._micStream = null;
        }
    }

    _onSignal(kind, payload) {
        switch (kind) {
            case WebRTCSignalKind.SdpOffer:
                this._handleOffer(payload);
                break;
            case WebRTCSignalKind.IceCandidate:
                this._handleRemoteIce(payload);
                break;
            case WebRTCSignalKind.AudioStatus:
                // The server refused or released the microphone: let go of it.
                if (payload !== 'mic:on') this._stopMicStream();
                if (this._cb.onStatus) this._cb.onStatus(payload);
                break;
            case WebRTCSignalKind.Fallback:
            case WebRTCSignalKind.Close:
                Log.Info('Server closed the audio connection: ' + payload);
                this._fail('server-' + payload);
                break;
            default:
                Log.Warn('Unknown audio signal kind: ' + kind);
        }
    }

    _fail(reason) {
        if (this._closed) return;
        this.stop();
        if (this._cb.onFail) this._cb.onFail(reason);
    }

    _createPeerConnection() {
        if (typeof RTCPeerConnection === 'undefined') {
            this._fail('no-rtcpeerconnection');
            return;
        }
        try {
            this._pc = new RTCPeerConnection({ ...this._iceConfig });
        } catch (e) {
            Log.Error('Audio RTCPeerConnection construction failed: ' + e);
            this._fail('pc-construct-failed');
            return;
        }

        this._pc.ontrack = (e) => {
            const stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
            this._play(stream);
        };

        this._pc.onicecandidate = (e) => {
            if (e.candidate) {
                this._signaling.sendIceCandidate(e.candidate.candidate, e.candidate.sdpMid);
            }
        };

        this._pc.onconnectionstatechange = () => {
            if (!this._pc) return;
            if (this._pc.connectionState === 'connected' && !this._open) {
                this._open = true;
                Log.Info('Audio connection open');
                if (this._cb.onOpen) this._cb.onOpen();
            }
        };

        this._pc.oniceconnectionstatechange = () => {
            if (!this._pc) return;
            const s = this._pc.iceConnectionState;
            if (s === 'failed' || s === 'disconnected') {
                if (!this._failureTimer) {
                    this._failureTimer = setTimeout(() => {
                        this._failureTimer = null;
                        if (!this._pc) return;
                        this._fail('ice-' + this._pc.iceConnectionState);
                    }, FALLBACK_GRACE_MS);
                }
            } else if (s === 'connected' || s === 'completed') {
                if (this._failureTimer) {
                    clearTimeout(this._failureTimer);
                    this._failureTimer = null;
                }
            }
        };
    }

    _play(stream) {
        if (!this._audio) {
            this._audio = document.createElement('audio');
            this._audio.autoplay = true;
            this._audio.style.display = 'none';
            document.body.appendChild(this._audio);
        }
        this._audio.srcObject = stream;
        this._tryPlay();
    }

    // Browsers refuse to play sound before the user has interacted with the
    // page; retry on the first click or key press.
    _tryPlay() {
        if (!this._audio) return;
        const p = this._audio.play();
        if (!p || !p.then) return;
        p.then(() => {
            this._removeUnlockHandler();
            if (this._cb.onPlaybackBlocked) this._cb.onPlaybackBlocked(false);
        }).catch((e) => {
            if (this._closed) return;
            Log.Info('Audio playback waits for a user gesture: ' + e);
            if (this._cb.onPlaybackBlocked) this._cb.onPlaybackBlocked(true);
            if (!this._unlockHandler) {
                this._unlockHandler = () => this._tryPlay();
                document.addEventListener('pointerdown', this._unlockHandler, true);
                document.addEventListener('keydown', this._unlockHandler, true);
            }
        });
    }

    _removeUnlockHandler() {
        if (!this._unlockHandler) return;
        document.removeEventListener('pointerdown', this._unlockHandler, true);
        document.removeEventListener('keydown', this._unlockHandler, true);
        this._unlockHandler = null;
    }

    async _handleOffer(sdp) {
        if (this._closed) return;
        if (!this._pc) {
            this._createPeerConnection();
            if (!this._pc) return;
        }
        try {
            await this._pc.setRemoteDescription({ type: 'offer', sdp });
            this._remoteDescriptionSet = true;
            const buffered = this._pendingRemoteCandidates;
            this._pendingRemoteCandidates = [];
            for (const c of buffered) this._addRemoteCandidate(c.candidate, c.sdpMid);

            // A sendrecv offer means the server accepts a microphone. Answer
            // sendrecv without a track: nothing is sent until the user
            // switches the microphone on.
            const t = this._pc.getTransceivers().find(
                x => x.receiver && x.receiver.track && x.receiver.track.kind === 'audio');
            this._transceiver = t || null;
            const offersMic = /a=sendrecv/.test(sdp);
            if (t) t.direction = offersMic ? 'sendrecv' : 'recvonly';
            this._micAvailable = !!t && offersMic;

            const answer = await this._pc.createAnswer();
            await this._pc.setLocalDescription(answer);
            this._signaling.sendAnswer(answer.sdp || '');
            if (this._cb.onMicrophoneAvailable) this._cb.onMicrophoneAvailable(this._micAvailable);
        } catch (e) {
            Log.Error('Audio SDP offer handling failed: ' + e);
            this._fail('sdp-failed');
        }
    }

    _handleRemoteIce(payload) {
        const pipe = payload.indexOf('|');
        if (pipe < 0) {
            Log.Warn('Malformed audio ICE candidate from server: ' + payload);
            return;
        }
        const candidate = payload.substring(0, pipe);
        const sdpMid = payload.substring(pipe + 1);
        if (!this._pc || !this._remoteDescriptionSet) {
            this._pendingRemoteCandidates.push({ candidate, sdpMid });
            return;
        }
        this._addRemoteCandidate(candidate, sdpMid);
    }

    async _addRemoteCandidate(candidate, sdpMid) {
        if (!this._pc) return;
        try {
            await this._pc.addIceCandidate({ candidate, sdpMid });
        } catch (e) {
            Log.Warn('Audio addIceCandidate failed: ' + e);
        }
    }
}
