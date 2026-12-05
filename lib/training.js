// Training board and memory book.
//   POST /v1/training_board/upgrade_board    { CharacterId, Nodes: [{ NodeId, Level }] }   raise nodes to the given level (TrainingBoardApi)
//   POST /v1/memory_book/release_memory       { master_node_id }                           raise a node by one step (MemoryBookNodeLvUpApi)
//   POST /v1/memory_book/release_memories     { master_book_id, master_page_type }         raise a page's nodes while materials last (MemoriesBookNodeLvUpApi)
//                                             { master_book_type }                         all nodes of a book type, likewise (MemoriesBookNodeLvUpByBookTypeApi)
// State is saved in state.trainingNodes ("character ID|node ID" -> level) and state.memoryBook (node ID -> level),
// and overlaid on TrainingNode, memory_book and the character stats (TrainingBoardStatusValue / Percent, MemoryBookStatusPercent).
//
// Confirmed with the base data:
//   - training board stats = Σ over nodes (level > 0) of TrainingBoard/MainParameterUp (SupportParameterUp for supports) value × level
//     (flat values in TrainingBoardStatusValue, % in TrainingBoardStatusPercent. All 102 match)
//   - memory book % = Σ MemoryBookNodeUpStatus of nodes on applicable pages (sum of Lv1 to current level). All 102 match
//     applicable pages: class book (BookType 1) = class (page names: 1 Soldier & Lancer / 2 Rider & Aerial / 3 Saint & Sorcerer / 4 Shooter & Assassin),
//     symbol book (2) = main's faction (ForceType), support type book (3) = support type. The class affinity book (4) has no stats
//   - cost: training board is NodeLevelUp (node type, main/support, Lv) -> NodeLevelUpRequestTag (materials per class),
//     memory book is MemoryBookNodeCostMaterialList (node, Lv). Both are "the cost to reach that Lv"
// Not confirmed by records: there are no training board records (response shape from TrainingBoardApi in dump.cs). Reflection of additional links (501-508) in
//   additional_link_soldier_type_list has no example in the base data
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const masterData = require('./master');
const inventory = require('./inventory');

const ROOT = path.join(__dirname, '..');
const shop = () => require('./shop');
const clone = (o) => JSON.parse(JSON.stringify(o));
let baseCache = null;
const baseUser = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result);
const K = [['HP', 'Hp'], ['ATK', 'PhysicalAttack'], ['DEF', 'PhysicalDefence'], ['MATK', 'MagicalAttack'], ['MDEF', 'MagicalDefence'], ['DEX', 'Technique']];
const zero = () => masterData.zeroStat();
const CLASS_PAGE = { 1: [1, 2], 2: [3, 7], 3: [4, 5], 4: [6, 8] }; // Class book page -> class (from the page name)

