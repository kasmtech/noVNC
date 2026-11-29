const expect = chai.expect;

import RFB from '../core/rfb.js';
import MouseButtonMapper, { XVNC_BUTTONS } from '../core/mousebuttonmapper.js';
import { releaseCapture } from '../core/util/events.js';
import FakeWebSocket from './fake.websocket.js';

describe('Multi-Display Focus and Mouse Input', function () {
    "use strict";

    let clock;
    let raf;
    const realObserver = window.ResizeObserver;
    let container;
    let rfbs;
    let pointerEvent;

    class FakeResizeObserver {
        constructor(handler) {
            this.fire = handler;
        }
        disconnect() {}
        observe() {}
        unobserve() {}
    }

    function createDefaultMapper() {
        const mapper = new MouseButtonMapper();
        mapper.set(0, XVNC_BUTTONS.LEFT_BUTTON);
        mapper.set(1, XVNC_BUTTONS.MIDDLE_BUTTON);
        mapper.set(2, XVNC_BUTTONS.RIGHT_BUTTON);
        mapper.set(3, XVNC_BUTTONS.BACK_BUTTON);
        mapper.set(4, XVNC_BUTTONS.FORWARD_BUTTON);
        return mapper;
    }

    function addSecondaryScreen(rfb, screenID = 'screen-2', xOffset = 800) {
        rfb._display._screens.push({
            screenID,
            screenIndex: rfb._display._screens.length,
            width: 800,
            height: 600,
            serverWidth: 800,
            serverHeight: 600,
            x: xOffset,
            y: 0,
            pixelRatio: 1,
            containerHeight: 600,
            containerWidth: 800,
            channel: null,
            encodedFramePort: null,
            scale: 1,
            x2: xOffset + 800,
            y2: 600,
        });
    }

    function closeChannel(channel) {
        if (channel && typeof channel.close === 'function') {
            channel.close();
        }
    }

    function pinScreenToViewport(rfb) {
        rfb._screen.style.position = 'fixed';
        rfb._screen.style.top = '0px';
        rfb._screen.style.left = '0px';
        rfb._screen.style.width = '300px';
        rfb._screen.style.height = '250px';
    }

    function makePrimaryRFB() {
        const touchInput = document.createElement('textarea');
        touchInput.id = 'noVNC_keyboardinput';
        const rfb = new RFB(container, touchInput, 'wss://host:8675');
        clock.tick();
        rfb._sock._websocket._open();
        rfb._rfbConnectionState = 'connected';
        rfb.focusOnClick = false;
        rfb.mouseButtonMapper = createDefaultMapper();
        pinScreenToViewport(rfb);
        rfb._display.resize(300, 250);
        addSecondaryScreen(rfb);
        closeChannel(rfb._controlChannel);
        rfb._controlChannel = {
            postMessage: sinon.spy(),
            close() {},
        };
        rfbs.push(rfb);
        return rfb;
    }

    function makeSecondaryRFB(primary, screenIndex = 1) {
        const touchInput = document.createElement('textarea');
        touchInput.id = 'noVNC_keyboardinput';
        const rfb = new RFB(container, touchInput, null, {}, null, false);
        rfb._updateConnectionState('connecting');
        rfb._rfbConnectionState = 'connected';
        rfb.focusOnClick = false;
        rfb.mouseButtonMapper = createDefaultMapper();
        pinScreenToViewport(rfb);
        rfb._display.resize(300, 250);
        rfb._display._screens[0].screenIndex = screenIndex;
        closeChannel(rfb._controlChannel);
        rfb._controlChannel = {
            postMessage: sinon.spy(msg => primary._handleControlMessage({ data: msg })),
            close() {},
        };
        rfbs.push(rfb);
        return rfb;
    }

    function pointerCalls() {
        return pointerEvent.getCalls().map(c => c.args.slice(1, 4));
    }

    function dispatchMouse(target, type, x, y, button = 0, buttons = 0) {
        const bounds = target.getBoundingClientRect();
        const clientX = Math.ceil(bounds.left + x);
        const clientY = Math.ceil(bounds.top + y);
        target.dispatchEvent(new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
            screenX: clientX,
            screenY: clientY,
            button,
            buttons,
        }));
    }

    before(FakeWebSocket.replace);
    after(FakeWebSocket.restore);

    before(function () {
        clock = sinon.useFakeTimers(Date.now());
        raf = window.requestAnimationFrame;
        window.requestAnimationFrame = setTimeout;
        window.ResizeObserver = FakeResizeObserver;
    });

    after(function () {
        clock.restore();
        window.requestAnimationFrame = raf;
        window.ResizeObserver = realObserver;
    });

    beforeEach(function () {
        container = document.createElement('div');
        container.style.width = '100%';
        container.style.height = '100%';
        document.body.appendChild(container);
        rfbs = [];
        pointerEvent = sinon.spy(RFB.messages, 'pointerEvent');
        if (window.localStorage && typeof window.localStorage.removeItem === 'function') {
            window.localStorage.removeItem('lastWindow');
        }
    });

    afterEach(function () {
        releaseCapture();
        pointerEvent.restore();
        rfbs.forEach((rfb) => {
            const displayChannel = rfb._display?._broadcastChannel;
            const controlChannel = rfb._controlChannel;
            rfb.disconnect();
            clearTimeout(rfb._disconnTimer);
            closeChannel(controlChannel);
            closeChannel(displayChannel);
        });
        rfbs = [];
        if (container && container.parentNode) {
            container.parentNode.removeChild(container);
        }
        container = null;
        if (window.localStorage && typeof window.localStorage.removeItem === 'function') {
            window.localStorage.removeItem('lastWindow');
        }
    });

    it('never synthesizes a left click on primary mousemove after window focus', function () {
        const primary = makePrimaryRFB();
        primary._resendClipboardNextUserDrivenEvent = false;

        window.dispatchEvent(new Event('focus'));
        expect(primary._resendClipboardNextUserDrivenEvent).to.equal(true);
        expect(primary._sendLeftClickonNextMove).to.equal(undefined);
        if (window.localStorage && typeof window.localStorage.getItem === 'function') {
            expect(window.localStorage.getItem('lastWindow')).to.equal(null);
        }

        clock.tick(30);
        dispatchMouse(primary._canvas, 'mousemove', 120, 85, 0, 0);

        expect(pointerCalls()).to.deep.equal([
            [120, 85, 0x0],
        ]);
    });

    it('preserves IME focus and normal click/drag on primary after window focus', function () {
        const primary = makePrimaryRFB();
        primary.focusOnClick = true;
        primary._keyboard.enableIME = true;
        const focusSpy = sinon.spy(primary, 'focus');

        window.dispatchEvent(new Event('focus'));
        expect(focusSpy).to.have.been.calledOnce;

        clock.tick(30);
        dispatchMouse(primary._canvas, 'mousemove', 50, 60, 0, 0);
        dispatchMouse(primary._canvas, 'mousedown', 50, 60, 0, 1);
        clock.tick(30);
        dispatchMouse(primary._canvas, 'mousemove', 90, 100, 0, 1);
        dispatchMouse(primary._canvas, 'mouseup', 90, 100, 0, 0);

        expect(pointerCalls()).to.deep.equal([
            [50, 60, 0x0],
            [50, 60, 0x1],
            [90, 100, 0x1],
            [90, 100, 0x0],
        ]);
    });

    it('never synthesizes a left click on secondary mousemove after window focus', function () {
        const primary = makePrimaryRFB();
        const secondary = makeSecondaryRFB(primary, 1);
        secondary._resendClipboardNextUserDrivenEvent = false;

        window.dispatchEvent(new Event('focus'));
        expect(secondary._resendClipboardNextUserDrivenEvent).to.equal(true);

        clock.tick(30);
        dispatchMouse(secondary._canvas, 'mousemove', 40, 75, 0, 0);

        expect(secondary._controlChannel.postMessage).to.have.been.calledOnce;
        const proxied = secondary._controlChannel.postMessage.firstCall.args[0];
        expect(proxied.eventType).to.equal('mousemove');
        expect(proxied.args).to.deep.equal([40, 75, false]);

        expect(pointerCalls()).to.deep.equal([
            [840, 75, 0x0],
        ]);
    });

    it('preserves secondary click, right-click, and drag without extra left clicks', function () {
        const primary = makePrimaryRFB();
        const secondary = makeSecondaryRFB(primary, 1);

        window.dispatchEvent(new Event('focus'));

        // Drag on secondary display
        dispatchMouse(secondary._canvas, 'mousedown', 100, 120, 0, 1);
        clock.tick(30);
        dispatchMouse(secondary._canvas, 'mousemove', 150, 160, 0, 1);
        dispatchMouse(secondary._canvas, 'mouseup', 150, 160, 0, 0);

        // Right-click followed by mousemove must not inject a synthetic left click
        dispatchMouse(secondary._canvas, 'mousedown', 200, 210, 2, 2);
        dispatchMouse(secondary._canvas, 'mouseup', 200, 210, 2, 0);
        clock.tick(30);
        dispatchMouse(secondary._canvas, 'mousemove', 205, 215, 0, 0);

        expect(pointerCalls()).to.deep.equal([
            [900, 120, 0x1],
            [950, 160, 0x1],
            [950, 160, 0x0],
            [1000, 210, 0x4],
            [1000, 210, 0x0],
            [1005, 215, 0x0],
        ]);
    });

    it('ignores any legacy 4th mousemove arg in primary _handleControlMessage', function () {
        const primary = makePrimaryRFB();

        primary._handleControlMessage({
            data: {
                eventType: 'mousemove',
                screenIndex: 1,
                args: [25, 35, false, true],
            },
        });

        expect(pointerCalls()).to.deep.equal([
            [825, 35, 0x0],
        ]);
    });

    it('proxies secondary _fakeMouseMove without synthetic-click flag', function () {
        const primary = makePrimaryRFB();
        const secondary = makeSecondaryRFB(primary, 1);

        secondary._fakeMouseMove({ detail: { clientX: 10, clientY: 20 } }, 30, 40);

        expect(secondary._controlChannel.postMessage).to.have.been.calledOnce;
        const proxied = secondary._controlChannel.postMessage.firstCall.args[0];
        expect(proxied.eventType).to.equal('mousemove');
        expect(proxied.args).to.deep.equal([30, 40, true]);
        expect(pointerCalls()).to.deep.equal([
            [830, 40, 0x0],
        ]);
    });

    it('never synthesizes clicks when alternating blur/focus between primary and secondary', function () {
        const primary = makePrimaryRFB();
        const secondary = makeSecondaryRFB(primary, 1);
        primary.focusOnClick = true;
        primary._keyboard.enableIME = false;
        const primaryFocusSpy = sinon.spy(primary, 'focus');

        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
        expect(primaryFocusSpy).to.not.have.been.called;

        clock.tick(30);
        dispatchMouse(primary._canvas, 'mousemove', 15, 25, 0, 0);

        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
        clock.tick(30);
        dispatchMouse(secondary._canvas, 'mousemove', 45, 55, 0, 0);

        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
        clock.tick(30);
        dispatchMouse(primary._canvas, 'mousemove', 65, 75, 0, 0);

        expect(pointerCalls()).to.deep.equal([
            [15, 25, 0x0],
            [845, 55, 0x0],
            [65, 75, 0x0],
        ]);
    });
});
