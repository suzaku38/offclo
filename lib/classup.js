// Class-up (master class. Consume materials and gold to raise a character's class stage and stats).
//   POST /v1/class_up/level_up   body: { master_character_id }
//   response: { result: { main_character, support_character (one of them is null), player_all_asset: { AllItemList } } }
// Matches the real server's traffic (0104 in captures/20261027075520: Okita Souji 2->3). Confirmed:
//   - only class_level, StatusList's ClassUpStatus (cumulative increase per stage), TotalStatus and combat power change (skills do not)
//   - consumption matches the cost in master ClassUp/ClassUpCost.csv + ClassUpCostTag.csv (5 materials + gold)
//   - items in the response are in cost order (material tag order -> gold)
// Stages are saved in state.classLevels (character ID -> stage) and overlaid on load_user_data (apply).
//
// Class-back (guessed; no real-server record):
//   POST /v1/class_up/level_down  body: { master_character_id }   response has the same shape as level_up (same parent class BreakLimitCharacterApi in the client)
//   - can only go down from stages (IV) that have a "class-back cost ID" in ClassUpLevelParameter.csv. Cost is ClassBackCost.csv + ClassBackCostTag.csv (class-back items)
//   - returns the materials used to reach that stage (from the client text "the class-up stage became III and items were returned". Whether full or partial is unconfirmed; full is used)
const state = require('./state');
const { L } = require('./lang');
const masterData = require('./master');
const engage = require('./engage');
const battlePower = require('./battle_power');

const clone = (o) => JSON.parse(JSON.stringify(o));
const STAT_COLS = [['PhysicalAttack', 'ATK'], ['PhysicalDefence', 'DEF'], ['MagicalAttack', 'MATK'], ['MagicalDefence', 'MDEF'], ['Technique', 'DEX']]; // HP is separate (Hp / UpHP)

// ---- master ----
let cache = null;
function tables() {
    if (cache) return cache;
    const csv = (f) => engage.readCsv('ClassUp/' + f);
    // Column positions are fixed (readCsv drops the header row). ClassUpLevelParameter: 0 version, 1 output, 2 character type, 3 unit class, 4 level, 5 name, 6 extra skill cost, 7 cost ID, 8 class-back cost ID, 9 description, 10 extra skill,
    //   11 Apply HP, 12 UpHP, 13 Apply ATK, 14 UpATK, 15 Apply DEF, 16 UpDEF, 17 Apply MATK, 18 UpMATK, 19 Apply MDEF, 20 UpMDEF, 21 Apply DEX, 22 UpDEX
    const level = {};
    for (const r of csv('ClassUpLevelParameter.csv')) {
        if (r[1] === 'False') continue;
        level[`${r[2]}|${r[3]}|${r[4]}`] = {
            name: r[5], skillCost: Number(r[6]) || 0, costId: r[7], backCostId: r[8],
            up: { Hp: r[11] === 'True' ? Number(r[12]) || 0 : 0, PhysicalAttack: r[13] === 'True' ? Number(r[14]) || 0 : 0, PhysicalDefence: r[15] === 'True' ? Number(r[16]) || 0 : 0, MagicalAttack: r[17] === 'True' ? Number(r[18]) || 0 : 0, MagicalDefence: r[19] === 'True' ? Number(r[20]) || 0 : 0, Technique: r[21] === 'True' ? Number(r[22]) || 0 : 0 }
        };
    }
    const cost = {};
    for (const r of csv('ClassUpCost.csv')) if (r[1] !== 'False') cost[r[2]] = { tags: [...String(r[3]).matchAll(/([A-Za-z0-9_]+)x(\d+)/g)].map((m) => ({ tag: m[1], n: Number(m[2]) })), gold: [...String(r[4]).matchAll(/(?:Item:)?([A-Za-z0-9_]+)x(\d+)/g)].map((m) => ({ id: m[1], amount: Number(m[2]) })) };
    const tag = {};
    for (const r of csv('ClassUpCostTag.csv')) (tag[r[1]] = tag[r[1]] || []).push({ id: r[3], amount: Number(r[4]) || 0 });
    const backCost = {};
    for (const r of csv('ClassBackCost.csv')) if (r[1] !== 'False' && r[3]) backCost[r[2]] = [...String(r[3]).matchAll(/([A-Za-z0-9_]+)x(\d+)/g)].map((m) => ({ tag: m[1], n: Number(m[2]) }));
    const backTag = {};
    for (const r of csv('ClassBackCostTag.csv')) (backTag[r[1]] = backTag[r[1]] || []).push({ id: r[3], amount: Number(r[4]) || 0 });
    cache = { level, cost, tag, backCost, backTag };
    return cache;
}
const charKey = (id) => {
    const row = masterData.tables().chars[id];
    return row ? { type: row[4], soldier: row[10] } : null;
};
const maxLevel = (k) => { const t = tables(); let n = 0; while (t.level[`${k.type}|${k.soldier}|${n + 1}`]) n++; return n; };