let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => shop().readTable(f);
    const node = {}; for (const r of T('TrainingBoard/TrainingNode.csv')) node[r.TreeID + ':' + r.NodeId] = r;
    const param = {}; for (const f of ['MainParameterUp', 'SupportParameterUp']) for (const r of T('TrainingBoard/' + f + '.csv')) param[r.CharacterID + ':' + r.TreeId + ':' + r.NodeType] = r;
    const maxLv = {}; for (const r of T('TrainingBoard/NodeType.csv')) maxLv[r.DefaultCharacterType + ':' + r.NodeType] = Number(r.MaxLv) || 1;
    const lvCost = {}; for (const r of T('TrainingBoard/NodeLevelUp.csv')) lvCost[r.DefaultCharacterType + ':' + r.NodeType + ':' + r.Lv] = r;
    const tag = {}; for (const r of T('TrainingBoard/NodeLevelUpRequestTag.csv')) tag[r.CostTag + ':' + r.SoldierType] = r;
    // Memory book
    const book = {}; for (const r of T('MemoryBook/MemoryBook.csv')) book[r.BookId] = r;
    const mbNode = {}; for (const r of T('MemoryBook/MemoryBookNode.csv')) mbNode[r.NodeId] = r;
    const mbUp = {}; for (const r of T('MemoryBook/MemoryBookNodeUpStatus.csv')) (mbUp[r.NodeId] = mbUp[r.NodeId] || [])[Number(r.NodeLv)] = r;
    const mbCost = {}; for (const r of T('MemoryBook/MemoryBookNodeCostMaterialList.csv')) { const k = r.NodeId + ':' + r.NodeLv; (mbCost[k] = mbCost[k] || {})[r.CostMaterial] = ((mbCost[k] || {})[r.CostMaterial] || 0) + Number(r.CostCount); }
    const mbMax = {}; for (const r of T('MemoryBook/MemoryBookNodeCostMaterialList.csv')) mbMax[r.NodeId] = Math.max(mbMax[r.NodeId] || 0, Number(r.NodeLv));
    cache = { node, param, maxLv, lvCost, tag, book, mbNode, mbUp, mbCost, mbMax };
    return cache;
}
const charRow = (id) => masterData.tables().chars[id];
const isMainId = (id) => { const i = masterData.characterInfo(id); return i ? i.isMain : true; };
const treeOf = (id) => (isMainId(id) ? '1' : '2');

// ---- training board: current nodes ----
function currentNodes() {
    const s = state.load();
    const saved = s.trainingNodes || {};
    const base = baseUser().TrainingNode || [];
    if (!Object.keys(saved).length) return base;
    const seen = new Set();
    const out = base.map((n) => { const k = n.MasterCharacterId + '|' + n.NodeId; seen.add(k); return k in saved ? { ...n, Level: saved[k] } : n; });
    for (const [k, lv] of Object.entries(saved)) {
        if (seen.has(k)) continue;
        const [cid, nid] = k.split('|');
        const t = tables().node[treeOf(cid) + ':' + nid] || {};
        const [x, y] = String(t.NodeMass || '0,0').split(',').map(Number);
        out.push({ MasterCharacterId: cid, MasterStatusCode: (masterData.characterInfo(cid) || {}).code || '', NodeId: nid, BoardType: Number(t.BoardType) || 0, NodeMassX: x || 0, NodeMassY: y || 0, Level: lv });
    }
    return out;
}
const nodesOf = (cid) => currentNodes().filter((n) => n.MasterCharacterId === cid);
function nodeLevel(cid, nid) { const n = nodesOf(cid).find((x) => x.NodeId === nid); return n ? n.Level || 0 : 0; }
// Training board stats (flat, %)
function boardStats(cid) {
    const tree = treeOf(cid);
    const val = zero(), pct = zero();
    for (const n of nodesOf(cid)) {
        if (!(n.Level > 0)) continue;
        const t = tables().node[tree + ':' + n.NodeId]; if (!t) continue;
        const p = tables().param[cid + ':' + tree + ':' + t.NodeType]; if (!p) continue;
        for (const [s, k] of K) if (p['ApplyUp' + s] === 'True') { val[k] += (Number(p['Up' + s]) || 0) * n.Level; pct[k] += (Number(p['Up' + s + 'Per']) || 0) * n.Level; }
    }
    return { val, pct };
}
// Support additional links (node types 501-508 -> classes 1-8)
function additionalLinks(cid) {
    const tree = treeOf(cid);
    return nodesOf(cid).filter((n) => n.Level > 0).map((n) => Number((tables().node[tree + ':' + n.NodeId] || {}).NodeType)).filter((t) => t >= 501 && t <= 508).map((t) => t - 500).sort((a, b) => a - b);
}

