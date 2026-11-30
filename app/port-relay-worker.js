/**
 * port-relay-worker.js — SharedWorker that hands off a direct MessageChannel
 * between the primary display and a secondary display window.
 *
 * Protocol:
 *   Primary  → worker: { type: 'primary_ready',   screenIndex: N }
 *   Secondary → worker: { type: 'secondary_ready', screenIndex: N }
 *
 *   Worker → primary:   { type: 'port', screenIndex: N, port: MessagePort }
 *   Worker → secondary: { type: 'port', port: MessagePort }
 *
 * Once both sides have registered for the same screenIndex the worker creates
 * a MessageChannel and transfers one port to each side, then deletes the room
 * entry — it is no longer in the data path after handoff.
 */

const rooms = new Map(); // screenIndex → { primaryPort?, secondaryPort? }

self.onconnect = function (e) {
    const port = e.ports[0];
    port.start();

    port.onmessage = function (ev) {
        if (!ev || !ev.data || typeof ev.data !== 'object') {
            return;
        }
        const {type, screenIndex, screenID} = ev.data;
        if (type === 'cleanup') {
            if (screenID && typeof screenIndex === 'number') {
                rooms.delete(`${screenID}:${screenIndex}`);
            } else if (screenID) {
                for (const key of Array.from(rooms.keys())) {
                    if (String(key).startsWith(`${screenID}:`)) {
                        rooms.delete(key);
                    }
                }
            } else if (typeof screenIndex === 'number') {
                rooms.delete(screenIndex);
            } else {
                for (const [key, room] of Array.from(rooms.entries())) {
                    if (room.primaryPort === port || room.secondaryPort === port) {
                        rooms.delete(key);
                    }
                }
            }
            return;
        }
        if (typeof screenIndex !== 'number') {
            return;
        }

        const roomKey = screenID ? `${screenID}:${screenIndex}` : screenIndex;
        if (!rooms.has(roomKey)) {
            rooms.set(roomKey, {});
        }

        const room = rooms.get(roomKey);

        if (type === 'primary_ready') {
            room.primaryPort = port;
        } else if (type === 'secondary_ready') {
            room.secondaryPort = port;
        } else {
            return;
        }

        if (room.primaryPort && room.secondaryPort) {
            const {port1, port2} = new MessageChannel();
            try {
                room.primaryPort.postMessage({type: 'port', screenIndex, screenID, port: port1}, [port1]);
                room.secondaryPort.postMessage({type: 'port', screenIndex, screenID, port: port2}, [port2]);
            } finally {
                rooms.delete(roomKey);
            }
        }
    };
};
