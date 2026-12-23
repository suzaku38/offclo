// Limit break (consume fragments to raise a character's limit-break stage).
//   POST /v1/character/break_limit_bulk   bulk limit break. body: { bulkInfoList: [{ characterId, fragmentId, requestCount }, ...] }
//     response: { result: { main_characters, support_characters, player_all_asset: { AllItemList }, MissionProgressList, limited_mission_progress_list } }
//   POST /v1/character/break_limit        per-character limit break. body: { characterId, isMainCharacter, fragmentId, requestCount }
//     response: { result: { main_character, support_character (one of them is null), player_all_asset, MissionProgressList, limited_mission_progress_list } }
// Matches the real server's traffic (captures/20261027075520 = bulk, 20261027081457 = single). Confirmed:
//   - requestCount is "the number of fragments to use". For SSR, 3->4 takes 50 and 4->5 takes 100 (matches master Fusion/CharacterBreakLimit.csv)
//   - the response contains all fields of the changed characters (StatusList etc.) and the changed items (remaining fragments)
// Stage changes are saved in state.breakLimits (character ID -> stage) and overlaid on load_user_data (apply).
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const masterData = require('./master');
const engage = require('./engage');
const battlePower = require('./battle_power');

const ROOT = path.join(__dirname, '..');
const MAX_BREAK = 6;
const clone = (o) => JSON.parse(JSON.stringify(o));

// Required fragments: unit type|rarity -> { stage (BreakLimitType): count }. Going from stage b to b+1 uses the row with BreakLimitType = b+1
let costCache = null;
function costTable() {
    if (costCache) return costCache;
    const text = fs.readFileSync(path.join(require('./paths').MASTER_CSV, 'Fusion', 'CharacterBreakLimit.csv'), 'utf8').replace(/^﻿/, '');
    costCache = {};
    for (const line of text.split(/\r?\n/).slice(2)) {
        const r = line.split(',');
        if (r.length < 4 || !r[0]) continue;
        const key = r[0] + '|' + r[1];
        (costCache[key] = costCache[key] || {})[Number(r[2])] = Number(r[3]);
    }
    return costCache;
}
function stepCost(characterId, breakLimit) {
    const row = masterData.tables().chars[characterId];
    if (!row || breakLimit >= MAX_BREAK) return null;
    // Rarity 6 (special: the MC, Jeanne) has no row; the client uses SpecialRarity (1 = N) instead. Request from the client: 20 for 1 -> 2
    const rarity = row[5] === '6' && row[6] ? row[6] : row[5];
    const t = costTable()[row[4] + '|' + rarity];
    const c = t && t[breakLimit + 1];
    return Number.isFinite(c) ? c : null;
}

// Per-character fragments: looked up from master Item/FragmentList.csv (item ID, fragment type, character ID).
// Some characters cannot be derived from the ID number (e.g. Ch001303108 is Item_Fragment_Main_0241). Only characters missing from the table are guessed from the ID number.
let fragCache = null;
function fragmentMap() {
    if (fragCache) return fragCache;
    fragCache = {};
    const text = fs.readFileSync(path.join(require('./paths').MASTER_CSV, 'Item', 'FragmentList.csv'), 'utf8').replace(/^\uFEFF/, '');
    for (const line of text.split(/\r?\n/).slice(2)) {
        const r = line.split(',');
        if (r.length >= 4 && r[1] && r[3]) fragCache[r[3]] = r[1];
    }
    return fragCache;
}
const fragmentIdOf = (characterId) => {
    const hit = fragmentMap()[characterId];
    if (hit) return hit;
    const info = masterData.characterInfo(characterId);
    return (info && !info.isMain ? 'Item_Fragment_Support_' : 'Item_Fragment_Main_') + characterId.slice(2, 6);
};

// Overlay saved stages on character rows (recompute stats and combat power for the limit break)
function apply(c0) {
    // Overlay training board / memory book (lib/training.js), level / exp / affection (lib/growth.js), legend mastery (lib/legend_mastery.js) and master rank (lib/master_rank.js) first
    const c = require('./master_rank').apply(require('./legend_mastery').apply(require('./growth').apply(require('./training').apply(c0))));
    const b = (state.load().breakLimits || {})[c.master_character_id];
    if (b == null || b <= c.break_limit) return c;
    const info = masterData.characterInfo(c.master_character_id);
    const out = clone(c);
    out.break_limit = b;
    if (!info) return out;
    const sl = out.StatusList;
    const r = masterData.computeStats(info, out.level, b, null);
    sl.CurrentBreakLimitStatus = { ...sl.CurrentBreakLimitStatus, ...Object.fromEntries(masterData.STATS.map((k) => [k, r.breakPart[k]])) };
    masterData.STATS.forEach((k) => {
        const part = (name) => (sl[name] && sl[name][k]) || 0;
        const flat = part('TrainingBoardStatusValue') + part('FavorabilityStatus') + part('ClassUpStatus') + part('TenmeiMasteryEnhancementUpStatus');
        const pct = part('MemoryBookStatusPercent') + part('TrainingBoardStatusPercent') + part('MasterRankStatusPercent') + part('LegendMasteryPercent') + part('LegendMasteryStatusPercent');
        sl.TotalStatus[k] = Math.floor(((sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + flat) * (100 + pct) + 50) / 100);
        if (sl.total_base_status) sl.total_base_status[k] = sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + part('FavorabilityStatus') + part('ClassUpStatus') + part('TrainingBoardStatusValue');
    });
    return battlePower.updateRowPower(c, out, info.isMain); // The combat power formula is in lib/battle_power.js
}

