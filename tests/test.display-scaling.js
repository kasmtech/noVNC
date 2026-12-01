const expect = chai.expect;

import { encodings } from '../core/encodings.js';
import KasmVideoDecoder from '../core/decoders/kasmvideo.js';
import Display from '../core/display.js';
import { Canvas2DRenderer } from '../core/renderers/Canvas2DRenderer.js';
import { WebGLRenderer } from '../core/renderers/WebGLRenderer.js';
import WebRTCController from '../core/decoders/webrtc_controller.js';
import RFB from '../core/rfb.js';
import {
    MAX_NATIVE_ALIGNMENT_PAD,
    buildDprMediaQuery,
    clampNativeClientOffset,
    clampNativeCoordinate,
    computeScreenLayout,
    extractDevicePixelSize,
    floorEvenDimension,
    isCrispScale,
    isNativeSurfaceActive,
    isOneToOneScale,
    normalizeAntiAliasing,
    normalizeBooleanSetting,
    normalizePixelRatio,
    parsePositiveDimension,
    resolveImageRendering,
    resolveConfirmedPrimaryScreenSize,
    resolveObservedDevicePixelSize,
    resolveWebGLTextureFilter,
    toEvenDimension
} from '../core/util/display-scaling.js';

describe('Display fractional-DPR scaling helpers and integration', function () {
    "use strict";

    describe('basic dimension, DPR, and media-query helpers', function () {
        it('should normalize invalid devicePixelRatio values to 1', function () {
            expect(normalizePixelRatio(undefined)).to.equal(1);
            expect(normalizePixelRatio(null)).to.equal(1);
            expect(normalizePixelRatio(0)).to.equal(1);
            expect(normalizePixelRatio(-1.5)).to.equal(1);
            expect(normalizePixelRatio(NaN)).to.equal(1);
            expect(normalizePixelRatio(Infinity)).to.equal(1);
            expect(normalizePixelRatio(2560 / 2327)).to.equal(2560 / 2327);
        });

        it('should build a tolerance-bounded resolution media query for fractional DPRs', function () {
            const dpr = 2560 / 2327;
            const query = buildDprMediaQuery(dpr);
            expect(query).to.equal('(min-resolution: 1.099129dppx) and (max-resolution: 1.101129dppx)');
            expect(buildDprMediaQuery(0)).to.equal('(min-resolution: 0.999dppx) and (max-resolution: 1.001dppx)');
        });

        it('should floor even dimensions and clamp sub-2px to 0', function () {
            expect(floorEvenDimension(0)).to.equal(0);
            expect(floorEvenDimension(1.9)).to.equal(0);
            expect(floorEvenDimension(-4)).to.equal(0);
            expect(floorEvenDimension(NaN)).to.equal(0);
            expect(floorEvenDimension(2)).to.equal(2);
            expect(floorEvenDimension(2327)).to.equal(2326);
        });

        it('should round positive dimensions down to even (minimum 2)', function () {
            expect(toEvenDimension(0)).to.equal(0);
            expect(toEvenDimension(-2)).to.equal(0);
            expect(toEvenDimension(NaN)).to.equal(0);
            expect(toEvenDimension(0.5)).to.equal(2);
            expect(toEvenDimension(1)).to.equal(2);
            expect(toEvenDimension(1080)).to.equal(1080);
            expect(toEvenDimension(2561)).to.equal(2560);
        });

        it('should parse positive dimensions cleanly', function () {
            expect(parsePositiveDimension(1920)).to.equal(1920);
            expect(parsePositiveDimension('1080')).to.equal(1080);
            expect(parsePositiveDimension('')).to.equal(null);
            expect(parsePositiveDimension('  ')).to.equal(null);
            expect(parsePositiveDimension('0')).to.equal(null);
            expect(parsePositiveDimension(-10)).to.equal(null);
            expect(parsePositiveDimension(null)).to.equal(null);
        });
    });

    describe('extractDevicePixelSize & resolveObservedDevicePixelSize', function () {
        it('should prefer devicePixelContentBoxSize when available', function () {
            const entry = {
                devicePixelContentBoxSize: [{ inlineSize: 2560, blockSize: 1440 }],
                contentRect: { width: 2326, height: 1308 }
            };
            expect(extractDevicePixelSize(entry, 2560 / 2327)).to.deep.equal({
                width: 2560,
                height: 1440
            });
        });

        it('should fall back to rounded contentRect * dpr when devicePixelContentBoxSize is absent', function () {
            const entry = {
                contentRect: { width: 1706.6667, height: 960 }
            };
            expect(extractDevicePixelSize(entry, 1.5)).to.deep.equal({
                width: 2560,
                height: 1440
            });
        });

        it('should return zeroes for empty or non-positive entries', function () {
            expect(extractDevicePixelSize(null, 1)).to.deep.equal({ width: 0, height: 0 });
            expect(extractDevicePixelSize({ contentRect: { width: 0, height: -5 } }, 1.25)).to.deep.equal({
                width: 0,
                height: 0
            });
        });

        it('should ignore cached observed pixel dimensions when DPR changes before ResizeObserver fires', function () {
            // Matching DPR uses observed dimensions
            expect(resolveObservedDevicePixelSize(2560, 1440, 1.25, 1.25, 2048, 1152)).to.deep.equal({
                width: 2560,
                height: 1440
            });
            // Stale DPR (moved from 1.0x monitor to 1.5x monitor with same 1920x1080 CSS box) falls back to css * currentDpr
            expect(resolveObservedDevicePixelSize(1920, 1080, 1.0, 1.5, 1920, 1080)).to.deep.equal({
                width: 2880,
                height: 1620
            });
        });
    });

    describe('isOneToOneScale, isCrispScale & resolveImageRendering', function () {
        it('should recognize fractional HiDPI 1:1 scales as 1:1 physical pixels', function () {
            const chromeOs110 = 2560 / 2327;
            expect(isOneToOneScale(1 / chromeOs110, chromeOs110)).to.equal(true);
            expect(isOneToOneScale(1 / 1.25, 1.25)).to.equal(true);
            expect(isOneToOneScale(1 / 1.5, 1.5)).to.equal(true);
            expect(isOneToOneScale(1 / 1.75, 1.75)).to.equal(true);
            expect(isOneToOneScale(1, 1)).to.equal(true);
            expect(isOneToOneScale(0.8, 1)).to.equal(false);
            expect(isOneToOneScale(1, 1.5)).to.equal(false);
            expect(isOneToOneScale(1, 2)).to.equal(false);
            expect(isOneToOneScale(1, 3)).to.equal(false);
            // 1px vertical mismatch (e.g. 1404 -> 1403 under ChromeOS 110%) must NOT be treated as 1:1
            expect(isOneToOneScale((1403 / 1404) / chromeOs110, chromeOs110)).to.equal(false);
        });

        it('should recognize both HiDPI 1:1 and unscaled integer DPRs (DPR 2 and 3 at scale 1) as crisp', function () {
            const chromeOs110 = 2560 / 2327;
            expect(isCrispScale(1 / chromeOs110, chromeOs110)).to.equal(true);
            expect(isCrispScale(1 / 1.5, 1.5)).to.equal(true);
            expect(isCrispScale(0.5, 2)).to.equal(true);
            expect(isCrispScale(1 / 3, 3)).to.equal(true);
            expect(isCrispScale(1, 1)).to.equal(true);
            expect(isCrispScale(1, 2)).to.equal(true);
            expect(isCrispScale(1, 3)).to.equal(true);
            expect(isCrispScale(1, undefined)).to.equal(true);
            expect(isCrispScale(1, 0)).to.equal(true);
            expect(isCrispScale(1, NaN)).to.equal(true);
            expect(isCrispScale(1, -2)).to.equal(true);
            expect(isCrispScale(1, 1.25)).to.equal(false);
            expect(isCrispScale(1, 1.5)).to.equal(false);
            expect(isCrispScale(1, 0.8)).to.equal(false);
            expect(isCrispScale(1, chromeOs110)).to.equal(false);
            expect(isCrispScale(0.75, 2)).to.equal(false);
            expect(isCrispScale(2, 1)).to.equal(false);
            expect(isCrispScale(NaN, 2)).to.equal(false);
            expect(isCrispScale(0, 2)).to.equal(false);
            expect(isCrispScale(-1, 2)).to.equal(false);
            expect(isCrispScale(Infinity, 2)).to.equal(false);
        });

        it('should disable smoothing on HiDPI 1:1 and on unscaled integer DPR 2 and 3 in auto mode', function () {
            const dpr = 2560 / 2327;
            expect(resolveImageRendering(0, 1 / dpr, dpr, 2326, false)).to.equal('pixelated');
            expect(resolveImageRendering(0, 1 / dpr, dpr, 2326, true)).to.equal('crisp-edges');
            expect(resolveImageRendering(0, 1, 2, 1920, false)).to.equal('pixelated');
            expect(resolveImageRendering(0, 1, 2, 1920, true)).to.equal('crisp-edges');
            expect(resolveImageRendering(0, 1, 3, 1920, false)).to.equal('pixelated');
            expect(resolveImageRendering(0, 1, 3, 1920, true)).to.equal('crisp-edges');
            expect(resolveImageRendering(0, 1, 2, 0, false)).to.equal(null);
            expect(resolveImageRendering(0, 1, 3, 0, false)).to.equal(null);
            expect(resolveImageRendering(0, 1, 1.5, 1920, false)).to.equal('auto');
            expect(resolveImageRendering(0, 1, dpr, 2326, false)).to.equal('auto');
            expect(resolveImageRendering(0, 0.75, dpr, 2326, false)).to.equal('auto');
            expect(resolveImageRendering(0, 1 / dpr, dpr, 0, false)).to.equal(null);
            expect(resolveImageRendering(1, 1, 1, 1920, false)).to.equal('auto');
            expect(resolveImageRendering(1, 1, 2, 1920, false)).to.equal('auto');
            expect(resolveImageRendering(1, 1, 3, 1920, false)).to.equal('auto');
            expect(resolveImageRendering(2, 0.5, 1, 1920, false)).to.equal('pixelated');
            expect(resolveImageRendering(2, 0.5, 2, 0, true)).to.equal('crisp-edges');
        });
    });

    describe('resolveWebGLTextureFilter', function () {
        it('should select NEAREST for 1:1 matching VideoFrames and LINEAR otherwise', function () {
            expect(resolveWebGLTextureFilter(0, true, 2560, 1440, 2560, 1440)).to.equal('NEAREST');
            expect(resolveWebGLTextureFilter(0, true, undefined, undefined, 2560, 1440)).to.equal('NEAREST');
            expect(resolveWebGLTextureFilter(0, true, 1280, 720, 2560, 1440)).to.equal('LINEAR');
            expect(resolveWebGLTextureFilter(0, false, 2560, 1440, 2560, 1440)).to.equal('LINEAR');
            expect(resolveWebGLTextureFilter(1, true, 2560, 1440, 2560, 1440)).to.equal('LINEAR');
            expect(resolveWebGLTextureFilter(2, false, 1280, 720, 2560, 1440)).to.equal('NEAREST');
        });
    });

    describe('computeScreenLayout', function () {
        it('should preserve exact native resolution on ChromeOS 110% (2560/2327) on 2560x1440', function () {
            const dpr = 2560 / 2327;
            const layout = computeScreenLayout({
                parentWidth: 2327,
                parentHeight: 1440 / dpr,
                devicePixelWidth: 2560,
                devicePixelHeight: 1440,
                devicePixelRatio: dpr,
                resolutionQuality: 2,
                hiDpi: true,
                disableLimit: false,
                disableScaling: false,
                streamMode: encodings.pseudoEncodingStreamingModeAVCSW,
                screenCount: 1
            });
            expect(layout.serverWidth).to.equal(2560);
            expect(layout.serverHeight).to.equal(1440);
            expect(layout.nativeEligible).to.equal(true);
            expect(layout.scale * dpr).to.be.closeTo(1, 1e-6);
        });

        it('should preserve exact 1080p and 1440p at 125%, 150%, 175%, and 200% without mod-16 cropping', function () {
            const cases = [
                { dpr: 1.25, physW: 2560, physH: 1440 },
                { dpr: 1.5, physW: 2560, physH: 1440 },
                { dpr: 1.75, physW: 2560, physH: 1440 },
                { dpr: 1.25, physW: 1920, physH: 1080 },
                { dpr: 1.5, physW: 1920, physH: 1080 },
                { dpr: 2.0, physW: 3840, physH: 2160 }
            ];
            for (const c of cases) {
                const layout = computeScreenLayout({
                    parentWidth: c.physW / c.dpr,
                    parentHeight: c.physH / c.dpr,
                    devicePixelWidth: c.physW,
                    devicePixelHeight: c.physH,
                    devicePixelRatio: c.dpr,
                    resolutionQuality: 2,
                    hiDpi: true,
                    disableLimit: false,
                    disableScaling: false,
                    streamMode: encodings.pseudoEncodingStreamingModeAVC,
                    screenCount: 1
                });
                expect(layout.serverWidth).to.equal(c.physW);
                expect(layout.serverHeight).to.equal(c.physH);
                expect(layout.nativeEligible).to.equal(true);
                expect(layout.scale * c.dpr).to.be.closeTo(1, 1e-6);
            }
        });

        it('should discard stale observed physical size when devicePixelObserverDpr mismatches current DPR', function () {
            const layout = computeScreenLayout({
                parentWidth: 1920,
                parentHeight: 1080,
                devicePixelWidth: 1920,
                devicePixelHeight: 1080,
                devicePixelObserverDpr: 1.0,
                devicePixelRatio: 1.5,
                resolutionQuality: 2,
                hiDpi: true,
                disableLimit: false,
                disableScaling: false,
                streamMode: encodings.pseudoEncodingStreamingModeAVCSW,
                screenCount: 1
            });
            expect(layout.serverWidth).to.equal(2880);
            expect(layout.serverHeight).to.equal(1620);
        });

        it('should align odd physical box sizes to mod-2 (at most 1px pad)', function () {
            const layout = computeScreenLayout({
                parentWidth: 1707.3333,
                parentHeight: 960.6667,
                devicePixelWidth: 2561,
                devicePixelHeight: 1441,
                devicePixelRatio: 1.5,
                resolutionQuality: 2,
                hiDpi: true,
                disableLimit: false,
                disableScaling: false,
                streamMode: encodings.pseudoEncodingStreamingModeAVCSW,
                screenCount: 1
            });
            expect(layout.serverWidth).to.equal(2560);
            expect(layout.serverHeight).to.equal(1440);
            expect(layout.nativeEligible).to.equal(true);
            expect(2561 - layout.serverWidth).to.be.at.most(1);
            expect(1441 - layout.serverHeight).to.be.at.most(1);
        });

        it('should disable native 1:1 mode for resize=scale/off, clipViewport, forced res, and quality caps while keeping multi-monitor primary eligible', function () {
            const base = {
                parentWidth: 2048,
                parentHeight: 1152,
                devicePixelWidth: 2560,
                devicePixelHeight: 1440,
                devicePixelRatio: 1.25,
                resolutionQuality: 2,
                hiDpi: true,
                disableLimit: false,
                disableScaling: false,
                clipViewport: false,
                streamMode: encodings.pseudoEncodingStreamingModeJpegWebp,
                screenCount: 1
            };

            expect(computeScreenLayout({ ...base, disableScaling: true }).nativeEligible).to.equal(false);
            expect(computeScreenLayout({ ...base, clipViewport: true }).nativeEligible).to.equal(false);
            expect(computeScreenLayout({ ...base, maxWidth: 1920, maxHeight: 1080 }).nativeEligible).to.equal(false);
            expect(computeScreenLayout({ ...base, resolutionQuality: 1 }).nativeEligible).to.equal(false);
            expect(computeScreenLayout({ ...base, resolutionQuality: 0 }).nativeEligible).to.equal(false);
            expect(computeScreenLayout({ ...base, hiDpi: false }).nativeEligible).to.equal(false);

            const chromeOs110 = 2560 / 2327;
            const multiMonitorPrimary = computeScreenLayout({
                parentWidth: 2508 / chromeOs110,
                parentHeight: 1404 / chromeOs110,
                devicePixelWidth: 2508,
                devicePixelHeight: 1404,
                devicePixelObserverDpr: chromeOs110,
                devicePixelRatio: chromeOs110,
                resolutionQuality: 2,
                hiDpi: true,
                disableLimit: false,
                disableScaling: false,
                clipViewport: false,
                streamMode: encodings.pseudoEncodingStreamingModeJpegWebp,
                screenCount: 2
            });
            expect(multiMonitorPrimary.serverWidth).to.equal(2508);
            expect(multiMonitorPrimary.serverHeight).to.equal(1404);
            expect(multiMonitorPrimary.nativeEligible).to.equal(true);
            expect(multiMonitorPrimary.scale * chromeOs110).to.be.closeTo(1, 1e-6);

            // Clipped HiDPI under fractional DPR avoids floorEvenDimension CSS truncation
            const clippedHiDpi = computeScreenLayout({
                parentWidth: 2508 / chromeOs110,
                parentHeight: 1404 / chromeOs110,
                devicePixelWidth: 2508,
                devicePixelHeight: 1404,
                devicePixelObserverDpr: chromeOs110,
                devicePixelRatio: chromeOs110,
                resolutionQuality: 2,
                hiDpi: true,
                disableLimit: false,
                disableScaling: false,
                clipViewport: true,
                streamMode: encodings.pseudoEncodingStreamingModeJpegWebp,
                screenCount: 1
            });
            expect(clippedHiDpi.nativeEligible).to.equal(false);
            expect(clippedHiDpi.scale * chromeOs110).to.be.closeTo(1, 1e-6);

            for (const intDpr of [2, 3]) {
                const unscaledBase = {
                    parentWidth: 1920,
                    parentHeight: 1080,
                    devicePixelWidth: 1920 * intDpr,
                    devicePixelHeight: 1080 * intDpr,
                    devicePixelObserverDpr: intDpr,
                    devicePixelRatio: intDpr,
                    resolutionQuality: 2,
                    hiDpi: false,
                    disableLimit: false,
                    disableScaling: false,
                    clipViewport: false,
                    streamMode: encodings.pseudoEncodingStreamingModeAVCSW,
                    screenCount: 1
                };
                const remoteNonHiDpi = computeScreenLayout(unscaledBase);
                expect(remoteNonHiDpi.serverWidth).to.equal(1920);
                expect(remoteNonHiDpi.serverHeight).to.equal(1080);
                expect(remoteNonHiDpi.scale).to.equal(1);
                expect(remoteNonHiDpi.nativeEligible).to.equal(false);

                const resizeOff = computeScreenLayout({
                    ...unscaledBase,
                    disableScaling: true,
                    serverReportedWidth: 1920,
                    serverReportedHeight: 1080,
                    currentServerWidth: 1920,
                    currentServerHeight: 1080
                });
                expect(resizeOff.serverWidth).to.equal(1920);
                expect(resizeOff.serverHeight).to.equal(1080);
                expect(resizeOff.scale).to.equal(1);
                expect(resizeOff.nativeEligible).to.equal(false);

                const clipped = computeScreenLayout({ ...unscaledBase, clipViewport: true });
                expect(clipped.serverWidth).to.equal(1920);
                expect(clipped.serverHeight).to.equal(1080);
                expect(clipped.scale).to.equal(1);
                expect(clipped.nativeEligible).to.equal(false);
            }
        });
    });

    describe('isNativeSurfaceActive & clampNativeCoordinate', function () {
        const dpr = 1.25;
        const base = {
            nativeEligible: true,
            hasContainer: true,
            hasTarget: true,
            screenCount: 1,
            clipViewport: false,
            scale: 1 / dpr,
            devicePixelRatio: dpr,
            serverWidth: 2560,
            serverHeight: 1440,
            fbWidth: 2560,
            fbHeight: 1440,
            devicePixelWidth: 2560,
            devicePixelHeight: 1440
        };

        it('should activate only when scale * dpr is 1:1 and framebuffer matches within alignment pad', function () {
            expect(isNativeSurfaceActive(base)).to.equal(true);
            expect(isNativeSurfaceActive({
                ...base,
                devicePixelWidth: 2560 + MAX_NATIVE_ALIGNMENT_PAD,
                devicePixelHeight: 1440 + MAX_NATIVE_ALIGNMENT_PAD
            })).to.equal(true);
            // Non-1:1 scale factor (e.g. scale=1.0 at dpr=1.25, 2, or 3 when scaleViewport=false) must NOT activate
            expect(isNativeSurfaceActive({ ...base, scale: 1.0 })).to.equal(false);
            expect(isNativeSurfaceActive({ ...base, scale: 1.0, devicePixelRatio: 2 })).to.equal(false);
            expect(isNativeSurfaceActive({ ...base, scale: 1.0, devicePixelRatio: 3 })).to.equal(false);
        });

        it('should deactivate when leaving native mode or during resize debounce mismatch', function () {
            expect(isNativeSurfaceActive({ ...base, nativeEligible: false })).to.equal(false);
            expect(isNativeSurfaceActive({ ...base, screenCount: 2 })).to.equal(true);
            expect(isNativeSurfaceActive({ ...base, clipViewport: true })).to.equal(false);
            expect(isNativeSurfaceActive({
                ...base,
                serverWidth: 2000,
                serverHeight: 1200,
                devicePixelWidth: 2000,
                devicePixelHeight: 1200
            })).to.equal(false);
            expect(isNativeSurfaceActive({
                ...base,
                fbWidth: 2000,
                fbHeight: 1200
            })).to.equal(false);
        });

        it('should clamp native coordinates to valid server screen bounds', function () {
            expect(clampNativeCoordinate(2560, 0, 2560)).to.equal(2559);
            expect(clampNativeCoordinate(2559, 0, 2560)).to.equal(2559);
            expect(clampNativeCoordinate(-5, 0, 2560)).to.equal(0);
        });

        it('resolveConfirmedPrimaryScreenSize should resolve primary screen rect in multi-monitor mode even when RandR order is swapped', function () {
            expect(resolveConfirmedPrimaryScreenSize({
                screens: [{ x: 0, y: 0, serverWidth: 2508, serverHeight: 1404 }],
                fbWidth: 2508,
                fbHeight: 1404
            })).to.deep.equal({ width: 2508, height: 1404 });

            expect(resolveConfirmedPrimaryScreenSize({
                screens: [
                    { x: 0, y: 0, serverScreenId: 2, serverWidth: 2508, serverHeight: 1404 },
                    { x: 2508, y: 0, serverScreenId: 1, serverWidth: 2512, serverHeight: 1408 }
                ],
                fbWidth: 5020,
                fbHeight: 1408,
                serverScreenRects: [
                    { id: 1, x: 2508, y: 0, width: 2512, height: 1408 },
                    { id: 2, x: 0, y: 0, width: 2508, height: 1404 }
                ]
            })).to.deep.equal({ width: 2508, height: 1404 });

            expect(resolveConfirmedPrimaryScreenSize({
                screens: [
                    { x: 0, y: 0, serverWidth: 2508, serverHeight: 1404 },
                    { x: 2508, y: 0, serverWidth: 2512, serverHeight: 1408 }
                ],
                fbWidth: 5020,
                fbHeight: 1408,
                serverScreenRects: [
                    { x: 2508, y: 0, width: 2512, height: 1408 },
                    { x: 0, y: 0, width: 2508, height: 1404 }
                ]
            })).to.deep.equal({ width: 2508, height: 1404 });
        });
    });

    describe('Renderer, Display, WebRTC, and RFB integration', function () {
        let savedWindowProps;

        const expectedCrisp = (typeof navigator !== 'undefined' &&
            navigator.userAgent.toLowerCase().indexOf('firefox') > -1)
            ? 'crisp-edges'
            : 'pixelated';

        function saveProp(obj, prop) {
            return {
                obj,
                prop,
                hadOwn: Object.prototype.hasOwnProperty.call(obj, prop),
                desc: Object.getOwnPropertyDescriptor(obj, prop)
            };
        }

        function setMockProp(obj, prop, value) {
            Object.defineProperty(obj, prop, {
                value,
                configurable: true,
                writable: true
            });
        }

        function restoreProp(saved) {
            if (saved.hadOwn && saved.desc) {
                Object.defineProperty(saved.obj, saved.prop, saved.desc);
            } else {
                delete saved.obj[saved.prop];
            }
        }

        function setWindowDpr(value) {
            setMockProp(window, 'devicePixelRatio', value);
        }

        function makeMockCanvas(width = 0, height = 0) {
            const ops = [];
            const ctx = {
                fillStyle: '#000000',
                save() { ops.push(['save', this.fillStyle]); this._savedFill = this.fillStyle; },
                restore() { this.fillStyle = this._savedFill || '#000000'; ops.push(['restore', this.fillStyle]); },
                fillRect(x, y, w, h) { ops.push(['fillRect', x, y, w, h, this.fillStyle]); },
                clearRect(x, y, w, h) { ops.push(['clearRect', x, y, w, h]); },
                getImageData(x, y, w, h) { return { width: w, height: h }; },
                putImageData(img, x, y) { ops.push(['putImageData', img.width, img.height, x, y]); },
                drawImage(...args) { ops.push(['drawImage', ...args]); }
            };
            const canvas = {
                width,
                height,
                style: { margin: 'auto', width: '', height: '', imageRendering: '' },
                parentNode: null,
                _ctx: ctx,
                _ops: ops,
                getContext() { return ctx; },
                getBoundingClientRect() {
                    return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
                }
            };
            return canvas;
        }

        beforeEach(function () {
            const rootGlobal = typeof global !== 'undefined' ? global : window;
            savedWindowProps = [
                saveProp(window, 'devicePixelRatio'),
                saveProp(window, 'requestAnimationFrame'),
                saveProp(window, 'ResizeObserver'),
                saveProp(window, 'matchMedia')
            ];
            if (rootGlobal !== window) {
                savedWindowProps.push(saveProp(rootGlobal, 'ResizeObserver'));
            }
            setMockProp(window, 'requestAnimationFrame', () => 0);
        });

        afterEach(function () {
            for (let i = savedWindowProps.length - 1; i >= 0; i--) {
                restoreProp(savedWindowProps[i]);
            }
        });

        it('Canvas2DRenderer should set pixelated on HiDPI 1:1, reset _prevDrawStyle on unbuffered resize, and redraw overlay', function () {
            const dpr = 2560 / 2327;
            setWindowDpr(dpr);

            const target = makeMockCanvas(2560, 1440);
            const backbuffer = makeMockCanvas(2560, 1440);
            const renderer = new Canvas2DRenderer(target, backbuffer);

            renderer.fillRect(0, 0, 10, 10, [12, 34, 56]);
            expect(renderer._prevDrawStyle).to.equal('rgb(12,34,56)');

            let overlayDraws = 0;
            renderer._overlayCanvas = makeMockCanvas(2560, 1440);
            renderer._drawOverlay = () => { overlayDraws++; };

            const resized = renderer.viewportChangeSize(2561, 1440);
            expect(resized).to.equal(true);
            expect(target.width).to.equal(2561);
            expect(renderer._prevDrawStyle).to.equal('');
            expect(overlayDraws).to.equal(1);

            // When buffered, resizing visible target must NOT clear backbuffer _prevDrawStyle
            renderer._enableCanvasBuffer = true;
            renderer._prevDrawStyle = 'rgb(99,88,77)';
            renderer.viewportChangeSize(2560, 1440);
            expect(renderer._prevDrawStyle).to.equal('rgb(99,88,77)');

            renderer.rescale(1 / dpr, '100%', '100%', 2560, 1440, 2326);
            expect(target.style.width).to.equal('100%');
            expect(target.style.imageRendering).to.equal(expectedCrisp);

            renderer.rescale(0.7, '1600px', '900px', 2560, 1440, 2326);
            expect(target.style.imageRendering).to.equal('auto');

            // Unscaled (factor === 1) at integer DPR 2 and 3 must also select crisp rendering
            for (const intDpr of [2, 3]) {
                setWindowDpr(intDpr);
                target.style.imageRendering = 'auto';
                renderer.rescale(1, '1920px', '1080px', 1920, 1080, 1920);
                expect(target.style.imageRendering).to.equal(expectedCrisp);
            }
        });

        it('WebGLRenderer should propagate imageRendering, switch NEAREST/LINEAR filter, and scissor-clear padding strip', function () {
            const dpr = 1.5;
            setWindowDpr(dpr);

            const target = makeMockCanvas(2561, 1441);
            const backbuffer = makeMockCanvas(2560, 1440);
            const c2d = new Canvas2DRenderer(target, backbuffer);
            const webglCanvas = makeMockCanvas(0, 0);

            const glCalls = [];
            const mockGl = {
                VERSION: 1, RED_BITS: 2, GREEN_BITS: 3, BLUE_BITS: 4, ALPHA_BITS: 5,
                DEPTH_BITS: 6, STENCIL_BITS: 7, SHADING_LANGUAGE_VERSION: 8, VENDOR: 9,
                RENDERER: 10, MAX_TEXTURE_SIZE: 11, MAX_VERTEX_ATTRIBS: 12,
                VERTEX_SHADER: 13, FRAGMENT_SHADER: 14, COMPILE_STATUS: 15, LINK_STATUS: 16,
                ARRAY_BUFFER: 17, STATIC_DRAW: 18, FLOAT: 19, TEXTURE_2D: 20,
                TEXTURE_MAG_FILTER: 21, TEXTURE_MIN_FILTER: 22, TEXTURE_WRAP_S: 23, TEXTURE_WRAP_T: 24,
                LINEAR: 9729, NEAREST: 9728, CLAMP_TO_EDGE: 25,
                DEPTH_TEST: 26, STENCIL_TEST: 27, DITHER: 28, BLEND: 29,
                SCISSOR_TEST: 30, COLOR_BUFFER_BIT: 31, RGBA: 32, UNSIGNED_BYTE: 33, TRIANGLE_FAN: 34,
                getParameter: () => 'mock',
                getSupportedExtensions: () => [],
                createShader: () => ({}),
                shaderSource: () => {},
                compileShader: () => {},
                getShaderParameter: () => true,
                createProgram: () => ({}),
                attachShader: () => {},
                linkProgram: () => {},
                getProgramParameter: () => true,
                useProgram: () => {},
                deleteShader: () => {},
                createBuffer: () => ({}),
                bindBuffer: () => {},
                bufferData: () => {},
                getAttribLocation: () => 0,
                vertexAttribPointer: () => {},
                enableVertexAttribArray: () => {},
                createTexture: () => ({ id: 'tex' }),
                bindTexture: () => {},
                texParameteri(targetTex, pname, param) { glCalls.push(['texParameteri', pname, param]); },
                disable(cap) { glCalls.push(['disable', cap]); },
                enable(cap) { glCalls.push(['enable', cap]); },
                clearColor(r, g, b, a) { glCalls.push(['clearColor', r, g, b, a]); },
                scissor(x, y, w, h) { glCalls.push(['scissor', x, y, w, h]); },
                clear(mask) { glCalls.push(['clear', mask]); },
                viewport(x, y, w, h) { glCalls.push(['viewport', x, y, w, h]); },
                texImage2D: () => {},
                drawArrays: () => {}
            };

            const renderer = new WebGLRenderer(c2d, mockGl, webglCanvas);
            glCalls.length = 0;

            renderer.rescale(1 / dpr, '100%', '100%', 2560, 1440, 1706);
            expect(webglCanvas.style.imageRendering).to.equal(expectedCrisp);

            let closed = false;
            renderer.drawVideoFrame({
                displayWidth: 2560,
                displayHeight: 1440,
                close() { closed = true; }
            }, 0, 0, 2560, 1440);

            expect(closed).to.equal(true);
            expect(renderer._textureFilter).to.equal(mockGl.NEAREST);
            const scissors = glCalls.filter(c => c[0] === 'scissor');
            expect(scissors).to.deep.equal([
                ['scissor', 2560, 0, 1, 1441],
                ['scissor', 0, 0, 2561, 1]
            ]);

            // Downscaled server video frame switches back to LINEAR
            renderer.drawVideoFrame({
                displayWidth: 1280,
                displayHeight: 720,
                close() {}
            }, 0, 0, 2560, 1440);
            expect(renderer._textureFilter).to.equal(mockGl.LINEAR);

            // During window-shrink debounce (fb covers full 2561x1441 while _serverWidth=1280), no scissor clear runs
            glCalls.length = 0;
            renderer.rescale(0.5, '640px', '360px', 1280, 720, 640);
            renderer.drawVideoFrame({
                displayWidth: 2561,
                displayHeight: 1441,
                close() {}
            }, 0, 0, 2561, 1441);
            expect(glCalls.filter(c => c[0] === 'scissor')).to.deep.equal([]);

            // Unscaled (factor === 1) at integer DPR 2 and 3 propagates crisp imageRendering and NEAREST filter
            for (const intDpr of [2, 3]) {
                setWindowDpr(intDpr);
                renderer.rescale(1, '1920px', '1080px', 1920, 1080, 1920);
                expect(webglCanvas.style.imageRendering).to.equal(expectedCrisp);
                renderer.drawVideoFrame({
                    displayWidth: 1920,
                    displayHeight: 1080,
                    close() {}
                }, 0, 0, 1920, 1080);
                expect(renderer._textureFilter).to.equal(mockGl.NEAREST);

                // Downscaled VideoFrame at factor === 1 on integer DPR still falls back to LINEAR
                renderer.drawVideoFrame({
                    displayWidth: 1280,
                    displayHeight: 720,
                    close() {}
                }, 0, 0, 1920, 1080);
                expect(renderer._textureFilter).to.equal(mockGl.LINEAR);
                expect(webglCanvas.style.imageRendering).to.equal(expectedCrisp);
            }
        });

        it('Display._rescale should pin 100%x100% in native 1:1 mode, preserve _prevDrawStyle, and restore multi-monitor/non-1:1 sizing', function () {
            const dpr = 2560 / 2327;
            setWindowDpr(dpr);

            const target = makeMockCanvas(2560, 1440);
            const backbuffer = makeMockCanvas(2560, 1440);
            const container = {
                getBoundingClientRect: () => ({ width: 2327.9, height: 1309, left: 0, top: 0 })
            };
            target.parentNode = container;
            const renderer = new Canvas2DRenderer(target, backbuffer);

            const displayStub = {
                _scale: 1 / dpr,
                _clipViewport: false,
                _fbWidth: 2560,
                _fbHeight: 1440,
                _container: container,
                _target: target,
                _renderer: renderer,
                _devicePixelWidth: 2561,
                _devicePixelHeight: 1440,
                _devicePixelObserverDpr: dpr,
                _nativeSurfaceEligible: true,
                _nativeSurfaceActive: false,
                _screens: [{
                    x: 0,
                    y: 0,
                    width: 2326,
                    height: 1308,
                    serverWidth: 2560,
                    serverHeight: 1440,
                    serverReportedWidth: 2560,
                    serverReportedHeight: 1440,
                    scale: 1 / dpr,
                    pixelRatio: dpr
                }],
                _pushAsyncFrame() {},
                _fillNativePaddingStrip: Display.prototype._fillNativePaddingStrip,
                absX: Display.prototype.absX,
                absY: Display.prototype.absY,
                _rescale: Display.prototype._rescale
            };

            // Native 1:1 active with 1px right padding strip
            displayStub._rescale(1 / dpr);
            expect(displayStub._nativeSurfaceActive).to.equal(true);
            expect(target.style.margin).to.equal('0');
            expect(target.style.width).to.equal('100%');
            expect(target.style.height).to.equal('100%');
            expect(target.width).to.equal(2561);
            expect(target.height).to.equal(1440);

            // Pointer on the 2561st physical pixel clamps to 2559
            expect(displayStub.absX(2560 / dpr)).to.equal(2559);

            // Non-1:1 scale factor (e.g. scale=1.0 when scaleViewport=false) must exit native mode
            displayStub._rescale(1.0);
            expect(displayStub._nativeSurfaceActive).to.equal(false);
            expect(target.style.margin).to.equal('auto');
            expect(target.width).to.equal(2560);
            expect(target.style.width).to.equal('2560px');
            expect(target.style.imageRendering).to.equal('auto');

            // Unscaled (scale=1.0) on integer DPR 2 and 3 stays out of native 1:1 surface pinning (even if devicePixelWidth matches) but keeps pixelated rendering
            for (const intDpr of [2, 3]) {
                setWindowDpr(intDpr);
                displayStub._devicePixelWidth = 2560;
                displayStub._devicePixelHeight = 1440;
                displayStub._devicePixelObserverDpr = intDpr;
                target.style.imageRendering = 'auto';
                displayStub._rescale(1.0);
                expect(displayStub._nativeSurfaceActive).to.equal(false);
                expect(target.width).to.equal(2560);
                expect(target.style.width).to.equal('2560px');
                expect(target.style.imageRendering).to.equal(expectedCrisp);
            }
            displayStub._devicePixelWidth = 2561;
            displayStub._devicePixelHeight = 1440;
            displayStub._devicePixelObserverDpr = dpr;
            setWindowDpr(dpr);

            // Multi-monitor (!clipViewport && screens.length === 2): primary keeps native 1:1 pw x ph (never combined _fbWidth)
            // even when RandR screenRects list the secondary display first
            displayStub._fbWidth = 5072;
            displayStub._fbHeight = 1440;
            displayStub._screens[0].x = 0;
            displayStub._screens[0].y = 0;
            displayStub._screens.push({ x: 2560, y: 0, serverWidth: 2512, serverHeight: 1408 });
            displayStub._serverScreenRects = [
                { id: 1, x: 2560, y: 0, width: 2512, height: 1408 },
                { id: 2, x: 0, y: 0, width: 2560, height: 1440 }
            ];
            displayStub._rescale(1 / dpr);
            expect(displayStub._nativeSurfaceActive).to.equal(true);
            expect(target.width).to.equal(2561);
            expect(target.height).to.equal(1440);
            expect(target.style.width).to.equal('100%');
            expect(target.style.height).to.equal('100%');

            // During multi-monitor resize debounce before server confirmation, stay in standard vp.serverWidth (never combined _fbWidth)
            displayStub._screens[0].serverWidth = 2508;
            displayStub._screens[0].serverHeight = 1404;
            displayStub._devicePixelWidth = 2508;
            displayStub._devicePixelHeight = 1404;
            displayStub._rescale(1 / dpr);
            expect(displayStub._nativeSurfaceActive).to.equal(false);
            expect(target.width).to.equal(2508);
            expect(target.height).to.equal(1404);
        });

        it('Display._initDevicePixelObserver should record DPR, fall back when box option throws, and ignore FakeResizeObserver empty fire()', function () {
            setWindowDpr(1.25);
            let observedOptions = null;
            let observerInstance = null;
            const rootGlobal = typeof global !== 'undefined' ? global : window;
            const MockResizeObserver = class {
                constructor(cb) {
                    this.cb = cb;
                    observerInstance = this;
                }
                observe(el, opts) {
                    if (opts && opts.box === 'device-pixel-content-box') {
                        throw new Error('Unsupported box option');
                    }
                    observedOptions = opts || 'default';
                }
                disconnect() {
                    observedOptions = 'disconnected';
                }
            };
            setMockProp(window, 'ResizeObserver', MockResizeObserver);
            if (rootGlobal !== window) {
                setMockProp(rootGlobal, 'ResizeObserver', MockResizeObserver);
            }

            let windowResizeCalls = 0;
            const displayStub = {
                _container: {},
                _devicePixelWidth: 0,
                _devicePixelHeight: 0,
                _devicePixelObserverDpr: 0,
                _devicePixelObserver: null,
                _rfb: {
                    isConnected: true,
                    _windowResize() { windowResizeCalls++; }
                },
                _initDevicePixelObserver: Display.prototype._initDevicePixelObserver,
                clear() {},
                dispose: Display.prototype.dispose
            };

            displayStub._initDevicePixelObserver();
            expect(observedOptions).to.equal('default');

            // No-arg fire() from legacy FakeResizeObserver must not throw
            observerInstance.cb();
            expect(windowResizeCalls).to.equal(0);

            observerInstance.cb([{ contentRect: { width: 2048, height: 1152 } }]);
            expect(displayStub._devicePixelWidth).to.equal(2560);
            expect(displayStub._devicePixelHeight).to.equal(1440);
            expect(displayStub._devicePixelObserverDpr).to.equal(1.25);
            expect(windowResizeCalls).to.equal(1);

            displayStub.dispose();
            expect(observedOptions).to.equal('disconnected');
            expect(displayStub._devicePixelObserver).to.equal(null);
        });

        it('WebRTCController._freezeFrameWebRTC should draw into serverWidth x serverHeight when native padding is active', function () {
            const target = makeMockCanvas(2561, 1441);
            const controllerStub = {
                _webrtcScreens: new Map([[0, {
                    live: { video: { videoWidth: 2560, videoHeight: 1440 } }
                }]]),
                _rfb: {
                    _display: {
                        _target: target,
                        _nativeSurfaceActive: true,
                        screens: [{ serverWidth: 2560, serverHeight: 1440 }]
                    }
                },
                _freezeFrameWebRTC: WebRTCController.prototype._freezeFrameWebRTC
            };

            controllerStub._freezeFrameWebRTC();
            const drawCall = target._ops.find(op => op[0] === 'drawImage');
            expect(drawCall.slice(2)).to.deep.equal([0, 0, 2560, 1440]);
        });

        it('RFB DPR watcher should re-subscribe on matchMedia change, trigger _windowResize, and clean up on unwatch', function () {
            setWindowDpr(1.0);
            const listeners = [];
            setMockProp(window, 'matchMedia', (query) => {
                const record = { query, listener: null, removed: false };
                listeners.push(record);
                return {
                    matches: true,
                    media: query,
                    addEventListener(type, fn) { record.listener = fn; },
                    removeEventListener(type, fn) {
                        if (record.listener === fn) {
                            record.removed = true;
                        }
                    }
                };
            });

            let resizeTriggered = 0;
            const rfbStub = {
                isConnected: true,
                _dprMediaQuery: null,
                _dprMediaQueryHandler: null,
                _display: { screens: [{ pixelRatio: 1.0 }] },
                _windowResize() { resizeTriggered++; },
                _watchDevicePixelRatio: RFB.prototype._watchDevicePixelRatio,
                _unwatchDevicePixelRatio: RFB.prototype._unwatchDevicePixelRatio,
                _handleDprChange: RFB.prototype._handleDprChange,
                _handleMouseOut: RFB.prototype._handleMouseOut
            };

            rfbStub._watchDevicePixelRatio();
            expect(listeners.length).to.equal(1);
            expect(listeners[0].query).to.equal('(min-resolution: 0.999dppx) and (max-resolution: 1.001dppx)');

            // Simulate moving window to ChromeOS 110% monitor
            const newDpr = 2560 / 2327;
            setWindowDpr(newDpr);
            listeners[0].listener();

            expect(listeners[0].removed).to.equal(true);
            expect(listeners.length).to.equal(2);
            expect(resizeTriggered).to.equal(1);

            // Update recorded screen DPR, then verify mouseover fallback is a no-op when DPR matches
            rfbStub._display.screens[0].pixelRatio = newDpr;
            rfbStub._handleMouseOut({});
            expect(resizeTriggered).to.equal(1);

            rfbStub._unwatchDevicePixelRatio();
            expect(listeners[1].removed).to.equal(true);
            expect(rfbStub._dprMediaQuery).to.equal(null);
        });

        it('Secondary display native padding clamp keeps edge clicks on the secondary screen while preserving cross-window drags', function () {
            const savedInnerW = saveProp(window, 'innerWidth');
            const savedInnerH = saveProp(window, 'innerHeight');
            setMockProp(window, 'innerWidth', 1708);
            setMockProp(window, 'innerHeight', 961);
            try {
                for (const dpr of [2560 / 2327, 1.25, 1.5, 1.75]) {
                    const scale = 1 / dpr;
                    const primaryDisplayStub = {
                        _screens: [
                            { x: 2560, y: 0, serverWidth: 2560, serverHeight: 1440, scale },
                            { x: 0, y: 0, serverWidth: 2560, serverHeight: 1440, scale }
                        ],
                        getServerRelativeCoordinates: Display.prototype.getServerRelativeCoordinates
                    };

                    // Clicking on the 2561st physical pixel of screen 1 (x = 0..2559) must stay at 2559, never 2560 (screen 0)
                    const clampedX = clampNativeClientOffset(2560 * scale, scale, 2560);
                    const clampedY = clampNativeClientOffset(1440 * scale, scale, 1440);
                    const serverCoords = primaryDisplayStub.getServerRelativeCoordinates(1, clampedX, clampedY);
                    expect(serverCoords).to.deep.equal([2559, 1439]);
                }

                const secondaryRfbStub = {
                    _isPrimaryDisplay: false,
                    _display: {
                        _nativeSurfaceActive: true,
                        scale: 1 / 1.5,
                        screens: [{ serverWidth: 2560, serverHeight: 1440 }]
                    },
                    _clampSecondaryPointer: RFB.prototype._clampSecondaryPointer
                };

                // In-window edge click clamps into [0, 2559]
                const inWin = secondaryRfbStub._clampSecondaryPointer(2560 / 1.5, 1440 / 1.5, 1707, 960);
                expect(Math.trunc(inWin.x * 1.5)).to.equal(2559);
                expect(Math.trunc(inWin.y * 1.5)).to.equal(1439);

                // Cross-window drag outside window bounds (clientX > innerWidth or clientX < 0) is NOT clamped
                const dragRight = secondaryRfbStub._clampSecondaryPointer(1800, 500, 1800, 500);
                expect(dragRight.x).to.equal(1800);
                const dragLeft = secondaryRfbStub._clampSecondaryPointer(-50, 500, -50, 500);
                expect(dragLeft.x).to.equal(-50);

                // IEEE-754 tricky fractional DPR (ChromeOS 120% = 2560/2133) with secondary at x=2560 must never overflow into 4480
                const dpr120 = 2560 / 2133;
                const scale120 = 1 / dpr120;
                const sec120Stub = {
                    _screens: [
                        { x: 0, y: 0, serverWidth: 2560, serverHeight: 1440, scale: scale120 },
                        { x: 2560, y: 0, serverWidth: 1920, serverHeight: 1080, scale: scale120 }
                    ],
                    getServerRelativeCoordinates: Display.prototype.getServerRelativeCoordinates
                };
                const clamped120X = clampNativeClientOffset(1920 * scale120, scale120, 1920);
                expect(sec120Stub.getServerRelativeCoordinates(1, clamped120X, 100)[0]).to.equal(4479);

                // Multi-monitor Primary in native 1:1 mode clamps 1px padding clicks on Primary while allowing cross-window drags in all 4 directions
                const primaryMultiDisplay = {
                    _scale: 1 / 1.5,
                    scale: 1 / 1.5,
                    _nativeSurfaceActive: true,
                    _screens: [
                        { x: 1920, y: 1080, serverWidth: 2508, serverHeight: 1404, scale: 1 / 1.5 },
                        { x: 0, y: 1080, serverWidth: 1920, serverHeight: 1080, scale: 1 / 1.5 }
                    ],
                    get screens() { return this._screens; },
                    absX: Display.prototype.absX,
                    absY: Display.prototype.absY
                };
                const primaryRfbStub = {
                    _isPrimaryDisplay: true,
                    _display: primaryMultiDisplay,
                    _clampSecondaryPointer: RFB.prototype._clampSecondaryPointer
                };
                const padClick = primaryRfbStub._clampSecondaryPointer(2508 / 1.5, 1404 / 1.5, 1672, 936);
                expect(primaryMultiDisplay.absX(padClick.x)).to.equal(1920 + 2507);
                expect(primaryMultiDisplay.absY(padClick.y)).to.equal(1080 + 1403);

                const crossLeft = primaryRfbStub._clampSecondaryPointer(-100 / 1.5, 500 / 1.5, -67, 333);
                expect(primaryMultiDisplay.absX(crossLeft.x)).to.equal(1820);
                const crossRight = primaryRfbStub._clampSecondaryPointer(2600 / 1.5, 500 / 1.5, 1733, 333);
                expect(primaryMultiDisplay.absX(crossRight.x)).to.equal(1920 + 2600);
                const crossTop = primaryRfbStub._clampSecondaryPointer(500 / 1.5, -100 / 1.5, 333, -67);
                expect(primaryMultiDisplay.absY(crossTop.y)).to.equal(980);
                const crossBottom = primaryRfbStub._clampSecondaryPointer(500 / 1.5, 1500 / 1.5, 333, 1000);
                expect(primaryMultiDisplay.absY(crossBottom.y)).to.equal(1080 + 1500);
            } finally {
                restoreProp(savedInnerH);
                restoreProp(savedInnerW);
            }
        });

        it('Display and KasmVideoDecoder should route video frames by screen bounds when wire screenId mismatches or swaps', function () {
            const pushed = [];
            const relayed = [];
            let closedStale = false;
            const displayStub = {
                _screens: [
                    { x: 0, y: 0, serverWidth: 2508, serverHeight: 1404, serverReportedWidth: 2508, serverReportedHeight: 1404, x2: 2508, y2: 1404 },
                    {
                        x: 2508, y: 0, serverWidth: 2512, serverHeight: 1408, serverReportedWidth: 2512, serverReportedHeight: 1408, x2: 5020, y2: 1408,
                        encodedFramePort: { postMessage(msg) { relayed.push(msg); } }
                    }
                ],
                _screenExtentWidth: Display.prototype._screenExtentWidth,
                _screenExtentHeight: Display.prototype._screenExtentHeight,
                _rectScreenOverlapArea: Display.prototype._rectScreenOverlapArea,
                _resolveVideoScreenIndex: Display.prototype._resolveVideoScreenIndex,
                _processRectScreens: Display.prototype._processRectScreens,
                enqueueVideoFrameRect: Display.prototype.enqueueVideoFrameRect,
                videoFrameRect: Display.prototype.videoFrameRect,
                _asyncRenderQPush(rect) { pushed.push(rect); }
            };

            // Exact, swapped, and macroblock-aligned (2512px overlapping secondary by 4px) geometry resolution
            expect(displayStub._resolveVideoScreenIndex(0, 2508, 0, 2512, 1408)).to.equal(1);
            expect(displayStub._resolveVideoScreenIndex(1, 0, 0, 2508, 1404)).to.equal(0);
            expect(displayStub._resolveVideoScreenIndex(1, 0, 0, 2512, 1408)).to.equal(0);
            expect(displayStub._resolveVideoScreenIndex(0, 0, 0, 2508, 1404)).to.equal(0);
            expect(displayStub._resolveVideoScreenIndex(1, 2508, 0, 2512, 1408)).to.equal(1);

            const rootGlobal = typeof global !== 'undefined' ? global : window;
            const savedVideoDecoder = saveProp(rootGlobal, 'VideoDecoder');
            const savedEncodedChunk = saveProp(rootGlobal, 'EncodedVideoChunk');
            const decodedChunks = [];
            let refreshRequests = 0;
            setMockProp(rootGlobal, 'EncodedVideoChunk', class MockEncodedVideoChunk {
                constructor(init) { Object.assign(this, init); }
            });
            setMockProp(rootGlobal, 'VideoDecoder', class MockVideoDecoder {
                constructor() { this.state = 'unconfigured'; }
                configure() { this.state = 'configured'; }
                decode(chunk) { decodedChunks.push(chunk); }
                close() { this.state = 'closed'; }
            });
            try {
                const rfbStub = {
                    gop: 30,
                    streamMode: encodings.pseudoEncodingStreamingModeAVC,
                    _requestFullRefresh() { refreshRequests++; },
                    dispatchEvent() {}
                };
                const kv = new KasmVideoDecoder(rfbStub, displayStub);
                kv._decoders.set(1, { decoder: { state: 'configured', close() { closedStale = true; } } });
                kv._timestampMap.set(999, { screenId: 1, frameId: 41, x: 2508, y: 0, width: 2512, height: 1408 });
                const payload = new Uint8Array([0, 0, 0, 1, 0x65]);
                kv._readData = () => [1, encodings.pseudoEncodingStreamingModeAVC, payload];

                // Secondary rect sent with wire screenId=0 must drain frameId 41 placeholder AND relay frameId 42 to screen 1
                expect(kv._processVideoFrameRect(0, 1, 2508, 0, 2512, 1408, null, displayStub, 24, 42)).to.equal(true);
                expect(closedStale).to.equal(true);
                expect(kv._decoders.has(1)).to.equal(false);
                expect(kv._timestampMap.has(999)).to.equal(false);
                expect(relayed.length).to.equal(1);
                expect(relayed[0].x).to.equal(0);
                expect(relayed[0].y).to.equal(0);
                expect(pushed.length).to.equal(2);
                expect(pushed[0]['frame_id']).to.equal(41);
                expect(pushed[0].screenLocations).to.deep.equal([]);
                expect(pushed[1]['frame_id']).to.equal(42);
                expect(pushed[1].screenLocations).to.deep.equal([{ x: 0, y: 0, screenIndex: 1 }]);

                // Primary rect sent with swapped wire screenId=1 must decode locally on primary decoder 0 (never relayed)
                expect(kv._processVideoFrameRect(1, 1, 0, 0, 2508, 1404, null, displayStub, 24, 43)).to.equal(true);
                expect(relayed.length).to.equal(1);
                expect(kv._decoders.has(0)).to.equal(true);
                expect(decodedChunks.length).to.equal(1);
                expect(kv._timestampMap.get(1).screenId).to.equal(0);

                // Non-keyframe dimension change on primary must NOT reconfigure+decode delta; enqueues placeholder and requests keyframe
                kv._readData = () => [0, encodings.pseudoEncodingStreamingModeAVC, payload];
                expect(kv._processVideoFrameRect(0, 1, 0, 0, 1920, 1080, null, displayStub, 24, 435)).to.equal(true);
                expect(decodedChunks.length).to.equal(1);
                expect(refreshRequests).to.equal(1);
                expect(pushed.length).to.equal(3);
                expect(pushed[2]['frame_id']).to.equal(435);
                expect(pushed[2].frame).to.equal(null);

                // During applyScreenPlan reposition debounce before server confirms, serverScreenRect keeps routing & localX accurate
                displayStub._screens[0].serverScreenRect = { id: 0, x: 0, y: 0, width: 2508, height: 1404 };
                displayStub._screens[1].serverScreenRect = { id: 1, x: 2508, y: 0, width: 2512, height: 1408 };
                displayStub._screens[0].x = 2512;
                displayStub._screens[1].x = 0;
                expect(kv._processVideoFrameRect(1, 1, 2508, 0, 2512, 1408, null, displayStub, 24, 436)).to.equal(true);
                expect(relayed.length).to.equal(2);
                expect(relayed[1].x).to.equal(0);
                expect(decodedChunks.length).to.equal(1);

                // Direct videoFrameRect with swapped screenId=0 for secondary rect routes to screenIndex 1
                const fakeFrame = { displayWidth: 2512, displayHeight: 1408, codedWidth: 2512, codedHeight: 1408, close() {} };
                displayStub.videoFrameRect(0, fakeFrame, 44, 2508, 0, 2512, 1408);
                expect(pushed.length).to.equal(5);
                expect(pushed[4].screenLocations).to.deep.equal([{ x: 0, y: 0, screenIndex: 1 }]);

                // Zero-sized VideoFrame closes frame AND enqueues placeholder so rect_cnt never stalls
                let closedZero = false;
                const zeroFrame = { displayWidth: 0, displayHeight: 0, codedWidth: 0, codedHeight: 0, close() { closedZero = true; } };
                expect(displayStub.videoFrameRect(0, zeroFrame, 445, 0, 0, 2508, 1404)).to.equal(false);
                expect(closedZero).to.equal(true);
                expect(pushed.length).to.equal(6);
                expect(pushed[5]['frame_id']).to.equal(445);

                // After secondary screen removal, stale secondary frames at x=2508 must NOT poison primary decoder 0
                displayStub._screens.pop();
                kv._readData = () => [1, encodings.pseudoEncodingStreamingModeAVC, payload];
                expect(displayStub._resolveVideoScreenIndex(0, 2508, 0, 2512, 1408)).to.equal(-1);
                expect(kv._processVideoFrameRect(0, 1, 2508, 0, 2512, 1408, null, displayStub, 24, 45)).to.equal(true);
                expect(decodedChunks.length).to.equal(1);
                expect(kv._decoders.get(0).width).to.equal(2508);
                expect(pushed.length).to.equal(7);
                expect(pushed[6].frame).to.equal(null);
                expect(pushed[6].screenLocations).to.deep.equal([]);
                // Zero-sized serverScreenRect falls back to screen.x / screen.y for localX / localY
                displayStub._screens = [
                    { x: 0, y: 0, serverWidth: 2508, serverHeight: 1404, serverScreenRect: { id: 0, x: 0, y: 0, width: 2508, height: 1404 } },
                    {
                        x: 2508, y: 0, serverWidth: 2512, serverHeight: 1408,
                        serverScreenRect: { id: 1, x: 0, y: 0, width: 0, height: 0 },
                        encodedFramePort: { postMessage(msg) { relayed.push(msg); } }
                    }
                ];
                expect(kv._processVideoFrameRect(1, 1, 2508, 0, 2512, 1408, null, displayStub, 24, 46)).to.equal(true);
                expect(relayed[relayed.length - 1].x).to.equal(0);
            } finally {
                restoreProp(savedEncodedChunk);
                restoreProp(savedVideoDecoder);
            }
        });

        it('Display.applyServerScreenRects should keep primary native 1:1, WebRTC serverScreenRect, and two-step resizes accurate under swapped RandR order', function () {
            const dpr = 2560 / 2327;
            setWindowDpr(dpr);

            const displayStub = {
                _container: {
                    getBoundingClientRect: () => ({ width: 2509 / dpr, height: 1405 / dpr })
                },
                _target: { parentNode: null },
                _devicePixelWidth: 2509,
                _devicePixelHeight: 1405,
                _devicePixelObserverDpr: dpr,
                _clipViewport: false,
                _nativeSurfaceEligible: true,
                _serverScreenRects: [],
                _lastServerScreenCount: 0,
                _renderer: { antiAliasing: 0 },
                _screens: [
                    {
                        screenID: 's0', screenIndex: 0, x: 0, y: 0, serverWidth: 2300, serverHeight: 1300,
                        serverReportedWidth: 2300, serverReportedHeight: 1300, x2: 2300, y2: 1300
                    },
                    {
                        screenID: 's1', screenIndex: 1, x: 2508, y: 0, serverWidth: 2512, serverHeight: 1408,
                        serverReportedWidth: 0, serverReportedHeight: 0, x2: 5020, y2: 1408
                    }
                ],
                _screenExtentWidth: Display.prototype._screenExtentWidth,
                _screenExtentHeight: Display.prototype._screenExtentHeight,
                _rectScreenOverlapArea: Display.prototype._rectScreenOverlapArea,
                applyServerResolution: Display.prototype.applyServerResolution,
                applyServerScreenRects: Display.prototype.applyServerScreenRects,
                serverScreenRect: Display.prototype.serverScreenRect,
                snapshotScreens: Display.prototype.snapshotScreens,
                restoreScreens: Display.prototype.restoreScreens,
                getScreenSize: Display.prototype.getScreenSize
            };

            // Xvnc reports secondary (VNC-0, id=1) at RandR index 0 and primary (VNC-1, id=0) at RandR index 1 after a two-step resize (2300x1300 -> 2508x1404)
            displayStub.applyServerScreenRects([
                { id: 1, x: 2508, y: 0, width: 2512, height: 1408 },
                { id: 0, x: 0, y: 0, width: 2508, height: 1404 }
            ]);

            expect(displayStub._screens[0].serverScreenId).to.equal(0);
            expect(displayStub._screens[0].serverReportedWidth).to.equal(2508);
            expect(displayStub._screens[0].serverReportedHeight).to.equal(1404);
            expect(displayStub.serverScreenRect(0)).to.deep.equal({ id: 0, x: 0, y: 0, width: 2508, height: 1404 });
            expect(displayStub.serverScreenRect(1)).to.deep.equal({ id: 1, x: 2508, y: 0, width: 2512, height: 1408 });

            const size = displayStub.getScreenSize(
                2, null, null, true, false, false, encodings.pseudoEncodingStreamingModeAVC, false
            );
            expect(displayStub._nativeSurfaceEligible).to.equal(true);
            expect(displayStub._screens[0].serverWidth).to.equal(2508);
            expect(displayStub._screens[0].serverHeight).to.equal(1404);
            expect(size.serverWidth).to.equal(5020);
            expect(size.serverHeight).to.equal(1408);

            // snapshotScreens / restoreScreens preserves _nativeSurfaceEligible
            const snap = displayStub.snapshotScreens();
            displayStub._nativeSurfaceEligible = false;
            displayStub.restoreScreens(snap);
            expect(displayStub._nativeSurfaceEligible).to.equal(true);

            // Stale 2-screen ExtendedDesktopSize after closing left secondary (id=1 at x=0, primary id=0 at x=1920) still maps primary by id=0
            displayStub._screens[0].x = 1920;
            displayStub._screens[1].x = 0;
            displayStub.applyServerScreenRects([
                { id: 1, x: 0, y: 0, width: 1920, height: 1080 },
                { id: 0, x: 1920, y: 0, width: 2508, height: 1404 }
            ]);
            displayStub._screens.pop();
            displayStub._screens[0].x = 0;
            displayStub.applyServerScreenRects([
                { id: 1, x: 0, y: 0, width: 1920, height: 1080 },
                { id: 0, x: 1920, y: 0, width: 2508, height: 1404 }
            ]);
            expect(displayStub._screens[0].serverReportedWidth).to.equal(2508);
            expect(displayStub._screens[0].serverReportedHeight).to.equal(1404);

            // Collapsed id=0 on both screens in swapped RandR order must still match by geometry (never misbind primary to secondary)
            displayStub._screens = [
                {
                    screenID: 's0', screenIndex: 0, x: 0, y: 0, serverWidth: 2508, serverHeight: 1404,
                    serverReportedWidth: 0, serverReportedHeight: 0, serverScreenId: 0, x2: 2508, y2: 1404
                },
                {
                    screenID: 's1', screenIndex: 1, x: 2508, y: 0, serverWidth: 2512, serverHeight: 1408,
                    serverReportedWidth: 0, serverReportedHeight: 0, x2: 5020, y2: 1408
                }
            ];
            displayStub._lastServerScreenCount = 2;
            displayStub.applyServerScreenRects([
                { id: 0, x: 2508, y: 0, width: 2512, height: 1408 },
                { id: 0, x: 0, y: 0, width: 2508, height: 1404 }
            ]);
            expect(displayStub.serverScreenRect(0)).to.deep.equal({ id: 0, x: 0, y: 0, width: 2508, height: 1404 });
            expect(displayStub.serverScreenRect(1)).to.deep.equal({ id: 0, x: 2508, y: 0, width: 2512, height: 1408 });
            expect(resolveConfirmedPrimaryScreenSize({
                screens: displayStub._screens,
                fbWidth: 5020,
                fbHeight: 1408,
                serverScreenRects: displayStub._serverScreenRects
            })).to.deep.equal({ width: 2508, height: 1404 });

            // 1 -> 2 transition where single-screen had id=0 and multi-screen reassigns id=0 to secondary at x=2508
            displayStub._screens = [
                {
                    screenID: 's0', screenIndex: 0, x: 0, y: 0, serverWidth: 2508, serverHeight: 1404,
                    serverReportedWidth: 0, serverReportedHeight: 0, x2: 2508, y2: 1404
                }
            ];
            displayStub._lastServerScreenCount = 0;
            displayStub.applyServerScreenRects([{ id: 0, x: 0, y: 0, width: 2508, height: 1404 }]);
            displayStub._screens.push({
                screenID: 's1', screenIndex: 1, x: 2508, y: 0, serverWidth: 2512, serverHeight: 1408,
                serverReportedWidth: 0, serverReportedHeight: 0, x2: 5020, y2: 1408
            });
            displayStub.applyServerScreenRects([
                { id: 0, x: 2508, y: 0, width: 2512, height: 1408 },
                { id: 1, x: 0, y: 0, width: 2508, height: 1404 }
            ]);
            expect(displayStub._screens[0].serverReportedWidth).to.equal(2508);
            expect(displayStub._screens[0].serverScreenId).to.equal(1);
            expect(displayStub._screens[1].serverReportedWidth).to.equal(2512);
            expect(displayStub._screens[1].serverScreenId).to.equal(0);

            // Follow-up SetDesktopSize where server reassigns id=0@0 and id=1@2508 must match aligned geometry (Repro A)
            displayStub.applyServerScreenRects([
                { id: 0, x: 0, y: 0, width: 2508, height: 1404 },
                { id: 1, x: 2508, y: 0, width: 2512, height: 1408 }
            ]);
            expect(displayStub._screens[0].serverScreenId).to.equal(0);
            expect(displayStub._screens[0].serverReportedWidth).to.equal(2508);
            expect(displayStub._screens[1].serverScreenId).to.equal(1);
            expect(displayStub._screens[1].serverReportedWidth).to.equal(2512);

            // 4 monitors -> remove s1 -> in-flight 4-screen ExtendedDesktopSize -> 3-screen reply must not swap s2 and s3 (Repro B)
            displayStub._screens = [
                { screenID: 's0', screenIndex: 0, x: 0, y: 0, serverWidth: 2508, serverHeight: 1404, serverReportedWidth: 2508, serverReportedHeight: 1404, serverScreenId: 0, x2: 2508, y2: 1404 },
                { screenID: 's2', screenIndex: 1, x: 4428, y: 0, serverWidth: 1600, serverHeight: 900, serverReportedWidth: 1600, serverReportedHeight: 900, x2: 6028, y2: 900 },
                { screenID: 's3', screenIndex: 2, x: 6028, y: 0, serverWidth: 1280, serverHeight: 720, serverReportedWidth: 1280, serverReportedHeight: 720, x2: 7308, y2: 720 }
            ];
            displayStub._lastServerScreenCount = 4;
            displayStub.applyServerScreenRects([
                { id: 0, x: 0, y: 0, width: 2508, height: 1404 },
                { id: 1, x: 2508, y: 0, width: 1920, height: 1080 },
                { id: 2, x: 4428, y: 0, width: 1600, height: 900 },
                { id: 3, x: 6028, y: 0, width: 1280, height: 720 }
            ]);
            displayStub.applyServerScreenRects([
                { id: 0, x: 0, y: 0, width: 2508, height: 1404 },
                { id: 1, x: 4428, y: 0, width: 1600, height: 900 },
                { id: 2, x: 6028, y: 0, width: 1280, height: 720 }
            ]);
            expect(displayStub._screens[1].serverReportedWidth).to.equal(1600);
            expect(displayStub._screens[1].serverScreenId).to.equal(1);
            expect(displayStub._screens[2].serverReportedWidth).to.equal(1280);
            expect(displayStub._screens[2].serverScreenId).to.equal(2);

            // Preserve pre-existing _rfb._primaryServerScreenId across single-screen report and collapsed multi-screen drops
            displayStub._rfb = { _primaryServerScreenId: 2 };
            displayStub._screens = [
                { screenID: 's0', screenIndex: 0, x: 0, y: 0, serverWidth: 2508, serverHeight: 1404, serverScreenId: 2, serverReportedWidth: 0, serverReportedHeight: 0 }
            ];
            displayStub.applyServerScreenRects([{ id: 3, x: 0, y: 0, width: 2508, height: 1404 }]);
            expect(displayStub._rfb._primaryServerScreenId).to.equal(2);

            displayStub._screens.push({ screenID: 's1', screenIndex: 1, x: 2508, y: 0, serverWidth: 2512, serverHeight: 1408, serverScreenId: 3, serverReportedWidth: 0, serverReportedHeight: 0 });
            displayStub.applyServerScreenRects([{ id: 3, x: 0, y: 0, width: 2508, height: 1404 }]);
            expect(displayStub._screens[0].serverScreenId).to.equal(2);
            expect(displayStub._rfb._primaryServerScreenId).to.equal(2);
            delete displayStub._rfb;

            // resolveConfirmedPrimaryScreenSize with raw rects & stale single-screen primaryServerScreenId=0 (Repro C)
            expect(resolveConfirmedPrimaryScreenSize({
                screens: [
                    { x: 0, y: 0, serverWidth: 2508, serverHeight: 1404 },
                    { x: 2508, y: 0, serverWidth: 2512, serverHeight: 1408 }
                ],
                fbWidth: 5020,
                fbHeight: 1408,
                primaryServerScreenId: 0,
                serverScreenRects: [
                    { id: 0, x: 2508, y: 0, width: 2512, height: 1408 },
                    { id: 1, x: 0, y: 0, width: 2508, height: 1404 }
                ]
            })).to.deep.equal({ width: 2508, height: 1404 });

            // Swapping monitor positions after reversed RandR IDs (both 1920x1080+1920x1200 and identical 1920x1080+1920x1080)
            for (const secH of [1200, 1080]) {
                displayStub._screens = [
                    { screenID: 's0', screenIndex: 0, x: 0, y: 0, serverWidth: 1920, serverHeight: 1080, serverReportedWidth: 1920, serverReportedHeight: 1080, x2: 1920, y2: 1080 },
                    { screenID: 's1', screenIndex: 1, x: 1920, y: 0, serverWidth: 1920, serverHeight: secH, serverReportedWidth: 1920, serverReportedHeight: secH, x2: 3840, y2: secH }
                ];
                displayStub._lastServerScreenCount = 0;
                displayStub.applyServerScreenRects([
                    { id: 0, x: 1920, y: 0, width: 1920, height: secH },
                    { id: 1, x: 0, y: 0, width: 1920, height: 1080 }
                ], true);
                expect(displayStub._screens[0].serverScreenId).to.equal(1);
                expect(displayStub._screens[1].serverScreenId).to.equal(0);

                // User swaps s0 -> x=1920 and s1 -> x=0; server confirms SetDesktopSize (clientConfirmed = true)
                displayStub._screens[0].x = 1920;
                displayStub._screens[1].x = 0;
                displayStub.applyServerScreenRects([
                    { id: 0, x: 1920, y: 0, width: 1920, height: 1080 },
                    { id: 1, x: 0, y: 0, width: 1920, height: secH }
                ], secH === 1080); // 1920x1200 succeeds even without clientConfirmed; 1920x1080 uses clientConfirmed
                expect(displayStub._screens[0].serverScreenId).to.equal(0);
                expect(displayStub._screens[0].serverReportedHeight).to.equal(1080);
                expect(displayStub.serverScreenRect(0)).to.deep.equal({ id: 0, x: 1920, y: 0, width: 1920, height: 1080 });
                expect(displayStub.serverScreenRect(1)).to.deep.equal({ id: 1, x: 0, y: 0, width: 1920, height: secH });
            }

            // 3-monitor partial swap (s0 <-> s1 while s2 stays at x=3840): unconfirmed/rejected pre-swap ExtendedDesktopSize keeps s0 bound to 1920x1080
            displayStub._screens = [
                { screenID: 's0', screenIndex: 0, x: 0, y: 0, serverWidth: 1920, serverHeight: 1080, serverReportedWidth: 1920, serverReportedHeight: 1080, x2: 1920, y2: 1080 },
                { screenID: 's1', screenIndex: 1, x: 1920, y: 0, serverWidth: 1920, serverHeight: 1200, serverReportedWidth: 1920, serverReportedHeight: 1200, x2: 3840, y2: 1200 },
                { screenID: 's2', screenIndex: 2, x: 3840, y: 0, serverWidth: 1600, serverHeight: 900, serverReportedWidth: 1600, serverReportedHeight: 900, x2: 5440, y2: 900 }
            ];
            displayStub._lastServerScreenCount = 0;
            const prePartialSwapRects = [
                { id: 0, x: 0, y: 0, width: 1920, height: 1080 },
                { id: 1, x: 1920, y: 0, width: 1920, height: 1200 },
                { id: 2, x: 3840, y: 0, width: 1600, height: 900 }
            ];
            displayStub.applyServerScreenRects(prePartialSwapRects, true);
            displayStub._screens[0].x = 1920;
            displayStub._screens[1].x = 0;
            displayStub.applyServerScreenRects(prePartialSwapRects, false);
            expect(displayStub._screens[0].serverReportedHeight).to.equal(1080);
            expect(displayStub.serverScreenRect(0)).to.deep.equal({ id: 0, x: 0, y: 0, width: 1920, height: 1080 });
            expect(displayStub.serverScreenRect(1)).to.deep.equal({ id: 1, x: 1920, y: 0, width: 1920, height: 1200 });

            // Post-removeScreen stale 2-screen ExtendedDesktopSize + _rescale must keep primary native 1:1 (never squish combined _fbWidth=4428)
            const rescaleTarget = makeMockCanvas(2509, 1405);
            const rescaleBack = makeMockCanvas(2508, 1404);
            const rescaleRenderer = new Canvas2DRenderer(rescaleTarget, rescaleBack);
            const postRemoveStub = {
                _scale: 1 / dpr,
                _clipViewport: false,
                _fbWidth: 4428,
                _fbHeight: 1404,
                _container: { getBoundingClientRect: () => ({ width: 2509 / dpr, height: 1405 / dpr }) },
                _target: rescaleTarget,
                _renderer: rescaleRenderer,
                _devicePixelWidth: 2509,
                _devicePixelHeight: 1405,
                _devicePixelObserverDpr: dpr,
                _nativeSurfaceEligible: true,
                _nativeSurfaceActive: false,
                _nativePaddingBgColor: 'rgb(40, 40, 40)',
                _serverScreenRects: [],
                _lastServerScreenCount: 2,
                _screens: [{
                    screenID: 's0', screenIndex: 0, x: 0, y: 0, width: 2326, height: 1304,
                    serverWidth: 2508, serverHeight: 1404, serverReportedWidth: 2508, serverReportedHeight: 1404,
                    serverScreenId: 0, scale: 1 / dpr, pixelRatio: dpr, x2: 2508, y2: 1404
                }],
                _screenExtentWidth: Display.prototype._screenExtentWidth,
                _screenExtentHeight: Display.prototype._screenExtentHeight,
                _rectScreenOverlapArea: Display.prototype._rectScreenOverlapArea,
                applyServerResolution: Display.prototype.applyServerResolution,
                applyServerScreenRects: Display.prototype.applyServerScreenRects,
                _fillNativePaddingStrip: Display.prototype._fillNativePaddingStrip,
                _repaintNativePaddingIfNeeded: Display.prototype._repaintNativePaddingIfNeeded,
                _pushAsyncFrame: Display.prototype._pushAsyncFrame,
                _maxAsyncFrameQueue: 3,
                _asyncFrameQueue: [[0, 0, [], false, 0, 0]],
                _flipCnt: 0,
                _flushing: false,
                onFrameRendered() {},
                fillRect: Display.prototype.fillRect,
                _rescale: Display.prototype._rescale
            };
            postRemoveStub.applyServerScreenRects([
                { id: 1, x: 2508, y: 0, width: 1920, height: 1080 },
                { id: 0, x: 0, y: 0, width: 2508, height: 1404 }
            ], false);
            postRemoveStub._rescale(1 / dpr);
            expect(postRemoveStub._nativeSurfaceActive).to.equal(true);
            expect(rescaleTarget.width).to.equal(2509);
            expect(rescaleTarget.height).to.equal(1405);

            // Oversized pre-shrink draw onto unbuffered odd-sized native Canvas2D repaints the 1px padding strip
            rescaleTarget._ops.length = 0;
            postRemoveStub._asyncFrameQueue = [[
                30,
                2,
                [
                    { type: 'fill', x: 0, y: 0, width: 2560, height: 1440, color: [255, 0, 0], 'frame_id': 30, screenLocations: [{ screenIndex: 0, x: 0, y: 0 }] },
                    { type: 'flip', 'frame_id': 30, 'rect_cnt': 2, screenLocations: [{ screenIndex: 0, x: 0, y: 0 }] }
                ],
                true,
                2,
                0
            ]];
            postRemoveStub._pushAsyncFrame();
            const fillOps = rescaleTarget._ops.filter(op => op[0] === 'fillRect');
            expect(fillOps.slice(-2)).to.deep.equal([
                ['fillRect', 2508, 0, 1, 1405, 'rgb(40, 40, 40)'],
                ['fillRect', 0, 1404, 2509, 1, 'rgb(40, 40, 40)']
            ]);
        });

        it('Async queue, _flushRectsScreen, removeScreenDecoder, _skipRect, and unconfirmed fbWidth handle VideoFrame and placeholder lifecycles safely', function () {
            // isNativeSurfaceActive must reject unconfirmed fbWidth=0 / fbHeight=0
            expect(isNativeSurfaceActive({
                nativeEligible: true,
                hasContainer: true,
                hasTarget: true,
                screenCount: 2,
                clipViewport: false,
                scale: 1 / 1.5,
                devicePixelRatio: 1.5,
                serverWidth: 2560,
                serverHeight: 1440,
                fbWidth: 0,
                fbHeight: 0,
                devicePixelWidth: 2560,
                devicePixelHeight: 1440
            })).to.equal(false);

            // Zero-extent single-screen fallback uses _fbWidth/_fbHeight even when wire screenId=1
            const zeroExtStub = {
                _fbWidth: 1920,
                _fbHeight: 1080,
                _screens: [{ x: 0, y: 0, serverWidth: 0, serverHeight: 0, serverReportedWidth: 0, serverReportedHeight: 0, x2: 0, y2: 0 }],
                _screenExtentWidth: Display.prototype._screenExtentWidth,
                _screenExtentHeight: Display.prototype._screenExtentHeight,
                _rectScreenOverlapArea: Display.prototype._rectScreenOverlapArea,
                _resolveVideoScreenIndex: Display.prototype._resolveVideoScreenIndex
            };
            expect(zeroExtStub._resolveVideoScreenIndex(1, 0, 0, 1920, 1080)).to.equal(0);

            // _flushRectsScreen closes orphaned VideoFrames and decrements higher screenIndex values
            let closedRemoved = 0;
            let closedKept = 0;
            const queueDisplay = {
                _asyncFrameQueue: [[
                    10,
                    2,
                    [
                        {
                            type: 'video_frame',
                            frame: { close() { closedRemoved++; } },
                            screenLocations: [{ screenIndex: 1, x: 0, y: 0 }]
                        },
                        {
                            type: 'video_frame',
                            frame: { close() { closedKept++; } },
                            screenLocations: [{ screenIndex: 2, x: 0, y: 0 }]
                        }
                    ],
                    false,
                    0,
                    0
                ]],
                _flushRectsScreen: Display.prototype._flushRectsScreen
            };
            queueDisplay._flushRectsScreen(1);
            expect(closedRemoved).to.equal(1);
            expect(queueDisplay._asyncFrameQueue[0][2][0].frame).to.equal(null);
            expect(closedKept).to.equal(0);
            expect(queueDisplay._asyncFrameQueue[0][2][1].screenLocations[0].screenIndex).to.equal(1);

            // _pushAsyncFrame skips null-frame placeholders without waking secondary BroadcastChannels or logging warnings
            let channelPosts = 0;
            let writeBufferCalls = 0;
            const asyncStub = {
                _maxAsyncFrameQueue: 3,
                _asyncFrameQueue: [[
                    11,
                    3,
                    [
                        { type: 'video_frame', frame: null, 'frame_id': 11, screenLocations: [{ screenIndex: 0, x: 0, y: 0 }] },
                        { type: 'video_frame', frame: null, 'frame_id': 11, screenLocations: [{ screenIndex: 1, x: 0, y: 0 }] },
                        { type: 'flip', 'frame_id': 11, 'rect_cnt': 3, screenLocations: [{ screenIndex: 0, x: 0, y: 0 }] }
                    ],
                    true,
                    3,
                    0
                ]],
                _screens: [
                    { screenIndex: 0 },
                    { screenIndex: 1, channel: { postMessage() { channelPosts++; } } }
                ],
                get screens() { return this._screens; },
                _renderer: { enableCanvasBuffer: true, _writeCtxBuffer() { writeBufferCalls++; } },
                _flipCnt: 0,
                _flushing: false,
                onFrameRendered() {},
                _pushAsyncFrame: Display.prototype._pushAsyncFrame
            };
            asyncStub._pushAsyncFrame();
            expect(channelPosts).to.equal(0);
            expect(writeBufferCalls).to.equal(0);

            // KasmVideoDecoder._skipRect under active WebRTC enqueues placeholder; removeScreenDecoder shifts decoders
            const skipPushed = [];
            const dispForKv = {
                enqueueVideoFrameRect(_sid, fid, x, y, w, h) { skipPushed.push({ fid, x, y, w, h }); }
            };
            const rfbWebrtc = {
                _webrtc: {
                    _webrtcScreens: new Map([[0, { live: { state: 'connected' } }]])
                },
                dispatchEvent() {}
            };
            const kv2 = new KasmVideoDecoder(rfbWebrtc, dispForKv);
            expect(kv2._skipRect(0, 0, 100, 100, null, dispForKv, 24, 77)).to.equal(true);
            expect(skipPushed.length).to.equal(1);
            expect(skipPushed[0].fid).to.equal(77);

            let closedDec1 = false;
            kv2._decoders.set(1, { id: 1, decoder: { state: 'configured', close() { closedDec1 = true; } } });
            kv2._decoders.set(2, { id: 2, decoder: { state: 'configured', close() {} } });
            kv2._timestampMap.set(50, { screenId: 1, frameId: 88, x: 0, y: 0, width: 100, height: 100 });
            kv2._timestampMap.set(51, { screenId: 2, frameId: 89, x: 0, y: 0, width: 100, height: 100 });
            kv2.removeScreenDecoder(1, dispForKv);
            expect(closedDec1).to.equal(true);
            expect(kv2._decoders.has(2)).to.equal(false);
            expect(kv2._decoders.get(1).id).to.equal(1);
            expect(kv2._timestampMap.has(50)).to.equal(false);
            expect(kv2._timestampMap.get(51).screenId).to.equal(1);
            expect(skipPushed.length).to.equal(2);
            expect(skipPushed[1].fid).to.equal(88);
        });

        it('Display._pushAsyncFrame delivers locally decoded secondary frames even if encodedFramePort attaches and guards createImageBitmap against removeScreen shifts', async function () {
            const rootGlobal = typeof global !== 'undefined' ? global : window;
            const savedCreateImageBitmap = saveProp(rootGlobal, 'createImageBitmap');
            const resolvers = [];
            setMockProp(rootGlobal, 'createImageBitmap', frame => new Promise((resolve) => {
                resolvers.push({ frame, resolve });
            }));
            try {
                const s1Posts = [];
                const s2Posts = [];
                const s1 = {
                    screenID: 's1',
                    screenIndex: 1,
                    encodedFramePort: { postMessage() {} }, // Attached before _pushAsyncFrame!
                    channel: { postMessage(msg) { s1Posts.push(msg); } }
                };
                const s2 = {
                    screenID: 's2',
                    screenIndex: 2,
                    encodedFramePort: null,
                    channel: { postMessage(msg) { s2Posts.push(msg); } }
                };
                let closedF1 = false;
                let closedF2 = false;
                const f1 = { format: 'NV12', close() { closedF1 = true; } };
                const f2 = { format: 'NV12', close() { closedF2 = true; } };
                const disp = {
                    _maxAsyncFrameQueue: 3,
                    _asyncFrameQueue: [[
                        20,
                        3,
                        [
                            { type: 'video_frame', frame: f1, x: 2508, y: 0, width: 1920, height: 1080, 'frame_id': 20, screenLocations: [{ screenIndex: 1, x: 0, y: 0 }] },
                            { type: 'video_frame', frame: f2, x: 4428, y: 0, width: 1920, height: 1080, 'frame_id': 20, screenLocations: [{ screenIndex: 2, x: 0, y: 0 }] },
                            { type: 'flip', 'frame_id': 20, 'rect_cnt': 3, screenLocations: [{ screenIndex: 0, x: 0, y: 0 }] }
                        ],
                        true,
                        3,
                        0
                    ]],
                    _screens: [{ screenIndex: 0 }, s1, s2],
                    get screens() { return this._screens; },
                    _renderer: { enableCanvasBuffer: false },
                    _flipCnt: 0,
                    _flushing: false,
                    onFrameRendered() {},
                    _pushAsyncFrame: Display.prototype._pushAsyncFrame
                };

                disp._pushAsyncFrame();
                // Neither f1 nor f2 was prematurely discarded despite s1.encodedFramePort being truthy
                expect(resolvers.length).to.equal(2);
                expect(s1Posts.length).to.equal(0);
                expect(s2Posts.length).to.equal(0);

                // Simulate removeScreen('s1') mid-createImageBitmap: s2 shifts into _screens[1]
                disp._screens.splice(1, 1);
                s2.screenIndex = 1;

                let closedBmp1 = false;
                let closedBmp2 = false;
                resolvers[0].resolve({ close() { closedBmp1 = true; } });
                resolvers[1].resolve({ close() { closedBmp2 = true; } });
                for (let tick = 0; tick < 4; tick++) {
                    await Promise.resolve();
                }

                // Removed s1's bitmap was closed and NEVER posted to s2; s2's bitmap + frameComplete arrived on s2
                expect(closedBmp1).to.equal(true);
                expect(closedBmp2).to.equal(false);
                expect(closedF1).to.equal(true);
                expect(closedF2).to.equal(true);
                expect(s1Posts.length).to.equal(0);
                expect(s2Posts.length).to.equal(2);
                expect(s2Posts[0].eventType).to.equal('rect');
                expect(s2Posts[1].eventType).to.equal('frameComplete');
            } finally {
                restoreProp(savedCreateImageBitmap);
            }
        });

        it('validates boolean/antiAliasing inputs, prevents stale unclipped backing height on secondary displays, and syncs applySettings without looping', function () {
            // 1. Boolean and antiAliasing normalization guards against string 'false' and null/'0'
            expect(normalizeBooleanSetting(true, false)).to.equal(true);
            expect(normalizeBooleanSetting('true', false)).to.equal(true);
            expect(normalizeBooleanSetting('1', false)).to.equal(true);
            expect(normalizeBooleanSetting('false', true)).to.equal(false);
            expect(normalizeBooleanSetting('0', true)).to.equal(false);
            expect(normalizeBooleanSetting('no', true)).to.equal(false);
            expect(normalizeBooleanSetting(null, true)).to.equal(true);
            expect(normalizeBooleanSetting('invalid', false)).to.equal(false);

            expect(normalizeAntiAliasing(null, 0)).to.equal(0);
            expect(normalizeAntiAliasing(undefined, 0)).to.equal(0);
            expect(normalizeAntiAliasing('', 0)).to.equal(0);
            expect(normalizeAntiAliasing(NaN, 0)).to.equal(0);
            expect(normalizeAntiAliasing('0', 1)).to.equal(0);
            expect(normalizeAntiAliasing('1', 0)).to.equal(1);
            expect(normalizeAntiAliasing('2', 0)).to.equal(2);
            expect(normalizeAntiAliasing(99, 0)).to.equal(0);

            // Unparsed null or '0' antiAliasing must still produce crisp rendering at 110% DPR (1.1001288890838623)
            const dpr110 = 1.1001288890838623;
            expect(resolveImageRendering(null, 1 / dpr110, dpr110, 2280, false)).to.equal('pixelated');
            expect(resolveImageRendering('0', 1 / dpr110, dpr110, 2280, false)).to.equal('pixelated');
            expect(resolveWebGLTextureFilter(null, true, 2508, 1344, 2508, 1344)).to.equal('NEAREST');

            const c2dTarget = makeMockCanvas(2508, 1344);
            const c2dBack = makeMockCanvas(2508, 1344);
            const c2dRenderer = new Canvas2DRenderer(c2dTarget, c2dBack);
            c2dRenderer.antiAliasing = null;
            expect(c2dRenderer.antiAliasing).to.equal(0);
            c2dRenderer.antiAliasing = '2';
            expect(c2dRenderer.antiAliasing).to.equal(2);
            c2dRenderer.antiAliasing = 'invalid';
            expect(c2dRenderer.antiAliasing).to.equal(0);

            // 2. Secondary display (_isPrimaryDisplay === false) must never stay stuck on stale _fbHeight=1268 when vp.serverHeight=1220
            setWindowDpr(dpr110);
            const secTarget = makeMockCanvas(2278, 1268);
            const secBack = makeMockCanvas(2278, 1268);
            const secContainer = {
                getBoundingClientRect: () => ({ width: 2279.73, height: 1221.68, left: 0, top: 0 })
            };
            secTarget.parentNode = secContainer;
            const secRenderer = new Canvas2DRenderer(secTarget, secBack);
            secRenderer.antiAliasing = null;
            const secDisplay = {
                _isPrimaryDisplay: false,
                _scale: 1,
                _clipViewport: false,
                _fbWidth: 2278,
                _fbHeight: 1268,
                _container: secContainer,
                _target: secTarget,
                _renderer: secRenderer,
                _devicePixelWidth: 2508,
                _devicePixelHeight: 1344,
                _devicePixelObserverDpr: dpr110,
                _nativeSurfaceEligible: false,
                _nativeSurfaceActive: false,
                _serverScreenRects: [],
                _screens: [{
                    x: 0,
                    y: 0,
                    width: 2278,
                    height: 1220,
                    serverWidth: 2278,
                    serverHeight: 1220,
                    serverReportedWidth: 0,
                    serverReportedHeight: 0,
                    scale: 1,
                    pixelRatio: dpr110
                }],
                _pushAsyncFrame() {},
                _fillNativePaddingStrip: Display.prototype._fillNativePaddingStrip,
                _rescale: Display.prototype._rescale,
                viewportChangeSize: Display.prototype.viewportChangeSize,
                viewportChangePos() {}
            };

            secDisplay._rescale(1);
            expect(secTarget.width).to.equal(2278);
            expect(secTarget.height).to.equal(1220);
            expect(secTarget.style.width).to.equal('2278px');
            expect(secTarget.style.height).to.equal('1220px');

            // 3. Switching secondary display to HiDPI=true at 110% DPR achieves crisp 1:1 2508x1344 native backing
            const layout = computeScreenLayout({
                parentWidth: 2279.73,
                parentHeight: 1221.68,
                devicePixelWidth: 2508,
                devicePixelHeight: 1344,
                devicePixelObserverDpr: dpr110,
                devicePixelRatio: dpr110,
                resolutionQuality: 2,
                hiDpi: 'true',
                disableLimit: false,
                disableScaling: false,
                clipViewport: false,
                streamMode: encodings.pseudoEncodingStreamingModeJpegWebp,
                antiAliasing: null
            });
            expect(layout.serverWidth).to.equal(2508);
            expect(layout.serverHeight).to.equal(1344);
            expect(layout.nativeEligible).to.equal(true);
            secDisplay._fbWidth = layout.serverWidth;
            secDisplay._fbHeight = layout.serverHeight;
            secDisplay._screens[0].width = layout.width;
            secDisplay._screens[0].height = layout.height;
            secDisplay._screens[0].serverWidth = layout.serverWidth;
            secDisplay._screens[0].serverHeight = layout.serverHeight;
            secDisplay._screens[0].scale = layout.scale;
            secDisplay._nativeSurfaceEligible = layout.nativeEligible;
            secDisplay._rescale(layout.scale);
            expect(secDisplay._nativeSurfaceActive).to.equal(true);
            expect(secTarget.width).to.equal(2508);
            expect(secTarget.height).to.equal(1344);
            expect(secTarget.style.width).to.equal('100%');
            expect(secTarget.style.height).to.equal('100%');
            expect(secTarget.style.imageRendering).to.equal(expectedCrisp);

            // 4. RFB applySettings + input coercion + pre-confirm resize retry + anti-loop check
            let remoteResizeCalls = 0;
            const secRfbStub = {
                _isPrimaryDisplay: false,
                _hiDpi: false,
                _clipViewport: true,
                _scaleViewport: false,
                _resizeSession: true,
                _videoQuality: 2,
                _forcedResolutionX: null,
                _forcedResolutionY: null,
                _pendingApplyResolutionChange: false,
                _pendingApplyEncodingChanges: false,
                _pendingApplyVideoRes: false,
                _pendingSecondaryResizeOnConfirm: false,
                _pendingSecondarySettingsSync: false,
                _display: {
                    screenID: 'sec-110',
                    get screenIndex() { return this.screens[0].screenIndex === 0 ? -1 : this.screens[0].screenIndex; },
                    screens: [{ screenID: 'sec-110', screenIndex: 0, serverWidth: 2278, serverHeight: 1268 }],
                    width: 2278,
                    height: 1268,
                    _antiAliasing: 0,
                    get antiAliasing() { return this._antiAliasing; },
                    set antiAliasing(v) { this._antiAliasing = normalizeAntiAliasing(v, 0); },
                    applyServerResolution() {},
                },
                _screenSize() {
                    this._display.screens[0].serverWidth = this._hiDpi ? 2508 : 2278;
                    this._display.screens[0].serverHeight = this._hiDpi ? 1344 : 1220;
                    return { screens: this._display.screens };
                },
                _updateClip() {},
                _updateScale() {},
                _requestRemoteResize() {
                    if (this._display.screenIndex > 0) {
                        remoteResizeCalls++;
                        this._display.width = this._display.screens[0].serverWidth;
                        this._display.height = this._display.screens[0].serverHeight;
                    } else {
                        this._pendingSecondaryResizeOnConfirm = true;
                    }
                },
                get enableHiDpi() { return this._hiDpi; },
                set enableHiDpi(v) {
                    const normalized = normalizeBooleanSetting(v, false);
                    if (normalized !== this._hiDpi) {
                        this._hiDpi = normalized;
                        this._pendingApplyResolutionChange = true;
                        this._display.applyServerResolution(0, 0, 0);
                    }
                },
                get clipViewport() { return this._clipViewport; },
                set clipViewport(v) { this._clipViewport = v; },
                get scaleViewport() { return this._scaleViewport; },
                set scaleViewport(v) {
                    if (this._scaleViewport !== v) {
                        this._scaleViewport = v;
                        this._pendingApplyResolutionChange = true;
                    }
                },
                get resizeSession() { return this._resizeSession; },
                set resizeSession(v) {
                    this._resizeSession = v;
                    if (v) {
                        this.scaleViewport = true;
                        this._pendingApplyResolutionChange = true;
                    }
                },
                get videoQuality() { return this._videoQuality; },
                set videoQuality(q) {
                    const desc = Object.getOwnPropertyDescriptor(RFB.prototype, 'videoQuality');
                    desc.set.call(this, q);
                },
                get antiAliasing() { return this._display.antiAliasing; },
                set antiAliasing(v) {
                    const desc = Object.getOwnPropertyDescriptor(RFB.prototype, 'antiAliasing');
                    desc.set.call(this, v);
                },
                updateConnectionSettings: RFB.prototype.updateConnectionSettings,
                _handleControlMessage: RFB.prototype._handleControlMessage,
            };

            // 'false' string must NOT enable HiDPI; NaN/null videoQuality must be ignored
            secRfbStub.enableHiDpi = 'false';
            expect(secRfbStub.enableHiDpi).to.equal(false);
            secRfbStub.videoQuality = NaN;
            secRfbStub.videoQuality = '';
            expect(secRfbStub.videoQuality).to.equal(2);

            // Resize triggered while unconfirmed queues _pendingSecondaryResizeOnConfirm and flushes on confirm
            secRfbStub._scaleViewport = true;
            secRfbStub._handleControlMessage({
                data: { eventType: 'applySettings', args: [true, true, true, true, 2, null, null, 2] }
            });
            expect(secRfbStub.enableHiDpi).to.equal(true);
            expect(secRfbStub.scaleViewport).to.equal(true);
            expect(secRfbStub.antiAliasing).to.equal(2);
            expect(secRfbStub._pendingSecondaryResizeOnConfirm).to.equal(true);
            expect(remoteResizeCalls).to.equal(0);

            secRfbStub._handleControlMessage({
                data: { eventType: 'screenRegistrationConfirmed', args: ['sec-110', 1] }
            });
            expect(secRfbStub._pendingSecondaryResizeOnConfirm).to.equal(false);
            expect(remoteResizeCalls).to.equal(1);

            // Repeating identical applySettings must NOT trigger an infinite reattach/resize loop
            secRfbStub._handleControlMessage({
                data: { eventType: 'applySettings', args: [true, true, true, true, 2, null, null, 2] }
            });
            expect(remoteResizeCalls).to.equal(1);

            // Non-overwriting scaleViewport check when resizeSession=false & scaleViewport=true
            secRfbStub._handleControlMessage({
                data: { eventType: 'applySettings', args: [true, true, true, false, 2, null, null, 0] }
            });
            expect(secRfbStub.scaleViewport).to.equal(true);
            expect(secRfbStub.resizeSession).to.equal(false);
            expect(secRfbStub.antiAliasing).to.equal(0);
        });
    });
});
