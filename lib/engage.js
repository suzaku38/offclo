// Engage (character enhancement: consume materials to unlock special voices, abilities and skill upgrades).
//   POST /v1/character/engage   endpoint for the client's EngageApi (Common.Network.RemoteAPI.Engage)
//
// Real-server traffic has not been recorded yet (response shape is guessed). Confirmed by running the local client:
//   request: only { "master_main_character_id": "Ch..." } arrives (no list of skill IDs is sent)
//   response: changed items and skills in the same result.player_all_asset shape as other APIs (gacha, enhancement). The client accepts it without error,
//               and proceeds to the effect (se_engage) and loading skill icons (confirmed with Okita Souji on 2026-10-27)
// Incoming requests are logged as-is to data/state/engage_requests.log.jsonl (to check and fix the shape).
//
// Rules are read from master data (Engage/Engage.csv, EngageSkill.csv):
//   required materials = "cost" in Engage.csv (a list like item:Item_Engage_Material_01x825 ...)
//   skill upgrade = target skill (before) -> upgraded skill (after) in EngageSkill.csv
// Effects are applied by overlaying the saved state (state.engaged) on load_user_data.
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const masterData = require('./master');

const ROOT = path.join(__dirname, '..');
const LOG = process.env.ENGAGE_LOG || path.join(ROOT, 'data', 'state', 'engage_requests.log.jsonl');
const MATERIALS = ['Item_Engage_Material_01', 'Item_Engage_Material_02', 'Item_Engage_Material_03', 'Item_Engage_Material_04', 'Item_Engage_Material_05', 'Item_Engage_Material_06'];

// Unreleased engagements (built by tools/install_unreleased_engage.py). Does nothing if the file is missing
const UNRELEASED_FILE = path.join(ROOT, 'data', 'engage_unreleased.json');
function unreleasedData() {
    try { return JSON.parse(fs.readFileSync(UNRELEASED_FILE, 'utf8')); } catch (e) { return {}; }
}

let cache = null;
function readCsv(file) {
    const text = fs.readFileSync(path.join(require('./paths').MASTER_CSV, file), 'utf8').replace(/^﻿/, '');
    const rows = [];
    let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
        else if (c === '"') q = true;
        else if (c === ',') { row.push(cur); cur = ''; }
        else if (c === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; }
        else cur += c;
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows.slice(2).filter((r) => r.length > 2);
}
function tables() {
    if (cache) return cache;
    const master = {}, skills = {};
    for (const r of readCsv('Engage/Engage.csv')) master[r[1]] = { version: r[0], cost: parseCost(r[2]), releaseDate: r[3] };
    for (const r of readCsv('Engage/EngageSkill.csv')) (skills[r[1]] = skills[r[1]] || []).push({ before: r[3], after: r[4], description: r[2] });
    const added = unreleasedData();
    for (const c of added.characters || []) master[c.id] = { version: 'unreleased', cost: parseCost(added.cost), releaseDate: added.releaseDate };
    cache = { master, skills };
    return cache;
}
function parseCost(text) {
    const out = [];
    for (const m of String(text || '').matchAll(/item:([A-Za-z0-9_]+)x(\d+)/g)) out.push({ id: m[1], amount: Number(m[2]) });
    return out;
}

