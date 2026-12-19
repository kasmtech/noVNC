/*
 * KasmVNC: the Accept/Reject prompt for a connection waiting for approval
 * (server setting user_session.concurrent_connections_prompt). Shown when
 * RFB dispatches "connectionquery", closed on "connectionqueryclosed".
 */

import { QueryFlags } from '../core/connectionquery.js';
import { fillTemplate } from './webutil.js';

function el(tag, attrs, text) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        e.setAttribute(k, v);
    }
    if (text !== undefined) {
        e.textContent = text;
    }
    return e;
}

export default class ConnectionQueryDialog {
    // parent: element the dialog is added to.
    // onAnswer(id, accept): sends the answer to the server.
    // Options for tests: now(), setInterval/clearInterval, translate(text).
    constructor(parent, onAnswer, options = {}) {
        this._onAnswer = onAnswer;
        this._now = options.now || (() => Date.now());
        this._setInterval = options.setInterval || ((fn, ms) => window.setInterval(fn, ms));
        this._clearInterval = options.clearInterval || (id => window.clearInterval(id));
        this._ = options.translate || (s => s);
        this._request = null;
        this._deadline = 0;
        this._timer = null;

        const _ = this._;
        this.root = el('div', {
            id: 'noVNC_connection_query_dlg',
            class: 'noVNC_center',
            role: 'alertdialog',
            'aria-modal': 'true',
            'aria-labelledby': 'noVNC_connection_query_title',
            'aria-describedby': 'noVNC_connection_query_text',
        });
        const box = el('div', { class: 'noVNC_connection_query' });
        box.append(el('div', { id: 'noVNC_connection_query_title', class: 'noVNC_connection_query_title' },
                      _("Connection request")));
        this._text = el('div', { id: 'noVNC_connection_query_text' });
        this._warning = el('div', { id: 'noVNC_connection_query_warning' },
                           _("Accepting disconnects you and every other user of this session."));
        this._countdown = el('div', { id: 'noVNC_connection_query_countdown', 'aria-live': 'polite' });
        const buttons = el('div', { class: 'noVNC_connection_query_buttons' });
        this._reject = el('button', { id: 'noVNC_connection_query_reject', type: 'button' }, _("Reject"));
        this._accept = el('button', { id: 'noVNC_connection_query_accept', type: 'button' }, _("Accept"));
        buttons.append(this._reject, this._accept);
        box.append(this._text, this._warning, this._countdown, buttons);
        this.root.append(box);
        parent.append(this.root);

        this._reject.addEventListener('click', () => this._answer(false));
        this._accept.addEventListener('click', () => this._answer(true));
    }

    get open() {
        return this._request !== null;
    }

    get requestId() {
        return this._request ? this._request.id : null;
    }

    // req: {id, user, address, flags, timeoutMs} from RFB.
    show(req) {
        const _ = this._;
        this._stopTimer();
        this._request = req;
        this._deadline = this._now() + req.timeoutMs;
        const user = req.user || _("An unnamed user");
        // The user name and address come from the connecting side: fill
        // them in one pass, without replacement patterns.
        this._text.textContent = req.address
            ? fillTemplate(_("{user} ({address}) wants to connect to this session."),
                           { user, address: req.address })
            : fillTemplate(_("{user} wants to connect to this session."), { user });
        this._warning.hidden = !(req.flags & QueryFlags.disconnectsOthers);
        this._accept.disabled = false;
        this._reject.disabled = false;
        this._tick();
        this._timer = this._setInterval(() => this._tick(), 250);
        this.root.classList.add('noVNC_open');
    }

    // The server closed request 'id' (answered elsewhere, timed out or
    // withdrawn). Without an id, closes whatever is shown.
    close(id) {
        if (!this._request || (id !== undefined && id !== this._request.id)) {
            return;
        }
        this._hide();
    }

    secondsLeft() {
        if (!this._request) {
            return 0;
        }
        return Math.max(0, Math.ceil((this._deadline - this._now()) / 1000));
    }

    _tick() {
        const left = this.secondsLeft();
        if (left <= 0) {
            // The server rejects it on its own clock; just stop asking.
            this._hide();
            return;
        }
        this._countdown.textContent = fillTemplate(this._("Rejected automatically in {seconds} s"),
                                                   { seconds: left });
    }

    _answer(accept) {
        if (!this._request) {
            return;
        }
        const id = this._request.id;
        this._hide();
        this._onAnswer(id, accept);
    }

    _stopTimer() {
        if (this._timer !== null) {
            this._clearInterval(this._timer);
            this._timer = null;
        }
    }

    _hide() {
        this._stopTimer();
        this._request = null;
        this.root.classList.remove('noVNC_open');
    }
}
