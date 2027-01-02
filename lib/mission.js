// Mission progress (daily, achievement, beginner, limited-time) and reward collection.
//   POST /v1/mission/receive_reward          { mission_type }                          collect rewards of all completed, unclaimed missions at once
//   POST /v1/mission/receive_limited_reward  { limited_mission_type, mission_group_id } same, for limited-time missions
// Rewards come from the master (RewardId in Mission/*MissionContent.csv -> Reward/*.csv).
// Progress is counted from what happens on this server (quest clears, logins, gacha). Counted mission contents (MissionContentType):
//   1 = log in during a time window (value1-value2)  8 = log in  3 = clear quest group (value1) value2 times  4 = clear quest type (value1) value2 times
//   5 = clear quest (value1)  43 = clear group set (value1) value2 times  28 = player rank value1 or higher
//   29 = complete value1 other daily missions (excluding login)  38 = gacha (group value1) value2 times (1 if empty)
//   51 = receive fragments from character quests (lib/growth.js)  18 = send friend coins (when replaying the friend/send_friend_coin record)
// Other contents (some achievements) are not counted. Dailies (MissionType 2) reset to 0 every day.
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const inventory = require('./inventory');
const reward = require('./reward');

const ROOT = path.join(__dirname, '..');
const shop = () => require('./shop');
let baseCache = null;
const baseUser = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result);
const today = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const nowHms = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(11, 19);
const hms = (s) => String(s || '').split(':').map((x) => x.padStart(2, '0')).concat(['00', '00']).slice(0, 3).join(':');

let cache = null;
function tables() {
    if (cache) return cache;
    const content = {};
    for (const f of ['Mission/NormalMissionContent.csv', 'Mission/BeginnerMissionContent.csv', 'Mission/LimitedMissionContent.csv']) {
        for (const r of shop().readTable(f)) content[r.MissionId] = { id: r.MissionId, group: r.MissionGroupId, ct: Number(r.MissionContentType), v1: r.MissionValue1, v2: r.MissionValue2, rewardId: r.RewardId, limited: f.includes('Limited') };
    }
    const type = {}; for (const m of baseUser().MissionProgressList || []) type[m.MissionId] = m.MissionType;
    const period = {}; for (const r of shop().readTable('Mission/LimitedMission.csv')) period[r.MissionGroupId] = { start: r.StartDateTime, end: r.EndDateTime };
    cache = { content, type, period };
    return cache;
}
const target = (c) => {
    if ([1, 8].includes(c.ct)) return 1;
    if ([28, 29].includes(c.ct)) return Number(c.v1) || 1;
    return Number(c.v2) || 1;
};

// ---- progress (base data + state.missions) ----
function row(id) {
    const s = state.load();
    const saved = (s.missions || {})[id];
    const base = (baseUser().MissionProgressList || []).find((m) => m.MissionId === id);
    const type = tables().type[id] || (base && base.MissionType) || 1;
    let r = saved ? { ...saved } : base ? { ...base } : { MissionId: id, Progress: 0, IsAchieved: false, IsReceived: false, MissionType: type };
    // Dailies reset to 0 when the day changes (base data values are from a past day)
    if (type === 2 && (!saved || saved._day !== today())) r = { MissionId: id, Progress: 0, IsAchieved: false, IsReceived: false, MissionType: 2, _day: today() };
    const c = tables().content[id];
    if (c && c.ct === 28) { r.Progress = inventory.userRank().level; r.IsAchieved = r.Progress >= target(c); }
    return r;
}
// Missions whose row changed since the last response (returned once in progressLists, like the records)
const touched = new Set();
function save(r) {
    touched.add(r.MissionId);
    const s = state.load();
    s.missions = s.missions || {};
    s.missions[r.MissionId] = { ...r, _day: r.MissionType === 2 ? today() : r._day };
    state.save();
}
const pub = (r) => { const { _day, ...x } = r; return x; };
// Limited-time missions only advance during their period
function inPeriod(c) {
    if (!c.limited) return true;
    const p = tables().period[c.group];
    if (!p) return false;
    const now = Date.now();
    return !(inventory.parseJst(p.start) > now) && !(inventory.parseJst(p.end) < now);
}
function bump(pred, n = 1) {
    const changed = [];
    for (const c of Object.values(tables().content)) {
        if (!pred(c) || !inPeriod(c)) continue;
        const r = row(c.id);
        if (r.IsReceived || r.IsAchieved) continue;
        r.Progress = Math.min(target(c), (r.Progress || 0) + n);
        r.IsAchieved = r.Progress >= target(c);
        save(r);
        changed.push(r);
    }
    if (changed.length) dailyClear();
    return changed;
}
// 29: number of other dailies (excluding login) completed
function dailyClear() {
    for (const c of Object.values(tables().content).filter((x) => x.ct === 29)) {
        const r = row(c.id);
        if (r.IsAchieved) continue;
        const n = Object.values(tables().content).filter((x) => tables().type[x.id] === 2 && ![1, 8, 29].includes(x.ct) && row(x.id).IsAchieved).length;
        r.Progress = Math.min(target(c), n);
        r.IsAchieved = r.Progress >= target(c);
        save(r);
    }
}