// ---- base data (load_user_data taken from the real server) and saved state ----
let baseCache = null;
const baseUser = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')));
const baseItem = (id) => (baseUser().result.ItemList.AllItemList || []).find((i) => i.master_item_id === id);
// Items the real server gave at the end of the tutorial that the recorded new-account data lacks
// (Tutorial/TutorialSavePoint.csv: 1,500,000 reprint event stamps for the reprint event shop). Given once per save
// (added to what the player already has), unless the base data has the item.
const STARTER_ITEMS = ['Item_Re_EventPoint'];
function grantStarterItems() {
    const s = state.load();
    if (s.starterItemsGranted) return;
    s.starterItemsGranted = true;
    s.itemAmounts = s.itemAmounts || {};
    try {
        for (const r of readCsv('Tutorial/TutorialSavePoint.csv')) {
            if (r[0] !== 'True' || !STARTER_ITEMS.includes(r[3]) || baseItem(r[3])) continue;
            const have = Object.prototype.hasOwnProperty.call(s.itemAmounts, r[3]) ? s.itemAmounts[r[3]] : 0;
            s.itemAmounts[r[3]] = have + (Number(r[4]) || 0);
        }
    } catch (e) { /* no table: nothing to give */ }
    state.save();
}
const itemAmount = (id) => {
    grantStarterItems();
    const o = state.load().itemAmounts || {};
    if (Object.prototype.hasOwnProperty.call(o, id)) return o[id];
    const b = baseItem(id);
    return b ? b.amount : 0;
};
// Period items (the master's "End" or "days after acquisition" column is filled). The client reads their expiry
// as a number, e.g. on the gacha page (a row without expiry makes it throw FormatException). Rows from the base data
// keep their expiry; rows made by this server get 2099-12-31 23:59:59 JST so they never expire offline.
const FAR_FUTURE = 4102412399;
const PERIOD_TABLES = [['Item/TicketList.csv', 3, 4], ['Item/RandomTicketList.csv', 4, 5], ['Item/SelectTicketList.csv', 4, 5], ['Item/MedalList.csv', 3], ['Item/DiceList.csv', 3]];
let periodIds = null;
function isPeriodItem(id) {
    if (!periodIds) {
        periodIds = new Set();
        for (const [file, ...cols] of PERIOD_TABLES) {
            try { for (const r of readCsv(file)) if (cols.some((c) => String(r[c] || '').trim())) periodIds.add(r[2]); } catch (e) { /* skip missing tables */ }
        }
    }
    return periodIds.has(id);
}
function expiry(id) {
    const b = baseItem(id);
    if (b && b.has_expired_at) return { has_expired_at: true, expired_at: b.expired_at };
    return isPeriodItem(id) ? { has_expired_at: true, expired_at: FAR_FUTURE } : { has_expired_at: false, expired_at: 0 };
}
const itemRow = (id) => ({ master_item_id: id, amount: itemAmount(id), ...expiry(id), has_locked: false });
const engagedIds = () => [...new Set([...(baseUser().result.engaged_character_id_list || []), ...(state.load().engaged || [])])];

// Holding limit (StackMax in Item/ItemList.csv, e.g. gold 999,999,999). The client's number fields are sized for it
// (the shop's "after exchange" amount overflows past 9 digits), so counts are capped there. Only limits of 99 and up:
// items with StackMax 1 are single things (equipment, frames, random tickets) that are not kept as counts
let stackMax = null;
function stackLimit(id) {
    if (!stackMax) { stackMax = {}; for (const r of require('./shop').readTable('Item/ItemList.csv')) if (Number(r.StackMax) >= 99) stackMax[r.ItemId] = Number(r.StackMax); }
    return stackMax[id] || Infinity;
}
function setItemAmount(id, amount) {
    const s = state.load();
    s.itemAmounts = s.itemAmounts || {};
    s.itemAmounts[id] = Math.min(stackLimit(id), Math.max(0, Math.floor(Number(amount) || 0)));
    state.save();
}
function setMaterials(amount) { MATERIALS.forEach((id) => setItemAmount(id, amount)); }
function unengage(characterId) {
    const s = state.load();
    s.engaged = characterId ? (s.engaged || []).filter((x) => x !== characterId) : [];
    state.save();
}
const materialsStatus = () => Object.fromEntries(MATERIALS.map((id) => [id, itemAmount(id)]));

// Overlay item counts, engaged flags and upgraded skills on load_user_data (result)
function overlay(result) {
    grantStarterItems();
    const s = state.load();
    const out = { ...result };
    const addedNodes = unreleasedData().trainingNodes || [];
    if (addedNodes.length) {
        const key = (n) => n.MasterCharacterId + '|' + n.NodeId;
        const full = new Map(addedNodes.map((n) => [key(n), n]));
        const have = new Set((result.TrainingNode || []).map(key));
        out.TrainingNode = (result.TrainingNode || []).map((n) => full.get(key(n)) || n).concat(addedNodes.filter((n) => !have.has(key(n))));
    }
    const over = s.itemAmounts || {};
    if (Object.keys(over).length) {
        const list = (result.ItemList.AllItemList || []).map((i) => (Object.prototype.hasOwnProperty.call(over, i.master_item_id) ? { ...i, amount: over[i.master_item_id] } : i));
        const have = new Set(list.map((i) => i.master_item_id));
        for (const id of Object.keys(over)) if (!have.has(id)) list.push({ master_item_id: id, amount: over[id], ...expiry(id), has_locked: false });
        out.ItemList = { ...result.ItemList, AllItemList: list };
    }
    if ((s.engaged || []).length) {
        out.engaged_character_id_list = engagedIds();
        const t = tables();
        const eng = new Set(s.engaged);
        out.SetSkillList = (result.SetSkillList || []).map((row) => {
            if (!eng.has(row.master_character_id)) return row;
            const hit = (t.skills[row.master_character_id] || []).find((x) => x.before === String(row.master_skill_id));
            return hit ? { ...row, master_skill_id: hit.after } : row;
        });
    }
    return out;
}