// ---- memory book: current node levels ----
function mbLevels() {
    const out = {};
    for (const n of (baseUser().memory_book || {}).memory_book_node_list || []) out[n.master_node_id] = n.level;
    return { ...out, ...(state.load().memoryBook || {}) };
}
// Whether the page applies to this character
function pageApplies(bookId, page, cid) {
    const b = tables().book[bookId]; const row = charRow(cid); if (!b || !row) return false;
    const main = isMainId(cid);
    const type = Number(b.BookType);
    if (type === 1) return (CLASS_PAGE[page] || []).includes(Number(row[10]));
    if (type === 2) return main && Number(row[9]) === page;
    if (type === 3) return !main && Number(row[11]) === page;
    return false;
}
function mbPercent(cid, levels = mbLevels()) {
    const pct = zero();
    for (const [nid, lv] of Object.entries(levels)) {
        const n = tables().mbNode[nid]; if (!n || !(lv > 0)) continue;
        if (!pageApplies(n.BookId, Number(n.PageType), cid)) continue;
        const rows = tables().mbUp[nid] || [];
        for (let l = 1; l <= lv; l++) { const r = rows[l]; if (!r) continue; for (const [s, k] of K) if (r['ApplyUp' + s] === 'True') pct[k] += Number(r['Up' + s + 'Per']) || 0; }
    }
    return pct;
}

// ---- overlay on character rows (called from the entry of apply in lib/breaklimit.js) ----
function recomputeTotals(sl) {
    masterData.STATS.forEach((k) => {
        const part = (name) => (sl[name] && sl[name][k]) || 0;
        const flat = part('TrainingBoardStatusValue') + part('FavorabilityStatus') + part('ClassUpStatus') + part('TenmeiMasteryEnhancementUpStatus');
        const pct = part('MemoryBookStatusPercent') + part('TrainingBoardStatusPercent') + part('MasterRankStatusPercent') + part('LegendMasteryPercent') + part('LegendMasteryStatusPercent');
        sl.TotalStatus[k] = Math.floor(((sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + flat) * (100 + pct) + 50) / 100);
        if (sl.total_base_status) sl.total_base_status[k] = sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + part('FavorabilityStatus') + part('ClassUpStatus') + part('TrainingBoardStatusValue');
    });
}
function apply(c) {
    if (!c || !c.StatusList) return c;
    const s = state.load();
    const cid = c.master_character_id;
    const boardChanged = Object.keys(s.trainingNodes || {}).some((k) => k.startsWith(cid + '|'));
    const mbChanged = Object.keys(s.memoryBook || {}).length > 0;
    if (!boardChanged && !mbChanged) return c;
    const out = clone(c);
    const sl = out.StatusList;
    if (boardChanged) {
        const b = boardStats(cid);
        sl.TrainingBoardStatusValue = { ...(sl.TrainingBoardStatusValue || zero()), ...b.val };
        sl.TrainingBoardStatusPercent = { ...(sl.TrainingBoardStatusPercent || zero()), ...b.pct };
        if (!isMainId(cid)) out.additional_link_soldier_type_list = additionalLinks(cid);
    }
    if (mbChanged) sl.MemoryBookStatusPercent = { ...(sl.MemoryBookStatusPercent || zero()), ...mbPercent(cid) };
    recomputeTotals(sl);
    if (masterData.STATS.every((k) => sl.TotalStatus[k] === c.StatusList.TotalStatus[k]) && !boardChanged) return out;
    return require('./battle_power').updateRowPower(c, out, isMainId(cid));
}

// Overlay on load_user_data
function overlay(result) {
    const s = state.load();
    const out = { ...result };
    if (Object.keys(s.trainingNodes || {}).length) out.TrainingNode = currentNodes();
    if (Object.keys(s.memoryBook || {}).length) {
        const lv = mbLevels();
        out.memory_book = { ...(result.memory_book || {}), memory_book_node_list: Object.entries(lv).map(([id, level]) => ({ master_node_id: id, level })) };
    }
    return out;
}

