// Stand-in for DMM's servers (payment SDK initialization etc. that the PC client calls at Game Start).
//   Pointing the following domains to 127.0.0.1 in hosts lets the PC client proceed without connecting to DMM.
//     api.store.games.dmm.com / ae.recibo.games.dmm.com / log.client-netgame.dmm.com
//   Response shapes are the same as the real server's records. Values (viewerId, signatures, etc.) are dummies.
//   The local server does not look at these values, so their content is meaningless (they just make the request succeed).
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data', 'dmm_mock');
const HOSTS = new Set(['api.store.games.dmm.com', 'ae.recibo.games.dmm.com', 'log.client-netgame.dmm.com']);
const read = (n) => fs.readFileSync(path.join(DIR, n));

module.exports = (app) => {
    app.use((req, res, next) => {
        const host = req.hostname;
        if (!HOSTS.has(host)) return next();
        const p = req.path;
        const json = (b) => res.set('Content-Type', 'application/json;charset=UTF-8').send(b);
        if (host === 'api.store.games.dmm.com') {
            if (p === '/log/sdk/usage') return res.status(200).end();        // Usage log submission. 200 with no body
        } else if (host === 'ae.recibo.games.dmm.com') {
            if (p === '/v2/pc/sdk/initialize') return json(read('initialize.json'));
            if (p === '/v1/receipts') return json(read('receipts.json'));
            if (p === '/v2/receipts/subscriptions') return json(read('subscriptions.json'));
            if (p === '/v1/batch/skus') {
                // Return the requested product IDs as-is as dummy products
                const ids = (req.body && req.body.productId) || [];
                return json(JSON.stringify({ skus: ids.map((id) => ({ productId: id, type: 'MANAGED', title: String(id).split('.').pop(), description: '', price: '0pt', priceAmountMicros: 0, priceCurrencyCode: 'DPT' })) }));
            }
        } else if (host === 'log.client-netgame.dmm.com') {
            if (p === '/client_access.php') return res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-cache' }).send(read('client_access.gif'));
        }
        console.log(L('dmm_mock: 未対応', 'dmm_mock: unsupported'), host, req.method, req.originalUrl);
        res.status(200).json({});
    });
};
