// Enhancement of equipment and amulets, and equipment limit break.
//   POST /v1/baggage/enhanceEquipmentByItem   { targetEquipmentUserId, enhanceItemSettingList: [{ itemMasterId, itemCount }] }
//   POST /v1/baggage/breakLimitEquipment      { targetEquipmentUserId, consumeEquipmentUserId, alternativeMaterialId }
//   POST /v1/baggage/enhance_equipment_bulk   { target_equipment_user_id, enhance_item_list: [{ master_id, amount }],
//                                               breaklimit_equipment_user_id_list, breaklimit_alternative_material_id_list }
//   POST /v1/baggage/enhance_amulet_by_item   { target_amulet_user_id, enhance_item_setting_list: [{ item_master_id, item_count }] }
// Changes are saved in state.equipPatch (equipment Id -> changed fields) and state.amuletPatch, and overlaid on EquipmentList / amulet_list.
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
    cache = { material, eqCum, amCum, amLvCost, eqBreak, amBreak, amulet };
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
    s.equipPatch[String(row.Id)] = { CurrentLevel: row.CurrentLevel, CurrentExp: row.CurrentExp, MaxExp: row.MaxExp, MaxLevel: row.MaxLevel, break_limit: row.break_limit, statusList: row.statusList };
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
        const a = amuletRows().find((x) => String(x.id) === String(b.target_amulet_user_id));
        if (!a) return fail(res, 'enhance_amulet_by_item', L('アミュレットが見つかりません: ', 'Amulet not found: ') + b.target_amulet_user_id);
        const need = {};
        let exp = 0;
        for (const it of b.enhance_item_setting_list || []) {
            const m = tables().material[it.item_master_id];
            const n = Number(it.item_count) || 0;
            if (!m || n <= 0) continue;
            exp += m.exp * n;
            need[it.item_master_id] = (need[it.item_master_id] || 0) + n;
            for (const [g, v] of Object.entries(m.gold)) need[g] = (need[g] || 0) + v * n;
        }
        const out = clone(a);
        out.current_exp = Math.min(a.current_exp + exp, amCap(a));
        const c = amCum(a);
        let lv = a.current_level;
        while (lv < a.max_level && out.current_exp >= c[lv]) { lv++; for (const [id, n] of Object.entries(tables().amLvCost[amRarity(a.master_amulet_id) + '|' + lv] || {})) need[id] = (need[id] || 0) + n; }
        out.current_level = lv;
        out.max_exp = Math.min(c[lv] || Infinity, amCap(a));
        out.status_list = [amuletBase(a.master_amulet_id, lv), ...(a.status_list || []).slice(1)];
        const used = inventory.consume(need);
        if (used.error) return fail(res, 'enhance_amulet_by_item', used.error);
        const s = state.load();
        s.amuletPatch = s.amuletPatch || {};
        s.amuletPatch[String(a.id)] = { current_level: out.current_level, current_exp: out.current_exp, max_exp: out.max_exp, status_list: out.status_list };
        state.save();
        console.log(`enhance_amulet_by_item: ${a.master_amulet_id} Lv${a.current_level} → Lv${lv}`);
        const owner = a.owner_character_id ? items().charRow(a.owner_character_id) : null;
        const ownerMain = owner && masterData.characterInfo(owner.master_character_id) && masterData.characterInfo(owner.master_character_id).isMain;
        res.json({ result: { main_character: ownerMain ? owner : null, support_character: owner && !ownerMain ? owner : null, items: { AllItemList: Object.keys(need).map(inventory.itemRow) }, target_amulet: out } });
    });
};

module.exports.amuletRows = amuletRows;
module.exports.withAmulets = withAmulets;
module.exports.equipmentRow = equipmentRow;
