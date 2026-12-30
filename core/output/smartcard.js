import * as Log from "../../core/util/logging.js";
import * as WebUtil from "../../app/webutil.js";
import SmartcardPagePort from "./smartcard-port.js";

// utilities
const toHex = (data) => {
  return Array.from(data)
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join("")
    .replace(/ /g, "");
};

const fromHex = (data = "") => {
  if (data.length === 0) return new Uint8Array(0);
  if (!/^[0-9a-fA-F]*$/.test(data)) throw new Error(`invalid_hex_string: length ${data.length}`);
  return new Uint8Array(data.match(/.{1,2}/g).map((b) => parseInt(b, 16)));
};

// smartcard relay packets
const REQUEST_STATUS = 0x01;
const REQUEST_POWER_ON = 0x02;
const REQUEST_POWER_OFF = 0x03;
const REQUEST_RESET = 0x04;
const REQUEST_TRANSMIT = 0x05;
const REQUEST_INITIALIZE = 0x06;
const RESPONSE_ACK = 0x80;
const RESPONSE_ERROR = 0x81;

const commandToString = (command) => {
  return {
    [REQUEST_STATUS]: "REQUEST_STATUS",
    [REQUEST_POWER_ON]: "REQUEST_POWER_ON",
    [REQUEST_POWER_OFF]: "REQUEST_POWER_OFF",
    [REQUEST_RESET]: "REQUEST_RESET",
    [REQUEST_TRANSMIT]: "REQUEST_TRANSMIT",
    [REQUEST_INITIALIZE]: "REQUEST_INITIALIZE",
    [RESPONSE_ACK]: "RESPONSE_ACK",
    [RESPONSE_ERROR]: "RESPONSE_ERROR",
  }[command] || `0x${command.toString(16).toUpperCase()}`;
};

const createRelayPacket = (command, payload = new Uint8Array(0)) => {
  if (command !== RESPONSE_ACK && command !== RESPONSE_ERROR) {
    throw new Error("invalid_relay_response");
  }

  const packet = new Uint8Array(3 + payload.length);
  packet[0] = command;
  packet[1] = (payload.length >> 8) & 0xff;
  packet[2] = payload.length & 0xff;
  packet.set(payload, 3);
  return packet;
};

const parseRelayPacket = (data) => {
  if (data.length < 3) {
    throw new Error("invalid_relay_packet");
  }

  const command = data[0];
  const payloadLength = (data[1] << 8) | data[2];
  
  if (data.length < 3 + payloadLength) {
    throw new Error("invalid_relay_packet");
  }

  return {
    command,
    payload: data.slice(3, 3 + payloadLength),
  };
};

const KASM_SMARTCARD_EXTENSION_ID = "cjkohjfgidilbllbjkdhpoeonjanpomo";

// Errors the extension returns when the PC/SC service went away or restarted, which retires
// every context and card handle it had given out: SCARD_E_NO_SERVICE, SCARD_E_SERVICE_STOPPED
// and SCARD_E_INVALID_HANDLE.
const STALE_SESSION_ERRORS = new Set(["0x8010001d", "0x8010001e", "0x80100003"]);
const isStaleSessionError = (error) => STALE_SESSION_ERRORS.has(String(error?.message).toLowerCase());

// Errors that retire only the card handle, the context stays good: SCARD_W_UNPOWERED_CARD,
// SCARD_W_RESET_CARD and SCARD_W_REMOVED_CARD.
const LOST_CARD_ERRORS = new Set(["0x80100067", "0x80100068", "0x80100069"]);
const isLostCardError = (error) => LOST_CARD_ERRORS.has(String(error?.message).toLowerCase());

// Both outlive a relay: a session that reconnects starts a new one in the same page
const pagePort = new SmartcardPagePort(KASM_SMARTCARD_EXTENSION_ID);
let previousSession = null;

class SmartcardSession {
  constructor() {
    this.context = null;
    this.cardAtr = null;
    this.cardHandle = null;
    this.activeProtocol = null;
    this.lastTransmitAt = null;
    this.lastRefreshAt = null;
  }