// ---- processing ----
const current = (id) => require('./character_items').charRow(id);
function upgradeBoard(b) {
    const cid = b.CharacterId;
    const c = current(cid);
    if (!c) return { error: L('所持していないキャラです: ', 'Character not owned: ') + cid };
    const tree = treeOf(cid);
    const ctype = tree; // DefaultCharacterType in NodeLevelUp (1 main / 2 support)
    const soldier = String(charRow(cid)[10]);
    const want = {}; for (const n of b.Nodes || []) want[n.NodeId] = Number(n.Level) || 0;
    const levelNow = (nid) => (nid in want ? want[nid] : nodeLevel(cid, nid));
    const need = {};
    for (const [nid, lv] of Object.entries(want)) {
        const t = tables().node[tree + ':' + nid];
        if (!t) return { error: L('ボードに無いノードです: ', 'Node not on the board: ') + nid };
        const max = tables().maxLv[ctype + ':' + t.NodeType] || 1;
        if (lv > max) return { error: L(`最大レベルを超えています: ${nid}(${lv} / ${max})`, `Over the max level: ${nid} (${lv} / ${max})`) };
        if (t.NodeReleaseConditionId && levelNow(t.NodeReleaseConditionId) < 1) return { error: L(`前のノードが解放されていません: ${nid}(${t.NodeReleaseConditionId})`, `Previous node not unlocked: ${nid} (${t.NodeReleaseConditionId})`) };
        for (let l = nodeLevel(cid, nid) + 1; l <= lv; l++) {
            const row = tables().lvCost[ctype + ':' + t.NodeType + ':' + l];
            if (!row) return { error: L('費用の設定がありません: ', 'No cost settings: ') + `${nid} Lv${l}` };
            for (const m of String(row.CostTagList || '').matchAll(/([A-Za-z0-9_\-]+)x(\d+)/g)) {
                const tg = tables().tag[m[1] + ':' + soldier] || tables().tag[m[1] + ':1'];
                if (!tg) return { error: L('費用タグが読めません: ', 'Cannot read the cost tag: ') + m[1] };
                need[tg.ItemId] = (need[tg.ItemId] || 0) + Number(tg.CostTagCount) * Number(m[2]);
            }
            for (const [id, n] of Object.entries(inventory.parseCost(row.CostGold))) if (n > 0) need[id] = (need[id] || 0) + n;
        }
    }
    const paid = inventory.consume(need);
    if (paid.error) return paid;
    const s = state.load();
    s.trainingNodes = s.trainingNodes || {};
    for (const [nid, lv] of Object.entries(want)) if (lv > nodeLevel(cid, nid)) s.trainingNodes[cid + '|' + nid] = lv;
    state.save();
    return { row: current(cid), itemIds: Object.keys(need), nodes: nodesOf(cid) };
}

