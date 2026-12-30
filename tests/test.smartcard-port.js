const expect = chai.expect;

import SmartcardPagePort from '../core/output/smartcard-port.js';

describe('Smartcard page port', function () {
    "use strict";

    const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';

    let originalRuntime;
    let clock;
    let ports;
    let connect;
    let pagePort;

    const fakePort = () => {
        const listeners = [];
        return {
            disconnect: sinon.spy(),
            onDisconnect: { addListener: listener => listeners.push(listener) },
            // what the page sees when the extension's end goes away
            drop: () => listeners.forEach(listener => listener()),
        };
    };

    beforeEach(function () {
        originalRuntime = window.chrome.runtime;
        clock = sinon.useFakeTimers();
        ports = [];
        connect = sinon.spy(() => {
            ports.push(fakePort());
            return ports[ports.length - 1];
        });
        window.chrome.runtime = { connect };
        pagePort = new SmartcardPagePort(EXTENSION_ID);
    });

    afterEach(function () {
        clock.restore();
        window.chrome.runtime = originalRuntime;
    });

    it('should connect once, however often it is opened', function () {
        pagePort.open();
        pagePort.open();

        expect(connect).to.have.been.calledOnce;
        expect(connect).to.have.been.calledWith(EXTENSION_ID, { name: 'kasm-smartcard-page' });
    });

    it('should disconnect once the grace period has passed', function () {
        pagePort.open();
        pagePort.closeAfterGrace();

        clock.tick(9999);
        expect(ports[0].disconnect).to.not.have.been.called;
        clock.tick(1);
        expect(ports[0].disconnect).to.have.been.calledOnce;

        pagePort.open();
        expect(connect).to.have.been.calledTwice;
    });

    it('should keep the same port when opened again within the grace period', function () {
        pagePort.open();
        pagePort.closeAfterGrace();
        clock.tick(9999);
        pagePort.open();
        clock.tick(60000);

        expect(ports[0].disconnect).to.not.have.been.called;
        expect(connect).to.have.been.calledOnce;
    });

    it('should connect again after Chrome drops a port that was in use', function () {
        pagePort.open();
        clock.tick(5000);
        ports[0].drop();
        pagePort.open();

        expect(connect).to.have.been.calledTwice;
    });

    it('should stop connecting to an extension that does not listen', function () {
        pagePort.open();
        clock.tick(1000);
        ports[0].drop();
        pagePort.open();
        clock.tick(60000);
        pagePort.open();

        expect(connect).to.have.been.calledOnce;
    });

    it('should read lastError so that Chrome does not log it', function () {
        const lastError = sinon.spy(() => ({ message: 'Receiving end does not exist.' }));
        Object.defineProperty(window.chrome.runtime, 'lastError', { get: lastError });

        pagePort.open();
        ports[0].drop();

        expect(lastError).to.have.been.called;
    });

    it('should carry on when chrome.runtime.connect is missing', function () {
        window.chrome.runtime = {};

        expect(() => pagePort.open()).to.not.throw();
        expect(() => pagePort.closeAfterGrace()).to.not.throw();
        clock.tick(10000);
    });

    it('should carry on when chrome.runtime.connect throws', function () {
        window.chrome.runtime = { connect: sinon.stub().throws(new Error('Invalid extension id')) };

        expect(() => pagePort.open()).to.not.throw();
        expect(() => pagePort.closeAfterGrace()).to.not.throw();
        clock.tick(10000);
    });
});