  async refresh() {
    // skip check if we have refreshed recently
    if (this.lastRefreshAt && Date.now() - this.lastRefreshAt < 1000) {
      return;
    }

    // skip check if we have sent data recently
    if (this.lastTransmitAt && Date.now() - this.lastTransmitAt < 1000) {
      return;
    }

    // query state
    let refreshContext = null;

    try {
      refreshContext = await this._establishContext();

      this.readers = await this._listReaders(refreshContext);
      if (this.readers.length == 0) {
        throw new Error("no_readers");
      }

      this.cardAtr = await this._getStatusChange(refreshContext, this.readers[0]).then(({ atr }) => atr);
    } catch (error) {
      this.context = null;
      this.readers = [];
      this.cardAtr = null;
      this.cardHandle = null;
      this.activeProtocol = null;
    }

    // update web ui
    const smartcardStatus = {
      isExtensionEnabled: !!refreshContext,
      isReaderConnected: this.readers.length > 0,
      isCardPresent: !!this.cardAtr,
    };

    if (WebUtil.isInsideKasmVDI()) {
      window.parent.postMessage({
        action: "smartcard_status",
        value: smartcardStatus,
      }, "*");
    }

    Log.Debug(`smartcard.refresh: ${JSON.stringify(smartcardStatus, null, 2)}`);

    // clean up
    this.lastRefreshAt = Date.now();

    if (refreshContext) {
      await this._releaseContext(refreshContext);
    }
  }

  // Forgets the context and card without releasing them: the extension has already retired
  // them, and releasing a retired handle only fails. The next power on or transmit connects
  // again on new ones, and the next status request queries the reader afresh.
  invalidate() {
    this.context = null;
    this.cardHandle = null;
    this.activeProtocol = null;
    this.lastTransmitAt = null;
    this.lastRefreshAt = null;
  }

  // Drops what a failed request's error shows to be dead. usedCardHandle is the card that
  // request ran on, null if it got none.
  recover(error, usedCardHandle) {
    // The session has since given up that card or connected another: the error is out of date
    if (usedCardHandle !== this.cardHandle) return;

    if (isStaleSessionError(error)) {
      this.invalidate();
    } else if (isLostCardError(error)) {
      this.dropCard();
    }
  }

  // Forgets a powered off, reset or removed card, so the next power on or transmit connects to it again
  dropCard() {
    const { context, cardHandle } = this;
    this.cardHandle = null;
    this.activeProtocol = null;
    // so that the next status request asks the reader instead of answering from before
    this.lastTransmitAt = null;
    this.lastRefreshAt = null;

    // not awaited: the error reply must not wait on it
    if (cardHandle) {
      this._disconnect(context, cardHandle).catch(() => {});
    }
  }

  // Gives back what a replaced relay left open. The extension may have retired the handles
  // already, so failures are ignored.
  async release() {
    const { context, cardHandle } = this;
    this.invalidate();

    if (cardHandle) {
      await this._disconnect(context, cardHandle).catch(() => {});
    }

    if (context) {
      await this._releaseContext(context).catch(() => {});
    }
  }

  async powerOn() {
    this.context = this.context || (await this._establishContext());

    if (!this.cardHandle || !this.activeProtocol) {
      const { cardHandle, activeProtocol } = await this._connect(this.context, this.readers[0]);
      this.cardHandle = cardHandle;
      this.activeProtocol = activeProtocol;
    }
  }

  async powerOff() {
    if (this.context && this.cardHandle) {
      await this._disconnect(this.context, this.cardHandle);
    }

    // a reset or removed card leaves a context without a card
    if (this.context) {
      await this._releaseContext(this.context);
    }

    this.context = null;
    this.cardHandle = null;
    this.cardAtr = null;
    this.activeProtocol = null;
  }

  async transmit(apdu) {
    // one card for the whole exchange, even if another request drops or replaces it meanwhile
    const { context, cardHandle, activeProtocol } = this;

    try {
      await this._beginTransaction(context, cardHandle);
    } catch (error) {}

    let transmitFailed = false;

    try {
      this.lastTransmitAt = Date.now();
      return await this._transmit(context, cardHandle, activeProtocol, apdu);
    } catch (error) {
      transmitFailed = true;
      this.lastTransmitAt = null;
      throw error;
    } finally {
      try {
        await this._endTransaction(context, cardHandle);
      } catch (error) {
        // A failed transmit is what the caller needs to hear about, not the cleanup after it.
        if (!transmitFailed) {
          throw error;
        }
      }
    }
  }

  async _establishContext() {
    return await this._callExtension("establish_context", 0).then(([status, context]) => context);
  }

  async _releaseContext(context) {
    return await this._callExtension("release_context", context).then(([status]) => status);
  }


  async _listReaders(context) {
    return await this._callExtension("list_readers", context).then(([status, readers]) => {
      return Array.isArray(readers) ? readers : readers.split(",").filter(Boolean);
    });
  }

