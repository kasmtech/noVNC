/*
 * KasmVNC: HTML5 VNC client
 * Copyright (C) 2024 Kasm Technologies
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * Encapsulates BroadcastChannel secondary discovery, cross-tab / cross-session
 * isolation, and heuristic reload-vs-close grace timers.
 */

import { uuidv4 } from '../core/util/strings.js';

const REFERENCED_CLOSE_GRACE_MS = 150;
const UNREFERENCED_CLOSE_GRACE_MS = 600;
const ALIVE_RELOAD_TIMEOUT_MS = 1500;
const OPEN_WINDOW_RELOAD_TIMEOUT_MS = 2000;

function hasValidBounds(bounds) {
    return Boolean(
        bounds &&
        Number.isFinite(bounds.left) &&
        Number.isFinite(bounds.top) &&
        Number.isFinite(bounds.width) && bounds.width > 0 &&
        Number.isFinite(bounds.height) && bounds.height > 0
    );
}

/**
 * Coordinates discovery and unload-vs-reload grace timers for secondary
 * display windows over a shared origin BroadcastChannel.
 */
export class SecondaryPresenceTracker {
    /**
     * @param {Object} hooks Host UI integration callbacks.
     */
    constructor(hooks) {
        this._hooks = hooks;
        this.instanceId = uuidv4();
        this.unloading = false;

        this._channel = null;
        this._channelCtor = null;
        this._boundOnMessage = event => this.handleMessage(event);

        this._probedSecondaries = new Map();
        this._pendingCloseTimers = new Map();
        this._reloadingTimers = new Map();
        this._foreignSecondaryWindows = new Map();
        this._foreignPrimaryIds = new Set();
    }

    get probedCount() {
        return this._probedSecondaries.size;
    }

    init() {
        if (typeof BroadcastChannel === 'undefined') {
            return;
        }
        const connId = this._hooks.getConnectionID();
        if (!connId) {
            return;
        }
        if (this._channel &&
            this._channel.name === connId &&
            !this._channel._closed &&
            this._channelCtor === BroadcastChannel) {
            return;
        }
        this._closeChannel();
        this._channelCtor = BroadcastChannel;
        this._channel = new BroadcastChannel(connId);
        this._channel.addEventListener('message', this._boundOnMessage);
    }

    probe(clearForeign = true) {
        this.init();
        if (!this._channel) {
            return;
        }
        if (clearForeign) {
            this._foreignSecondaryWindows.clear();
            this._foreignPrimaryIds.clear();
        }
        try {
            this._channel.postMessage({
                eventType: 'probe_secondaries',
                requesterId: this.instanceId,
                sessionScope: this._hooks.getSessionScope(),
            });
        } catch (err) {
            // Ignore closed/unready channel during page teardown.
        }
    }

    announcePrimaryInactive(primaryScreenID) {
        if (!this._channel || !primaryScreenID) {
            return;
        }
        try {
            this._channel.postMessage({
                eventType: 'primary_inactive',
                instanceId: this.instanceId,
                primaryScreenID,
                sessionScope: this._hooks.getSessionScope(),
            });
        } catch (err) {
            // Ignore channel failures during unload/disconnect.
        }
    }

    announcePrimaryUnloading(primaryScreenID) {
        this.init();
        if (!this._channel) {
            return;
        }
        try {
            this._channel.postMessage({
                eventType: 'primary_unloading',
                instanceId: this.instanceId,
                primaryScreenID: primaryScreenID || null,
                sessionScope: this._hooks.getSessionScope(),
            });
        } catch (err) {
            // Ignore channel failures during unload.
        }
    }

    markRegistered(windowId) {
        if (windowId) {
            this._clearTimersForWindow(windowId);
        }
    }

    hasPendingTransitions() {
        return this._pendingCloseTimers.size > 0 || this._reloadingTimers.size > 0;
    }

    isPendingOrReloading(windowId) {
        return Boolean(
            windowId &&
            (this._pendingCloseTimers.has(windowId) || this._reloadingTimers.has(windowId))
        );
    }