// ---- events ----
function onQuestClear(q, questId, n) {
    const setId = q && require('./quest').groupSetOf ? require('./quest').groupSetOf(q) : '';
    return bump((c) => (c.ct === 5 && c.v1 === questId) || (c.ct === 3 && q && c.v1 === q.QuestGroupId) || (c.ct === 4 && q && Number(c.v1) === q._type) || (c.ct === 43 && setId && c.v1 === setId), n);
}
function onLogin() {
    const t = nowHms();
    return bump((c) => c.ct === 8 || (c.ct === 1 && hms(c.v1) <= t && t <= hms(c.v2)));
}
function onGacha(groupId, times) {
    return bump((c) => c.ct === 38 && (!c.v1 || c.v1 === groupId || String(groupId).startsWith(c.v1)), times);
}

// Collection
function receive(pred, ids) {
    // The client sends a list even for one reward. Missing/empty means collect all.
    const all = ids == null || (Array.isArray(ids) && ids.length === 0);
    const selected = all ? null : new Set(Array.isArray(ids) ? ids : []);
    const acc = inventory.newAsset();
    const given = [];
    const rows = [];
    for (const c of Object.values(tables().content)) {
        if ((selected && !selected.has(c.id)) || !pred(c)) continue;
        const r = row(c.id);
        if (!r.IsAchieved || r.IsReceived) continue;
        // Campaign: stamina gained from daily missions × multiplier (lib/campaign.js)
        const mul = tables().type[c.id] === 2 ? require('./campaign').missionStaminaMultiplier(c.group) : 1;
        const items = reward.roll(c.rewardId).map((f) => (mul > 1 && f.master_id === 'Item_Direct_Stamina' ? { ...f, amount: f.amount * mul } : f));
        given.push(...inventory.grant(items, acc).given);
        r.IsReceived = true;
        save(r);
        rows.push(pub(r));
    }
    return { acc, given: reward.merge(given), rows };
}

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const send = (res, ep, r, extra) => {
        touched.clear(); // the received rows go in this response
        console.log(L(`${ep}: ${r.rows.length} 件受け取り、付与 ${r.given.length} 件`, `${ep}: received ${r.rows.length}, granted ${r.given.length}`));
        res.json({ result: { item_format_list: r.given, present_item_format_list: [], player_all_asset: inventory.assetOf(r.acc), notification: [], userData: inventory.overlayUserData(inventory.userData()), MissionProgressList: r.rows, limited_mission_progress_list: [], ...(extra || {}), freeStoneBalance: inventory.stones() } });
    };
    app.all('/v1/mission/receive_reward', (req, res) => {
        const type = Number(body(req).mission_type) || 0;
        send(res, 'mission/receive_reward', receive((c) => !c.limited && (!type || (tables().type[c.id] || 1) === type), body(req).mission_id_list));
    });
    app.all('/v1/mission/receive_limited_reward', (req, res) => {
        const g = body(req).mission_group_id;
        const r = receive((c) => c.limited && (!g || c.group === g), body(req).mission_id_list);
        send(res, 'mission/receive_limited_reward', r, { limited_mission_progress_list: limitedRows(g) });
    });
};

// Row of a limited-time mission (same shape as limited_mission_progress_list in load_user_data)
function limitedRows(group) {
    return (baseUser().limited_mission_progress_list || []).filter((m) => !group || m.group_id === group).map((m) => {
        const r = row(m.mission_id);
        return { ...m, progress: r.Progress, is_achieved: r.IsAchieved, is_received: r.IsReceived };
    });
}

// Overlay on load_user_data
function overlay(result) {
    const s = state.load();
    touched.clear(); // load_user_data carries every row
    if (!Object.keys(s.missions || {}).length) return result;
    const list = (result.MissionProgressList || []).map((m) => pub(row(m.MissionId)));
    return { ...result, MissionProgressList: list, limited_mission_progress_list: limitedRows(null) };
}

// Rows of the missions that changed since the last response. The records return only those; returning every row
// made the client announce achieved-but-unclaimed missions again after every quest
function progressLists() {
    const ids = new Set(touched);
    touched.clear();
    return {
        MissionProgressList: (baseUser().MissionProgressList || []).filter((m) => ids.has(m.MissionId)).map((m) => pub(row(m.MissionId))),
        limited_mission_progress_list: limitedRows(null).filter((m) => ids.has(m.mission_id))
    };
}
module.exports.overlay = overlay;
module.exports.progressLists = progressLists;
module.exports.onQuestClear = onQuestClear;
module.exports.onLogin = onLogin;
module.exports.onGacha = onGacha;
// 51: receive fragments from character quests (stories)  18: send friend coins
module.exports.onFragmentReceive = (n) => bump((c) => c.ct === 51, n);
module.exports.onFriendCoin = () => bump((c) => c.ct === 18);
