/*
 * KasmVNC: confirmation before Log out, which also signs the user out of
 * their desktop session on the server (Windows with single sign-on). Not
 * shown for Disconnect, which leaves the desktop running.
 */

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

export default class LogoutConfirmDialog {
    // parent: element the dialog is added to.
    // onConfirm(): the user chose Log out.
    // Options: translate(text) for tests and translations.
    constructor(parent, onConfirm, options = {}) {
        this._onConfirm = onConfirm;
        this._ = options.translate || (s => s);
        const _ = this._;

        this.root = el('div', {
            id: 'noVNC_logout_confirm_dlg',
            class: 'noVNC_center',
            role: 'alertdialog',
            'aria-modal': 'true',
            'aria-labelledby': 'noVNC_logout_confirm_title',
            'aria-describedby': 'noVNC_logout_confirm_text',
        });
        const box = el('div', { class: 'noVNC_connection_query' });
        this._title = el('div', { id: 'noVNC_logout_confirm_title', class: 'noVNC_connection_query_title' });
        this._text = el('div', { id: 'noVNC_logout_confirm_text' });
        const buttons = el('div', { class: 'noVNC_connection_query_buttons' });
        this._cancel = el('button', { id: 'noVNC_logout_confirm_cancel', type: 'button' }, _("Cancel"));
        this._confirm = el('button', { id: 'noVNC_logout_confirm_ok', type: 'button' }, _("Log out"));
        buttons.append(this._cancel, this._confirm);
        box.append(this._title, this._text, buttons);
        this.root.append(box);
        parent.append(this.root);

        this._cancel.addEventListener('click', () => this.close());
        this._confirm.addEventListener('click', () => {
            this.close();
            this._onConfirm();
        });
        this.root.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                this.close();
            }
        });
    }

    get open() {
        return this.root.classList.contains('noVNC_open');
    }

    // os: the desktop's operating system as the server names it
    // ("Windows", "Linux"), or empty.
    show(os) {
        const _ = this._;
        const desktop = os ? fillTemplate(_("{os} desktop session"), { os }) : _("desktop session");
        this._title.textContent = fillTemplate(_("Log out of your {desktop}?"), { desktop });
        this._text.textContent =
            fillTemplate(_("This disconnects you and signs you out of your {desktop} on the remote computer. " +
                           "Programs open there are closed, and unsaved work is lost. " +
                           "To leave the desktop running, use Disconnect instead."), { desktop });
        this.root.classList.add('noVNC_open');
        // Cancel is the safe default for Enter.
        this._cancel.focus();
    }

    close() {
        this.root.classList.remove('noVNC_open');
    }
}