    getPendingAndReloadingIds() {
        const ids = new Set();
        for (const windowId of this._pendingCloseTimers.keys()) {
            if (windowId) {
                ids.add(windowId);
            }
        }
        for (const windowId of this._reloadingTimers.keys()) {
            if (windowId) {
                ids.add(windowId);
            }
        }
        return ids;
    }

    getActiveProbedIds() {
        const ids = [];
        for (const [probedId, info] of this._probedSecondaries.entries()) {
            if (!this._foreignSecondaryWindows.has(probedId) &&
                !(info && info.primaryScreenID && this._foreignPrimaryIds.has(info.primaryScreenID))) {
                ids.push(probedId);
            }
        }
        return ids;
    }

    hasProbed(windowId) {
        return this._probedSecondaries.has(windowId);
    }

    getProbed(windowId) {
        return this._probedSecondaries.get(windowId) || null;
    }

    getProbedEntries() {
        return Array.from(this._probedSecondaries.entries());
    }

    deleteProbed(windowId) {
        this._probedSecondaries.delete(windowId);
    }

    pruneProbed(activeWindowIds) {
        for (const windowId of Array.from(this._probedSecondaries.keys())) {
            if (!activeWindowIds.has(windowId)) {
                this._probedSecondaries.delete(windowId);
            }
        }
    }

    clearProbed() {
        this._probedSecondaries.clear();
    }

    hasForeignPrimary(primaryScreenID) {
        return this._foreignPrimaryIds.has(primaryScreenID);
    }

    clearReloadTimers() {
        this._clearTimerMap(this._reloadingTimers);
    }

    clearAllTimers() {
        this._clearTimerMap(this._pendingCloseTimers);
        this._clearTimerMap(this._reloadingTimers);
    }

    dispose() {
        this.clearAllTimers();
        this._closeChannel();
        this._probedSecondaries.clear();
        this._foreignSecondaryWindows.clear();
        this._foreignPrimaryIds.clear();
        this.unloading = false;
    }

    handleMessage(event) {
        if (!event || !event.data || typeof event.data !== 'object') {
            return;
        }
        const data = event.data;
        if (!this._matchesSessionScope(data.sessionScope)) {
            return;
        }

        switch (data.eventType) {
            case 'probe_secondaries':
                this._onProbeSecondaries(data);
                break;
            case 'primary_active':
                this._onPrimaryActive(data);
                break;
            case 'primary_inactive':
                this._onPrimaryInactive(data);
                break;
            case 'secondary_alive':
                if (this._hooks.isSafeWindowKey(data.windowId)) {
                    this._onSecondaryAlive(data);
                }
                break;
            case 'secondary_bounds_changed':
                if (this._hooks.isSafeWindowKey(data.windowId) && hasValidBounds(data.targetBounds)) {
                    this._onSecondaryBoundsChanged(data);
                }
                break;
            case 'secondaryclosed':
                if (this._hooks.isSafeWindowKey(data.windowId)) {
                    this._onSecondaryClosed(data);
                }
                break;
            default:
                break;
        }
    }

    _onProbeSecondaries(data) {
        if (data.requesterId && data.requesterId === this.instanceId) {
            return;
        }
        const { rfb, registeredWindows } = this._hooks.getState();
        if (rfb && rfb._isPrimaryDisplay &&
            rfb._rfbConnectionState !== 'disconnected' &&
            rfb._rfbConnectionState !== 'disconnecting') {
            try {
                this._channel?.postMessage({
                    eventType: 'primary_active',
                    instanceId: this.instanceId,
                    primaryScreenID: rfb._display ? rfb._display.screenID : null,
                    sessionScope: this._hooks.getSessionScope(),
                    windowIds: Array.from(registeredWindows.values()).filter(Boolean),
                });
            } catch (err) {
                // Ignore transient channel write errors.
            }
        }
    }

