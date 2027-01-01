// Enhancement of equipment and amulets, and equipment limit break.
//   POST /v1/baggage/enhanceEquipmentByItem   { targetEquipmentUserId, enhanceItemSettingList: [{ itemMasterId, itemCount }] }
//   POST /v1/baggage/breakLimitEquipment      { targetEquipmentUserId, consumeEquipmentUserId, alternativeMaterialId }
//   POST /v1/baggage/enhance_equipment_bulk   { target_equipment_user_id, enhance_item_list: [{ master_id, amount }],
//                                               breaklimit_equipment_user_id_list, breaklimit_alternative_material_id_list }
//   POST /v1/baggage/enhance_amulet_by_item   { target_amulet_user_id, enhance_item_setting_list: [{ item_master_id, item_count }] }
//   POST /v1/baggage/break_limit_amulet       { target_amulet_user_id, consume_amulet_user_id, alternative_material_id }
//   POST /v1/baggage/enhance_amulet_bulk      { target_amulet_user_id, enhance_item_setting_list, breaklimit_alternative_material_id_list }
//   POST /v1/baggage/synthesis_amulet         { target_amulet_user_id, consume_amulet_user_id, ability1_takeover_from, ability2_takeover_from }
// Changes are saved in state.equipPatch (equipment Id -> changed fields) and state.amuletPatch, and overlaid on EquipmentList / amulet_list.
// Amulets used as limit-break or synthesis material are added to state.soldAmulets.
//
// Confirmed with real-server records and base data:
//   - equipment base value (statusList type 1) = round(initial + increase × (Lv − 1)) (all 603 pieces in the base data match. lib/inventory.js)
//   - CurrentExp is cumulative. MaxExp is the cumulative amount to the next level (Fusion/EquipmentLevelUp.csv). Stops at the level cap
//   - material exp and gold are in Item/MaterialList.csv (N: 30 exp, 600 gold). Only materials of the same kind as the equipment's EquipmentLevelUp (1 normal / 2 abyss) can be used
//   - limit break: Cost (gold, materials) in Fusion/EquipmentBreakLimit.csv plus one identical piece of equipment or one SubstitutableCost material. Max level is stage × 10
//   - while stopped at the level cap, exp stays at "cumulative for next level − 1" (record: 4939 at Lv20)
const state = require('./state');
const { L } = require('./lang');
const inventory = require('./inventory');
const masterData = require('./master');

const shop = () => require('./shop');
const items = () => require('./character_items');
const clone = (o) => JSON.parse(JSON.stringify(o));
const has = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);

let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => shop().readTable(f);
    const material = {}; for (const r of T('Item/MaterialList.csv')) if (r.Flag !== 'False') material[r.ItemId] = { kind: r.EquipmentLevelUp, exp: Number(r.EffectValue) || 0, gold: inventory.parseCost(r.GoldCost) };
    const cumOf = (rows) => { const c = {}; for (const r of rows) { const a = (c[r.Rarity] = c[r.Rarity] || []); const lv = Number(r.Lv); a[lv - 1] = (lv > 1 ? a[lv - 2] || 0 : 0) + Number(r.NeedExp); } return c; };
    const eqCum = cumOf(T('Fusion/EquipmentLevelUp.csv'));
    const amCumRows = T('Fusion/AmuletLevelUp.csv');
    const amCum = cumOf(amCumRows);
    const amLvCost = {}; for (const r of amCumRows) amLvCost[r.Rarity + '|' + r.Lv] = inventory.parseCost(r.Cost);
    const eqBreak = {}; for (const r of T('Fusion/EquipmentBreakLimit.csv')) eqBreak[[r.DefaultEquipmentType, r.Rarity, r.ItemId, r.BreakLimitType].join('|')] = r;
    const amBreak = {}; for (const r of T('Fusion/AmuletBreakLimit.csv')) amBreak[[r.Rarity, r.ItemId, r.BreakLimitType].join('|')] = r;
    const amulet = {}; for (const r of T('Item/AmuletList.csv')) amulet[r.ItemId] = r;
    const amSynth = {}; for (const r of T('EquipmentEnchant/AmuletSynthesisCost.csv')) amSynth[r.Rarity] = inventory.parseCost(r.Cost);
    cache = { material, eqCum, amCum, amLvCost, eqBreak, amBreak, amulet, amSynth };
    return cache;
}
const MAX_LV = () => inventory.ruleNum('EquipmentLvMax', 50);

