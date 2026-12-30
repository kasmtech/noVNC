const expect = chai.expect;

import initializeSmartcardRelay from '../core/output/smartcard.js';

describe('Smartcard relay', function () {
    "use strict";

    const REQUEST_STATUS = 0x01;
    const REQUEST_TRANSMIT = 0x05;
    const RESPONSE_ACK = 0x80;
    const RESPONSE_ERROR = 0x81;

    const OK = "0x00000000";
    const NO_SERVICE = "0x8010001d";
    const INVALID_HANDLE = "0x80100003";
    const SHARING_VIOLATION = "0x8010000b";

    const packet = (command, payload = []) => Uint8Array.from([command, payload.length >> 8, payload.length & 0xff, ...payload]);

    let originalRuntime;
    let calls;
    let epoch;
    let nextHandle;
    let valid;
    let failures;
    let handler;
    let responses;
    let messages;
    let listeners;

    // Stands in for the smartcard extension. Restarting the PC/SC service retires every
    // handle it had given out: the first request on one fails with SCARD_E_NO_SERVICE and the
    // rest with SCARD_E_INVALID_HANDLE.
    const sendMessage = (extensionId, message, callback) => {
        const args = message.args.split(",");
        calls.push(message.type);
        messages.push([message.type, ...args]);
        const reply = (result) => setTimeout(() => callback({ status: result[0] === OK ? "success" : "error", result }), 0);

        const forced = failures[message.type];
        if (forced) {
            delete failures[message.type];
            return reply([forced]);
        }

        const handles = ["begin_transaction", "transmit", "end_transaction", "connect", "disconnect", "release_context", "list_readers", "get_status_change"]
            .includes(message.type) ? args.slice(0, message.type === "transmit" || message.type.endsWith("transaction") || message.type === "disconnect" ? 2 : 1) : [];
        const stale = handles.filter((handle) => !valid.has(handle));
        if (stale.length) {
            if (!valid.reportedLoss) {
                valid.reportedLoss = true;
                return reply([NO_SERVICE]);
            }
            return reply([INVALID_HANDLE]);
        }

        switch (message.type) {
            case "establish_context": {
                const handle = `0x${(nextHandle++).toString(16).padStart(8, "0")}`;
                valid.add(handle);
                return reply([OK, handle]);
            }
            case "connect": {
                const handle = `0x${(nextHandle++).toString(16).padStart(8, "0")}`;
                valid.add(handle);
                return reply([OK, args[0], handle, "0x00000002"]);
            }
            case "list_readers":
                return reply([OK, ["Reader A"]]);
            case "get_status_change":
                return reply([OK, "1", "0x00000000", "0x00000022", "3B00"]);
            case "transmit":
                return reply([OK, args[0], args[1], "2", "9000"]);
            default:
                return reply([OK]);
        }
    };

    const restartService = () => {
        valid = new Set();
        valid.reportedLoss = false;
    };

    const send = async (command, payload) => {
        responses.length = 0;
        await handler(packet(command, payload));
        return responses[responses.length - 1];
    };

    const startRelay = () => {
        listeners = {};
        return initializeSmartcardRelay({
            sendUnixRelayData: (name, data) => responses.push({ command: data[0], payload: data.slice(3) }),
            subscribeUnixRelay: (name, callback) => { handler = callback; },
            addEventListener: (type, listener) => { listeners[type] = listener; },
        });
    };

    // lets the fake extension answer everything that was sent without being awaited
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));

    // the context and card the relay under test has connected on
    const openHandles = () => messages.find(([type]) => type === "transmit").slice(1, 3);

    beforeEach(async function () {
        originalRuntime = window.chrome.runtime;
        calls = [];
        epoch = 0;
        nextHandle = 0x100;
        valid = new Set();
        valid.reportedLoss = false;
        failures = {};
        responses = [];
        messages = [];
        window.chrome.runtime = { sendMessage, lastError: undefined };

        await startRelay();
    });

    afterEach(function () {
        window.chrome.runtime = originalRuntime;
    });

    it('should transmit on a connected card', async function () {
        const response = await send(REQUEST_TRANSMIT, [0x00, 0xa4]);
        expect(response.command).to.equal(RESPONSE_ACK);
        expect(calls.filter((call) => call === "connect")).to.have.lengthOf(1);
    });

    it('should connect again after the PC/SC service restarts', async function () {
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);

        restartService();
        // the request in flight when the service went away fails...
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ERROR);

        // ...and the next one runs on a new context and card instead of the dead ones
        calls.length = 0;
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
        expect(calls).to.include.members(["establish_context", "connect", "transmit"]);
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
    });

    it('should report the transmit error, not the failed end_transaction after it', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        failures.transmit = NO_SERVICE;
        failures.end_transaction = INVALID_HANDLE;

        const response = await send(REQUEST_TRANSMIT, [0x00]);
        expect(response.command).to.equal(RESPONSE_ERROR);
        expect(new TextDecoder().decode(response.payload)).to.equal(NO_SERVICE);
    });

    it('should keep the context and card after an error that is not a service loss', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        failures.transmit = SHARING_VIOLATION;
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ERROR);

        calls.length = 0;
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
        expect(calls).to.not.include("establish_context");
        expect(calls).to.not.include("connect");
    });

    it('should query the reader again on the next status request after a service loss', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        restartService();
        await send(REQUEST_TRANSMIT, [0x00]);

        calls.length = 0;
        const response = await send(REQUEST_STATUS);
        expect(response.command).to.equal(RESPONSE_ACK);
        expect(calls).to.include("get_status_change");
    });

    it('should release the old handles when the session reconnects', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        const [context, card] = openHandles();

        listeners.disconnect();
        messages.length = 0;
        await startRelay();
        await settle();

        expect(messages).to.deep.include(["disconnect", context, card, "0"]);
        expect(messages).to.deep.include(["release_context", context]);
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
    });

    it('should release the old context even if disconnecting the old card fails', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        const [context] = openHandles();

        listeners.disconnect();
        messages.length = 0;
        failures.disconnect = INVALID_HANDLE;
        await startRelay();
        await settle();

        expect(messages).to.deep.include(["release_context", context]);
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
    });

    it('should hold a page port open until the session has been gone for 10 seconds', async function () {
        const port = { disconnect: sinon.spy(), onDisconnect: { addListener: () => {} } };
        const connect = sinon.spy(() => port);
        window.chrome.runtime.connect = connect;

        // opened by a request, then left open by the next relay
        await send(REQUEST_STATUS);
        await startRelay();
        expect(connect).to.have.been.calledOnce;
        expect(connect).to.have.been.calledWith(sinon.match.string, { name: "kasm-smartcard-page" });

        const clock = sinon.useFakeTimers();
        try {
            listeners.disconnect();
            clock.tick(10000);
        } finally {
            clock.restore();
        }
        expect(port.disconnect).to.have.been.calledOnce;

        // and opened again by a relay that starts
        await startRelay();
        expect(connect).to.have.been.calledTwice;

        // closed again so that the next test starts without a port
        const cleanup = sinon.useFakeTimers();
        try {
            listeners.disconnect();
            cleanup.tick(10000);
        } finally {
            cleanup.restore();
        }
    });
});