// Cost to raise to stage level: [{ id, amount }] (material tag order -> gold)
function costOf(characterId, level) {
    const k = charKey(characterId);
    if (!k) return null;
    const t = tables();
    const p = t.level[`${k.type}|${k.soldier}|${level}`];
    const c = p && t.cost[p.costId];
    if (!c) return null;
    const out = [];
    for (const { tag, n } of c.tags) for (const it of t.tag[tag] || []) out.push({ id: it.id, amount: it.amount * n });
    for (const g of c.gold) out.push({ id: g.id, amount: g.amount });
    return { name: p.name, items: out };
}
// Cumulative stat increase up to stage level
function cumulativeUp(characterId, level) {
    const k = charKey(characterId);
    const t = tables();
    const sum = masterData.zeroStat();
    if (!k) return sum;
    for (let l = 1; l <= level; l++) {
        const p = t.level[`${k.type}|${k.soldier}|${l}`];
        if (p) masterData.STATS.forEach((s) => { sum[s] += p.up[s] || 0; });
    }
    return sum;
}

// ---- overlay saved stages on character rows ----
function apply(c) {
    const lv = (state.load().classLevels || {})[c.master_character_id] ?? c.class_level;
    if (!lv && !c.class_level) return c;
    const k = charKey(c.master_character_id);
    if (k && k.type === '1') {
        // Base main characters have five points. Rebuild from the base even on repeated loads.
        let limit = 5;
        for (let i = 1; i <= lv; i++) limit += tables().level[`${k.type}|${k.soldier}|${i}`]?.skillCost || 0;
        if (c.skill_cost_limit !== limit) c = { ...c, skill_cost_limit: limit };
    }
    if (lv === c.class_level) return c; // Class-back can go below the base data
    const out = clone(c);
    out.class_level = lv;
    const sl = out.StatusList;
    if (!sl) return out;
    const up = cumulativeUp(c.master_character_id, lv);
    sl.ClassUpStatus = { ...(sl.ClassUpStatus || masterData.zeroStat()), ...up };
    masterData.STATS.forEach((k) => {
        const part = (name) => (sl[name] && sl[name][k]) || 0;
        const flat = part('TrainingBoardStatusValue') + part('FavorabilityStatus') + part('ClassUpStatus') + part('TenmeiMasteryEnhancementUpStatus');
        const pct = part('MemoryBookStatusPercent') + part('TrainingBoardStatusPercent') + part('MasterRankStatusPercent') + part('LegendMasteryPercent') + part('LegendMasteryStatusPercent');
        sl.TotalStatus[k] = Math.floor(((sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + flat) * (100 + pct) + 50) / 100);
        if (sl.total_base_status) sl.total_base_status[k] = sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + part('FavorabilityStatus') + part('ClassUpStatus') + part('TrainingBoardStatusValue');
    });
    const info = masterData.characterInfo(c.master_character_id);
    return battlePower.updateRowPower(c, out, !(info && !info.isMain)); // The combat power formula is in lib/battle_power.js
}

function currentLevel(characterId) {
    const gacha = require('./gacha'); // Required here to avoid a circular dependency
    const cur = gacha.findCharacter(characterId);
    if (!cur) return null;
    const saved = (state.load().classLevels || {})[characterId];
    return saved != null ? saved : (cur.class_level || 0);
}

// Class-back cost (class-back items) and returned materials. { error } if it cannot go down
function backInfo(characterId) {
    const lv = currentLevel(characterId);
    if (lv == null) return { error: L('所持していないキャラです: ', 'Character not owned: ') + characterId };
    const k = charKey(characterId);
    if (!k) return { error: L('マスターに無いキャラです: ', 'Character not in the master data: ') + characterId };
    const t = tables();
    const p = t.level[`${k.type}|${k.soldier}|${lv}`];
    const tags = p && p.backCostId ? t.backCost[p.backCostId] : null;
    if (!tags) return { error: L('この段階からは、クラスバックできません(現在 ', 'Cannot class back from this stage (current ') + lv + ')', level: lv };
    const cost = [];
    for (const { tag, n } of tags) for (const it of t.backTag[tag] || []) cost.push({ id: it.id, amount: it.amount * n });
    const refund = (costOf(characterId, lv) || { items: [] }).items;
    return { level: lv, next: lv - 1, cost, refund };
}

