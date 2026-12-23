// Endpoints that return recorded real-server responses (quests, battles, profile changes, friends, shop, etc.).
//   Records are imported from captures/ into data/replay/ by tools/import_captures.js.
//   If a record matches the request content, return it. Otherwise a record with the same ID (quest ID etc.), otherwise the newest record.
//   (If there is no record at all, return an empty response and log it)
//   Profile changes (name, comment, icon frame, favorite character) are saved in state and reflected in user data (lib/gacha.js).
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const { sigOf, keySigOf } = require('./replay_sig');

const DIR = path.join(__dirname, '..', 'data', 'replay');

// Endpoints that replay records (previously unimplemented, or empty placeholder responses)
const REPLAY = [
    // Quests and battles (start, win, end, skip, fail are in lib/quest.js. Records are used as response shape templates)
    'quest/end_adv', 'quest/get_invasion', 'battle/start',
    // Formation presets are in lib/preset.js
    // Player, friends, guild
    'friend/get_player_profile', 'guild/get_profile',
    // Characters and growth
    'recollection/get_list', 'gacha/emission_history', // legend_mastery/* is in lib/legend_mastery.js
    // Shop, missions, notices
    // shop/exchange is handled in lib/shop.js (records are kept as response shape templates)
    'announcement/read',
    // Things where replaying records is enough (display only). Records were imported with tools/import_replay_targets.js
    'ranking/load_character_ranking_data', 'serial_code/use_serial_code', 'tutorial/progress',
    // Equipment enchant is in lib/enchant.js (records kept as response templates). Equipment/amulet enhancement and limit break are in lib/equipment.js, memory book in lib/training.js
    // Things that used to be empty placeholder responses (presents, login bonuses, missions, stamina recovery, character enhancement are in lib/present.js and growth.js)
    'friend/load_friend_data', 'friend/send_friend_coin'
];

const cache = new Map();
function load(ep) {
    if (cache.has(ep)) return cache.get(ep);
    const f = path.join(DIR, ep.replace(/\//g, '_') + '.json');
    let v = null;
    try { v = JSON.parse(fs.readFileSync(f, 'utf8')).entries; } catch (e) { /* no record */ }
    cache.set(ep, v);
    return v;
}

function lookup(ep, req) {
    const entries = load(ep);
    if (!entries || !entries.length) return { entry: null, how: 'none' };
    const sig = sigOf(req);
    const exact = entries.find((e) => e.sig === sig);
    if (exact) return { entry: exact, how: 'exact' };
    const key = keySigOf(req);
    if (key) {
        const same = entries.slice().reverse().find((e) => e.keySig === key);
        if (same) return { entry: same, how: 'same-id' };
    }
    return { entry: entries[entries.length - 1], how: 'latest' };
}

const clone = (o) => JSON.parse(JSON.stringify(o));

// When the response contains userData, overlay saved profile changes (name, etc.)
function applyProfile(resp) {
    const ud = resp && resp.result && resp.result.userData;
    if (ud && typeof ud === 'object') Object.assign(ud, state.profile());
    return resp;
}

module.exports = function register(app) {
    const reqOf = (req) => (req.method === 'GET' ? req.query : (req.body && typeof req.body === 'object' ? req.body : {}));

    // ---- things that save state ----
    app.all('/v1/character/favorite', (req, res) => {
        const ids = Array.isArray(req.body && req.body.favoriteCharacterIds) ? req.body.favoriteCharacterIds : [];
        const s = state.load(); s.favorites = ids; state.save();
        res.json({ result: ids });
    });
    app.all('/v1/user/change_player_name', (req, res) => {
        const name = String((req.body && req.body.alterName) || '');
        const s = state.load(); s.profile = { ...(s.profile || {}), name }; state.save();
        res.json({ result: { alterName: name } });
    });
    app.all('/v1/user/change_player_message', (req, res) => {
        const msg = String((req.body && req.body.player_message) || '');
        const s = state.load(); s.profile = { ...(s.profile || {}), profileMessage: msg }; state.save();
        res.json({ result: { player_message: msg } });
    });
    app.all('/v1/user/change_profile_character_frame', (req, res) => {
        const b = req.body || {};
        const s = state.load();
        s.profile = { ...(s.profile || {}), profileCharacterMasterId: b.master_character_id, profileFrameMasterId: b.master_item_id };
        state.save();
        const rec = lookup('user/change_profile_character_frame', {}).entry;
        const resp = rec ? clone(rec.response) : { result: { userData: {} } };
        if (!resp.result) resp.result = {};
        if (!resp.result.userData) resp.result.userData = {};
        res.json(applyProfile(resp));
    });

    // ---- things that return records ----
    for (const ep of REPLAY) {
        app.all('/v1/' + ep, (req, res) => {
            const r = reqOf(req);
            const { entry, how } = lookup(ep, r);
            if (!entry) {
                console.log(L(`replay: ${ep} の記録がありません。空の応答を返します`, `replay: no record for ${ep}, returning an empty response`), JSON.stringify(r).slice(0, 120));
                return res.json({ result: [] });
            }
            if (how !== 'exact') console.log(L(`replay: ${ep} 一致する記録なし → ${how === 'same-id' ? '同じ ID の記録' : 'いちばん新しい記録'}を返します`, `replay: ${ep} no exact match → returning ${how === 'same-id' ? 'a record with the same ID' : 'the latest record'}`), entry.keySig || '');
            if (ep === 'friend/send_friend_coin') require('./mission').onFriendCoin(); // Daily mission (friend coins)
            if (ep.startsWith('friend/')) return res.json(ownFriendItems(ep, applyProfile(clone(entry.response))));
            res.json(applyProfile(clone(entry.response)));
        });
    }
};

// Item rows in friend records are the recorder's (friend coins 62,310 / 62,550), so the client showed coins the player does not have
// and the friend gacha failed. Put this save's amounts in. Sending coins gives the recorded get_friend_coin once a day
function ownFriendItems(ep, out) {
    const engage = require('./engage');
    const r = out.result || {};
    if (ep === 'friend/send_friend_coin') {
        const state = require('./state');
        const s = state.load();
        const day = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
        const get = s.friendCoinDay === day ? 0 : Number(r.get_friend_coin) || 0;
        if (get) { engage.setItemAmount('Item_Currency_Friend', engage.itemAmount('Item_Currency_Friend') + get); s.friendCoinDay = day; state.save(); }
        r.get_friend_coin = get;
    }
    const fix = (o) => {
        if (Array.isArray(o)) return o.forEach(fix);
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o.AllItemList)) o.AllItemList = o.AllItemList.map((x) => (x && x.master_item_id ? engage.itemRow(x.master_item_id) : x));
        for (const v of Object.values(o)) fix(v);
    };
    fix(r);
    return out;
}
module.exports.REPLAY = REPLAY;
module.exports.lookup = lookup;
