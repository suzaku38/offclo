// Character and inventory operations (selling, select tickets, equipment, links, skill changes, feature-unlock read flags, pickup reselection).
// Response shapes follow the real server's records (same-named files in data/replay/, imported with tools/import_replay_targets.js).
//   POST /v1/baggage/sell_item           { item_data_list: [{ master_id, amount }] }   unit price in Item/SellItemList.csv × amount
//   POST /v1/baggage/sell_equipment      { equipmentUserIdList }                         SellPrice in Item/EquipmentList.csv. Enchantment (selling yields other equipment) is not reproduced
//   POST /v1/baggage/sell_amulet         { amulet_user_id_list }                         SellPrice in Item/AmuletList.csv
//   POST /v1/select_ticket/use           { select_ticket: { master_id, amount }, target_item: { master_id, amount } }
//                                        amount tickets × count per ticket (choices in Item/SelectTicketList.csv). Record: 4 tickets × 5 = 20
//   POST /v1/character/equip             { characterId, attachingEquipmentIdList, detachingEquipmentIdList }
//                                        rewrite the equipment owner and recompute the main's AdditionalStatus and combat power
//   POST /v1/character/link              { mainCharacterMasterId, supportCharacterMasterId }
//                                        support LinkedCharacterType=1 / LinkedCharacterId=main. The previous partner is unlinked and returned in forced*
//                                        the main's combat power changes with the partner's stats etc. (recomputed)
//   POST /v1/character/change_skill      { characterId, skillIdList }                    replace that character's rows in SetSkillList
//                                        combat power changes with the cost of set skills (returns the recomputed row)
//   POST /v1/contents_release/read       { content_id: [..] }                            append to contents_release_read_list
//   POST /v1/gacha/select_character_update  { gacha_group_id, master_character_id_list }  pickup reselection (increments select_pick_reset_count by 1)
// Changes are saved in lib/state.js and overlaid on load_user_data (overlay).
//
// Stats from equipment (main character's AdditionalStatus) — formula that exactly matched 12 cases: 5 characters in the base data and 7 character/equip records:
//   AdditionalStatus[k] = Σ equipment statusList (type 1 = equipment base value, type 2 = enchant flat value)
//                        + round( TotalStatus[k] × (Σ statusList type 3 (enchant %) + 2-set bonus %) / 100 )
//   - PhysicalAndMagicalAttack (equipment value) is added to both PhysicalAttack and MagicalAttack, and the total also goes into the field itself
//   - 2-set bonus: if 2 or more pieces share the same enchant (currentEnchantId), add the % from EquipmentEnchant/DoubleEnchantEffect.csv once
//   (the client's BattleFormula.GetEquipmentRiseMaxHpValue etc., seen in Ghidra, has the same shape: per equipment it adds
//    "base + enchant flat + raw value × enchant % / 100", adds the 2-set bonus, and rounds at the end)
// The combat power (TotalBattlePower) formula is in lib/battle_power.js. From the power in the base-data state (equipment, link partner, set skills),
// compute the power in the current state (exact match for changes between any 2 character/equip records and for character/link records)
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const masterData = require('./master');
const engage = require('./engage');
const battlePower = require('./battle_power');

const ROOT = path.join(__dirname, '..');
let baseCache = null;
const baseUser = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')));
const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const has = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
const shop = () => require('./shop'); // Required lazily to avoid a circular dependency

// "ITEM:Item_xxx x10\nITEM:..." to [{ id, amount }]
const parseItems = (text) => [...String(text || '').matchAll(/(?:ITEM:|Item:)?([A-Za-z0-9_]+)x(\d+)/gi)].map((m) => ({ id: m[1], amount: Number(m[2]) }));

