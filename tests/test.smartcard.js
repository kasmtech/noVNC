const expect = chai.expect;

import initializeSmartcardRelay from '../core/output/smartcard.js';

describe('Smartcard relay', function () {
    "use strict";

    const REQUEST_STATUS = 0x01;
    const REQUEST_POWER_OFF = 0x03;
    const REQUEST_TRANSMIT = 0x05;
    const RESPONSE_ACK = 0x80;
    const RESPONSE_ERROR = 0x81;

    const OK = "0x00000000";
    const NO_SERVICE = "0x8010001d";
    const INVALID_HANDLE = "0x80100003";
    const SHARING_VIOLATION = "0x8010000b";
    const SERVICE_STOPPED = "0x8010001e";
    const UNPOWERED_CARD = "0x80100067";
    const RESET_CARD = "0x80100068";
    const REMOVED_CARD = "0x80100069";

    const packet = (command, payload = []) => Uint8Array.from([command, payload.length >> 8, payload.length & 0xff, ...payload]);

    let originalRuntime;
    let calls;
    let epoch;
    let nextHandle;
    let valid;
    let failures;
    let held;
    let cardResponse;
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
        // a test that holds a message type answers it by hand, optionally with an error
        const reply = (result) => {
            const deliver = (error) => {
                const sent = error ? [error] : result;
                setTimeout(() => callback({ status: sent[0] === OK ? "success" : "error", result: sent }), 0);
            };
            if (held[message.type]) held[message.type].push(deliver);
            else deliver();
        };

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
                return reply([OK, args[0], args[1], "2", cardResponse]);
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
        held = {};
        cardResponse = "9000";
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

    [NO_SERVICE, SERVICE_STOPPED, INVALID_HANDLE].forEach((code) => {
        it(`should establish a new context and card after ${code}`, async function () {
            await send(REQUEST_TRANSMIT, [0x00]);
            failures.transmit = code;
            expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ERROR);

            calls.length = 0;
            expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
            expect(calls).to.include.members(["establish_context", "connect"]);
        });
    });

    [UNPOWERED_CARD, RESET_CARD, REMOVED_CARD].forEach((code) => {
        it(`should reconnect the card on the same context after ${code}`, async function () {
            await send(REQUEST_TRANSMIT, [0x00]);
            const [context, card] = openHandles();
            failures.transmit = code;
            messages.length = 0;

            const response = await send(REQUEST_TRANSMIT, [0x00]);
            expect(response.command).to.equal(RESPONSE_ERROR);
            expect(new TextDecoder().decode(response.payload)).to.equal(code);
            expect(messages).to.deep.include(["disconnect", context, card, "0"]);

            calls.length = 0;
            messages.length = 0;
            expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
            expect(calls).to.include("connect");
            expect(calls).to.not.include("establish_context");
            const [newContext, newCard] = openHandles();
            expect(newContext).to.equal(context);
            expect(newCard).to.not.equal(card);
        });
    });

    it('should reply and drop the card without waiting for its disconnect', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        held.disconnect = [];
        failures.transmit = RESET_CARD;
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ERROR);
        expect(held.disconnect).to.have.lengthOf(1);

        calls.length = 0;
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
        expect(calls).to.include("connect");
    });

    it('should ignore a failure to disconnect a reset card', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        failures.transmit = RESET_CARD;
        failures.disconnect = INVALID_HANDLE;
        await send(REQUEST_TRANSMIT, [0x00]);
        await settle();

        calls.length = 0;
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
        expect(calls).to.not.include("establish_context");
    });

    [RESET_CARD, INVALID_HANDLE].forEach((code) => {
        it(`should keep a new card when an older request fails late with ${code}`, async function () {
            await send(REQUEST_TRANSMIT, [0x00]);
            held.transmit = [];
            const first = handler(packet(REQUEST_TRANSMIT, [0x01]));
            const older = handler(packet(REQUEST_TRANSMIT, [0x02]));
            await settle();
            const [failFirst, failOlder] = held.transmit;
            delete held.transmit;

            failFirst(RESET_CARD);
            await first;
            // connects the card again
            await send(REQUEST_TRANSMIT, [0x03]);
            failOlder(code);
            await older;

            calls.length = 0;
            expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
            expect(calls).to.not.include("establish_context");
            expect(calls).to.not.include("connect");
        });
    });

    [REMOVED_CARD, INVALID_HANDLE].forEach((code) => {
        it(`should keep a new card when an older connect fails late with ${code}`, async function () {
            await send(REQUEST_TRANSMIT, [0x00]);
            failures.transmit = RESET_CARD;
            await send(REQUEST_TRANSMIT, [0x00]);

            held.connect = [];
            const older = handler(packet(REQUEST_TRANSMIT, [0x01]));
            const newer = handler(packet(REQUEST_TRANSMIT, [0x02]));
            await settle();
            const [failOlder, connectNewer] = held.connect;
            delete held.connect;
            connectNewer();
            await newer;
            failOlder(code);
            await older;

            calls.length = 0;
            expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ACK);
            expect(calls).to.not.include("establish_context");
            expect(calls).to.not.include("connect");
        });
    });

    it('should finish an exchange on the card it started on', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        const [context, card] = openHandles();
        held["begin_transaction"] = [];
        const older = handler(packet(REQUEST_TRANSMIT, [0x01]));
        await settle();
        const [resume] = held["begin_transaction"];
        delete held["begin_transaction"];
        failures.transmit = RESET_CARD;
        await send(REQUEST_TRANSMIT, [0x02]);

        messages.length = 0;
        resume();
        await older;
        expect(openHandles()).to.deep.equal([context, card]);
        expect(messages).to.deep.include(["end_transaction", context, card, "0"]);
    });

    it('should query the reader on the next status request after the card is removed', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        // a transmit that works leaves the status cache in place
        failures["end_transaction"] = REMOVED_CARD;
        expect((await send(REQUEST_TRANSMIT, [0x00])).command).to.equal(RESPONSE_ERROR);

        calls.length = 0;
        await send(REQUEST_STATUS);
        expect(calls).to.include("get_status_change");
    });

    it('should release the context on power off after the card was reset', async function () {
        await send(REQUEST_TRANSMIT, [0x00]);
        const [context] = openHandles();
        failures.transmit = RESET_CARD;
        await send(REQUEST_TRANSMIT, [0x00]);
        await settle();

        messages.length = 0;
        expect((await send(REQUEST_POWER_OFF)).command).to.equal(RESPONSE_ACK);
        expect(messages).to.deep.include(["release_context", context]);
    });

    it('should report the length of invalid card data, not the data', async function () {
        cardResponse = "not-hex-data";

        const response = await send(REQUEST_TRANSMIT, [0x00]);
        const text = new TextDecoder().decode(response.payload);

        expect(response.command).to.equal(RESPONSE_ERROR);
        expect(text).to.equal("invalid_hex_string: length 12");
        expect(text).to.not.include(cardResponse);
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