function handleDown(req, res) {
    const body = req.body || {};
    console.log(L('class_up/level_down: リクエスト', 'class_up/level_down: request'), JSON.stringify(body).slice(0, 200));
    const id = body.master_character_id;
    const fail = (status, message, extra) => { console.log(L('class_up/level_down: 失敗 -', 'class_up/level_down: failed -'), message); return res.status(status).json({ error: message, ...(extra || {}) }); };
    if (!id) return fail(400, L('master_character_id がありません', 'master_character_id is missing'));
    const info = backInfo(id);
    if (info.error) return fail(400, info.error);
    const lack = info.cost.filter((i) => engage.itemAmount(i.id) < i.amount);
    if (lack.length) return fail(400, L('クラスバックのアイテムが足りません', 'Not enough class back items'), { lack: lack.map((i) => ({ id: i.id, need: i.amount, have: engage.itemAmount(i.id) })) });

    for (const i of info.cost) engage.setItemAmount(i.id, engage.itemAmount(i.id) - i.amount);
    for (const i of info.refund) engage.setItemAmount(i.id, engage.itemAmount(i.id) + i.amount);
    const s = state.load();
    s.classLevels = s.classLevels || {};
    s.classLevels[id] = info.next;
    state.save();

    const mi = masterData.characterInfo(id);
    const row = require('./character_items').charRow(id);
    console.log(L('class_up/level_down: 完了', 'class_up/level_down: done'), id, info.level + '→' + info.next);
    const ids = [...new Set([...info.cost, ...info.refund].map((i) => i.id))];
    res.json({
        result: {
            main_character: mi && mi.isMain ? row : null,
            support_character: mi && !mi.isMain ? row : null,
            player_all_asset: { AllItemList: ids.map((x) => engage.itemRow(x)) },
            MissionProgressList: [],
            limited_mission_progress_list: []
        }
    });
}

// Cost of the next stage and amount on hand (used by the admin page display and top-up)
function nextInfo(characterId) {
    const lv = currentLevel(characterId);
    if (lv == null) return { error: L('所持していないキャラです: ', 'Character not owned: ') + characterId };
    const k = charKey(characterId);
    if (!k) return { error: L('マスターに無いキャラです: ', 'Character not in the master data: ') + characterId };
    const next = lv + 1;
    const c = costOf(characterId, next);
    if (!c) return { error: L('これ以上、クラスアップできません(現在 ', 'Cannot class up any further (current ') + lv + L(' / 最大 ', ' / max ') + maxLevel(k) + ')', level: lv, max: maxLevel(k) };
    const items = c.items.map((i) => ({ ...i, have: engage.itemAmount(i.id), short: Math.max(0, i.amount - engage.itemAmount(i.id)) }));
    return { level: lv, next, className: c.name, max: maxLevel(k), items };
}

function handle(req, res) {
    const body = req.body || {};
    console.log(L('class_up: リクエスト', 'class_up: request'), JSON.stringify(body).slice(0, 200));
    const id = body.master_character_id;
    const fail = (status, message, extra) => { console.log(L('class_up: 失敗 -', 'class_up: failed -'), message); return res.status(status).json({ error: message, ...(extra || {}) }); };
    if (!id) return fail(400, L('master_character_id がありません', 'master_character_id is missing'));
    const info = nextInfo(id);
    if (info.error) return fail(400, info.error);
    const lack = info.items.filter((i) => i.short > 0);
    if (lack.length) return fail(400, L('素材が足りません', 'Not enough materials'), { lack: lack.map((i) => ({ id: i.id, need: i.amount, have: i.have })) });

    for (const i of info.items) engage.setItemAmount(i.id, i.have - i.amount);
    const s = state.load();
    s.classLevels = s.classLevels || {};
    s.classLevels[id] = info.next;
    state.save();

    const mi = masterData.characterInfo(id);
    const row = require('./character_items').charRow(id);
    console.log(L('class_up: 完了', 'class_up: done'), id, info.level + '→' + info.next, info.className);
    res.json({
        result: {
            main_character: mi && mi.isMain ? row : null,
            support_character: mi && !mi.isMain ? row : null,
            player_all_asset: { AllItemList: info.items.map((i) => engage.itemRow(i.id)) }
        }
    });
}

module.exports = function register(app) {
    app.all('/v1/class_up/level_up', handle);
    app.all('/v1/class_up/level_down', handleDown);
};
module.exports.backInfo = backInfo;
module.exports.apply = apply;
module.exports.nextInfo = nextInfo;
module.exports.costOf = costOf;
module.exports.cumulativeUp = cumulativeUp;
module.exports.reset = (characterId) => {
    const s = state.load();
    if (characterId) delete (s.classLevels || {})[characterId]; else s.classLevels = {};
    state.save();
};
module.exports.addedCount = () => Object.keys(state.load().classLevels || {}).length;
// Top up materials missing for the next stage to the required amount (for the admin page). Returns what was added
module.exports.topUp = (characterId) => {
    const info = nextInfo(characterId);
    if (info.error) return info;
    const added = [];
    for (const i of info.items) if (i.short > 0) { engage.setItemAmount(i.id, i.amount); added.push({ id: i.id, added: i.short, now: i.amount }); }
    return { ...info, added };
};
