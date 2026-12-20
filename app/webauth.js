/*
 * KasmVNC: web authentication with JSON Web Tokens (WebAuthMethod jwt).
 * Copyright (C) 2026 Kasm Technologies Corp
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * With WebAuthMethod jwt the server needs a token for the websocket and its
 * /api/ endpoints; this page's files need none. A token reaches the page in
 * one of two ways:
 *
 *  - an issuer such as Kasm Workspaces opens the page with "#jwt=<token>" in
 *    the URL fragment (the fragment is never sent to a server, so the token
 *    stays out of access logs), or
 *  - the user signs in on the page's login form, which posts to the server's
 *    /api/auth/login and gets a token back (when the server issues tokens).
 *
 * Browsers cannot set an Authorization header on a WebSocket, so the token
 * travels as a "kasmvnc.jwt.<token>" entry of Sec-WebSocket-Protocol.
 * The token is kept in sessionStorage: per tab, gone when the tab closes.
 *
 * logout() ends the login for either method; see it for how Basic
 * credentials, which the browser keeps, are replaced.
 */

export const SUBPROTOCOL = 'kasmvnc.jwt.';
const STORAGE_KEY = 'kasmvnc_jwt';
const TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function decodeSegment(segment) {
    let b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
}

// The token's exp claim (seconds since the epoch), or null if it has none or
// cannot be read. Only for deciding when to ask for a new token: the server
// verifies the signature.
export function tokenExpiry(token) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
        return null;
    }
    try {
        const payload = JSON.parse(decodeSegment(token.split('.')[1]));
        return typeof payload.exp === 'number' ? payload.exp : null;
    } catch (e) {
        return null;
    }
}

// True when the token looks well formed and has not expired (with a small
// margin, so a connection does not start with a token about to lapse).
export function tokenUsable(token, nowSeconds = Date.now() / 1000, marginSeconds = 5) {
    const exp = tokenExpiry(token);
    return exp !== null && exp > nowSeconds + marginSeconds;
}

// Takes "jwt=<token>" out of the URL fragment and removes it from the
// address bar and history, so it is not bookmarked or shared by copying the
// URL. Returns the token, or null.
export function takeTokenFromFragment(loc = window.location, hist = window.history) {
    const hash = loc.hash || '';
    if (!hash.startsWith('#')) {
        return null;
    }
    const parts = hash.substring(1).split('&');
    let token = null;
    const rest = parts.filter((part) => {
        if (part.startsWith('jwt=')) {
            try {
                token = decodeURIComponent(part.substring(4));
            } catch (e) {
                // Bad percent-encoding (e.g. a URL cut short): not a token,
                // but still take it out of the address bar.
                token = '';
            }
            return false;
        }
        return part !== '';
    });
    if (token === null) {
        return null;
    }
    const url = loc.pathname + loc.search + (rest.length ? '#' + rest.join('&') : '');
    try {
        hist.replaceState(hist.state, '', url);
    } catch (e) {
        // A sandboxed frame may refuse; the token is still used.
    }
    return TOKEN_RE.test(token) ? token : null;
}

export function loadToken(storage = window.sessionStorage) {
    try {
        return storage.getItem(STORAGE_KEY);
    } catch (e) {
        return null;
    }
}

export function storeToken(token, storage = window.sessionStorage) {
    try {
        storage.setItem(STORAGE_KEY, token);
    } catch (e) {
        // Storage may be unavailable (private mode); the token stays in memory.
    }
}

export function clearToken(storage = window.sessionStorage) {
    try {
        storage.removeItem(STORAGE_KEY);
    } catch (e) {
        // Nothing stored.
    }
}

// WebSocket subprotocols for a connection: "binary" first, so the server
// answers with it, then the token entry.
export function protocolsFor(token) {
    return token ? ['binary', SUBPROTOCOL + token] : ['binary'];
}

const BASIC_INFO = Object.freeze({method: 'basic', login: false, desktopLogout: false, desktopOs: ''});

