// Character level, exp and affection (raised by enhancement materials and quest exp).
//   POST /v1/character/enhance       { characterId, type: 1 = level / 2 = affection, itemList: [{ itemId, requestCount }] }
//   POST /v1/character/enhance_bulk  { type, bulkInfoList: [{ characterId, itemList }] }
// State is saved in state.charGrowth (character ID -> { exp, favorability_exp }) and overlaid on character rows (called from the entry of apply in lib/breaklimit.js).
//
// Confirmed with real-server records:
//   - exp is cumulative (sum of required exp in Fusion/CharacterLevelUp.csv from Lv1). Exp per material is EffectValue in Item/MaterialList.csv
//     (N7, R3, SR6, SSR196 on a Lv1 character -> exp 4920750 = 7×50 + 3×400 + 6×3200 + 196×25000)
//   - the level cap is player rank + master rank increase (102). Exp is not truncated past the cap (record 4920750 > Lv102's 4920724)
//   - affection: materials N100, R500, SR1500, SSR3000. The cumulative total stops at 90800 for Lv20
//   - no gold is consumed (AllItemList in the response has materials only)
const state = require('./state');
const { L } = require('./lang');
const masterData = require('./master');
const inventory = require('./inventory');
const battlePower = require('./battle_power');

const shop = () => require('./shop');
const clone = (o) => JSON.parse(JSON.stringify(o));
let cache = null;
function tables() {
    if (cache) return cache;
    const cum = {}; // unit type -> [cumulative at Lv1, cumulative at Lv2, ...]
    for (const r of shop().readTable('Fusion/CharacterLevelUp.csv')) {
        const a = (cum[r.DefaultUnitType] = cum[r.DefaultUnitType] || []);
        const lv = Number(r.Lv);
        a[lv - 1] = (lv > 1 ? a[lv - 2] || 0 : 0) + Number(r.NeedExp);
    }
    const material = {}; for (const r of shop().readTable('Item/MaterialList.csv')) if (r.Flag !== 'False') material[r.ItemId] = r;
    cache = { cum, material };
    return cache;
}
const unitType = (id) => { const row = masterData.tables().chars[id]; return row ? row[4] : '1'; };
const cumulative = (id) => tables().cum[unitType(id)] || tables().cum['1'];
// Level from cumulative exp (with cap)
function levelOf(id, exp) {
    const c = cumulative(id);
    const max = Math.min(inventory.characterMaxLevel(), c.length);
    let lv = 1;
    while (lv < max && exp >= c[lv]) lv++;
    return lv;
}
const favMaxExp = () => masterData.favoriteExp(masterData.favoriteMaxLevel());
function favLevelOf(exp) {
    let lv = 1;
    while (lv < masterData.favoriteMaxLevel() && exp >= masterData.favoriteExp(lv + 1)) lv++;
    return lv;
}

// Recompute final stat values from their parts (same formula as lib/breaklimit.js)
function recomputeTotals(sl) {
    masterData.STATS.forEach((k) => {
        const part = (name) => (sl[name] && sl[name][k]) || 0;
        const flat = part('TrainingBoardStatusValue') + part('FavorabilityStatus') + part('ClassUpStatus') + part('TenmeiMasteryEnhancementUpStatus');
        const pct = part('MemoryBookStatusPercent') + part('TrainingBoardStatusPercent') + part('MasterRankStatusPercent') + part('LegendMasteryPercent') + part('LegendMasteryStatusPercent');
        sl.TotalStatus[k] = Math.floor(((sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + flat) * (100 + pct) + 50) / 100);
        if (sl.total_base_status) sl.total_base_status[k] = sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + part('FavorabilityStatus') + part('ClassUpStatus') + part('TrainingBoardStatusValue');
    });
}

// Overlay saved exp and affection on character rows
function apply(c) {
    if (!c) return c;
    const g = (state.load().charGrowth || {})[c.master_character_id];
    if (!g) return c;
    const info = masterData.characterInfo(c.master_character_id);
    const out = clone(c);
    if (g.exp != null && g.exp > (c.exp || 0)) { out.exp = g.exp; out.level = Math.max(c.level, levelOf(c.master_character_id, g.exp)); }
    if (g.favorability_exp != null && g.favorability_exp > (c.favorability_exp || 0)) {
        out.favorability_exp = g.favorability_exp;
        out.favorability_level = Math.max(c.favorability_level || 1, favLevelOf(g.favorability_exp));
    }
    if (!info || !out.StatusList || (out.level === c.level && out.favorability_level === c.favorability_level)) return out;
    const sl = out.StatusList;
    if (out.level !== c.level) {
        const r = masterData.computeStats(info, out.level, out.break_limit, null);
        sl.CharacterLevelStatus = { ...sl.CharacterLevelStatus, ...Object.fromEntries(masterData.STATS.map((k) => [k, r.levelPart[k]])) };
    }
    if (out.favorability_level !== c.favorability_level) sl.FavorabilityStatus = { ...(sl.FavorabilityStatus || masterData.zeroStat()), ...masterData.favorabilityBonus(info.id, out.favorability_level) };
    recomputeTotals(sl);
    return battlePower.updateRowPower(c, out, info.isMain);
}