let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => shop().readTable(f);
    const sell = {}; for (const r of T('Item/SellItemList.csv')) if (r.Flag !== 'False') sell[r.ItemId] = parseItems(r.SellPrice);
    // Not sellable but transmutable (IsSell False, IsNotTransmutationItemFlag False: the artisan's chest, unknown artifacts / relics) still give SellPrice.
    // Refusing them made transmuting ("forging") these chests fail
    const eqSell = {}; for (const r of T('Item/EquipmentList.csv')) eqSell[r.ItemId] = r.IsSell === 'False' && r.IsNotTransmutationItemFlag !== 'False' ? null : parseItems(r.SellPrice);
    const amSell = {}; for (const r of T('Item/AmuletList.csv')) amSell[r.ItemId] = r.IsSell === 'False' ? null : parseItems(r.SellPrice);
    const tickets = {}; for (const r of T('Item/SelectTicketList.csv')) if (r.Flag !== 'False') tickets[r.ItemId] = parseItems(r.SelectIdList);
    const setBonus = {}; // enchant ID -> { stat: % } (2-set bonus)
    for (const r of T('EquipmentEnchant/DoubleEnchantEffect.csv')) {
        const v = (apply, val) => (r[apply] === 'True' ? Number(r[val]) || 0 : 0);
        setBonus[r.EnchantID] = { Hp: v('ApplyUpHP', 'UpHPPer'), PhysicalAttack: v('ApplyUpATK', 'UpATKPer'), PhysicalDefence: v('ApplyUpDEF', 'UpDEFPer'), MagicalAttack: v('ApplyUpMATK', 'UpMATKPer'), MagicalDefence: v('ApplyUpMDEF', 'UpMDEFPer'), Technique: 0 };
    }
    cache = { sell, eqSell, amSell, tickets, setBonus };
    return cache;
}

// ---- stats from equipment ----
const STATS6 = ['Hp', 'PhysicalAttack', 'PhysicalDefence', 'MagicalAttack', 'MagicalDefence', 'Technique'];
function equipmentBonus(total, equips) {
    const t = tables();
    const flat = Object.fromEntries(STATS6.map((k) => [k, 0]));
    const pct = Object.fromEntries(STATS6.map((k) => [k, 0]));
    let both = 0;
    for (const e of equips) {
        for (const s of e.statusList || []) {
            if (s.type === 1 || s.type === 2) { STATS6.forEach((k) => { flat[k] += s[k] || 0; }); both += s.PhysicalAndMagicalAttack || 0; }
            else if (s.type === 3) STATS6.forEach((k) => { pct[k] += s[k] || 0; });
        }
    }
    const count = {};
    for (const e of equips) if (e.currentEnchantId) count[e.currentEnchantId] = (count[e.currentEnchantId] || 0) + 1;
    for (const [id, n] of Object.entries(count)) if (n >= 2 && t.setBonus[id]) STATS6.forEach((k) => { pct[k] += t.setBonus[id][k]; });
    const out = {};
    STATS6.forEach((k) => { out[k] = flat[k] + (k === 'PhysicalAttack' || k === 'MagicalAttack' ? both : 0) + Math.floor((total[k] || 0) * pct[k] / 100 + 0.5); });
    out.PhysicalAndMagicalAttack = both;
    return out;
}
// Row of the support currently linked to this main (null if none)
function currentSupport(mainId) {
    const links = currentLinks();
    const sid = Object.keys(links).find((k) => links[k] === mainId);
    return sid ? charRow(sid) : null;
}
// Put the AdditionalStatus from current equipment and the combat power into a main character row. Return as is if unchanged
// The row's combat power is the value in the base-data state (equipment, link partner, set skills), so convert it to the current state
function withEquipment(c, byOwner) {
    if (!c || !c.StatusList || !c.AdditionalStatus) return c;
    const id = c.master_character_id;
    const info = masterData.characterInfo(id);
    if (info && !info.isMain) return c;
    const equips = byOwner.get(id) || [];
    const old = c.AdditionalStatus;
    const add = { ...old, ...equipmentBonus(c.StatusList.TotalStatus, equips) };
    const base = baseUser().result;
    const before = {
        main: c,
        sup: base.CharacterList.supportCharacterList.find((s) => s.LinkedCharacterId === id) || null,
        equips: (base.ItemList.EquipmentList || []).filter((e) => e.OwnerCharacterId === id),
        skillIds: (base.SetSkillList || []).filter((r) => r.master_character_id === id).map((r) => r.master_skill_id),
        trainingNodes: base.TrainingNode
    };
    const s = state.load();
    const sets = s.skillSets || {};
    const inBase = base.CharacterList.mainCharacterList.some((m) => m.master_character_id === id);
    // Initial skills of characters obtained on this server are in state.skillRows
    const skillIds = has(sets, id) ? sets[id] : inBase ? before.skillIds : (s.skillRows || []).filter((r) => r.master_character_id === id).map((r) => r.master_skill_id);
    // Also include nodes raised on the training board (support abilities) (lib/training.js)
    const after = { ...before, mainAdditional: add, sup: currentSupport(id), equips, skillIds, trainingNodes: require('./training').currentNodes() };
    // Base-data characters are derived as a delta from the real-server value. Characters obtained on this server are computed directly with the formula
    const power = !c.TotalBattlePower ? c.TotalBattlePower : inBase ? battlePower.recompute(c.TotalBattlePower, before, after) : battlePower.fullMainPower(after);
    if (Object.keys(add).every((k) => (old[k] || 0) === (add[k] || 0)) && power === c.TotalBattlePower) return c;
    return { ...c, AdditionalStatus: add, TotalBattlePower: power };
}
function equipmentByOwner(rows = equipmentRows()) {
    const m = new Map();
    for (const e of rows) if (e.OwnerCharacterId) (m.get(e.OwnerCharacterId) || m.set(e.OwnerCharacterId, []).get(e.OwnerCharacterId)).push(e);
    return m;
}