// ---- equipment ----
const eqMaster = (id) => inventory.tables().equip[id] || {};
const eqCum = (row) => tables().eqCum[String(inventory.equipmentRarity(row.MasterEquipmentId))] || [];
function eqCap(row) { const c = eqCum(row); return row.MaxLevel >= MAX_LV() ? c[MAX_LV() - 1] : (c[row.MaxLevel] || c[c.length - 1]) - 1; }
function eqLevelOf(row, exp) { const c = eqCum(row); let lv = 1; while (lv < row.MaxLevel && exp >= c[lv]) lv++; return lv; }
function eqWithExp(row, exp) {
    const out = clone(row);
    out.CurrentExp = Math.min(exp, eqCap(row));
    out.CurrentLevel = Math.max(row.CurrentLevel, eqLevelOf(row, out.CurrentExp));
    // Cumulative to the next level. When stopped at the cap, the stop value (records: 4939 at Lv20, 58240 at Lv50)
    out.MaxExp = Math.min(eqCum(row)[out.CurrentLevel] || Infinity, eqCap(row));
    out.statusList = [inventory.equipmentBase(row.MasterEquipmentId, out.CurrentLevel), ...(row.statusList || []).slice(1)];
    return out;
}
function eqBreakRow(row, bl) {
    const m = eqMaster(row.MasterEquipmentId);
    const r = String(inventory.equipmentRarity(row.MasterEquipmentId));
    const t = tables().eqBreak;
    return t[[m.PartsType, r, row.MasterEquipmentId, bl].join('|')] || t[[m.PartsType, r, '', bl].join('|')] || null;
}
const equipmentRow = (id) => items().equipmentRows().find((e) => String(e.Id) === String(id)) || null;
function saveEquipment(row) {
    const s = state.load();
    s.equipPatch = s.equipPatch || {};
    s.equipPatch[String(row.Id)] = { ...s.equipPatch[String(row.Id)], CurrentLevel: row.CurrentLevel, CurrentExp: row.CurrentExp, MaxExp: row.MaxExp, MaxLevel: row.MaxLevel, break_limit: row.break_limit, statusList: row.statusList };
    state.save();
}

// Add exp materials. Accumulate materials and gold into need (consumption)
function addEquipmentExp(row, list, need) {
    const kind = eqMaster(row.MasterEquipmentId).EquipmentLevelUp || '1';
    let exp = 0;
    for (const it of list) {
        const m = tables().material[it.id];
        if (!m || it.n <= 0) continue;
        if (m.kind !== kind) return { error: L('この装備に使えない素材です: ', 'Material cannot be used on this equipment: ') + it.id };
        exp += m.exp * it.n;
        need[it.id] = (need[it.id] || 0) + it.n;
        for (const [g, a] of Object.entries(m.gold)) need[g] = (need[g] || 0) + a * it.n;
    }
    return { row: eqWithExp(row, row.CurrentExp + exp) };
}
// One limit-break stage. by: { equipmentId } or { materialId }
function breakEquipment(row, by, need, removed) {
    const next = row.break_limit + 1;
    if (next > row.MaxBreakLimitCount) return { error: L('これ以上、限界突破できません', 'Cannot limit break any further') };
    const b = eqBreakRow(row, next);
    if (!b) return { error: L('限界突破の設定がありません: ', 'No limit break settings: ') + row.MasterEquipmentId + ' ' + next };
    for (const [id, n] of Object.entries(inventory.parseCost(b.Cost))) need[id] = (need[id] || 0) + n;
    if (by.equipmentId) {
        const c = equipmentRow(by.equipmentId);
        if (!c || c.MasterEquipmentId !== row.MasterEquipmentId || String(c.Id) === String(row.Id)) return { error: L('素材にできない装備です: ', 'Equipment cannot be used as material: ') + by.equipmentId };
        if (c.OwnerCharacterId || c.HasLocked) return { error: L('装備中・ロック中の装備は、素材にできません: ', 'Equipped or locked equipment cannot be used as material: ') + by.equipmentId };
        removed.push(String(c.Id));
    } else {
        const subs = Object.keys(inventory.parseCost(b.SubstitutableCost));
        if (!subs.includes(by.materialId)) return { error: L('代わりに使えない素材です: ', 'Cannot be used as a substitute material: ') + by.materialId };
        need[by.materialId] = (need[by.materialId] || 0) + 1;
    }
    const out = clone(row);
    out.break_limit = next;
    out.MaxLevel = Number(b.MaxLevel) || next * 10;
    return { row: eqWithExp(out, out.CurrentExp) };
}
// Consume and save. removed is the equipment used as material (removed from EquipmentList)
function commitEquipment(row, need, removed) {
    const used = inventory.consume(need);
    if (used.error) return used;
    if (removed.length) { const s = state.load(); s.soldEquipment = [...new Set([...(s.soldEquipment || []).map(String), ...removed])]; state.save(); }
    saveEquipment(row);
    return { ok: true, ids: Object.keys(need) };
}
// Row of the character wearing it (returned because stats change)
const ownerRow = (row) => (row.OwnerCharacterId ? items().charRow(row.OwnerCharacterId) : null);

