// Gem balance shown to the client.
// This server keeps one gem balance (lib/inventory.js stones(), the free gems). The client keeps paid and free gems apart:
// goods that cost paid gems (Item_Stone_Paid, e.g. the packs in the gem shop) cannot be bought with a paid balance of 0,
// so free gems had little use. With "gemsAsPaid" (data/config.json, default true) every /v1 response reports the whole
// balance as paid gems (paidStoneBalance = balance, freeStoneBalance = 0). The total the client shows stays the same, and
// goods priced in free gems can still be bought (the client takes free or paid gems for them). Payments are taken from the
// one balance either way (lib/shop.js payId, lib/gacha.js).
// Also PayGemAmount / NoPayGemAmount (gems spent, user/recover_stamina) move to the paid side the same way.
const config = require('./config');

const enabled = () => config.get('gemsAsPaid') !== false;

// Rewrite balances in a response object (objects and arrays down to a few levels; the fields sit in result or result[0])
function rewrite(o, depth = 0) {
    if (!o || typeof o !== 'object' || depth > 4) return;
    if (Array.isArray(o)) { for (const x of o) rewrite(x, depth + 1); return; }
    if (typeof o.freeStoneBalance === 'number' || typeof o.paidStoneBalance === 'number') {
        o.paidStoneBalance = (Number(o.paidStoneBalance) || 0) + (Number(o.freeStoneBalance) || 0);
        o.freeStoneBalance = 0;
    }
    if (typeof o.NoPayGemAmount === 'number' && typeof o.PayGemAmount === 'number') {
        o.PayGemAmount += o.NoPayGemAmount;
        o.NoPayGemAmount = 0;
    }
    for (const k of Object.keys(o)) if (o[k] && typeof o[k] === 'object' && k !== 'player_all_asset') rewrite(o[k], depth + 1);
}

function attach(app) {
    app.use('/v1', (req, res, next) => {
        if (!enabled()) return next();
        const json = res.json.bind(res);
        let sendingJson = false;
        res.json = (o) => {
            rewrite(o);
            sendingJson = true;
            try { return json(o); } finally { sendingJson = false; }
        };
        const send = res.send.bind(res);
        res.send = (b) => {
            if (sendingJson) return send(b);
            const text = Buffer.isBuffer(b) ? b.toString('utf8') : b;
            if (typeof text === 'string' && /"(free|paid)StoneBalance"|"NoPayGemAmount"/.test(text)) {
                try {
                    const o = JSON.parse(text);
                    rewrite(o);
                    res.removeHeader('Content-Length');
                    return send(JSON.stringify(o));
                } catch (e) { /* not JSON: send as is */ }
            }
            return send(b);
        };
        next();
    });
}

module.exports = { attach, rewrite, enabled };
