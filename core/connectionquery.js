/*
 * KasmVNC connection-approval prompt (QueryConnect), wire format.
 *
 * Server and client use message type 197 (messages.msgTypeConnectionQuery);
 * the server sends it only to clients that announced
 * encodings.pseudoEncodingConnectionQuery. See KasmVNC
 * common/rfb/ConnectionQuery.h for the server's rules.
 *
 * Server -> client, after the type byte:
 *   Request: U8 kind=0, U8 flags, U8 pad, U32 id, U32 timeoutMs,
 *            U32 length + user name (UTF-8), U32 length + address (UTF-8)
 *   Closed:  U8 kind=1, U8 reason, U8 pad, U32 id
 * Client -> server:
 *   U8 type=197, U8 decision (1 accept, 0 reject), U16 pad, U32 id
 */

import { decodeUTF8 } from './util/strings.js';
import { messages } from './messages.js';

export const QueryKind = { request: 0, closed: 1 };

export const QueryFlags = {
    // Accepting closes every existing connection (exclusive session that
    // disconnects existing users).
    disconnectsOthers: 0x01,
};

// Why the server closed a prompt. Values are fixed by the protocol.
export const QueryCloseReason = {
    accepted: 0,
    rejected: 1,
    timedOut: 2,
    withdrawn: 3,
    noAnswerer: 4,
};

// The server sends at most 256 bytes; anything far larger is a broken stream.
export const MAX_QUERY_STRING = 4096;

function text(bytes) {
    return decodeUTF8(bytes, true);
}

// Reads one connection-query message; the type byte has already been
// consumed. Returns null when more data is needed (the queue is rewound to
// the type byte), or {kind: 'request', id, flags, timeoutMs, user, address}
// or {kind: 'closed', id, reason}. Throws on a malformed message.
export function readConnectionQuery(sock) {
    if (sock.rQwait("ConnectionQuery header", 7, 1)) {
        return null;
    }
    const kind = sock.rQshift8();
    const arg = sock.rQshift8();
    sock.rQskipBytes(1);
    const id = sock.rQshift32() >>> 0;

    if (kind === QueryKind.closed) {
        return { kind: 'closed', id, reason: arg };
    }
    if (kind !== QueryKind.request) {
        throw new Error("Unknown connection query message kind " + kind);
    }

    if (sock.rQwait("ConnectionQuery request", 8, 8)) {
        return null;
    }
    const timeoutMs = sock.rQshift32() >>> 0;
    const userLen = sock.rQshift32() >>> 0;
    if (userLen > MAX_QUERY_STRING) {
        throw new Error("Connection query user name too long");
    }
    if (sock.rQwait("ConnectionQuery user", userLen + 4, 16)) {
        return null;
    }
    const user = text(sock.rQshiftStr(userLen));
    const addrLen = sock.rQshift32() >>> 0;
    if (addrLen > MAX_QUERY_STRING) {
        throw new Error("Connection query address too long");
    }
    if (sock.rQwait("ConnectionQuery address", addrLen, 20 + userLen)) {
        return null;
    }
    const address = text(sock.rQshiftStr(addrLen));

    return { kind: 'request', id, flags: arg, timeoutMs, user, address };
}

// Sends the answer to request 'id'.
export function writeConnectionQueryReply(sock, id, accept) {
    const buff = sock._sQ;
    const offset = sock._sQlen;

    buff[offset] = messages.msgTypeConnectionQuery;
    buff[offset + 1] = accept ? 1 : 0;
    buff[offset + 2] = 0;
    buff[offset + 3] = 0;
    buff[offset + 4] = (id >>> 24) & 0xff;
    buff[offset + 5] = (id >>> 16) & 0xff;
    buff[offset + 6] = (id >>> 8) & 0xff;
    buff[offset + 7] = id & 0xff;

    sock._sQlen += 8;
    sock.flush();
}