// ---- amulets ----
let baseCache = null;
const baseAmulets = () => baseCache || (baseCache = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result.ItemList.amulet_list || []);
// Current amulet rows (with enhancements overlaid, excluding sold ones)
function amuletRows() {
    const s = state.load();
    const patch = s.amuletPatch || {};
    const sold = new Set((s.soldAmulets || []).map(String));
    const owner = s.amuletOwner || {}; // amulet id -> owner character ID (null if removed)
    return baseAmulets().concat(s.newAmulets || []).filter((a) => !sold.has(String(a.id))).map((a) => {
        let out = has(patch, String(a.id)) ? { ...a, ...patch[String(a.id)] } : a;
        if (has(owner, String(a.id))) { const o = owner[String(a.id)]; out = { ...out, owner_character_id: o || null, owner_character_category: o ? 2 : 0 }; }
        return out;
    });
}

// support additional_status = equipped amulets' base value (type 1) + round(total_base_status × ratio (type 3) / 100)
// Matches base data: Ch015501208 (SSR_0002: HP306, M.ATK51), Ch003900202 (SSR_0005: HP306, P.ATK51 + M.DEF 4% × 195 = 8)
const AM_K = ['Hp', 'PhysicalAttack', 'PhysicalDefence', 'MagicalAttack', 'MagicalDefence', 'Technique'];
function amuletBonus(row, amulets) {
    const out = { ...masterData.zeroStat() };
    const base = (row.StatusList && (row.StatusList.total_base_status || row.StatusList.TotalStatus)) || {};
    const pct = Object.fromEntries(AM_K.map((k) => [k, 0]));
    for (const a of amulets) {
        const t1 = (a.status_list || [])[0] || {}, t3 = (a.status_list || [])[2] || {};
        for (const k of AM_K) { out[k] += Number(t1[k]) || 0; pct[k] += Number(t3[k]) || 0; }
    }
    for (const k of AM_K) out[k] += Math.floor((base[k] || 0) * pct[k] / 100 + 0.5);
    return out;
}
function withAmulets(row, rows = amuletRows()) {
    if (!row || !row.StatusList || row.CharaBattlePower == null) return row;
    const mine = rows.filter((a) => a.owner_character_id === row.master_character_id);
    const add = amuletBonus(row, mine);
    const cur = row.additional_status || {};
    if (Object.keys(add).every((k) => (cur[k] || 0) === (add[k] || 0))) return row;
    const out = { ...row, additional_status: add };
    out.CharaBattlePower = require('./battle_power').supportPower(out);
    return out;
}
const amRarity = (id) => String(inventory.equipmentRarity(id));
const amCum = (a) => tables().amCum[amRarity(a.master_amulet_id)] || [];
function amCap(a) { const c = amCum(a); return a.max_level >= MAX_LV() ? c[MAX_LV() - 1] : (c[a.max_level] || c[c.length - 1]) - 1; }
function amuletBase(itemId, level) {
    const m = tables().amulet[itemId];
    const row = { type: 1, Hp: 0, PhysicalAttack: 0, PhysicalDefence: 0, MagicalAttack: 0, MagicalDefence: 0, Technique: 0 };
    const K = { 1: 'Hp', 2: 'PhysicalAttack', 3: 'PhysicalDefence', 4: 'MagicalAttack', 5: 'MagicalDefence', 6: 'Technique' };
    if (!m) return row;
    for (const i of [1, 2]) { const k = K[m['StatusType' + i]]; if (k) row[k] += Math.round(Number(m['InitStatus' + i] || 0) + Number(m['UpStatus' + i] || 0) * (level - 1)); }
    return row;
}
const amuletRow = (id) => amuletRows().find((x) => String(x.id) === String(id)) || null;
// Set cumulative exp. Levels gained also cost that level's Cost in AmuletLevelUp.csv (added to need)
function amWithExp(a, exp, need) {
    const out = clone(a);
    const c = amCum(a);
    out.current_exp = Math.min(exp, amCap(a));
    let lv = a.current_level;
    while (lv < a.max_level && out.current_exp >= c[lv]) { lv++; for (const [id, n] of Object.entries(tables().amLvCost[amRarity(a.master_amulet_id) + '|' + lv] || {})) need[id] = (need[id] || 0) + n; }
    out.current_level = lv;
    out.max_exp = Math.min(c[lv] || Infinity, amCap(out));
    out.status_list = [amuletBase(a.master_amulet_id, lv), ...(a.status_list || []).slice(1)];
    return out;
}
// Add exp materials (same materials and gold as equipment). Accumulates materials and gold into need
function addAmuletExp(a, list, need) {
    let exp = 0;
    for (const it of list) {
        const m = tables().material[it.id];
        if (!m || it.n <= 0) continue;
        exp += m.exp * it.n;
        need[it.id] = (need[it.id] || 0) + it.n;
        for (const [g, v] of Object.entries(m.gold)) need[g] = (need[g] || 0) + v * it.n;
    }
    return amWithExp(a, a.current_exp + exp, need);
}
// Row of Fusion/AmuletBreakLimit.csv: per-amulet row first, then the rarity's general row
function amBreakRow(a, bl) {
    const t = tables().amBreak;
    const r = amRarity(a.master_amulet_id);
    return t[[r, a.master_amulet_id, bl].join('|')] || t[[r, '', bl].join('|')] || null;
}
// One limit-break stage (same rules as equipment). by: { amuletId } (an identical amulet) or { materialId } (SubstitutableCost)
function breakAmulet(a, by, need, removed) {
    const next = a.break_limit + 1;
    if (next > a.max_break_limit_count) return { error: L('これ以上、限界突破できません', 'Cannot limit break any further') };
    const b = amBreakRow(a, next);
    if (!b) return { error: L('限界突破の設定がありません: ', 'No limit break settings: ') + a.master_amulet_id + ' ' + next };
    for (const [id, n] of Object.entries(inventory.parseCost(b.Cost))) need[id] = (need[id] || 0) + n;
    if (by.amuletId) {
        const c = amuletRow(by.amuletId);
        if (!c || c.master_amulet_id !== a.master_amulet_id || String(c.id) === String(a.id) || removed.includes(String(c.id))) return { error: L('素材にできないアミュレットです: ', 'Amulet cannot be used as material: ') + by.amuletId };
        if (c.owner_character_id || c.has_locked) return { error: L('装備中・ロック中のアミュレットは、素材にできません: ', 'Equipped or locked amulets cannot be used as material: ') + by.amuletId };
        removed.push(String(c.id));
    } else {
        const subs = Object.keys(inventory.parseCost(b.SubstitutableCost));
        if (!subs.includes(by.materialId)) return { error: L('代わりに使えない素材です: ', 'Cannot be used as a substitute material: ') + by.materialId };
        need[by.materialId] = (need[by.materialId] || 0) + 1;
    }
    const out = clone(a);
    out.break_limit = next;
    out.max_level = Number(b.MaxLevel) || next * 10;
    return { row: amWithExp(out, out.current_exp, need) };
}
// Consume and save. removed: amulets used as material (they disappear like sold ones)
function commitAmulet(a, need, removed) {
    const used = inventory.consume(need);
    if (used.error) return used;
    const s = state.load();
    if (removed.length) s.soldAmulets = [...new Set([...(s.soldAmulets || []).map(String), ...removed])];
    s.amuletPatch = s.amuletPatch || {};
    s.amuletPatch[String(a.id)] = { ...(s.amuletPatch[String(a.id)] || {}), current_level: a.current_level, current_exp: a.current_exp, max_exp: a.max_exp, max_level: a.max_level, break_limit: a.break_limit, status_list: a.status_list };
    state.save();
    return { ok: true, ids: Object.keys(need) };
}
// Character wearing the amulet (amulets go on supports only; the stats change, so it is returned)
function amuletOwner(a) {
    const owner = a.owner_character_id ? items().charRow(a.owner_character_id) : null;
    const info = owner && masterData.characterInfo(owner.master_character_id);
    return { main: owner && info && info.isMain ? owner : null, support: owner && !(info && info.isMain) ? owner : null };
}

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const fail = (res, ep, msg) => { console.log(ep + ':', msg); return res.status(400).json({ error: msg }); };

    app.all('/v1/baggage/enhanceEquipmentByItem', (req, res) => {
        const b = body(req);
        const row = equipmentRow(b.targetEquipmentUserId);
        if (!row) return fail(res, 'enhanceEquipmentByItem', L('装備が見つかりません: ', 'Equipment not found: ') + b.targetEquipmentUserId);
        const need = {};
        const r = addEquipmentExp(row, (b.enhanceItemSettingList || []).map((x) => ({ id: x.itemMasterId, n: Number(x.itemCount) || 0 })), need);
        if (r.error) return fail(res, 'enhanceEquipmentByItem', r.error);
        const c = commitEquipment(r.row, need, []);
        if (c.error) return fail(res, 'enhanceEquipmentByItem', c.error);
        const now = equipmentRow(row.Id);
        console.log(`enhanceEquipmentByItem: ${row.MasterEquipmentId} Lv${row.CurrentLevel} → Lv${now.CurrentLevel}`);
        res.json({ result: { main_character: ownerRow(now), items: { AllItemList: c.ids.map(inventory.itemRow) }, targetEquipment: now, MissionProgressList: [], limited_mission_progress_list: [] } });
    });

    app.all('/v1/baggage/breakLimitEquipment', (req, res) => {
        const b = body(req);
        const row = equipmentRow(b.targetEquipmentUserId);
        if (!row) return fail(res, 'breakLimitEquipment', L('装備が見つかりません: ', 'Equipment not found: ') + b.targetEquipmentUserId);
        const need = {}, removed = [];
        const r = breakEquipment(row, b.consumeEquipmentUserId ? { equipmentId: b.consumeEquipmentUserId } : { materialId: b.alternativeMaterialId }, need, removed);
        if (r.error) return fail(res, 'breakLimitEquipment', r.error);
        const c = commitEquipment(r.row, need, removed);
        if (c.error) return fail(res, 'breakLimitEquipment', c.error);
        const now = equipmentRow(row.Id);
        console.log(`breakLimitEquipment: ${row.MasterEquipmentId} ${L('限界突破', 'limit break')} ${row.break_limit} → ${now.break_limit}`);
        res.json({ result: { main_character: ownerRow(now), items: { AllItemList: c.ids.map(inventory.itemRow) }, targetEquipment: now, removedEquipmentUserId: removed[0] ? Number(removed[0]) : null, preset_list: [], MissionProgressList: [], limited_mission_progress_list: [] } });
    });

    // Bulk enhancement: limit break first (as many as the material equipment / substitute materials), then exp
    app.all('/v1/baggage/enhance_equipment_bulk', (req, res) => {
        const b = body(req);
        let row = equipmentRow(b.target_equipment_user_id);
        if (!row) return fail(res, 'enhance_equipment_bulk', L('装備が見つかりません: ', 'Equipment not found: ') + b.target_equipment_user_id);
        const start = row;
        const need = {}, removed = [];
        for (const by of [...(b.breaklimit_equipment_user_id_list || []).map((id) => ({ equipmentId: id })), ...(b.breaklimit_alternative_material_id_list || []).map((id) => ({ materialId: id }))]) {
            const r = breakEquipment(row, by, need, removed);
            if (r.error) return fail(res, 'enhance_equipment_bulk', r.error);
            row = r.row;
        }
        const r = addEquipmentExp(row, (b.enhance_item_list || []).map((x) => ({ id: x.master_id, n: Number(x.amount) || 0 })), need);
        if (r.error) return fail(res, 'enhance_equipment_bulk', r.error);
        const c = commitEquipment(r.row, need, removed);
        if (c.error) return fail(res, 'enhance_equipment_bulk', c.error);
        const now = equipmentRow(start.Id);
        console.log(`enhance_equipment_bulk: ${start.MasterEquipmentId} Lv${start.CurrentLevel}/${L('限界突破', 'limit break')} ${start.break_limit} → Lv${now.CurrentLevel}/${now.break_limit}`);
        res.json({ result: { main_character: ownerRow(now), target_equipment: now, items: { AllItemList: c.ids.map(inventory.itemRow) }, removed_equipment_user_id_list: removed.map(Number), preset_list: [], mission_progress_list: [], limited_mission_progress_list: [] } });
    });

    // Equipping amulets (EquipAmuletApi): { character_id, attaching_amulet_id_list, detaching_amulet_id_list }
    //   Supports only. Slots open by class stage (GroundRule: 1st First_Amulet_Release_Class_Level = 1, 2nd Second_… = 3).
    //   Ones worn by other characters are removed and moved. Also checks AmuletList's EquipSupportType / EquipSoldier / EquipCharacterId restrictions
    app.all('/v1/character/equip_amulet', (req, res) => {
        const b = body(req);
        const cid = b.character_id || b.characterId;
        const info = masterData.characterInfo(cid);
        if (!info || info.isMain) return fail(res, 'equip_amulet', L('アミュレットはサポートだけに付けられます: ', 'Amulets can only be equipped on supports: ') + cid);
        const row = items().charRow(cid);
        if (!row) return fail(res, 'equip_amulet', L('所持していないキャラです: ', 'Character not owned: ') + cid);
        const rows = amuletRows();
        const byId = new Map(rows.map((a) => [String(a.id), a]));
        const attach = (b.attaching_amulet_id_list || []).map(String), detach = (b.detaching_amulet_id_list || []).map(String);
        for (const id of [...attach, ...detach]) if (!byId.has(id)) return fail(res, 'equip_amulet', L('アミュレットが見つかりません: ', 'Amulet not found: ') + id);
        const mchar = masterData.tables().chars[cid] || [];
        for (const id of attach) {
            const m = tables().amulet[byId.get(id).master_amulet_id] || {};
            if (Number(m.EquipSupportType) && Number(m.EquipSupportType) !== Number(mchar[11])) return fail(res, 'equip_amulet', L('このサポートタイプには付けられません: ', 'Cannot be equipped on this support type: ') + id);
            if (Number(m.EquipSoldier) && Number(m.EquipSoldier) !== Number(mchar[10])) return fail(res, 'equip_amulet', L('このクラスには付けられません: ', 'Cannot be equipped on this class: ') + id);
            if (m.EquipCharacterId && m.EquipCharacterId !== cid) return fail(res, 'equip_amulet', L('このキャラには付けられません: ', 'Cannot be equipped on this character: ') + id);
        }
        const slots = (row.class_level >= inventory.ruleNum('First_Amulet_Release_Class_Level', 1) ? 1 : 0) + (row.class_level >= inventory.ruleNum('Second_Amulet_Release_Class_Level', 3) ? 1 : 0);
        const after = rows.filter((a) => a.owner_character_id === cid && !detach.includes(String(a.id))).length + attach.filter((id) => byId.get(id).owner_character_id !== cid).length;
        if (after > slots) return fail(res, 'equip_amulet', L(`アミュレットの枠が足りません(${after} / ${slots}。クラスの段階で開く)`, `Not enough amulet slots (${after} / ${slots}; more open with class stage)`));
        const s = state.load();
        s.amuletOwner = s.amuletOwner || {};
        const touched = new Set([cid]);
        for (const id of detach) s.amuletOwner[id] = null;
        for (const id of attach) { const prev = byId.get(id).owner_character_id; if (prev && prev !== cid) touched.add(prev); s.amuletOwner[id] = cid; }
        state.save();
        const now = new Map(amuletRows().map((a) => [String(a.id), a]));
        const sups = [...touched].map((id) => items().charRow(id)).filter(Boolean);
        const linked = sups.map((x) => x.LinkedCharacterId).filter(Boolean).map((id) => items().charRow(id)).filter(Boolean);
        console.log(`character/equip_amulet: ${cid} ${L('付ける', 'attach')} ${attach.join(',') || '-'} ${L('外す', 'detach')} ${detach.join(',') || '-'}`);
        res.json({ result: { attaching_amulet_list: attach.map((id) => now.get(id)), detaching_amulet_list: detach.map((id) => now.get(id)), invalidated_character_list: sups, invalidated_linked_character_list: linked, mission_progress_list: [], limited_mission_progress_list: [] } });
    });

    // Amulets: exp materials (same materials and gold as equipment) and per-level cost (Cost in AmuletLevelUp.csv)
    app.all('/v1/baggage/enhance_amulet_by_item', (req, res) => {
        const b = body(req);
        const a = amuletRow(b.target_amulet_user_id);
        if (!a) return fail(res, 'enhance_amulet_by_item', L('アミュレットが見つかりません: ', 'Amulet not found: ') + b.target_amulet_user_id);
        const need = {};
        const out = addAmuletExp(a, (b.enhance_item_setting_list || []).map((x) => ({ id: x.item_master_id, n: Number(x.item_count) || 0 })), need);
        const c = commitAmulet(out, need, []);
        if (c.error) return fail(res, 'enhance_amulet_by_item', c.error);
        const now = amuletRow(a.id);
        console.log(`enhance_amulet_by_item: ${a.master_amulet_id} Lv${a.current_level} → Lv${now.current_level}`);
        const o = amuletOwner(now);
        res.json({ result: { main_character: o.main, support_character: o.support, items: { AllItemList: c.ids.map(inventory.itemRow) }, target_amulet: now } });
    });

    // Amulet limit break (BreakLimitAmuletApi): { target_amulet_user_id, consume_amulet_user_id, alternative_material_id }
    //   Same rules as equipment: Cost in Fusion/AmuletBreakLimit.csv plus one identical amulet (consume_amulet_user_id,
    //   not equipped or locked) or one SubstitutableCost material. The client sends 0 for an unused consume id.
    //   Response fields follow BreakLimitAmuletApi.TemporaryResponse.TemporaryResult in the client.
    app.all('/v1/baggage/break_limit_amulet', (req, res) => {
        const b = body(req);
        const a = amuletRow(b.target_amulet_user_id);
        if (!a) return fail(res, 'break_limit_amulet', L('アミュレットが見つかりません: ', 'Amulet not found: ') + b.target_amulet_user_id);
        const need = {}, removed = [];
        const by = Number(b.consume_amulet_user_id) ? { amuletId: b.consume_amulet_user_id } : { materialId: b.alternative_material_id };
        const r = breakAmulet(a, by, need, removed);
        if (r.error) return fail(res, 'break_limit_amulet', r.error);
        const c = commitAmulet(r.row, need, removed);
        if (c.error) return fail(res, 'break_limit_amulet', c.error);
        const now = amuletRow(a.id);
        console.log(`break_limit_amulet: ${a.master_amulet_id} ${L('限界突破', 'limit break')} ${a.break_limit} → ${now.break_limit} (${L('上限', 'max')} Lv${now.max_level})`);
        res.json({ result: { support_character: amuletOwner(now).support, target_amulet: now, removed_amulet_user_id: removed[0] ? Number(removed[0]) : 0, items: { AllItemList: c.ids.map(inventory.itemRow) }, preset_list: [], mission_progress_list: [], limited_mission_progress_list: [] } });
    });

    // Amulet synthesis (SynthesisAmuletApi): { target_amulet_user_id, consume_amulet_user_id, ability1_takeover_from, ability2_takeover_from }
    //   Moves the material amulet's random ability onto the target; the material disappears. Confirmed in the client
    //   (AmuletSynthesisBehaviour / SynthesisOverwritePopupBehaviour):
    //   - takeover_from: 1 = keep the target's ability, 2 = take the material's, 0 = neither has one.
    //     ability1 = skill (skill_id / skill_effect_value / skill_effect_grade), ability2 = status (status_type / ... and status_list type 3)
    //   - material: same AmuletType as the target, not the target itself, not locked, not equipped (the client refuses both with a notice)
    //   - cost: EquipmentEnchant/AmuletSynthesisCost.csv by the material's rarity (AmuletUseCase.GetSynthesisiGold)
    //   Response follows SynthesisAmuletApi.Response.Result.
    app.all('/v1/baggage/synthesis_amulet', (req, res) => {
        const b = body(req);
        const a = amuletRow(b.target_amulet_user_id);
        const m = amuletRow(b.consume_amulet_user_id);
        if (!a) return fail(res, 'synthesis_amulet', L('アミュレットが見つかりません: ', 'Amulet not found: ') + b.target_amulet_user_id);
        if (!m || String(m.id) === String(a.id)) return fail(res, 'synthesis_amulet', L('素材にできないアミュレットです: ', 'Amulet cannot be used as material: ') + b.consume_amulet_user_id);
        const typeOf = (x) => String((tables().amulet[x.master_amulet_id] || {}).AmuletType || '');
        if (typeOf(a) !== typeOf(m)) return fail(res, 'synthesis_amulet', L('種類の違うアミュレットは、素材にできません: ', 'An amulet of a different type cannot be used as material: ') + m.id);
        if (m.has_locked) return fail(res, 'synthesis_amulet', L('ロック中のアミュレットは、素材にできません: ', 'Locked amulets cannot be used as material: ') + m.id);
        if (m.owner_character_id) return fail(res, 'synthesis_amulet', L('装備中のアミュレットは、素材にできません: ', 'Equipped amulets cannot be used as material: ') + m.id);
        const out = clone(a);
        if (Number(b.ability1_takeover_from) === 2) Object.assign(out, { skill_id: m.skill_id, skill_effect_value: m.skill_effect_value, skill_effect_grade: m.skill_effect_grade });
        if (Number(b.ability2_takeover_from) === 2) {
            Object.assign(out, { status_type: m.status_type, status_effect_value: m.status_effect_value, status_effect_grade: m.status_effect_grade });
            const row3 = (m.status_list || [])[2] || { type: 3, Hp: 0, PhysicalAttack: 0, PhysicalDefence: 0, MagicalAttack: 0, MagicalDefence: 0, Technique: 0 };
            out.status_list = [...(out.status_list || []).slice(0, 2), clone(row3)];
        }
        const need = { ...(tables().amSynth[amRarity(m.master_amulet_id)] || {}) };
        const used = inventory.consume(need);
        if (used.error) return fail(res, 'synthesis_amulet', used.error);
        const s = state.load();
        s.soldAmulets = [...new Set([...(s.soldAmulets || []).map(String), String(m.id)])];
        s.amuletPatch = s.amuletPatch || {};
        s.amuletPatch[String(a.id)] = { ...(s.amuletPatch[String(a.id)] || {}), skill_id: out.skill_id, skill_effect_value: out.skill_effect_value, skill_effect_grade: out.skill_effect_grade,
            status_type: out.status_type, status_effect_value: out.status_effect_value, status_effect_grade: out.status_effect_grade, status_list: out.status_list };
        state.save();
        const now = amuletRow(a.id);
        console.log(`synthesis_amulet: ${a.master_amulet_id}(${a.id}) ← ${m.master_amulet_id}(${m.id}) ${L('スキル', 'skill')} ${a.skill_id || '-'} → ${now.skill_id || '-'} / ${L('ステータス', 'status')} ${a.status_type || '-'} → ${now.status_type || '-'}`);
        const o = amuletOwner(now);
        res.json({ result: { main_character: o.main, support_character: o.support, target_amulet: now, removed_amulet_user_id: Number(m.id), player_all_asset: { AllItemList: Object.keys(need).map(inventory.itemRow) }, preset_list: [] } });
    });

    // Amulet bulk enhancement (EnhanceAmuletBulkApi):
    //   { target_amulet_user_id, enhance_item_setting_list: [{ item_master_id, item_count }], breaklimit_alternative_material_id_list }
    //   Unlike equipment, the request has no list of amulets to consume: limit breaks use substitute materials only.
    //   Limit break first (one stage per material), then exp. Response follows EnhanceAmuletBulkApi.TemporaryResponse.TemporaryResult.
    app.all('/v1/baggage/enhance_amulet_bulk', (req, res) => {
        const b = body(req);
        const a = amuletRow(b.target_amulet_user_id);
        if (!a) return fail(res, 'enhance_amulet_bulk', L('アミュレットが見つかりません: ', 'Amulet not found: ') + b.target_amulet_user_id);
        const need = {}, removed = [];
        let row = a;
        for (const id of b.breaklimit_alternative_material_id_list || []) {
            const r = breakAmulet(row, { materialId: id }, need, removed);
            if (r.error) return fail(res, 'enhance_amulet_bulk', r.error);
            row = r.row;
        }
        row = addAmuletExp(row, (b.enhance_item_setting_list || []).map((x) => ({ id: x.item_master_id, n: Number(x.item_count) || 0 })), need);
        const c = commitAmulet(row, need, removed);
        if (c.error) return fail(res, 'enhance_amulet_bulk', c.error);
        const now = amuletRow(a.id);
        console.log(`enhance_amulet_bulk: ${a.master_amulet_id} Lv${a.current_level}/${L('限界突破', 'limit break')} ${a.break_limit} → Lv${now.current_level}/${now.break_limit}`);
        const o = amuletOwner(now);
        res.json({ result: { main_character: o.main, support_character: o.support, target_amulet: now, items: { AllItemList: c.ids.map(inventory.itemRow) }, mission_progress_list: [], preset_list: [], limited_mission_progress_list: [] } });
    });
};

module.exports.amuletRows = amuletRows;
module.exports.withAmulets = withAmulets;
module.exports.equipmentRow = equipmentRow;