// Add exp (quest exp, etc.). Returns the before / after level and exp
function addExp(row, n) {
    const s = state.load();
    s.charGrowth = s.charGrowth || {};
    const id = row.master_character_id;
    const g = (s.charGrowth[id] = s.charGrowth[id] || {});
    const before = { level: row.level, exp: row.exp || 0 };
    g.exp = before.exp + n;
    state.save();
    return { before, after: { level: Math.max(row.level, levelOf(id, g.exp)), exp: g.exp } };
}
// Exp within the current level and the amount needed for the next level (for character_exp_info_list in quest_result_temp)
function expInLevel(id, level, exp) {
    const c = cumulative(id);
    return { inLevel: exp - (c[level - 1] || 0), required: (c[level] || c[c.length - 1]) - (c[level - 1] || 0) };
}

// Current character row (overlaid)
const currentRow = (id) => {
    const gacha = require('./gacha');
    const c = gacha.findCharacter(id);
    if (!c) return null;
    return require('./character_items').charRow ? require('./character_items').charRow(id) : c;
};

// Core of enhancement. type 1 = exp, 2 = affection
function enhance(characterId, type, itemList, consumedAll) {
    const c = currentRow(characterId);
    if (!c) return { error: L('所持していないキャラです: ', 'Character not owned: ') + characterId };
    const t = tables();
    const need = {};
    let gain = 0;
    for (const it of itemList || []) {
        const m = t.material[it.itemId];
        const n = Number(it.requestCount) || 0;
        if (!m || n <= 0) continue;
        if (type === 2 ? !/Favorite/.test(it.itemId) : !/Main_Exp/.test(it.itemId)) return { error: L('この強化に使えない素材です: ', 'Material cannot be used for this enhancement: ') + it.itemId };
        need[it.itemId] = (need[it.itemId] || 0) + n;
        gain += Number(m.EffectValue) * n;
    }
    const used = inventory.consume(need);
    if (used.error) return used;
    Object.keys(need).forEach((id) => consumedAll.add(id));
    const s = state.load();
    s.charGrowth = s.charGrowth || {};
    const g = (s.charGrowth[characterId] = s.charGrowth[characterId] || {});
    if (type === 2) g.favorability_exp = Math.min(favMaxExp(), (c.favorability_exp || 0) + gain);
    else g.exp = (c.exp || 0) + gain;
    state.save();
    return { row: currentRow(characterId) };
}

// ---- receiving fragments from character quests (stories) ----
//   POST /v1/character/receive_fragment  { masterCharacterId, count, isMain, masterItemId }
//   Each time draws ReceiveRewardId in ReceiveFragment/ReceiveFragment.csv once (record: 3 times gave Item_Fragment_Main_0241 × 1 three times).
//   Limits: DailReceiveLimit (3) times per character; across all characters GroundRule's Fragment_Receive_Today_Receivable_Count (9)
//         + master rank's UpReceivableFragmentLimit + campaigns. Only characters with affection Lv (Fragment_Receive_Favorability_Level = 10) or higher.
//   With masterItemId (Item_Ticket_CharaQuest_Add etc.), one ticket raises that character's limit by one more round (DailReceiveLimit)
const jstDay = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
let fragCache = null;
const fragTable = () => fragCache || (fragCache = Object.fromEntries(shop().readTable('ReceiveFragment/ReceiveFragment.csv').map((r) => [r.CharacterId, r])));
function fragmentRow(id) {
    const r = (state.load().fragmentReceive || {})[id];
    const out = { MasterCharacterId: id, TotalReceiveCount: r ? r.TotalReceiveCount : 0, DailyReceiveCount: 0, DailyItemUseCount: 0 };
    if (r && r.day === jstDay()) { out.DailyReceiveCount = r.DailyReceiveCount; out.DailyItemUseCount = r.DailyItemUseCount; }
    return out;
}
function todayFragmentTotal() {
    const all = state.load().fragmentReceive || {};
    return Object.keys(all).reduce((a, id) => a + fragmentRow(id).DailyReceiveCount, 0);
}
function fragmentTotalLimit() {
    const mr = inventory.tables().rankBonus;
    const rank = (inventory.userData().master_rank || 0);
    const plus = mr.filter((r) => Number(r.MasterRank) <= rank).reduce((a, r) => a + (Number(r.UpReceivableFragmentLimit) || 0), 0);
    return inventory.ruleNum('Fragment_Receive_Today_Receivable_Count', 9) + plus + require('./campaign').characterQuestBonus();
}
function receiveFragment(b) {
    const id = b.masterCharacterId;
    const m = fragTable()[id];
    if (!m) return { error: L('フラグメントを受け取れないキャラです: ', 'This character cannot receive fragments: ') + id };
    const c = currentRow(id);
    if (!c) return { error: L('所持していないキャラです: ', 'Character not owned: ') + id };
    if ((c.favorability_level || 1) < inventory.ruleNum('Fragment_Receive_Favorability_Level', 10)) return { error: L('好感度が足りません: ', 'Favorability too low: ') + id };
    const n = Math.max(1, Number(b.count) || 1);
    const row = fragmentRow(id);
    const per = Number(m.DailReceiveLimit) || 3;
    let useItem = 0;
    if (b.masterItemId) {
        // Use tickets to raise the limit one round at a time (as many as affordable)
        while (row.DailyReceiveCount + n > per * (1 + row.DailyItemUseCount + useItem)) useItem++;
        const paid = inventory.consume({ [b.masterItemId]: useItem });
        if (paid.error) return paid;
    }
    if (row.DailyReceiveCount + n > per * (1 + row.DailyItemUseCount + useItem)) return { error: L(`今日はこれ以上受け取れません(${row.DailyReceiveCount} / ${per})`, `No more receipts today (${row.DailyReceiveCount} / ${per})`) };
    if (!b.masterItemId && todayFragmentTotal() + n > fragmentTotalLimit()) return { error: L(`今日の受け取り回数の上限です(${todayFragmentTotal()} / ${fragmentTotalLimit()})`, `Daily receive limit reached (${todayFragmentTotal()} / ${fragmentTotalLimit()})`) };
    const acc = inventory.newAsset();
    const formats = [];
    for (let i = 0; i < n; i++) formats.push(...inventory.grant(require('./reward').roll(m.ReceiveRewardId), acc).given);
    const s = state.load();
    s.fragmentReceive = s.fragmentReceive || {};
    s.fragmentReceive[id] = { day: jstDay(), TotalReceiveCount: row.TotalReceiveCount + n, DailyReceiveCount: row.DailyReceiveCount + n, DailyItemUseCount: row.DailyItemUseCount + useItem };
    state.save();
    const missions = require('./mission').onFragmentReceive(n);
    return { acc, formats, row: fragmentRow(id), missions, itemIds: b.masterItemId && useItem ? [b.masterItemId] : [] };
}
// Overlay on TodayReceivedFragmentList in load_user_data
function overlay(result) {
    const all = state.load().fragmentReceive || {};
    const ids = Object.keys(all).filter((id) => all[id].day === jstDay());
    if (!ids.length) return result;
    const keep = (result.TodayReceivedFragmentList || []).filter((x) => !ids.includes(x.MasterCharacterId));
    return { ...result, TodayReceivedFragmentList: keep.concat(ids.map(fragmentRow)) };
}