// Asks the server how it authenticates. Resolves to null when the server
// could not be asked: it is unreachable, answers with a server error (5xx,
// e.g. a proxy while the server restarts) or with something that is not
// JSON. Then nothing is known about its method. A server without
// /api/auth/info (404), or one that wants Basic credentials for it (401),
// is a Basic server.
// With a token, desktopLogout is about that login: false for a view-only one.
export async function queryAuthInfo(fetchFn = window.fetch.bind(window), token = null) {
    try {
        const options = {cache: 'no-store', credentials: 'same-origin'};
        if (token) {
            options.headers = {Authorization: 'Bearer ' + token};
        }
        const response = await fetchFn('api/auth/info', options);
        if (response.status >= 500) {
            return null;
        }
        if (!response.ok) {
            return {...BASIC_INFO};
        }
        const info = await response.json();
        if (info === null || typeof info !== 'object') {
            return null;
        }
        return {
            method: info.method === 'jwt' ? 'jwt' : 'basic',
            login: info.login === true,
            // Log out can also sign the user out of their desktop session.
            desktopLogout: info.desktop_logout === true,
            desktopOs: typeof info.desktop_os === 'string' ? info.desktop_os : '',
        };
    } catch (e) {
        return null;
    }
}

// queryAuthInfo(), with a server that cannot be asked treated as Basic
// (the browser handles that).
export async function fetchAuthInfo(fetchFn = window.fetch.bind(window), token = null) {
    return (await queryAuthInfo(fetchFn, token)) || {...BASIC_INFO};
}

// Whether an api/auth/info answer differs from the method and login form
// this page loaded with.
export function authInfoDiffers(info, method, loginForm) {
    return info.method !== method || info.login !== loginForm;
}

// Whether the server now authenticates differently from what this page
// loaded with (an admin switched WebAuthMethod while the page was open).
// A login form then posts to an endpoint the server no longer has, or the
// browser's Basic prompt answers it; only a reload gets the right page.
// False when the server cannot be asked: an unreachable server has not
// changed its method, and reloading would lose the page's state.
export async function authChanged(method, loginForm, fetchFn = window.fetch.bind(window)) {
    const info = await queryAuthInfo(fetchFn);
    return info !== null && authInfoDiffers(info, method, loginForm);
}

// Whether the server refuses this token (a Log out revoked it, it expired,
// or the server no longer trusts its issuer). A browser is not told why a
// websocket failed to open, so after a failed connection the page asks
// api/auth/info, which answers "token": "refused" for a token it would not
// accept. False when the server accepts it or cannot say (unreachable,
// an older server): then the failure was something else.
export async function tokenRefused(token, fetchFn = window.fetch.bind(window)) {
    if (!token) {
        return false;
    }
    try {
        const response = await fetchFn('api/auth/info', {
            cache: 'no-store',
            credentials: 'same-origin',
            headers: {Authorization: 'Bearer ' + token},
        });
        if (!response.ok) {
            return false;
        }
        const info = await response.json();
        return info.token === 'refused';
    } catch (e) {
        return false;
    }
}

// Signs in on the server's login endpoint. Resolves to the token; rejects
// with an Error whose status is the HTTP status (401 for wrong credentials)
// and whose code is the server's error: 'invalid_credentials', or
// 'otp_required' when the operating system's login stack wants a one-time
// code (send it as otp with the same user name and password).
export async function login(username, password, fetchFn = window.fetch.bind(window), otp = '') {
    const request = {username, password};
    if (otp) {
        request.otp = otp;
    }
    const response = await fetchFn('api/auth/login', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(request),
        cache: 'no-store',
        credentials: 'same-origin',
    });
    if (!response.ok) {
        const err = new Error('login failed: HTTP ' + response.status);
        err.status = response.status;
        err.code = '';
        try {
            const body = await response.json();
            if (body && typeof body.error === 'string') {
                err.code = body.error;
            }
        } catch (e) {
            // Not JSON: keep the status only.
        }
        throw err;
    }
    const body = await response.json();
    if (typeof body.token !== 'string' || !TOKEN_RE.test(body.token)) {
        const err = new Error('login failed: no token in the response');
        err.status = response.status;
        throw err;
    }
    return body.token;
}

// User name of the credentials that replace the real ones on a Basic
// logout. The empty password is what the server recognises: it is never a
// login.
// After a refused login, empties a login form field only if it still holds
// what was sent. A refusal can take seconds (the OS delays failed logins),
// and whatever the user typed in the meantime is theirs to keep.
export function clearIfUnchanged(field, sent) {
    if (field.value !== sent) {
        return false;
    }
    field.value = '';
    return true;
}