    _onPrimaryActive(data) {
        if (data.instanceId === this.instanceId) {
            return;
        }
        if (data.primaryScreenID) {
            this._foreignPrimaryIds.add(data.primaryScreenID);
            for (const [wid, info] of Array.from(this._probedSecondaries.entries())) {
                if (info && info.primaryScreenID === data.primaryScreenID) {
                    this._probedSecondaries.delete(wid);
                    this._hooks.deleteTargetBounds(wid);
                }
            }
        }
        if (Array.isArray(data.windowIds)) {
            for (const wid of data.windowIds) {
                if (this._hooks.isSafeWindowKey(wid)) {
                    this._foreignSecondaryWindows.set(wid, data.primaryScreenID || '');
                    this._probedSecondaries.delete(wid);
                    this._hooks.deleteTargetBounds(wid);
                }
            }
        }
    }

    _onPrimaryInactive(data) {
        if (data.instanceId === this.instanceId || !data.primaryScreenID) {
            return;
        }
        this._foreignPrimaryIds.delete(data.primaryScreenID);
        for (const [wid, owner] of Array.from(this._foreignSecondaryWindows.entries())) {
            if (owner === data.primaryScreenID) {
                this._foreignSecondaryWindows.delete(wid);
            }
        }
    }

    _isOwnedByForeignPrimary(data, hasRfb, thisPrimaryId) {
        if (hasRfb && data.primaryScreenID && thisPrimaryId && data.primaryScreenID !== thisPrimaryId) {
            return true;
        }
        const foreignOwner = this._foreignSecondaryWindows.get(data.windowId);
        return Boolean(
            (foreignOwner !== undefined && foreignOwner !== thisPrimaryId) ||
            (data.primaryScreenID && data.primaryScreenID !== thisPrimaryId &&
                this._foreignPrimaryIds.has(data.primaryScreenID))
        );
    }

    _onSecondaryBoundsChanged(data) {
        const { rfb } = this._hooks.getState();
        const hasRfb = Boolean(
            rfb &&
            rfb._rfbConnectionState !== 'disconnected' &&
            rfb._rfbConnectionState !== 'disconnecting'
        );
        const thisPrimaryId = (rfb && rfb._display) ? rfb._display.screenID : null;
        if (this._isOwnedByForeignPrimary(data, hasRfb, thisPrimaryId)) {
            return;
        }
        const existing = this._probedSecondaries.get(data.windowId);
        if (existing) {
            existing.targetBounds = data.targetBounds;
            existing.lastSeenAt = Date.now();
        }
        this._hooks.setTargetBounds(data.windowId, data.targetBounds, true);
    }

    _onSecondaryAlive(data) {
        const { rfb, displayWindows, registeredWindows } = this._hooks.getState();
        const hasRfb = Boolean(
            rfb &&
            rfb._rfbConnectionState !== 'disconnected' &&
            rfb._rfbConnectionState !== 'disconnecting'
        );
        const isConnectingOrConnected = Boolean(
            rfb && (rfb._rfbConnectionState === 'connected' || rfb._rfbConnectionState === 'connecting')
        );
        const thisPrimaryId = (rfb && rfb._display) ? rfb._display.screenID : null;

        if (this._isOwnedByForeignPrimary(data, hasRfb, thisPrimaryId)) {
            return;
        }

        const alreadyRegisteredWin = hasRfb && this._isWindowRegistered(rfb, registeredWindows, data.windowId);
        const pendingClose = this._pendingCloseTimers.get(data.windowId);
        if (pendingClose) {
            clearTimeout(pendingClose);
            this._pendingCloseTimers.delete(data.windowId);
            if (!alreadyRegisteredWin) {
                this._armReloadTimer(data.windowId, ALIVE_RELOAD_TIMEOUT_MS);
            }
        }

        this._probedSecondaries.set(data.windowId, {
            windowId: data.windowId,
            screenID: data.screenID || null,
            primaryScreenID: data.primaryScreenID || null,
            targetBounds: data.targetBounds || null,
            lastSeenAt: Date.now(),
        });
        if (hasValidBounds(data.targetBounds)) {
            const existingBounds = typeof this._hooks.getTargetBounds === 'function'
                ? this._hooks.getTargetBounds(data.windowId)
                : null;
            const isTransientZero = displayWindows.has(data.windowId) &&
                data.targetBounds.left === 0 && data.targetBounds.top === 0 &&
                existingBounds && (existingBounds.left !== 0 || existingBounds.top !== 0);
            if (!isTransientZero) {
                this._hooks.setTargetBounds(data.windowId, data.targetBounds);
            }
        }

        if (isConnectingOrConnected) {
            if (typeof rfb.expectSecondaryScreens === 'function') {
                const openIds = new Set(Array.from(displayWindows.keys()).filter(id => id !== 'primary'));
                for (const id of this._probedSecondaries.keys()) {
                    openIds.add(id);
                }
                rfb.expectSecondaryScreens(openIds.size);
            }
            const alreadyAttached = data.screenID &&
                rfb._display &&
                rfb._display.screens.some(s => s.screenID === data.screenID);
            if (!alreadyAttached && !alreadyRegisteredWin &&
                typeof rfb.rebroadcastPrimaryConnected === 'function') {
                rfb.rebroadcastPrimaryConnected();
            }
        }
    }

