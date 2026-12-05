// Stand-in for real-time chat delivery (GraphQL over WebSocket).
// The client (PubSubProvider) connects to wss://realtime-pubsub-prod.dev-alter.net/graphql/ with subprotocol graphql-ws (Apollo style),
// sends {"type": "connection_init"} and waits for connection_ack. Without a connection it repeats chat/rooms -> chat/fetch_messages and the screen freezes.
// Here we accept the connection, return connection_ack and send nothing for subscriptions (start) (chat is not implemented by design; no messages arrive).
//
// To use:
//   - add "127.0.0.1 realtime-pubsub-prod.dev-alter.net" to hosts
//   - certificate ssl/pubsub.crt / ssl/pubsub.key (signed by the local CA; server.js's SNICallback uses it for this domain)
const { WebSocketServer } = require('ws');
const { L } = require('./lang');

const PUBSUB_TLS_NAMES = ['realtime-pubsub-prod.dev-alter.net', 'realtime-pubsub-review.dev-alter.net'];
const KEEP_ALIVE_MS = 20000;

function attach(server) {
    const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => (protocols.has('graphql-ws') ? 'graphql-ws' : [...protocols][0] || false) });
    server.on('upgrade', (req, socket, head) => {
        if (!String(req.url || '').startsWith('/graphql')) { socket.destroy(); return; }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
    wss.on('connection', (ws) => {
        console.log(L('pubsub: チャットの接続(メッセージは流さない)', 'pubsub: chat connection (no messages are sent)'));
        let timer = null;
        ws.on('message', (data) => {
            let msg = {};
            try { msg = JSON.parse(String(data)); } catch (e) { return; }
            if (msg.type === 'connection_init') {
                ws.send(JSON.stringify({ type: 'connection_ack' }));
                // Apollo-style keep-alive
                ws.send(JSON.stringify({ type: 'ka' }));
                timer = setInterval(() => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'ka' })); }, KEEP_ALIVE_MS);
            } else if (msg.type === 'stop' && msg.id != null) {
                ws.send(JSON.stringify({ type: 'complete', id: msg.id }));
            } else if (msg.type === 'connection_terminate') {
                ws.close();
            }
            // Return nothing for start (subscription): simply a state where no messages arrive
        });
        ws.on('close', () => clearInterval(timer));
        ws.on('error', () => clearInterval(timer));
    });
    return wss;
}

module.exports = { attach, PUBSUB_TLS_NAMES };