// ---- current rows with state overlaid ----
function equipmentRows() {
    const s = state.load();
    const sold = new Set((s.soldEquipment || []).map(String));
    const owner = s.equipOwner || {};
    const lock = s.lockedEquipment || {};
    const patch = s.equipPatch || {}; // Fields changed by enhancement / limit break (lib/equipment.js)
    // Also include newly obtained equipment (lib/inventory.js)
    return (baseUser().result.ItemList.EquipmentList || []).concat(s.newEquipment || []).filter((e) => !sold.has(String(e.Id))).map((e) => {
        const k = String(e.Id);
        let out = has(patch, k) ? { ...e, ...patch[k] } : e;
        if (has(owner, k)) {
            const o = owner[k];
            const info = o ? masterData.characterInfo(o) : null;
            out = { ...out, OwnerCharacterId: o || null, OwnerCharacterCategory: o ? (info && !info.isMain ? 2 : 1) : 0 };
        }
        if (has(lock, k)) out = { ...out, HasLocked: lock[k] };
        return out;
    });
}
function withLink(c) {
    const links = state.load().links || {};
    if (!c || !has(links, c.master_character_id)) return c;
    const m = links[c.master_character_id];
    return { ...c, LinkedCharacterType: m ? 1 : 0, LinkedCharacterId: m || null };
}
// Character rows (base + those added on this server, with limit break, class, affection and links overlaid)
function charRow(id) {
    const gacha = require('./gacha');
    const c = gacha.findCharacter(id);
    if (!c) return null;
    const s = state.load();
    const row = withEquipment(withLink(gacha.withMinFavorability(require('./classup').apply(require('./breaklimit').apply(c)), s.minFavorability)), equipmentByOwner());
    return require('./equipment').withAmulets(row); // For supports, the equipped amulets (lib/equipment.js)
}
// Current links: support ID -> main ID
function currentLinks() {
    const map = {};
    const cl = baseUser().result.CharacterList;
    for (const c of [...cl.supportCharacterList, ...(state.load().supportCharacters || [])]) map[c.master_character_id] = c.LinkedCharacterId || null;
    return { ...map, ...(state.load().links || {}) };
}

