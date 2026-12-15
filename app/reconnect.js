/*
 * KasmVNC: automatic reconnect policy for the web client.
 * Copyright (C) 2026 Kasm Technologies Corp
 * Licensed under MPL 2.0 (see LICENSE.txt)
 */

// WebSocket close code the server sends when a logout ended this
// connection's login (KASM_WS_CLOSE_LOGGED_OUT in websocket.h): Log out in
// another browser of the same user, or this login's token was revoked.
export const CLOSE_LOGGED_OUT = 4001;

// WebSocket close code the server sends when it is restarting and asks the
// client to connect again (KASM_WS_CLOSE_RECONNECT): the Windows console
// moved to another session. Same as the disconnect notice's reconnect
// flag, which a reset of the server's internal connection can lose.
export const CLOSE_RECONNECT = 4002;

// Whether the client should reconnect by itself after a disconnect.
//  enabled   - the "reconnect" setting
//  inhibited - the user disconnected, logged out, or retries ran out
//  refused   - the server refused this connection after the security
//              handshake (wrong credentials, another account owns the
//              session, the server is in use, a user rejected it). Trying
//              again cannot change that answer; it would only repeat the
//              refusal, prompt the session's users again and count toward
//              the server's failed-login blacklist.
//  graceful  - the server announced an orderly shutdown
//  serverAsked - the server announced a restart and asked clients to
//              connect again (e.g. the Windows console moved to another
//              session); this reconnects even when the setting is off
//  superseded - another connection took over the session (exclusive
//              sessions); reconnecting would take it back from that user
//  loggedOut - the server closed the connection because the login ended
//              (CLOSE_LOGGED_OUT); this wins over serverAsked, since Log
//              out also restarts the Windows server
export function shouldAutoReconnect({ enabled, inhibited, refused, graceful, serverAsked, superseded, loggedOut }) {
    if (inhibited || refused || graceful || superseded || loggedOut) {
        return false;
    }
    return enabled === true || serverAsked === true;
}

// Whether a disconnect event's detail says the server asked this client to
// connect again: the disconnect notice's reconnect flag, or, when that
// notice was lost, the close code.
export function serverAskedReconnect(detail) {
    return detail?.serverNotice?.reconnect === true || detail?.code === CLOSE_RECONNECT;
}