// Core of limit break (shared by bulk and single). entries: [{ characterId, fragmentId, requestCount }]
// Validate everything first, then apply all at once (so a failure midway does not leave a half-changed state).
// success: { ok: true, main: [character rows], support: [character rows], items: [changed items] } / failure: { ok: false, status, message, extra }
function execute(entries) {
    const gacha = require('./gacha'); // Required here to avoid a circular dependency
    const s = state.load();
    s.breakLimits = s.breakLimits || {};
    const bad = (status, message, extra) => ({ ok: false, status, message, extra });
    const plans = [];
    const need = {}; // fragment ID -> total consumption
    for (const it of entries) {
        const id = it.characterId;
        const cur = id ? gacha.findCharacter(id) : null;
        if (!cur) return bad(400, L('所持していないキャラです: ', 'Character not owned: ') + id);
        const fragmentId = it.fragmentId || fragmentIdOf(id);
        if (fragmentId !== fragmentIdOf(id)) return bad(400, L('フラグメントが、このキャラのものではありません: ', 'Fragment does not belong to this character: ') + fragmentId);
        let b = s.breakLimits[id] != null ? Math.max(s.breakLimits[id], cur.break_limit) : cur.break_limit;
        const start = b;
        let remain = Number(it.requestCount) || 0, used = 0;
        for (;;) {
            const c = stepCost(id, b);
            if (c == null || c > remain) break;
            remain -= c; used += c; b++;
        }
        if (b === start) {
            const c = stepCost(id, b);
            return bad(400, c == null ? L('これ以上、限界突破できません: ', 'Cannot limit break any further: ') + id : L('フラグメントの数が、必要数に足りません(必要 ', 'Not enough fragments requested (need ') + c + L(' / 指定 ', ' / requested ') + (it.requestCount || 0) + ')', { characterId: id });
        }
        need[fragmentId] = (need[fragmentId] || 0) + used;
        plans.push({ id, from: start, to: b, used, fragmentId });
    }
    for (const [fid, n] of Object.entries(need)) {
        if (engage.itemAmount(fid) < n) return bad(400, L('フラグメントが足りません: ', 'Not enough fragments: ') + fid, { need: n, have: engage.itemAmount(fid) });
    }
    for (const [fid, n] of Object.entries(need)) engage.setItemAmount(fid, engage.itemAmount(fid) - n);
    for (const p of plans) s.breakLimits[p.id] = p.to;
    state.save();

    const main = [], support = [];
    for (const p of plans) {
        const info = masterData.characterInfo(p.id);
        const row = gacha.withMinFavorability(require('./classup').apply(apply(gacha.findCharacter(p.id))), s.minFavorability);
        (info && !info.isMain ? support : main).push(row);
    }
    console.log(L('break_limit: 完了', 'break_limit: done'), plans.map((p) => `${p.id} ${p.from}→${p.to}(${p.used}${L('個', ' used')})`).join(' / '));
    return { ok: true, main, support, items: Object.keys(need).map((fid) => engage.itemRow(fid)) };
}

function fail(res, r) {
    console.log(L('break_limit: 失敗 -', 'break_limit: failed -'), r.message);
    return res.status(r.status).json({ error: r.message, ...(r.extra || {}) });
}

// The real server returns progress of "star count" achievement missions in MissionProgressList. Progress is not updated here
const rest = (items) => ({ player_all_asset: { AllItemList: items }, MissionProgressList: [], limited_mission_progress_list: [] });

// POST /v1/character/break_limit_bulk  body: { bulkInfoList: [{ characterId, fragmentId, requestCount }] }
function handleBulk(req, res) {
    const body = req.body || {};
    console.log(L('break_limit_bulk: リクエスト', 'break_limit_bulk: request'), JSON.stringify(body).slice(0, 300));
    const list = Array.isArray(body.bulkInfoList) ? body.bulkInfoList : [];
    if (!list.length) return fail(res, { status: 400, message: L('bulkInfoList がありません', 'bulkInfoList is missing') });
    const r = execute(list);
    if (!r.ok) return fail(res, r);
    res.json({ result: { main_characters: r.main, support_characters: r.support, ...rest(r.items) } });
}

// POST /v1/character/break_limit  body: { characterId, isMainCharacter, fragmentId, requestCount }
function handleSingle(req, res) {
    const b = req.body || {};
    console.log(L('break_limit: リクエスト', 'break_limit: request'), JSON.stringify(b).slice(0, 300));
    const r = execute([{ characterId: b.characterId, fragmentId: b.fragmentId, requestCount: b.requestCount }]);
    if (!r.ok) return fail(res, r);
    res.json({ result: { main_character: r.main[0] || null, support_character: r.support[0] || null, ...rest(r.items) } });
}

module.exports = function register(app) {
    app.all('/v1/character/break_limit_bulk', handleBulk);
    app.all('/v1/character/break_limit', handleSingle);
};
module.exports.apply = apply;
module.exports.fragmentIdOf = fragmentIdOf;
module.exports.stepCost = stepCost;
module.exports.reset = (characterId) => {
    const s = state.load();
    if (characterId) delete (s.breakLimits || {})[characterId]; else s.breakLimits = {};
    state.save();
};
module.exports.addedCount = () => Object.keys(state.load().breakLimits || {}).length;