// Overlay on load_user_data (result)
function overlay(result) {
    const s = state.load();
    const out = { ...result };
    if (out.ItemList && ((s.soldEquipment || []).length || Object.keys(s.equipOwner || {}).length || (s.soldAmulets || []).length || (s.newEquipment || []).length || Object.keys(s.equipPatch || {}).length || Object.keys(s.amuletPatch || {}).length || (s.newAmulets || []).length || Object.keys(s.amuletOwner || {}).length)) {
        const soldAm = new Set((s.soldAmulets || []).map(String));
        out.ItemList = {
            ...out.ItemList,
            // Equipment locks (simple_apis.js) are also included in equipmentRows
            EquipmentList: equipmentRows(),
            amulet_list: require('./equipment').amuletRows() // selling, new, enhancement, equipping (lib/equipment.js)
        };
    }
    if (Object.keys(s.links || {}).length && out.CharacterList) {
        out.CharacterList = { ...out.CharacterList, supportCharacterList: (out.CharacterList.supportCharacterList || []).map(withLink) };
    }
    // Stats from equipment (also recomputed when TotalStatus changes due to equipment changes/sales, class-up, etc.)
    if (out.CharacterList) {
        const byOwner = equipmentByOwner(out.ItemList?.EquipmentList);
        const baseSup = new Set(baseUser().result.CharacterList.supportCharacterList.map((c) => c.master_character_id));
        const amRows = require('./equipment').amuletRows();
        out.CharacterList = {
            ...out.CharacterList,
            mainCharacterList: (out.CharacterList.mainCharacterList || []).map((c) => withEquipment(c, byOwner)),
            // Combat power of supports obtained on this server is recomputed with the formula (stored values may be old approximations)
            supportCharacterList: (out.CharacterList.supportCharacterList || []).map((c) => (baseSup.has(c.master_character_id) || c.CharaBattlePower == null ? c : { ...c, CharaBattlePower: battlePower.supportPower(c) })).map((c) => require('./equipment').withAmulets(c, amRows))
        };
    }
    const sets = s.skillSets || {};
    if (Object.keys(sets).length && out.SetSkillList) {
        const keep = out.SetSkillList.filter((r) => !has(sets, r.master_character_id));
        const add = [];
        for (const [cid, list] of Object.entries(sets)) {
            const old = out.SetSkillList.filter((r) => r.master_character_id === cid);
            list.forEach((sid, i) => add.push({ id: old[i] ? old[i].id : 950000000 + add.length, player_account_id: baseUser().result.UserData.id, master_character_id: cid, master_skill_id: sid }));
        }
        out.SetSkillList = keep.concat(add);
    }
    if ((s.contentsRead || []).length) out.contents_release_read_list = [...new Set([...(out.contents_release_read_list || []), ...s.contentsRead])];
    return out;
}

const fail = (res, label, message) => { console.log(label + L(': 失敗 -', ': failed -'), message); return res.status(400).json({ error: message }); };
// Add the given items together and return [{ sheet_type, master_id, amount }] and the changed IDs
function give(list, changed) {
    const sum = {};
    for (const it of list) sum[it.id] = (sum[it.id] || 0) + it.amount;
    for (const [id, n] of Object.entries(sum)) { engage.setItemAmount(id, engage.itemAmount(id) + n); changed.add(id); }
    return Object.entries(sum).map(([id, n]) => ({ sheet_type: 1, master_id: id, amount: n }));
}

