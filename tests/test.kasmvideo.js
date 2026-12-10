/* global globalThis */
const expect = chai.expect;

import Display from '../core/display.js';
import KasmVideoDecoder from '../core/decoders/kasmvideo.js';
import RFB from '../core/rfb.js';
import { encodings } from '../core/encodings.js';
import { Canvas2DRenderer } from '../core/renderers/Canvas2DRenderer.js';
import { WebGLRenderer } from '../core/renderers/WebGLRenderer.js';

describe('KasmVideoDecoder Stall Watchdog and WebGL Context Recovery', function () {
    "use strict";

    function createMockSock(bytes) {
        let offset = 0;
        return {
            rQwait(_msg, count) {
                return (bytes.length - offset) < count;
            },
            rQshift8() {
                return bytes[offset++];
            },
            rQshiftBytes(len) {
                const slice = bytes.slice(offset, offset + len);
                offset += len;
                return slice;
            },
        };
    }

    function makeKasmVideoRectBytes({
        screenId = 0,
        codecCtl = 0x01,
        streamMode = encodings.pseudoEncodingStreamingModeAVCSW,
        keyFrame = 1,
        payload = [0x00, 0x00, 0x00, 0x01],
    } = {}) {
        const modeDelta = encodings.pseudoEncodingStreamingModeJpegWebp - streamMode;
        return new Uint8Array([
            screenId,
            (codecCtl & 0x0f) << 4,
            modeDelta & 0xff,
            keyFrame ? 1 : 0,
            payload.length,
            ...payload,
        ]);
    }

    function createFakeVideoDecoderClass(instances) {
        return class FakeVideoDecoder {
            constructor(init) {
                this._init = init;
                this.state = 'unconfigured';
                this.decodeQueueSize = 0;
                this.configureCalls = [];
                this.decodeCalls = [];
                this.closeCalls = 0;
                instances.push(this);
            }

            configure(config) {
                this.state = 'configured';
                this.configureCalls.push(config);
            }

            decode(chunk) {
                this.decodeCalls.push(chunk);
                this.decodeQueueSize += 1;
            }

            close() {
                this.state = 'closed';
                this.closeCalls += 1;
            }

            emitOutput(timestamp, width = 800, height = 600) {
                if (this.decodeQueueSize > 0) {
                    this.decodeQueueSize -= 1;
                }
                const frame = document.createElement('canvas');
                frame.width = width;
                frame.height = height;
                frame.timestamp = timestamp;
                frame.codedWidth = width;
                frame.codedHeight = height;
                frame.displayWidth = width;
                frame.displayHeight = height;
                frame.closed = false;
                frame.close = () => {
                    frame.closed = true;
                };
                this._init.output(frame);
                return frame;
            }
        };
    }

    describe('KasmVideoDecoder stall watchdog and recovery', function () {
        let clock;
        let origVideoDecoder;
        let origEncodedVideoChunk;
        let decoderInstances;
        let decoder;

        beforeEach(function () {
            clock = sinon.useFakeTimers({ now: 0 });
            decoderInstances = [];
            origVideoDecoder = globalThis.VideoDecoder;
            origEncodedVideoChunk = globalThis.EncodedVideoChunk;
            globalThis.VideoDecoder = createFakeVideoDecoderClass(decoderInstances);
            globalThis.EncodedVideoChunk = class FakeEncodedVideoChunk {
                constructor(init) {
                    this.type = init.type;
                    this.data = init.data;
                    this.timestamp = init.timestamp;
                    this.byteLength = init.data.byteLength || init.data.length;
                }
            };
        });

        afterEach(function () {
            if (decoder) {
                decoder.dispose();
                decoder = null;
            }
            globalThis.VideoDecoder = origVideoDecoder;
            globalThis.EncodedVideoChunk = origEncodedVideoChunk;
            clock.restore();
        });

        function createMockRfb(streamMode = encodings.pseudoEncodingStreamingModeAVCSW) {
            const events = [];
            return {
                gop: 60,
                streamMode,
                events,
                _requestFullRefresh: sinon.spy(),
                dispatchEvent(evt) {
                    events.push(evt.type);
                    return true;
                },
            };
        }

        function createMockDisplay() {
            return {
                _screens: [{}, {}],
                dummyRect: sinon.spy(),
                clearRect: sinon.spy(),
                videoFrameRect: sinon.spy(),
            };
        }

        function withRealDisplay(fn) {
            const host = document.createElement('div');
            const canvas = document.createElement('canvas');
            host.appendChild(canvas);
            document.body.appendChild(host);

            let realDisplay;
            try {
                realDisplay = new Display(canvas);
                realDisplay.resize(800, 600);
                fn(realDisplay);
            } finally {
                if (realDisplay) {
                    realDisplay.dispose();
                }
                if (host.parentNode) {
                    host.parentNode.removeChild(host);
                }
            }
        }

        it('records enqueuedAt and recovers on 1500ms silent stall with prefer-software and full refresh', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            const sock1 = createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 }));
            expect(decoder.decodeRect(0, 0, 800, 600, sock1, display, 24, 1)).to.equal(true);
            expect(decoderInstances).to.have.lengthOf(1);
            const firstDecoder = decoderInstances[0];
            expect(firstDecoder.configureCalls[0].hardwareAcceleration).to.equal('no-preference');

            clock.tick(200);
            const sock2 = createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 }));
            expect(decoder.decodeRect(0, 0, 800, 600, sock2, display, 24, 2)).to.equal(true);

            expect(decoder._timestampMap.size).to.equal(2);
            const entries = Array.from(decoder._timestampMap.values());
            expect(entries[0].enqueuedAt).to.equal(0);
            expect(entries[1].enqueuedAt).to.equal(200);
            expect(decoder._watchdogTimer).to.not.equal(null);

            // Just before 1500ms timeout of oldest entry: no recovery yet
            clock.tick(1299);
            expect(decoderInstances).to.have.lengthOf(1);
            expect(rfb._requestFullRefresh.callCount).to.equal(0);

            // At 1500ms total elapsed since first entry: watchdog resets decoder
            clock.tick(1);
            expect(firstDecoder.closeCalls).to.equal(1);
            expect(firstDecoder.state).to.equal('closed');
            expect(decoderInstances).to.have.lengthOf(2);

            const secondDecoder = decoderInstances[1];
            expect(secondDecoder.configureCalls).to.have.lengthOf(1);
            expect(secondDecoder.configureCalls[0].hardwareAcceleration).to.equal('prefer-software');
            expect(decoder._decoders.get(0).needKeyFrame).to.equal(true);
            expect(decoder._timestampMap.size).to.equal(0);
            expect(decoder._watchdogTimer).to.equal(null);
            expect(display.dummyRect.callCount).to.equal(2);
            expect(rfb._requestFullRefresh.callCount).to.equal(1);

            // Subsequent keyframe arrives and clears needKeyFrame cleanly
            const sock3 = createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 }));
            expect(decoder.decodeRect(0, 0, 800, 600, sock3, display, 24, 3)).to.equal(true);
            expect(secondDecoder.decodeCalls).to.have.lengthOf(1);
            expect(decoder._decoders.get(0).needKeyFrame).to.equal(false);
        });

        it('keeps NVENC prefer-software special case and retries with exponential backoff on repeated stalls', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCNVENC);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            const sock1 = createMockSock(makeKasmVideoRectBytes({
                streamMode: encodings.pseudoEncodingStreamingModeAVCNVENC,
                keyFrame: 1,
            }));
            expect(decoder.decodeRect(0, 0, 800, 600, sock1, display, 24, 1)).to.equal(true);
            expect(decoderInstances[0].configureCalls[0].hardwareAcceleration).to.equal('prefer-software');

            // 1st stall in AVCNVENC (already software): resets at 1500ms, next backoff = 3000ms
            clock.tick(1500);
            expect(decoderInstances).to.have.lengthOf(2);
            expect(decoderInstances[1].configureCalls[0].hardwareAcceleration).to.equal('prefer-software');
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(1);
            expect(rfb.events).to.deep.equal([]);

            // 2nd stall waits 3000ms (does not fire at 1500ms) and stays in H.264 rather than imagemode
            const sock2 = createMockSock(makeKasmVideoRectBytes({
                streamMode: encodings.pseudoEncodingStreamingModeAVCNVENC,
                keyFrame: 1,
            }));
            expect(decoder.decodeRect(0, 0, 800, 600, sock2, display, 24, 2)).to.equal(true);
            clock.tick(1500);
            expect(decoderInstances).to.have.lengthOf(2);
            clock.tick(1500);
            expect(decoderInstances).to.have.lengthOf(3);
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(2);
            expect(rfb.events).to.deep.equal([]);
        });

        it('isolates stall recovery to the stalled screen without affecting healthy sibling screens', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            // Screen 0 at t=0, Screen 1 at t=1000
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ screenId: 0, keyFrame: 1 })), display, 24, 1)).to.equal(true);
            clock.tick(1000);
            expect(decoder.decodeRect(800, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ screenId: 1, keyFrame: 1 })), display, 24, 2)).to.equal(true);

            // At t=1500, only Screen 0 is >= 1500ms old
            clock.tick(500);
            expect(decoderInstances[0].closeCalls).to.equal(1);
            expect(decoderInstances[1].closeCalls).to.equal(0);
            expect(decoder._decoders.get(0).preferSoftware).to.equal(true);
            expect(decoder._decoders.get(1).preferSoftware).to.equal(false);
            expect(decoder._timestampMap.size).to.equal(1);
            const remainingMeta = Array.from(decoder._timestampMap.values())[0];
            expect(remainingMeta.screenId).to.equal(1);
            expect(decoder._watchdogTimer).to.not.equal(null);

            // At t=2500, rescheduled watchdog recovers Screen 1
            clock.tick(1000);
            expect(decoderInstances[1].closeCalls).to.equal(1);
            expect(decoder._decoders.get(1).preferSoftware).to.equal(true);
            expect(decoder._timestampMap.size).to.equal(0);
            expect(decoder._watchdogTimer).to.equal(null);
        });

        it('keeps KasmVideo stall recovery active on fallback screens when sibling screens use WebRTC', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            rfb._webrtc = {
                _webrtcScreens: new Map([[0, { live: { state: 'closed' }, pending: { state: 'connecting' } }]]),
            };
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            // Screen 1 uses KasmVideo while Screen 0 has active pending WebRTC (closed live + connecting pending)
            expect(decoder.decodeRect(800, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ screenId: 1, keyFrame: 1 })), display, 24, 1)).to.equal(true);
            clock.tick(1500);

            expect(decoderInstances[0].closeCalls).to.equal(1);
            expect(decoder._decoders.get(1).preferSoftware).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(1);

            // _skipRect on WebRTC screen 0 pushes dummy placeholder rather than clearRect
            const skipSock = createMockSock(new Uint8Array([0, 0x00]));
            expect(decoder.decodeRect(0, 0, 800, 600, skipSock, display, 24, 2)).to.equal(true);
            expect(display.clearRect.callCount).to.equal(0);
            expect(display.dummyRect.callCount).to.equal(2);

            // If Screen 1 subsequently activates WebRTC while it has a pending chunk, _checkStalledDecoders tears down Screen 1 cleanly
            expect(decoder.decodeRect(800, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ screenId: 1, keyFrame: 1 })), display, 24, 3)).to.equal(true);
            rfb._webrtc._webrtcScreens.set(1, { live: { state: 'connected' }, pending: null });
            clock.tick(1500);
            expect(decoder._decoders.has(1)).to.equal(false);
            expect(decoder._timestampMap.size).to.equal(0);

            // Orphaned timestamp without a decoder entry is also drained after STALL_TIMEOUT_MS
            decoder._timestampMap.set(999, { screenId: 2, frameId: 4, x: 0, y: 0, width: 800, height: 600, enqueuedAt: performance.now() });
            decoder._scheduleWatchdog();
            clock.tick(1500);
            expect(decoder._timestampMap.size).to.equal(0);
        });

        it('does not insert orphan slots into Display._asyncFrameQueue if Display.clear() ran before stall drain', function () {
            withRealDisplay((realDisplay) => {
                const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
                decoder = new KasmVideoDecoder(rfb, realDisplay);

                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), realDisplay, 24, 1)).to.equal(true);
                realDisplay.flip(1, 2);
                realDisplay.clear();

                // Stall fires after Display.clear() -> queue must stay completely empty
                clock.tick(1500);
                for (const slot of realDisplay._asyncFrameQueue) {
                    expect(slot[0]).to.equal(0);
                    expect(slot[2]).to.have.lengthOf(0);
                }
            });
        });

        function withMockedRFB(fn) {
            const host = document.createElement('div');
            const keyboardInput = document.createElement('textarea');
            document.body.appendChild(host);
            let rfb;
            try {
                rfb = new RFB(host, keyboardInput, 'ws://localhost:6080', { shared: true });
                fn(rfb);
            } finally {
                rfb?._disconnect();
                if (host.parentNode) {
                    host.parentNode.removeChild(host);
                }
            }
        }

        it('disposes decoders in RFB._disconnect and ignores _requestFullRefresh when disconnected', function () {
            withMockedRFB((rfb) => {
                rfb._streamMode = encodings.pseudoEncodingStreamingModeAVCSW;
                const kasmDecoder = rfb._decoders[encodings.encodingKasmVideo];
                const display = rfb._display;
                expect(kasmDecoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 1)).to.equal(true);
                expect(kasmDecoder._watchdogTimer).to.not.equal(null);

                const prevSent = rfb._sock._sQlen;
                rfb._requestFullRefresh();
                expect(rfb._sock._sQlen).to.equal(prevSent);

                rfb._disconnect();
                expect(kasmDecoder._disposed).to.equal(true);
                expect(kasmDecoder._watchdogTimer).to.equal(null);
                expect(kasmDecoder._decoders.size).to.equal(0);
                expect(kasmDecoder._timestampMap.size).to.equal(0);
            });
        });

        it('hides video layer and resets KasmVideoDecoder when RFB.streamMode switches to JpegWebp on an idle session', function () {
            withMockedRFB((rfb) => {
                rfb._streamMode = encodings.pseudoEncodingStreamingModeAVCSW;
                rfb._display.hideVideoLayer = sinon.spy();
                const kasmDecoder = rfb._decoders[encodings.encodingKasmVideo];
                expect(kasmDecoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), rfb._display, 24, 1)).to.equal(true);
                expect(kasmDecoder._decoders.size).to.equal(1);

                rfb.streamMode = encodings.pseudoEncodingStreamingModeJpegWebp;
                expect(rfb._display.hideVideoLayer.callCount).to.equal(1);
                expect(kasmDecoder._decoders.size).to.equal(0);
                expect(kasmDecoder._timestampMap.size).to.equal(0);
                expect(kasmDecoder._watchdogTimer).to.equal(null);
            });
        });

        it('recovers immediately when decodeQueueSize exceeds 16 and backs off software H.264 retries (1500 -> 3000 -> 6000 -> 12000 ms)', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            // Initial keyframe (no-preference)
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 1)).to.equal(true);

            // Push 16 delta frames without output -> total decodeQueueSize becomes 17 (> 16)
            for (let i = 2; i <= 17; i++) {
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, i)).to.equal(true);
            }

            // Immediate stall recovery switched to prefer-software without waiting 1500ms
            expect(decoderInstances).to.have.lengthOf(2);
            expect(decoderInstances[0].closeCalls).to.equal(1);
            expect(decoderInstances[1].configureCalls[0].hardwareAcceleration).to.equal('prefer-software');
            expect(decoder._timestampMap.size).to.equal(0);
            expect(display.dummyRect.callCount).to.equal(17);
            expect(rfb._requestFullRefresh.callCount).to.equal(1);

            // Software stall #1 fires at 1500ms, raising backoff to 3000ms
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 18)).to.equal(true);
            clock.tick(1500);
            expect(decoderInstances).to.have.lengthOf(3);
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(1);
            expect(rfb.events).to.deep.equal([]);

            // Software stall #2 backs off to 3000ms, raising backoff to 6000ms
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 19)).to.equal(true);
            clock.tick(2999);
            expect(decoderInstances).to.have.lengthOf(3);
            clock.tick(1);
            expect(decoderInstances).to.have.lengthOf(4);
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(2);
            expect(rfb.events).to.deep.equal([]);

            // Software stall #3 backs off to 6000ms, raising backoff to 12000ms (cap)
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 20)).to.equal(true);
            clock.tick(5999);
            expect(decoderInstances).to.have.lengthOf(4);
            clock.tick(1);
            expect(decoderInstances).to.have.lengthOf(5);
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(3);
            expect(rfb.events).to.deep.equal([]);

            // Software stall #4 & #5 stay capped at 12000ms and never trigger imagemode
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 21)).to.equal(true);
            clock.tick(11999);
            expect(decoderInstances).to.have.lengthOf(5);
            clock.tick(1);
            expect(decoderInstances).to.have.lengthOf(6);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 22)).to.equal(true);
            clock.tick(12000);
            expect(decoderInstances).to.have.lengthOf(7);
            expect(rfb.events).to.deep.equal([]);
        });

        it('resets softwareStallCount after healthy decoded frames and clears watchdog timer on dispose', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            // First stall -> prefer-software
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 1)).to.equal(true);
            clock.tick(1500);
            expect(decoderInstances).to.have.lengthOf(2);

            // Software stall #1 -> softwareStallCount becomes 1
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 2)).to.equal(true);
            clock.tick(1500);
            expect(decoderInstances).to.have.lengthOf(3);
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(1);

            // Emit 10 healthy frames -> softwareStallCount resets to 0 while keeping preferSoftware=true
            for (let i = 0; i < 10; i++) {
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: i === 0 ? 1 : 0 })), display, 24, 3 + i)).to.equal(true);
                decoderInstances[2].emitOutput(decoder._timestamp);
            }
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(0);
            expect(decoder._decoders.get(0).preferSoftware).to.equal(true);
            expect(decoder._watchdogTimer).to.equal(null);

            // A subsequent software stall resets decoder rather than immediately switching to imagemode
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 13)).to.equal(true);
            expect(decoder._watchdogTimer).to.not.equal(null);
            clock.tick(1500);
            expect(decoderInstances).to.have.lengthOf(4);
            expect(rfb.events).to.deep.equal([]);

            // Pending frame + dispose clears timer without triggering stall recovery
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 14)).to.equal(true);
            expect(decoder._watchdogTimer).to.not.equal(null);
            decoder.dispose();
            expect(decoder._watchdogTimer).to.equal(null);
            clock.tick(2000);
            expect(decoderInstances).to.have.lengthOf(4);
            expect(rfb.events).to.deep.equal([]);
        });

        it('keeps Display._asyncFrameQueue balanced on synchronous decodeQueueSize > 16 recovery before flip()', function () {
            withRealDisplay((realDisplay) => {
                const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
                decoder = new KasmVideoDecoder(rfb, realDisplay);

                // Push 16 frames (with flip) then 17th frame (decodeRect BEFORE flip, matching RFB wire order)
                for (let frameId = 1; frameId <= 16; frameId++) {
                    const sock = createMockSock(makeKasmVideoRectBytes({ keyFrame: frameId === 1 ? 1 : 0 }));
                    expect(decoder.decodeRect(0, 0, 800, 600, sock, realDisplay, 24, frameId)).to.equal(true);
                    realDisplay.flip(frameId, 2);
                    if (realDisplay.pending()) {
                        realDisplay.flush();
                    }
                }

                // Frame 17 triggers decodeQueueSize > 16 before flip(17, 2) arrives
                const droppedBefore17 = realDisplay._droppedRects;
                const sock17 = createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 }));
                expect(decoder.decodeRect(0, 0, 800, 600, sock17, realDisplay, 24, 17)).to.equal(true);
                realDisplay.flip(17, 2);

                clock.tick(100);
                expect(realDisplay.pending()).to.equal(false);
                for (const slot of realDisplay._asyncFrameQueue) {
                    expect(slot[0]).to.equal(0);
                }
                expect(realDisplay._droppedRects).to.equal(droppedBefore17);
            });
        });

        it('handles incoming decodeRect in JpegWebp mode, stale decoder callbacks, and decode/configure errors cleanly', function () {
            withRealDisplay((realDisplay) => {
                const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
                decoder = new KasmVideoDecoder(rfb, realDisplay);

                // Enqueue a frame, then switch to JpegWebp before trailing video rect arrives
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), realDisplay, 24, 1)).to.equal(true);
                realDisplay.flip(1, 2);
                const firstDecoder = decoderInstances[0];

                rfb.streamMode = encodings.pseudoEncodingStreamingModeJpegWebp;
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), realDisplay, 24, 2)).to.equal(true);
                realDisplay.flip(2, 2);
                clock.tick(100);
                expect(decoder._decoders.size).to.equal(0);
                expect(decoder._timestampMap.size).to.equal(0);
                expect(rfb.events).to.deep.equal([]);
                expect(realDisplay._droppedRects).to.equal(0);

                // Stale output/error from replaced decoder must be ignored
                rfb.streamMode = encodings.pseudoEncodingStreamingModeAVCSW;
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), realDisplay, 24, 3)).to.equal(true);
                realDisplay.flip(3, 2);
                const staleFrame = firstDecoder.emitOutput(1);
                expect(staleFrame.closed).to.equal(true);
                firstDecoder._init.error(new Error('stale error'));
                expect(rfb.events).to.deep.equal([]);

                // Active decoder error triggers imagemode and keeps queue balanced
                const activeDecoder = decoderInstances[1];
                activeDecoder._init.error(new Error('fatal hw error'));
                expect(rfb.events).to.deep.equal(['imagemode']);
                clock.tick(100);
                expect(realDisplay.pending()).to.equal(false);

                // Synchronous decode() throw triggers imagemode and balances current frame
                rfb.events.length = 0;
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), realDisplay, 24, 4)).to.equal(true);
                realDisplay.flip(4, 2);
                decoderInstances[2].decode = () => { throw new Error('sync decode fail'); };
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), realDisplay, 24, 5)).to.equal(true);
                realDisplay.flip(5, 2);
                expect(rfb.events).to.deep.equal(['imagemode']);
                clock.tick(100);
                expect(realDisplay._droppedRects).to.equal(0);

                // Synchronous configure() throw triggers imagemode and balances current frame
                rfb.events.length = 0;
                const origProtoConfigure = globalThis.VideoDecoder.prototype.configure;
                globalThis.VideoDecoder.prototype.configure = () => { throw new Error('bad config'); };
                try {
                    expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), realDisplay, 24, 6)).to.equal(true);
                    realDisplay.flip(6, 2);
                    expect(rfb.events).to.deep.equal(['imagemode']);
                    clock.tick(100);
                    expect(realDisplay._droppedRects).to.equal(0);
                } finally {
                    globalThis.VideoDecoder.prototype.configure = origProtoConfigure;
                }
            });
        });

        it('resets per-screen stall state on codec switch and stops watchdog when switching to JpegWebp', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            // Stall once in AVC -> preferSoftware=true
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ codecCtl: 0x01, keyFrame: 1 })), display, 24, 1)).to.equal(true);
            clock.tick(1500);
            expect(decoder._decoders.get(0).preferSoftware).to.equal(true);

            // Switch to HEVC keyframe -> resets preferSoftware and softwareStallCount
            rfb.streamMode = encodings.pseudoEncodingStreamingModeHEVCSW;
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({
                codecCtl: 0x02,
                streamMode: encodings.pseudoEncodingStreamingModeHEVCSW,
                keyFrame: 1,
            })), display, 24, 2)).to.equal(true);
            expect(decoder._decoders.get(0).preferSoftware).to.equal(false);
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(0);

            // Switch to JpegWebp -> watchdog must not fire imagemode or request video refresh
            rfb.streamMode = encodings.pseudoEncodingStreamingModeJpegWebp;
            const refreshesBefore = rfb._requestFullRefresh.callCount;
            clock.tick(1500);
            expect(decoder._decoders.size).to.equal(0);
            expect(decoder._timestampMap.size).to.equal(0);
            expect(rfb.events).to.deep.equal([]);
            expect(rfb._requestFullRefresh.callCount).to.equal(refreshesBefore);
        });

        it('preserves software fallback state when VideoDecoder transitions to closed synchronously', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 1)).to.equal(true);
            decoderInstances[0].state = 'closed';

            // Next rect sees state==='closed' -> recovers to prefer-software instead of resetting metadata
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 2)).to.equal(true);
            expect(decoderInstances).to.have.lengthOf(2);
            expect(decoderInstances[1].configureCalls[0].hardwareAcceleration).to.equal('prefer-software');
            expect(decoder._decoders.get(0).preferSoftware).to.equal(true);
        });

        it('keeps Display._asyncFrameQueue rect counts balanced across stall reset and renders next keyframe', function () {
            withRealDisplay((realDisplay) => {
                const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
                decoder = new KasmVideoDecoder(rfb, realDisplay);

                // Simulate RFB frames 1..3 (each frame has rect_cnt = 2: 1 video rect + 1 LastRect flip)
                for (let frameId = 1; frameId <= 3; frameId++) {
                    const sock = createMockSock(makeKasmVideoRectBytes({ keyFrame: frameId === 1 ? 1 : 0 }));
                    expect(decoder.decodeRect(0, 0, 800, 600, sock, realDisplay, 24, frameId)).to.equal(true);
                    realDisplay.flip(frameId, 2);
                }

                // All 3 queue slots are occupied waiting on VideoDecoder output
                expect(realDisplay.pending()).to.equal(true);
                expect(realDisplay._asyncFrameQueue[0][0]).to.equal(1);
                expect(realDisplay._asyncFrameQueue[0][2]).to.have.lengthOf(1);
                expect(realDisplay._asyncFrameQueue[0][3]).to.equal(false);

                // Trigger 1500ms watchdog reset -> drains pending timestamps via dummyRect
                clock.tick(1500);

                expect(decoder._timestampMap.size).to.equal(0);
                // Every queued frame reached rect_cnt=2 and was marked ready
                for (const slot of realDisplay._asyncFrameQueue) {
                    if (slot[0] !== 0) {
                        expect(slot[2]).to.have.lengthOf(slot[1]);
                        expect(slot[3]).to.equal(true);
                    }
                }

                // Advancing animation frames drains all 3 balanced frames automatically with zero dropped rects
                clock.tick(100);
                expect(realDisplay.pending()).to.equal(false);
                for (const slot of realDisplay._asyncFrameQueue) {
                    expect(slot[0]).to.equal(0);
                }
                expect(realDisplay._droppedRects).to.equal(0);

                // Subsequent keyframe decodes and emits frame into Display slot 0
                const sock4 = createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 }));
                expect(decoder.decodeRect(0, 0, 800, 600, sock4, realDisplay, 24, 4)).to.equal(true);
                realDisplay.flip(4, 2);
                const ts = decoder._timestamp;
                const emitted = decoderInstances[1].emitOutput(ts, 800, 600);
                expect(realDisplay._asyncFrameQueue[0][0]).to.equal(4);
                expect(realDisplay._asyncFrameQueue[0][2]).to.have.lengthOf(2);
                expect(realDisplay._asyncFrameQueue[0][3]).to.equal(true);
                expect(emitted.closed).to.equal(false);
                clock.tick(20);
                expect(emitted.closed).to.equal(true);
            });
        });

        it('throttles _requestFullRefresh to <= 1 per 250ms when dropping non-keyframes for needKeyFrame or codecChanged', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            // First frame is a delta before any keyframe (needKeyFrame + codecChanged)
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 1)).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(1);
            expect(display.dummyRect.callCount).to.equal(1);

            // Rapid delta frames within 250ms are throttled
            clock.tick(50);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 2)).to.equal(true);
            clock.tick(100);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 3)).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(1);
            expect(display.dummyRect.callCount).to.equal(3);

            // After 250ms window passes, next dropped delta triggers another refresh
            clock.tick(100);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 4)).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(2);
            expect(display.dummyRect.callCount).to.equal(4);

            // Feed a keyframe to configure & clear needKeyFrame, then advance 300ms and change streamMode (codecChanged)
            clock.tick(300);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 5)).to.equal(true);
            decoderInstances[0].emitOutput(decoder._timestamp);

            rfb.streamMode = encodings.pseudoEncodingStreamingModeAVCNVENC;
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 6)).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(3);
            clock.tick(100);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 7)).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(3);
            clock.tick(150);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 8)).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(4);

            // Configure with matching codec, trigger a stall reset (needKeyFrame=true, codecChanged=false),
            // and verify dropped delta frames hit screen.needKeyFrame with 250ms throttling
            clock.tick(300);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({
                streamMode: encodings.pseudoEncodingStreamingModeAVCNVENC,
                keyFrame: 1,
            })), display, 24, 9)).to.equal(true);
            clock.tick(1500);
            const refreshesAfterReset = rfb._requestFullRefresh.callCount;
            expect(decoder._decoders.get(0).needKeyFrame).to.equal(true);

            // Within 250ms of stall reset refresh: throttled
            clock.tick(100);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({
                streamMode: encodings.pseudoEncodingStreamingModeAVCNVENC,
                keyFrame: 0,
            })), display, 24, 10)).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(refreshesAfterReset);

            // After 250ms window: screen.needKeyFrame triggers refresh
            clock.tick(150);
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({
                streamMode: encodings.pseudoEncodingStreamingModeAVCNVENC,
                keyFrame: 0,
            })), display, 24, 11)).to.equal(true);
            expect(rfb._requestFullRefresh.callCount).to.equal(refreshesAfterReset + 1);
        });

        it('tightens watchdog deadline when healthy frames reset backoff or a shorter-timeout screen enqueues', function () {
            const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
            const display = createMockDisplay();
            decoder = new KasmVideoDecoder(rfb, display);

            // Screen 0: keyframe + stall -> preferSoftware, then 3 software stalls -> 12000ms timeout
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 1)).to.equal(true);
            clock.tick(1500);
            for (let i = 0; i < 3; i++) {
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 2 + i)).to.equal(true);
                clock.tick(1500 * (2 ** i));
            }
            const screen0 = decoder._decoders.get(0);
            expect(screen0.softwareStallCount).to.equal(3);

            // Feed 9 healthy frames
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 1 })), display, 24, 10)).to.equal(true);
            decoderInstances[decoderInstances.length - 1].emitOutput(decoder._timestamp);
            for (let i = 0; i < 8; i++) {
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 11 + i)).to.equal(true);
                decoderInstances[decoderInstances.length - 1].emitOutput(decoder._timestamp);
            }
            expect(screen0.healthyFramesSinceStall).to.equal(9);

            // Pipeline frame 10 and frame 11 before frame 10 outputs (arms 12000ms watchdog)
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 20)).to.equal(true);
            const ts10 = decoder._timestamp;
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ keyFrame: 0 })), display, 24, 21)).to.equal(true);

            // Frame 10 outputs: resets softwareStallCount=0 while frame 11 is still queued -> must tighten deadline to 1500ms
            decoderInstances[decoderInstances.length - 1].emitOutput(ts10);
            expect(screen0.softwareStallCount).to.equal(0);

            const instancesBefore = decoderInstances.length;
            clock.tick(1500);
            expect(decoderInstances.length).to.equal(instancesBefore + 1);

            // Multi-screen: screen 0 at 3000ms timeout enqueues first, then screen 1 at 1500ms enqueues -> screen 1 recovers at 1500ms
            expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ screenId: 0, keyFrame: 1 })), display, 24, 30)).to.equal(true);
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(1); // 3000ms timeout now
            expect(decoder.decodeRect(800, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ screenId: 1, keyFrame: 1 })), display, 24, 31)).to.equal(true);
            const instancesBeforeMulti = decoderInstances.length;
            clock.tick(1500);
            expect(decoderInstances.length).to.equal(instancesBeforeMulti + 1);
            expect(decoder._decoders.get(1).preferSoftware).to.equal(true);
            expect(decoder._decoders.get(0).preferSoftware).to.equal(true);
            expect(decoder._decoders.get(0).softwareStallCount).to.equal(1);
        });

        it('preserves dummy placeholders for earlier rects in an in-progress multi-rect FBU during synchronous drain', function () {
            withRealDisplay((realDisplay) => {
                realDisplay.resize(1600, 600);
                const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
                decoder = new KasmVideoDecoder(rfb, realDisplay);

                // Simulate multi-rect FBU (frameId=77, 2 video rects + 1 flip rect = 3 total) before flip(77, 3) is called:
                // Rect 1 (screen 0) enters VideoDecoder; Rect 2 (screen 0) hits decodeQueueSize > 16 and triggers _recoverStalledScreen
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ screenId: 0, keyFrame: 1 })), realDisplay, 24, 77)).to.equal(true);
                decoderInstances[0].decodeQueueSize = 17;
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ screenId: 0, keyFrame: 0 })), realDisplay, 24, 77)).to.equal(true);

                // Both Rect 1 (drained from _timestampMap) and Rect 2 (dropped non-keyframe) must be queued for frameId 77
                const slot = realDisplay._asyncFrameQueue.find(f => f[0] === 77);
                expect(slot).to.exist;
                expect(slot[2].length).to.equal(2);
                realDisplay.flip(77, 3);
                realDisplay.flush(false);
                expect(realDisplay._droppedRects).to.equal(0);
            });
        });

        it('closes and neutralizes queued video_frame rects on Display.hideVideoLayer() so flush does not re-show WebGL', function () {
            withRealDisplay((realDisplay) => {
                const fakeWebglCanvas = document.createElement('canvas');
                const hideSpy = sinon.spy(() => { fakeWebglCanvas.style.display = 'none'; });
                const drawSpy = sinon.spy((frame) => {
                    fakeWebglCanvas.style.display = '';
                    frame?.close?.();
                });
                realDisplay._renderer = {
                    drawVideoFrame: drawSpy,
                    hideVideoLayer: hideSpy,
                    dispose: sinon.spy(),
                    resize: sinon.spy(),
                    clear: sinon.spy(),
                };

                const frame = { format: 'I420', close: sinon.spy() };
                realDisplay.videoFrameRect(0, frame, 55, 0, 0, 800, 600);
                realDisplay.flip(55, 1);

                realDisplay.hideVideoLayer();
                expect(hideSpy.callCount).to.equal(1);
                expect(frame.close.callCount).to.equal(1);
                expect(fakeWebglCanvas.style.display).to.equal('none');

                realDisplay.flush(false);
                expect(drawSpy.callCount).to.equal(0);
                expect(fakeWebglCanvas.style.display).to.equal('none');
            });
        });

        it('notifies secondary encodedFramePort on hideVideoLayer and handles hide_video_layer on secondary Display', function () {
            withRealDisplay((realDisplay) => {
                const port = { postMessage: sinon.spy() };
                realDisplay._screens = [{}, { x: 800, y: 0, encodedFramePort: port }];
                const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
                decoder = new KasmVideoDecoder(rfb, realDisplay);

                decoder.reset();
                expect(port.postMessage.callCount).to.equal(1);
                expect(port.postMessage.firstCall.args[0]).to.deep.equal({ type: 'hide_video_layer' });

                // Secondary Display handling hide_video_layer
                const hideSpy = sinon.spy();
                realDisplay._renderer = {
                    hideVideoLayer: hideSpy,
                    dispose: sinon.spy(),
                    resize: sinon.spy(),
                    clear: sinon.spy(),
                };
                const fakeLocal = { state: 'configured', close: sinon.spy() };
                realDisplay._localDecoder = fakeLocal;
                realDisplay._localDecoderMeta.set(1, { x: 0, y: 0, width: 100, height: 100, frameId: 1 });

                realDisplay._handleEncodedFrame({ data: { type: 'hide_video_layer' } });
                expect(fakeLocal.close.callCount).to.equal(1);
                expect(realDisplay._localDecoder).to.equal(null);
                expect(realDisplay._localDecoderMeta.size).to.equal(0);
                expect(realDisplay._localDecoderNeedKey).to.equal(true);
                expect(hideSpy.callCount).to.equal(1);

                // Already-closed _localDecoder must not throw
                realDisplay._localDecoder = { state: 'closed', close: sinon.spy(() => { throw new Error('already closed'); }) };
                realDisplay._handleEncodedFrame({ data: { type: 'hide_video_layer' } });
                expect(realDisplay._localDecoder).to.equal(null);
            });
        });

        it('reconfigures stalled screen directly on new codec/size keyframe and preserves _FBU in-progress placeholders', function () {
            withRealDisplay((realDisplay) => {
                const rfb = createMockRfb(encodings.pseudoEncodingStreamingModeAVCSW);
                rfb._FBU = { rects: 2, ['frame_id']: 88 };
                decoder = new KasmVideoDecoder(rfb, realDisplay);

                // Enqueue rect 1 of in-progress FBU 88 (codec 1, 800x600)
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ codecCtl: 0x01, keyFrame: 1 })), realDisplay, 24, 88)).to.equal(true);
                // reset() while FBU 88 has not flipped yet must still enqueue placeholder via _FBU fallback
                decoder.reset();
                const slot88 = realDisplay._asyncFrameQueue.find(f => f[0] === 88);
                expect(slot88).to.exist;
                expect(slot88[2].length).to.equal(1);

                // Stalled screen on preferSoftware receiving a resolution-only keyframe must preserve preferSoftware & softwareStallCount
                rfb._FBU = { rects: 0, ['frame_id']: 0 };
                expect(decoder.decodeRect(0, 0, 800, 600, createMockSock(makeKasmVideoRectBytes({ codecCtl: 0x01, keyFrame: 1 })), realDisplay, 24, 89)).to.equal(true);
                realDisplay.flip(89, 2);
                clock.tick(1500);
                expect(decoder._decoders.get(0).preferSoftware).to.equal(true);
                decoder._decoders.get(0).softwareStallCount = 2;
                decoderInstances[decoderInstances.length - 1].state = 'closed';

                expect(decoder.decodeRect(0, 0, 1024, 768, createMockSock(makeKasmVideoRectBytes({ codecCtl: 0x01, keyFrame: 1 })), realDisplay, 24, 90)).to.equal(true);
                realDisplay.flip(90, 2);
                const resizeDec = decoderInstances[decoderInstances.length - 1];
                expect(resizeDec.configureCalls.length).to.equal(1);
                expect(resizeDec.configureCalls[0].hardwareAcceleration).to.equal('prefer-software');
                expect(decoder._decoders.get(0).preferSoftware).to.equal(true);
                expect(decoder._decoders.get(0).softwareStallCount).to.equal(2);

                // Stalled screen receiving a keyframe for a new codec must NOT configure the stale codec
                resizeDec.state = 'closed';
                const refreshesBefore = rfb._requestFullRefresh.callCount;
                expect(decoder.decodeRect(0, 0, 1280, 720, createMockSock(makeKasmVideoRectBytes({ codecCtl: 0x02, keyFrame: 1 })), realDisplay, 24, 91)).to.equal(true);
                realDisplay.flip(91, 2);
                const newDec = decoderInstances[decoderInstances.length - 1];
                expect(newDec.configureCalls.length).to.equal(1);
                expect(newDec.configureCalls[0].displayAspectWidth).to.equal(1280);
                expect(decoder._decoders.get(0).preferSoftware).to.equal(false);
                expect(decoder._decoders.get(0).softwareStallCount).to.equal(0);
                expect(rfb.events).to.not.include('imagemode');
                expect(rfb._requestFullRefresh.callCount).to.equal(refreshesBefore);
            });
        });
    });

    describe('WebGLRenderer context lost and restored handling', function () {
        function createMockGL() {
            let lost = false;
            return {
                VERTEX_SHADER: 0x8b31,
                FRAGMENT_SHADER: 0x8b30,
                LINK_STATUS: 0x8b82,
                COMPILE_STATUS: 0x8b81,
                ARRAY_BUFFER: 0x8892,
                STATIC_DRAW: 0x88e4,
                FLOAT: 0x1406,
                TEXTURE_2D: 0x0de1,
                TEXTURE_MAG_FILTER: 0x2800,
                TEXTURE_MIN_FILTER: 0x2801,
                TEXTURE_WRAP_S: 0x2802,
                TEXTURE_WRAP_T: 0x2803,
                LINEAR: 0x2601,
                CLAMP_TO_EDGE: 0x812f,
                DEPTH_TEST: 0x0b71,
                STENCIL_TEST: 0x0b90,
                DITHER: 0x0bd0,
                BLEND: 0x0be2,
                RGBA: 0x1908,
                UNSIGNED_BYTE: 0x1401,
                TRIANGLE_FAN: 0x0006,
                VERSION: 0x1f02,
                RED_BITS: 0x0d52,
                GREEN_BITS: 0x0d53,
                BLUE_BITS: 0x0d54,
                ALPHA_BITS: 0x0d55,
                DEPTH_BITS: 0x0d56,
                STENCIL_BITS: 0x0d57,
                SHADING_LANGUAGE_VERSION: 0x8b8c,
                VENDOR: 0x1f00,
                RENDERER: 0x1f01,
                MAX_TEXTURE_SIZE: 0x0d33,
                MAX_VERTEX_ATTRIBS: 0x8869,
                setLost(value) {
                    lost = value;
                },
                isContextLost() {
                    return lost;
                },
                getParameter() { return 'mock'; },
                getSupportedExtensions() { return []; },
                createShader() { return {}; },
                shaderSource() {},
                compileShader() {},
                getShaderParameter() { return true; },
                getShaderInfoLog() { return ''; },
                deleteShader() {},
                createProgram: sinon.spy(() => ({})),
                attachShader() {},
                linkProgram() {},
                getProgramParameter() { return true; },
                getProgramInfoLog() { return ''; },
                useProgram() {},
                deleteProgram() {},
                createBuffer: sinon.spy(() => ({})),
                bindBuffer() {},
                bufferData() {},
                deleteBuffer() {},
                getAttribLocation() { return 0; },
                vertexAttribPointer() {},
                enableVertexAttribArray() {},
                createTexture: sinon.spy(() => ({})),
                bindTexture() {},
                texParameteri() {},
                deleteTexture() {},
                disable() {},
                viewport: sinon.spy(),
                texImage2D: sinon.spy(),
                drawArrays: sinon.spy(),
            };
        }

        let host;
        let targetCanvas;
        let webglCanvas;
        let mockGl;
        let mockCanvas2D;
        let renderer;

        beforeEach(function () {
            host = document.createElement('div');
            targetCanvas = document.createElement('canvas');
            targetCanvas.width = 800;
            targetCanvas.height = 600;
            webglCanvas = document.createElement('canvas');
            host.appendChild(targetCanvas);
            host.appendChild(webglCanvas);
            document.body.appendChild(host);

            mockGl = createMockGL();
            mockCanvas2D = {
                _target: targetCanvas,
                width: 800,
                height: 600,
                drawVideoFrame: sinon.spy((frame) => { frame.close(); }),
                dispose: sinon.spy(),
            };
            renderer = new WebGLRenderer(mockCanvas2D, mockGl, webglCanvas);
        });

        afterEach(function () {
            if (renderer) {
                renderer.dispose();
                renderer = null;
            }
            if (host?.parentNode) {
                host.parentNode.removeChild(host);
            }
        });

        it('prevents default on webglcontextlost, falls back to canvas2D while lost, and re-initializes on webglcontextrestored', function () {
            const makeFrame = () => ({ close: sinon.spy() });

            // Initial WebGL draw works and caches canvas dimensions
            const frame1 = makeFrame();
            renderer.drawVideoFrame(frame1, 0, 0, 800, 600);
            expect(mockGl.texImage2D.callCount).to.equal(1);
            expect(mockGl.drawArrays.callCount).to.equal(1);
            expect(frame1.close.callCount).to.equal(1);
            expect(renderer._lastWidth).to.equal(800);
            expect(renderer._lastHeight).to.equal(600);

            // Context lost event must call preventDefault() and route frames to canvas2D
            mockGl.setLost(true);
            const lostEvent = new Event('webglcontextlost', { cancelable: true });
            webglCanvas.dispatchEvent(lostEvent);
            expect(lostEvent.defaultPrevented).to.equal(true);
            expect(webglCanvas.style.display).to.equal('none');
            expect(renderer._lastWidth).to.equal(0);
            expect(renderer._lastHeight).to.equal(0);

            const frame2 = makeFrame();
            renderer.drawVideoFrame(frame2, 0, 0, 800, 600);
            expect(mockCanvas2D.drawVideoFrame.callCount).to.equal(1);
            expect(mockCanvas2D.drawVideoFrame).to.have.been.calledWith(frame2, 0, 0, 800, 600);
            expect(mockGl.texImage2D.callCount).to.equal(1);
            expect(mockGl.drawArrays.callCount).to.equal(1);
            expect(frame2.close.callCount).to.equal(1);

            // Context restored event re-initializes shaders/buffers/textures and resets cached sizes
            const programsBefore = mockGl.createProgram.callCount;
            const buffersBefore = mockGl.createBuffer.callCount;
            const texturesBefore = mockGl.createTexture.callCount;
            mockGl.setLost(false);
            webglCanvas.dispatchEvent(new Event('webglcontextrestored'));

            expect(mockGl.createProgram.callCount).to.equal(programsBefore + 1);
            expect(mockGl.createBuffer.callCount).to.equal(buffersBefore + 1);
            expect(mockGl.createTexture.callCount).to.equal(texturesBefore + 1);
            expect(renderer._lastWidth).to.equal(0);
            expect(renderer._lastHeight).to.equal(0);

            // Next WebGL draw resizes viewport, uploads texture, draws quad, and restores canvas visibility
            const frame3 = makeFrame();
            renderer.drawVideoFrame(frame3, 0, 0, 800, 600);
            expect(mockGl.texImage2D.callCount).to.equal(2);
            expect(mockGl.drawArrays.callCount).to.equal(2);
            expect(renderer._lastWidth).to.equal(800);
            expect(renderer._lastHeight).to.equal(600);
            expect(webglCanvas.style.display).to.equal('');
            expect(frame3.close.callCount).to.equal(1);

            // Failed restore keeps context marked lost and falls back to canvas2D
            mockGl.getProgramParameter = () => false;
            webglCanvas.dispatchEvent(new Event('webglcontextrestored'));
            expect(renderer._contextLost).to.equal(true);
            expect(webglCanvas.style.display).to.equal('none');

            const frame4 = makeFrame();
            renderer.drawVideoFrame(frame4, 0, 0, 800, 600);
            expect(mockCanvas2D.drawVideoFrame.callCount).to.equal(2);

            // Dispose removes context listeners
            const programsAfterDispose = mockGl.createProgram.callCount;
            renderer.dispose();
            renderer = null;
            mockGl.getProgramParameter = () => true;
            webglCanvas.dispatchEvent(new Event('webglcontextrestored'));
            expect(mockGl.createProgram.callCount).to.equal(programsAfterDispose);
        });

        it('hides webglCanvas and falls back to canvas2D if gl.isContextLost() is true at construction or without an event', function () {
            const lostGl = createMockGL();
            lostGl.setLost(true);
            const canvas2 = document.createElement('canvas');
            host.appendChild(canvas2);
            const lostRenderer = new WebGLRenderer(mockCanvas2D, lostGl, canvas2);
            try {
                expect(canvas2.style.display).to.equal('none');
                expect(lostGl.createProgram.callCount).to.equal(0);

                const frame = { close: sinon.spy() };
                lostRenderer.drawVideoFrame(frame, 0, 0, 800, 600);
                expect(mockCanvas2D.drawVideoFrame.callCount).to.equal(1);
                expect(frame.close.callCount).to.equal(1);
            } finally {
                lostRenderer.dispose();
            }

            // Context lost detected via gl.isContextLost() without DOM event
            mockGl.setLost(true);
            const frameNoEvent = { close: sinon.spy() };
            renderer.drawVideoFrame(frameNoEvent, 0, 0, 800, 600);
            expect(webglCanvas.style.display).to.equal('none');
            expect(mockCanvas2D.drawVideoFrame.callCount).to.equal(2);
            expect(frameNoEvent.close.callCount).to.equal(1);
        });

        it('draws fallback video frames at exact (x, y) using real Canvas2DRenderer and hides WebGL layer on hideVideoLayer', function () {
            if (renderer) {
                renderer.dispose();
                renderer = null;
            }
            const realBackbuffer = document.createElement('canvas');
            const realCanvas2D = new Canvas2DRenderer(targetCanvas, realBackbuffer);
            const dedicatedWebglCanvas = document.createElement('canvas');
            const dedicatedGl = createMockGL();
            host.appendChild(dedicatedWebglCanvas);
            const realCanvasRenderer = new WebGLRenderer(realCanvas2D, dedicatedGl, dedicatedWebglCanvas);
            try {
                // Draw initial WebGL frame so webglCanvas is visible and cached sizes are set
                const glFrame = document.createElement('canvas');
                glFrame.width = 40;
                glFrame.height = 30;
                glFrame.close = sinon.spy();
                realCanvasRenderer.drawVideoFrame(glFrame, 0, 0, 40, 30);
                expect(realCanvasRenderer._lastWidth).to.equal(800);

                // Context lost: draw a red 40x30 frame at offset (10, 20)
                dedicatedGl.setLost(true);
                dedicatedWebglCanvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
                const redFrame = document.createElement('canvas');
                redFrame.width = 40;
                redFrame.height = 30;
                const rctx = redFrame.getContext('2d');
                rctx.fillStyle = '#ff0000';
                rctx.fillRect(0, 0, 40, 30);
                redFrame.close = sinon.spy();

                realCanvasRenderer.drawVideoFrame(redFrame, 10, 20, 40, 30);
                expect(redFrame.close.callCount).to.equal(1);
                const pixel = targetCanvas.getContext('2d').getImageData(15, 25, 1, 1).data;
                expect(pixel[0]).to.equal(255);
                expect(pixel[1]).to.equal(0);
                expect(pixel[2]).to.equal(0);

                // Restore and then hideVideoLayer (e.g., on imagemode fallback)
                dedicatedGl.setLost(false);
                dedicatedWebglCanvas.dispatchEvent(new Event('webglcontextrestored'));
                const glFrame2 = document.createElement('canvas');
                glFrame2.width = 40;
                glFrame2.height = 30;
                glFrame2.close = sinon.spy();
                realCanvasRenderer.drawVideoFrame(glFrame2, 0, 0, 40, 30);
                expect(dedicatedWebglCanvas.style.display).to.equal('');

                realCanvasRenderer.hideVideoLayer();
                expect(dedicatedWebglCanvas.style.display).to.equal('none');
                expect(realCanvasRenderer._lastWidth).to.equal(0);
                expect(realCanvasRenderer._lastHeight).to.equal(0);
            } finally {
                realCanvasRenderer.dispose();
            }

            // drawVideoFrame after dispose() must not throw and must close frame
            const postDisposeFrame = { close: sinon.spy() };
            realCanvasRenderer.drawVideoFrame(postDisposeFrame, 0, 0, 40, 30);
            expect(postDisposeFrame.close.callCount).to.equal(1);
        });

        it('falls back to Canvas2D on constructor pipeline failure and mid-drawVideoFrame context loss without double-closing frame', function () {
            const failGl = createMockGL();
            failGl.getProgramParameter = () => false;
            const failCanvas = document.createElement('canvas');
            host.appendChild(failCanvas);
            const failRenderer = new WebGLRenderer(mockCanvas2D, failGl, failCanvas);
            try {
                expect(failRenderer._contextLost).to.equal(true);
                expect(failCanvas.style.display).to.equal('none');
                const frame = { close: sinon.spy() };
                failRenderer.drawVideoFrame(frame, 0, 0, 800, 600);
                expect(mockCanvas2D.drawVideoFrame.callCount).to.equal(1);
                expect(frame.close.callCount).to.equal(1);
            } finally {
                failRenderer.dispose();
            }

            // Mid-drawVideoFrame context loss (gl.isContextLost() flips true inside drawArrays)
            const midGl = createMockGL();
            midGl.drawArrays = () => { midGl.setLost(true); };
            const midCanvas = document.createElement('canvas');
            host.appendChild(midCanvas);
            const midRenderer = new WebGLRenderer(mockCanvas2D, midGl, midCanvas);
            try {
                const frame = { close: sinon.spy() };
                midRenderer.drawVideoFrame(frame, 0, 0, 800, 600);
                expect(midRenderer._contextLost).to.equal(true);
                expect(midCanvas.style.display).to.equal('none');
                expect(mockCanvas2D.drawVideoFrame.callCount).to.equal(2);
                // mockCanvas2D.drawVideoFrame closes the frame once (no double close)
                expect(frame.close.callCount).to.equal(1);
            } finally {
                midRenderer.dispose();
            }
        });
    });
});