    _onSecondaryClosed(data) {
        if (this.unloading) {
            return;
        }
        const winId = data.windowId;
        const { displayWindows, hasSavedLayout } = this._hooks.getState();
        if (this._foreignSecondaryWindows.has(winId) &&
            !displayWindows.has(winId) && !hasSavedLayout(winId)) {
            return;
        }

        const prevTimer = this._pendingCloseTimers.get(winId);
        if (prevTimer) {
            clearTimeout(prevTimer);
        }
        const graceDelay = displayWindows.has(winId)
            ? REFERENCED_CLOSE_GRACE_MS
            : UNREFERENCED_CLOSE_GRACE_MS;

        const timer = setTimeout(() => {
            this._pendingCloseTimers.delete(winId);
            if (this.unloading) {
                return;
            }
            const { displayWindows: latestWindows } = this._hooks.getState();
            const win = latestWindows.get(winId);
            if (win && !win.closed) {
                // Keep layout protected while window remains open across slow reload.
                this._armReloadTimer(winId, OPEN_WINDOW_RELOAD_TIMEOUT_MS);
                return;
            }
            this._probedSecondaries.delete(winId);
            this._hooks.onWindowClosed(winId);
        }, graceDelay);
        this._pendingCloseTimers.set(winId, timer);
    }

    _matchesSessionScope(incomingScope) {
        const ownScope = this._hooks.getSessionScope();
        return !ownScope || !incomingScope || ownScope === incomingScope;
    }

    _isWindowRegistered(rfb, registeredWindows, windowId) {
        if (!rfb || !rfb._display) {
            return false;
        }
        for (const [sid, wid] of registeredWindows.entries()) {
            if (wid === windowId && rfb._display.screens.some(s => s.screenID === sid)) {
                return true;
            }
        }
        return false;
    }

    _armReloadTimer(winId, delayMs) {
        this._clearTimer(this._reloadingTimers, winId);
        const timer = setTimeout(() => {
            this._reloadingTimers.delete(winId);
            this._hooks.onPruneNeeded();
        }, delayMs);
        this._reloadingTimers.set(winId, timer);
    }

    _clearTimersForWindow(winId) {
        this._clearTimer(this._pendingCloseTimers, winId);
        this._clearTimer(this._reloadingTimers, winId);
    }

    _clearTimer(timerMap, key) {
        const timer = timerMap.get(key);
        if (timer) {
            clearTimeout(timer);
            timerMap.delete(key);
        }
    }

    _clearTimerMap(timerMap) {
        for (const timer of timerMap.values()) {
            clearTimeout(timer);
        }
        timerMap.clear();
    }

    _closeChannel() {
        if (!this._channel) {
            return;
        }
        try {
            this._channel.removeEventListener('message', this._boundOnMessage);
            this._channel.close();
        } catch (err) {
            // Ignore close errors during teardown.
        }
        this._channel = null;
        this._channelCtor = null;
    }
}