module.exports = function register(app) {
    app.all('/v1/baggage/sell_item', (req, res) => {
        const list = Array.isArray(body(req).item_data_list) ? body(req).item_data_list : [];
        const t = tables();
        for (const x of list) {
            if (!t.sell[x.master_id]) return fail(res, 'baggage/sell_item', L('売却できないアイテムです: ', 'Item cannot be sold: ') + x.master_id);
            if (engage.itemAmount(x.master_id) < Number(x.amount)) return fail(res, 'baggage/sell_item', L('個数が足りません: ', 'Not enough items: ') + x.master_id);
        }
        const changed = new Set(); const formats = [];
        for (const x of list) {
            const n = Number(x.amount) || 0;
            engage.setItemAmount(x.master_id, engage.itemAmount(x.master_id) - n);
            changed.add(x.master_id);
            // In the records, each sold item gets one line for what was obtained
            formats.push(...give(t.sell[x.master_id].map((p) => ({ id: p.id, amount: p.amount * n })), changed));
        }
        res.json({ result: { player_all_asset: { AllItemList: [...changed].map((id) => engage.itemRow(id)) }, item_format_list: formats, present_item_format_list: [] } });
    });

    app.all('/v1/baggage/sell_equipment', (req, res) => {
        const ids = (Array.isArray(body(req).equipmentUserIdList) ? body(req).equipmentUserIdList : []).map(String);
        const t = tables();
        const rows = new Map(equipmentRows().map((e) => [String(e.Id), e]));
        const gain = [];
        for (const id of ids) {
            const e = rows.get(id);
            if (!e) return fail(res, 'baggage/sell_equipment', L('装備が見つかりません: ', 'Equipment not found: ') + id);
            if (e.HasLocked || e.OwnerCharacterId) return fail(res, 'baggage/sell_equipment', L('ロック中か、装備中です: ', 'Locked or equipped: ') + id);
            const price = t.eqSell[e.MasterEquipmentId];
            if (!price) return fail(res, 'baggage/sell_equipment', L('売却できない装備です: ', 'Equipment cannot be sold: ') + e.MasterEquipmentId);
            gain.push(...price);
        }
        const s = state.load();
        s.soldEquipment = [...new Set([...(s.soldEquipment || []).map(String), ...ids])];
        state.save();
        // Through lib/inventory.js so random equipment tickets (Item_Rand_Equipment_*) in SellPrice become real equipment
        const inventory = require('./inventory');
        const acc = inventory.newAsset();
        const formats = inventory.grant(gain.map((x) => ({ sheet_type: 1, master_id: x.id, amount: x.amount })), acc).given;
        console.log('baggage/sell_equipment:', ids.length, L('個', 'items'), JSON.stringify(formats));
        res.json({ result: { player_all_asset: { EquipmentList: [], AllItemList: [], ...inventory.assetOf(acc) }, item_format_list: formats, present_item_format_list: [], preset_list: [], auto_sell_item_list: [], MissionProgressList: [], limited_mission_progress_list: [] } });
    });

    app.all('/v1/baggage/sell_amulet', (req, res) => {
        const ids = (Array.isArray(body(req).amulet_user_id_list) ? body(req).amulet_user_id_list : []).map(String);
        const t = tables();
        const s = state.load();
        const sold = new Set((s.soldAmulets || []).map(String));
        const lock = s.lockedAmulets || {};
        const gain = [];
        // Look in the current list (base data + obtained ones, minus sold, with owners applied). Base data alone could not sell obtained ones
        const rows = new Map(require('./equipment').amuletRows().map((x) => [String(x.id), x]));
        for (const id of ids) {
            const a = sold.has(id) ? null : rows.get(id);
            if (!a) return fail(res, 'baggage/sell_amulet', L('アミュレットが見つかりません: ', 'Amulet not found: ') + id);
            if ((has(lock, id) ? lock[id] : a.has_locked) || a.owner_character_id) return fail(res, 'baggage/sell_amulet', L('ロック中か、装備中です: ', 'Locked or equipped: ') + id);
            const price = t.amSell[a.master_amulet_id];
            if (!price) return fail(res, 'baggage/sell_amulet', L('売却できないアミュレットです: ', 'Amulet cannot be sold: ') + a.master_amulet_id);
            gain.push(...price);
        }
        s.soldAmulets = [...sold, ...ids];
        const changed = new Set();
        const formats = give(gain, changed);
        state.save();
        res.json({ result: { player_all_asset: { AllItemList: [...changed].map((id) => engage.itemRow(id)) }, item_format_list: formats, present_item_format_list: [], preset_list: [], auto_sell_item_list: [], mission_progress_list: [], limited_mission_progress_list: [] } });
    });

    app.all('/v1/select_ticket/use', (req, res) => {
        const b = body(req);
        const ticket = String((b.select_ticket || {}).master_id || '');
        const n = Math.max(1, Number((b.select_ticket || {}).amount) || 1);
        const target = String((b.target_item || {}).master_id || '');
        const choice = (tables().tickets[ticket] || []).find((x) => x.id === target);
        if (!choice) return fail(res, 'select_ticket/use', L('選択肢にありません: ', 'Not one of the choices: ') + `${ticket} → ${target}`);
        if (engage.itemAmount(ticket) < n) return fail(res, 'select_ticket/use', L(`チケットが足りません: ${ticket}(所持 ${engage.itemAmount(ticket)}、使用 ${n})`, `Not enough tickets: ${ticket} (have ${engage.itemAmount(ticket)}, using ${n})`));
        const e = shop().expand(1, target, choice.amount * n);
        if (e.unsupported.length) return fail(res, 'select_ticket/use', L('未対応の品物です: ', 'Unsupported item: ') + e.unsupported.join(L('、', ', ')));
        engage.setItemAmount(ticket, engage.itemAmount(ticket) - n);
        const changed = new Set([ticket]);
        give(e.items, changed);
        state.save();
        res.json({ result: { player_all_asset: { AllItemList: [...changed].map((id) => engage.itemRow(id)) }, item_format_list: [{ sheet_type: 1, master_id: target, amount: choice.amount * n }], present_item_format_list: [] } });
    });

    app.all('/v1/character/equip', (req, res) => {
        const b = body(req);
        const cid = String(b.characterId || '');
        if (!charRow(cid)) return fail(res, 'character/equip', L('所持していないキャラです: ', 'Character not owned: ') + cid);
        const attach = (Array.isArray(b.attachingEquipmentIdList) ? b.attachingEquipmentIdList : []).map(String);
        const detach = (Array.isArray(b.detachingEquipmentIdList) ? b.detachingEquipmentIdList : []).map(String);
        const rows = new Map(equipmentRows().map((e) => [String(e.Id), e]));
        for (const id of [...attach, ...detach]) if (!rows.has(id)) return fail(res, 'character/equip', L('装備が見つかりません: ', 'Equipment not found: ') + id);
        const s = state.load();
        s.equipOwner = s.equipOwner || {};
        const touched = new Set([cid]);
        for (const id of detach) { const o = rows.get(id).OwnerCharacterId; if (o) touched.add(o); s.equipOwner[id] = null; }
        for (const id of attach) { const o = rows.get(id).OwnerCharacterId; if (o) touched.add(o); s.equipOwner[id] = cid; }
        state.save();
        const now = new Map(equipmentRows().map((e) => [String(e.Id), e]));
        const changes = [...touched].map((c) => ({ main_character_id: c, equipment_id_list: [...now.values()].filter((e) => e.OwnerCharacterId === c).map((e) => e.Id) }));
        res.json({
            result: {
                invalidated_character_list: [...touched].map(charRow).filter(Boolean),
                attachingEquipmentList: attach.map((id) => now.get(id)),
                detachingEquipmentList: detach.map((id) => now.get(id)),
                change_equipment_data_list: changes,
                MissionProgressList: [],
                limited_mission_progress_list: []
            }
        });
    });

    app.all('/v1/character/link', (req, res) => {
        const b = body(req);
        const main = String(b.mainCharacterMasterId || '');
        const sup = String(b.supportCharacterMasterId || '');
        // Releasing a support from its main: the client sends an empty main and the support to release
        if (!main && sup) {
            if (!charRow(sup)) return fail(res, 'character/link', L('所持していないキャラです: ', 'Character not owned: ') + sup);
            const was = currentLinks()[sup] || null;
            const s = state.load();
            s.links = s.links || {};
            s.links[sup] = null;
            state.save();
            return res.json({
                result: {
                    linkedMainCharacter: was ? charRow(was) : null,
                    forcedMainCharacter: null,
                    linkedSupportCharacter: charRow(sup),
                    forcedSupportCharacter: null,
                    // The client sets each main's linked support from this list; an empty support clears it
                    link_change_list: was ? [{ main_character_id: was, support_character_id: '' }] : [],
                    MissionProgressList: [],
                    limited_mission_progress_list: []
                }
            });
        }
        if (!charRow(main)) return fail(res, 'character/link', L('所持していないキャラです: ', 'Character not owned: ') + main);
        if (sup && !charRow(sup)) return fail(res, 'character/link', L('所持していないキャラです: ', 'Character not owned: ') + sup);
        const links = currentLinks();
        const s = state.load();
        s.links = s.links || {};
        // Unlink the support that was previously linked to this main
        const prevSup = Object.keys(links).find((k) => links[k] === main && k !== sup) || null;
        if (prevSup) s.links[prevSup] = null;
        // The main this support was previously linked to (returned as forcedMainCharacter)
        const prevMain = sup && links[sup] && links[sup] !== main ? links[sup] : null;
        if (sup) s.links[sup] = main;
        state.save();
        res.json({
            result: {
                linkedMainCharacter: charRow(main),
                forcedMainCharacter: prevMain ? charRow(prevMain) : null,
                linkedSupportCharacter: sup ? charRow(sup) : null,
                forcedSupportCharacter: prevSup ? charRow(prevSup) : null,
                // A support taken from another main also clears that main's link on the client
                link_change_list: [
                    ...(prevMain ? [{ main_character_id: prevMain, support_character_id: '' }] : []),
                    { main_character_id: main, support_character_id: sup }
                ],
                MissionProgressList: [],
                limited_mission_progress_list: []
            }
        });
    });

    app.all('/v1/character/change_skill', (req, res) => {
        const b = body(req);
        const cid = String(b.characterId || '');
        if (!charRow(cid)) return fail(res, 'character/change_skill', L('所持していないキャラです: ', 'Character not owned: ') + cid);
        const list = (Array.isArray(b.skillIdList) ? b.skillIdList : []).map(String);
        const s = state.load();
        s.skillSets = s.skillSets || {};
        s.skillSets[cid] = list;
        state.save();
        // Skill cost changes the combat power, so return the updated row
        res.json({ result: { SkillIdList: list, main_character: charRow(cid) } });
    });

    app.all('/v1/contents_release/read', (req, res) => {
        const ids = (Array.isArray(body(req).content_id) ? body(req).content_id : []).map(Number).filter((x) => !Number.isNaN(x));
        const s = state.load();
        s.contentsRead = [...new Set([...(s.contentsRead || []), ...ids])];
        state.save();
        res.json({ result: { contents_release_read_list: [...new Set([...(baseUser().result.contents_release_read_list || []), ...s.contentsRead])] } });
    });

    app.all('/v1/gacha/select_character_update', (req, res) => {
        const b = body(req);
        const group = String(b.gacha_group_id || '');
        const list = (Array.isArray(b.master_character_id_list) ? b.master_character_id_list : []).map(String);
        const s = state.load();
        s.selectPickReset = s.selectPickReset || {};
        const baseCount = Math.max(0, ...(baseUser().result.UserAssetSelectPickCharacterList || []).filter((x) => x.gacha_group_id === group).map((x) => x.select_pick_reset_count || 0));
        const count = (has(s.selectPickReset, group) ? s.selectPickReset[group] : baseCount) + 1;
        s.selectPickReset[group] = count;
        s.selectPick[group] = list;
        state.save();
        res.json({ result: { gacha_group_id: group, user_select_character_list: list, select_pick_reset_count: count } });
    });
};

module.exports.overlay = overlay;
module.exports.equipmentRows = equipmentRows;
module.exports.equipmentBonus = equipmentBonus;
module.exports.withEquipment = withEquipment;
module.exports.charRow = charRow;
module.exports.currentSupport = currentSupport;
// This character's current set-skill rows (base data + initial skills of characters obtained on this server + changes)
module.exports.currentSetSkills = (cid) => {
    const s = state.load();
    const sets = s.skillSets || {};
    const base = (baseUser().result.SetSkillList || []).concat(s.skillRows || []).filter((r) => r.master_character_id === cid);
    if (!has(sets, cid)) return base;
    return sets[cid].map((sid, i) => ({ id: base[i] ? base[i].id : 950000000 + i, player_account_id: baseUser().result.UserData.id, master_character_id: cid, master_skill_id: sid }));
};