// ---- request parsing ----
function pick(body, names) {
    for (const n of names) if (body && body[n] != null) return body[n];
    return undefined;
}
function characterIdOf(body) {
    const v = pick(body, ['master_main_character_id', 'MasterMainCharacterId', 'masterMainCharacterId', 'master_character_id', 'character_id']);
    if (typeof v === 'string') return v;
    for (const x of Object.values(body || {})) if (typeof x === 'string' && /^Ch\d/.test(x)) return x;
    return null;
}

function log(entry) {
    try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n'); } catch (e) { /* keep processing even if logging fails */ }
}

function fail(res, status, message, extra) {
    console.log(L('engage: 失敗 -', 'engage: failed -'), message);
    // The real server's error response shape is unknown, so the same { error } as other endpoints is used
    return res.status(status).json({ error: message, ...(extra || {}) });
}

function handle(req, res) {
    const body = req.body || {};
    console.log(L('engage: リクエスト', 'engage: request'), req.method, JSON.stringify(body).slice(0, 300));
    const characterId = characterIdOf(body);
    const skillIds = pick(body, ['skill_id_list', 'SkillIdList', 'skillIdList', 'skill_ids']);
    log({ method: req.method, url: req.originalUrl, query: req.query, body, parsed: { characterId, skillIds } });
    if (!characterId) return fail(res, 400, L('キャラが指定されていません(master_main_character_id)', 'No character specified (master_main_character_id)'));

    const t = tables();
    const m = t.master[characterId];
    if (!m) return fail(res, 404, L('このキャラは、エンゲージできません: ', 'This character cannot be engaged: ') + characterId);
    const gacha = require('./gacha'); // Required here to avoid a circular dependency
    if (!gacha.ownedIds().has(characterId)) return fail(res, 400, L('所持していないキャラです: ', 'Character not owned: ') + characterId);
    if (engagedIds().includes(characterId)) return fail(res, 400, L('すでにエンゲージ済みです: ', 'Already engaged: ') + characterId);
    const lack = m.cost.filter((c) => itemAmount(c.id) < c.amount);
    if (lack.length) return fail(res, 400, L('素材が足りません', 'Not enough materials'), { lack: lack.map((c) => ({ id: c.id, need: c.amount, have: itemAmount(c.id) })) });

    // consume and apply
    for (const c of m.cost) setItemAmount(c.id, itemAmount(c.id) - c.amount);
    const s = state.load();
    s.engaged = [...new Set([...(s.engaged || []), characterId])];
    state.save();

    // Changed skills (returned so the client can update its local skill list)
    const base = baseUser().result;
    const rows = (base.SetSkillList || []).concat(s.skillRows || []).filter((r) => r.master_character_id === characterId);
    const changedSkills = rows.map((r) => {
        const hit = (t.skills[characterId] || []).find((x) => x.before === String(r.master_skill_id));
        return hit ? { ...r, master_skill_id: hit.after } : null;
    }).filter(Boolean);

    const result = {
        player_all_asset: { AllItemList: m.cost.map((c) => itemRow(c.id)), MainCharacterSkill: changedSkills },
        engaged_character_id_list: engagedIds(),
        MissionProgressList: [],
        limited_mission_progress_list: []
    };
    console.log(L('engage: 完了', 'engage: done'), characterId, L('消費', 'used'), m.cost.map((c) => c.id.replace('Item_Engage_Material_', '') + 'x' + c.amount).join(' '), L('/ スキル', '/ skills'), changedSkills.length, L('件', ''));
    res.json({ result });
}

module.exports = function register(app) {
    app.all('/v1/character/engage', handle);
};
module.exports.overlay = overlay;
module.exports.readCsv = readCsv;
module.exports.setItemAmount = setItemAmount;
module.exports.itemAmount = itemAmount;
module.exports.itemRow = itemRow;
module.exports.expiry = expiry;
module.exports.baseItemIds = () => (baseUser().result.ItemList.AllItemList || []).map((i) => i.master_item_id);
module.exports.setMaterials = setMaterials;
module.exports.unengage = unengage;
module.exports.materialsStatus = materialsStatus;
module.exports.engagedAdded = () => (state.load().engaged || []).length;
module.exports.MATERIALS = MATERIALS;
module.exports._tables = tables;