  async _getStatusChange(context, reader) {
    return await this._callExtension("get_status_change", context, 0, 1, 0, 0, reader).then(
      ([status, readerCount, currentState, eventState, atr]) => ({
        status,
        readerCount,
        currentState,
        eventState,
        atr,
      })
    );
  }

  async _connect(context, reader) {
    return await this._callExtension("connect", context, 2, 3, reader).then(
      ([status, cardContext, cardHandle, activeProtocol]) => ({
        cardHandle,
        activeProtocol,
      })
    );
  }

  async _disconnect(context, cardHandle) {
    return await this._callExtension("disconnect", context, cardHandle, 0).then(([status]) => status);
  }

  async _beginTransaction(context, cardHandle) {
    return await this._callExtension("begin_transaction", context, cardHandle).then(([status]) => status);
  }

  async _transmit(context, cardHandle, activeProtocol, apdu) {
    return await this._callExtension("transmit", context, cardHandle, activeProtocol, toHex(apdu)).then(
      ([status, context, card, protocol, response]) => fromHex(response)
    );
  }

  async _endTransaction(context, cardHandle, disposition = 0) {
    return await this._callExtension("end_transaction", context, cardHandle, disposition).then(
      ([status]) => status
    );
  }

  async _callExtension(name, ...args) {
    return new Promise((resolve, reject) => {
      const deviceId = "smartcard-relay";
      const completionId = Date.now().toString() + Math.random().toString(36);

      const message = {
        deviceId,
        completionId,
        type: name,
        args: args.join(","),
      };

      const onResponse = (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }

        if (response.status === "error" || response.result[0] !== "0x00000000") {
          reject(new Error(response.result[0] || "0x80100001"));
        } else {
          resolve(response.result);
        }
      };

      chrome.runtime.sendMessage(KASM_SMARTCARD_EXTENSION_ID, message, onResponse);
    });
  }
}

export default async (rfb) => {
  Log.Debug("smartcard.initializeSmartcardRelay");

  const sendSmartcardResponse = (command, payload = new Uint8Array(0)) => {
    Log.Debug(`smartcard.response: command=${commandToString(command)}, payloadLen=${payload.length}`);
    const packet = createRelayPacket(command, payload);
    rfb.sendUnixRelayData("smartcard", packet);
  };

  pagePort.open();
  rfb.addEventListener("disconnect", () => pagePort.closeAfterGrace());

  const clientSession = new SmartcardSession();
  // not awaited: the new relay must not wait on the old one's handles
  previousSession?.release();
  previousSession = clientSession;

  await clientSession.refresh();

  rfb.subscribeUnixRelay("smartcard", async (data) => {
    pagePort.open();
    // the card this request runs on, if any
    let cardHandle = null;

    try {
      const { command, payload } = parseRelayPacket(data);
      Log.Debug(`smartcard.request: command=${commandToString(command)}, payloadLen=${payload.length}`);

      switch (command) {
        case REQUEST_INITIALIZE:
          sendSmartcardResponse(RESPONSE_ACK);
          break;

        case REQUEST_STATUS:
          await clientSession.refresh();
          sendSmartcardResponse(RESPONSE_ACK, clientSession.cardAtr ? fromHex(clientSession.cardAtr) : new Uint8Array(0));
          break;

        case REQUEST_POWER_ON:
          await clientSession.powerOn();
          sendSmartcardResponse(RESPONSE_ACK);
          break;

        case REQUEST_POWER_OFF:
          cardHandle = clientSession.cardHandle;
          await clientSession.powerOff();
          sendSmartcardResponse(RESPONSE_ACK);
          break;

        case REQUEST_RESET:
          sendSmartcardResponse(RESPONSE_ACK);
          break;

        case REQUEST_TRANSMIT:
          await clientSession.powerOn();
          cardHandle = clientSession.cardHandle;
          const response = await clientSession.transmit(payload);
          sendSmartcardResponse(RESPONSE_ACK, response);
          break;

        default:
          throw new Error(`Unknown binary command: 0x${command.toString(16)}`);
      }
    } catch (error) {
      // Keeping a dead context or card would fail every request from here on, until the
      // reader is unplugged (the status poll then clears them).
      clientSession.recover(error, cardHandle);

      Log.Error(`Failed to process command: ${error.message}`);
      sendSmartcardResponse(RESPONSE_ERROR, new TextEncoder().encode(error.message));
    }
  });
};