module.exports = function register(app) {
    app.all('/v1/character/receive_fragment', (req, res) => {
        const r = receiveFragment(req.body && typeof req.body === 'object' ? req.body : {});
        if (r.error) { console.log('character/receive_fragment:', r.error); return res.status(400).json({ error: r.error }); }
        console.log(`character/receive_fragment: ${r.row.MasterCharacterId} ${L('今日', 'today')} ${r.row.DailyReceiveCount}${L(' 回', ' times')}`);
        res.json({ result: { items: { AllItemList: inventory.assetOf(r.acc, r.itemIds).AllItemList || [] }, item_format_list: r.formats, TodayReceivedFragmentList: [r.row], MissionProgressList: r.missions.map(({ _day, ...x }) => x), LimitedMissionProgressList: [] } });
    });

    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const isMain = (id) => { const i = masterData.characterInfo(id); return i ? i.isMain : true; };
    const extra = { MissionProgressList: [], limited_mission_progress_list: [], guild_internal_data: [] };

    app.all('/v1/character/enhance', (req, res) => {
        const b = body(req);
        const used = new Set();
        const r = enhance(b.characterId, Number(b.type) || 1, b.itemList, used);
        if (r.error) { console.log('character/enhance:', r.error); return res.status(400).json({ error: r.error }); }
        const main = isMain(b.characterId);
        console.log(`character/enhance: ${b.characterId} → Lv${r.row.level} exp ${r.row.exp} ${L('好感度', 'favorability')} ${r.row.favorability_level}`);
        res.json({ result: { main_character: main ? r.row : null, support_character: main ? null : r.row, player_all_asset: { AllItemList: [...used].map(inventory.itemRow) }, ...extra } });
    });

    app.all('/v1/character/enhance_bulk', (req, res) => {
        const b = body(req);
        const used = new Set();
        const mains = [], sups = [];
        for (const x of b.bulkInfoList || []) {
            const r = enhance(x.characterId, Number(b.type) || 1, x.itemList, used);
            if (r.error) { console.log('character/enhance_bulk:', r.error); return res.status(400).json({ error: r.error }); }
            (isMain(x.characterId) ? mains : sups).push(r.row);
        }
        console.log(`character/enhance_bulk: ${mains.length + sups.length}${L(' 体', ' characters')}`);
        res.json({ result: { main_character_list: mains, support_character_list: sups, player_all_asset: { AllItemList: [...used].map(inventory.itemRow) }, ...extra } });
    });
};

module.exports.apply = apply;
module.exports.overlay = overlay;
module.exports.addExp = addExp;
module.exports.levelOf = levelOf;
module.exports.expInLevel = expInLevel;
module.exports.currentRow = currentRow;