export const LOGOUT_USER = 'logout';

// Makes the browser forget the Basic credentials it sends with every
// request. A script cannot clear the browser's credential cache, but a
// request that succeeds with other credentials replaces them: the server
// answers api/auth/logout with a challenge to the real credentials and with
// 200 to LOGOUT_USER and an empty password, which the browser then keeps.
// The next page load sends those, gets a challenge, and the browser shows
// its login prompt. Resolves to true when the replacement was accepted.
export function replaceBasicCredentials(xhrFactory = () => new XMLHttpRequest()) {
    return new Promise((resolve) => {
        try {
            const xhr = xhrFactory();
            xhr.open('GET', 'api/auth/logout', true, LOGOUT_USER, '');
            xhr.onloadend = () => resolve(xhr.status === 200);
            xhr.send();
        } catch (e) {
            resolve(false);
        }
    });
}

// After the server refused a connection (another account owns the
// session, the server is in use, a user rejected it): forgets this
// browser's credentials so the next attempt can sign in as someone else.
// Client side only: there is no login to end on the server. The Basic
// replacement (LOGOUT_USER, empty password) closes nothing. Never rejects.
export async function forgetCredentials(method, {
    xhrFactory = () => new XMLHttpRequest(),
    storage = window.sessionStorage,
} = {}) {
    clearToken(storage);
    if (method === 'basic') {
        return replaceBasicCredentials(xhrFactory);
    }
    return true;
}

// Posts api/auth/logout and replaces Basic credentials (see logout()).
// Resolves to {confirmed, answer}: whether the server confirmed, and its
// JSON answer (or null).
async function endLogin(method, token, desktop, fetchFn, xhrFactory, storage) {
    clearToken(storage);
    const headers = {'Content-Type': 'application/json'};
    if (method === 'jwt' && token) {
        headers.Authorization = 'Bearer ' + token;
    }
    let confirmed = false, answer = null;
    if (method !== 'jwt' || token) {
        try {
            const response = await fetchFn('api/auth/logout', {
                method: 'POST',
                headers,
                body: desktop ? '{"desktop": true}' : '{}',
                cache: 'no-store',
                credentials: 'same-origin',
            });
            confirmed = response.ok;
            if (confirmed && desktop) {
                try {
                    answer = await response.json();
                } catch (e) {
                    answer = null;
                }
            }
        } catch (e) {
            // Unreachable: the token is gone from this tab all the same.
        }
    }
    if (method === 'basic') {
        await replaceBasicCredentials(xhrFactory);
    }
    return {confirmed, answer};
}

// Ends this browser's web login (Disconnect): forgets the token kept in
// this tab, tells the server (POST api/auth/logout), which refuses the
// token from then on, and for Basic replaces the browser's credentials.
// The user's other browsers stay connected and the desktop session keeps
// running.
// Never rejects: even if the server cannot be reached, nothing here signs
// back in. Resolves to true when the server confirmed the logout.
export async function logout(method, token, {
    fetchFn = window.fetch.bind(window),
    xhrFactory = () => new XMLHttpRequest(),
    storage = window.sessionStorage,
} = {}) {
    return (await endLogin(method, token, false, fetchFn, xhrFactory, storage)).confirmed;
}

// Log out: ends every web login of the user (the server closes all of the
// user's connections and refuses their earlier tokens), and asks the
// server to sign the user out of their desktop session too (offered as
// desktop_logout in api/auth/info). Resolves to {confirmed, desktopLoggedOut, desktopError}:
// whether the server ended the web login, whether it signed the desktop
// out, and if not, its reason. Never rejects.
export async function logoutDesktop(method, token, {
    fetchFn = window.fetch.bind(window),
    xhrFactory = () => new XMLHttpRequest(),
    storage = window.sessionStorage,
} = {}) {
    const {confirmed, answer} = await endLogin(method, token, true, fetchFn, xhrFactory, storage);
    const desktopLoggedOut = !!(answer && answer.desktop_logged_out === true);
    let desktopError = '';
    if (!desktopLoggedOut) {
        desktopError = answer && typeof answer.desktop_error === 'string' ? answer.desktop_error : '';
    }
    return {confirmed, desktopLoggedOut, desktopError};
}
