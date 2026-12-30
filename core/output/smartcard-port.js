import * as Log from "../util/logging.js";

const PORT_NAME = "kasm-smartcard-page";

// An extension that does not listen for the port has Chrome drop it at once
const UNHEARD_MS = 1000;

// A port to the smartcard extension that stays open while this page uses cards, so that
// the extension can release them when the page goes away.
export default class SmartcardPagePort {
    constructor(extensionId, { graceMs = 10000 } = {}) {
        this._extensionId = extensionId;
        this._graceMs = graceMs;
        this._port = null;
        this._closeTimer = null;
        this._unheard = false;
    }

    open() {
        clearTimeout(this._closeTimer);

        if (this._port || this._unheard) return;

        try {
            const port = window.chrome.runtime.connect(this._extensionId, { name: PORT_NAME });
            const openedAt = Date.now();

            port.onDisconnect.addListener(() => {
                // Chrome logs the error unless it is read
                void window.chrome.runtime.lastError;
                this._unheard = Date.now() - openedAt <= UNHEARD_MS;
                this._port = null;
            });
            this._port = port;
        } catch (error) {
            Log.Debug(`smartcard.port: not opened: ${error.message}`);
        }
    }

    // Waits before closing, so that a session that reconnects keeps its cards
    closeAfterGrace() {
        clearTimeout(this._closeTimer);

        this._closeTimer = setTimeout(() => {
            this._port?.disconnect();
            this._port = null;
        }, this._graceMs);
    }
}
