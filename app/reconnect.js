/*
 * KasmVNC: automatic reconnect policy for the web client.
 * Copyright (C) 2026 Kasm Technologies Corp
 * Licensed under MPL 2.0 (see LICENSE.txt)
 */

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
export function shouldAutoReconnect({ enabled, inhibited, refused, graceful, serverAsked, superseded }) {
    if (inhibited || refused || graceful || superseded) {
        return false;
    }
    return enabled === true || serverAsked === true;
}