// Memory book: one step for a node. Accumulate the cost into need. false if it cannot be raised
function mbStep(nid, levels, need, dryHave) {
    const lv = levels[nid] || 0;
    if (lv >= (tables().mbMax[nid] || 10)) return false;
    const cost = tables().mbCost[nid + ':' + (lv + 1)] || {};
    for (const [id, n] of Object.entries(cost)) if ((dryHave(id) - (need[id] || 0)) < n) return false;
    for (const [id, n] of Object.entries(cost)) need[id] = (need[id] || 0) + n;
    levels[nid] = lv + 1;
    return true;
}
function releaseMemory(nodeIds, many) {
    const levels = mbLevels();
    const before = { ...levels };
    const need = {};
    const have = (id) => inventory.amount(id);
    if (!many) {
        if (!tables().mbNode[nodeIds[0]]) return { error: L('メモリーブックに無いノードです: ', 'Node not in the memory book: ') + nodeIds[0] };
        if (!mbStep(nodeIds[0], levels, need, have)) return { error: L('素材が足りないか、最大レベルです: ', 'Not enough materials, or max level: ') + nodeIds[0] };
    } else {
        // One step at a time from the lowest node, while materials last
        for (;;) {
            const order = nodeIds.filter((id) => (levels[id] || 0) < (tables().mbMax[id] || 10)).sort((a, b) => (levels[a] || 0) - (levels[b] || 0) || nodeIds.indexOf(a) - nodeIds.indexOf(b));
            if (!order.some((id) => mbStep(id, levels, need, have))) break;
        }
    }
    const changed = nodeIds.filter((id) => (levels[id] || 0) !== (before[id] || 0));
    if (!changed.length) return { error: L('上げられるノードがありません(素材が足りないか、最大レベル)', 'No node can be raised (not enough materials, or max level)') };
    // Characters whose stats change (keep the rows before the change)
    const affected = [];
    const gacha = require('./gacha');
    for (const id of gacha.ownedIds()) if (changed.some((nid) => { const n = tables().mbNode[nid]; return pageApplies(n.BookId, Number(n.PageType), id); })) affected.push(id);
    const paid = inventory.consume(need);
    if (paid.error) return paid;
    const s = state.load();
    s.memoryBook = s.memoryBook || {};
    for (const id of changed) s.memoryBook[id] = levels[id];
    state.save();
    const mains = [], sups = [];
    for (const id of affected) { const r = current(id); if (r) (isMainId(id) ? mains : sups).push(r); }
    return { changed: changed.map((id) => ({ master_node_id: id, level: levels[id] })), itemIds: Object.keys(need), mains, sups };
}

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const fail = (res, ep, msg) => { console.log(ep + ':', msg); return res.status(400).json({ error: msg }); };
    const tail = { MissionProgressList: [], limited_mission_progress_list: [] };

    app.all('/v1/training_board/upgrade_board', (req, res) => {
        const b = body(req);
        const r = upgradeBoard(b);
        if (r.error) return fail(res, 'training_board/upgrade_board', r.error);
        const main = isMainId(b.CharacterId);
        const skills = (require('./character_items').currentSetSkills ? require('./character_items').currentSetSkills(b.CharacterId) : []);
        console.log(`training_board/upgrade_board: ${b.CharacterId} ${(b.Nodes || []).map((n) => n.NodeId + '→' + n.Level).join(', ')}`);
        res.json({ result: { MainCharacter: main ? r.row : null, SupportCharacter: main ? null : r.row, SkillList: skills, TrainingNodes: r.nodes, player_all_asset: { AllItemList: r.itemIds.map(inventory.itemRow) }, ...tail } });
    });

    app.all('/v1/memory_book/release_memory', (req, res) => {
        const r = releaseMemory([body(req).master_node_id], false);
        if (r.error) return fail(res, 'memory_book/release_memory', r.error);
        console.log(`memory_book/release_memory: ${r.changed[0].master_node_id} → Lv${r.changed[0].level}`);
        res.json({ result: { main_character_list: r.mains, support_character_list: r.sups, memory_book: { memory_book_node: r.changed[0], memory_book_page: null }, items: { AllItemList: r.itemIds.map(inventory.itemRow) }, ...tail } });
    });

    app.all('/v1/memory_book/release_memories', (req, res) => {
        const b = body(req);
        const t = tables();
        let ids;
        if (b.master_book_id) ids = Object.values(t.mbNode).filter((n) => n.BookId === b.master_book_id && Number(n.PageType) === Number(b.master_page_type)).map((n) => n.NodeId);
        else ids = Object.values(t.mbNode).filter((n) => t.book[n.BookId] && Number(t.book[n.BookId].BookType) === Number(b.master_book_type)).map((n) => n.NodeId);
        const r = releaseMemory(ids, true);
        if (r.error) return fail(res, 'memory_book/release_memories', r.error);
        console.log(`memory_book/release_memories: ${r.changed.length}${L(' ノード', ' nodes')}`);
        res.json({ result: { main_character_list: r.mains, support_character_list: r.sups, memory_book: { memory_book_node_list: r.changed, memory_book_page_list: [] }, items: { AllItemList: r.itemIds.map(inventory.itemRow) }, ...tail } });
    });
};

module.exports.apply = apply;
module.exports.overlay = overlay;
module.exports.currentNodes = currentNodes;
module.exports.boardStats = boardStats;
module.exports.mbPercent = mbPercent;
