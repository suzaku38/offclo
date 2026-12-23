// Common handling of inventory changes (items, gems, stamina, player exp, new equipment, characters).
// Used by quest rewards, login bonuses, presents, gacha, enhancement, etc. Changes are saved in lib/state.js:
//   itemAmounts   item ID -> count (replaces the base data count. Shared with lib/engage.js)
//   freeStone     free gem balance (Item_Stone_Free. STONES_DEFAULT if null)
//   stamina       { value, at } … stamina at time at. Natural recovery is 1 per GroundRule StaminaRecoveryTime seconds (up to maxStamina)
//   userRank      { level, exp } … player rank and exp (base data if null)
//   newEquipment  rows of equipment obtained on this server (added to EquipmentList)
//
// player_all_asset in responses returns "the new values of what changed", like the real server (amount in AllItemList is the count owned).
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const engage = require('./engage');
const masterData = require('./master');

const ROOT = path.join(__dirname, '..');
const STONES_DEFAULT = 114514; // Fixed values that get_payment_info used to return
const shop = () => require('./shop'); // Required lazily to avoid a circular dependency
const T = (f) => shop().readTable(f);
let baseCache = null;
const baseUser = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result);
const nowSec = () => Math.floor(Date.now() / 1000);
// Master date-time "2021/1/1 00:00:00" (JST, sometimes without zero padding) to milliseconds. NaN if unreadable
function parseJst(s) {
    const m = String(s || '').match(/(\d+)[/-](\d+)[/-](\d+)(?:[ T](\d+):(\d+)(?::(\d+))?)?/);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 9 * 3600 * 1000 : NaN;
}

let cache = null;
function tables() {
    if (cache) return cache;
    const rule = {}; for (const r of T('GroundRule/GroundRule.csv')) rule[r.RuleName] = r.Value;
    const rank = T('Fusion/UserRankLevelUp.csv').map((r) => Number(r.NeedExp)); // index = Lv - 1
    const rankBonus = T('MasterRank/MasterRankBonus.csv');
    const rarity = {}; for (const r of T('Item/ItemList.csv')) rarity[r.ItemId] = Number(r.Rarity) || 0;
    const equip = {}; for (const r of T('Item/EquipmentList.csv')) equip[r.ItemId] = r;
    const eqLevel = {}; for (const r of T('Fusion/EquipmentLevelUp.csv')) (eqLevel[r.Rarity] = eqLevel[r.Rarity] || [])[Number(r.Lv) - 1] = Number(r.NeedExp);
    const pack = {}; for (const r of T('Item/PackItemList.csv')) if (r.Flag !== 'False') (pack[r.ItemId] = pack[r.ItemId] || []).push({ id: r.OutputItemId, amount: Number(r.Count) || 0 });
    const fragment = {}; for (const r of T('Item/FragmentList.csv')) fragment[r.CharacterId] = r.ItemId;
    const amulet = {}; for (const r of T('Item/AmuletList.csv')) amulet[r.ItemId] = r;
    const amLevel = {}; for (const r of T('Fusion/AmuletLevelUp.csv')) (amLevel[r.Rarity] = amLevel[r.Rarity] || [])[Number(r.Lv) - 1] = Number(r.NeedExp);
    const randomTicket = {}; for (const r of T('Item/RandomTicketList.csv')) if (r.Flag !== 'False') randomTicket[r.ItemId] = r.RewardId;
    const joined = {}; for (const r of T('JoinedReword/JoinedReword.csv')) (joined[r.CharacterID] = joined[r.CharacterID] || []).push(r);
    cache = { rule, rank, rankBonus, rarity, equip, eqLevel, pack, fragment, joined, randomTicket, amulet, amLevel };
    return cache;
}
const ruleNum = (name, def) => { const v = Number(tables().rule[name]); return Number.isFinite(v) ? v : def; };

// ---- items ----
const amount = (id) => (id === 'Item_Stone_Free' ? stones() : engage.itemAmount(id));
function add(id, n) {
    if (id === 'Item_Stone_Free') return setStones(stones() + n);
    engage.setItemAmount(id, engage.itemAmount(id) + n);
}
const itemRow = (id) => ({ master_item_id: id, amount: amount(id), ...engage.expiry(id), has_locked: !!(state.load().lockedItems || {})[id] });

// ---- gems (free) ----
function stones() { const v = state.load().freeStone; return v == null ? STONES_DEFAULT : v; }
function setStones(v) { const s = state.load(); s.freeStone = Math.max(0, Math.floor(v)); state.save(); }

// ---- stamina ----
function userData() { return { ...baseUser().UserData, ...state.profile() }; }
function stamina() {
    const s = state.load();
    const u = baseUser().UserData;
    const max = u.maxStamina;
    const st = s.stamina || { value: u.stamina, at: u.lastStaminaRecoverUnixTime || nowSec() };
    const step = ruleNum('StaminaRecoveryTime', 300);
    if (st.value >= max) return { value: st.value, at: nowSec(), max };
    const gained = Math.floor((nowSec() - st.at) / step) * ruleNum('StaminaRecoveryValue', 1);
    if (st.value + gained >= max) return { value: max, at: nowSec(), max };
    return { value: st.value + gained, at: st.at + Math.floor((nowSec() - st.at) / step) * step, max };
}
function setStamina(value) {
    const s = state.load();
    const cur = stamina();
    // Carry over the natural-recovery progress (at) while below the cap
    s.stamina = { value: Math.max(0, Math.min(ruleNum('StaminaMax', 2000), Math.floor(value))), at: cur.value >= cur.max ? nowSec() : cur.at };
    state.save();
}

// ---- player rank ----
function userRank() {
    const r = state.load().userRank;
    const u = baseUser().UserData;
    return r || { level: u.level, exp: u.exp };
}
// Exp is "the value within the current rank", not cumulative (same as UserData.exp. Base data is Lv100, exp 120312)
const needForNext = (level) => tables().rank[level] || 0; // Exp required for Lv -> Lv+1
function addUserExp(n) {
    const before = userRank();
    let { level, exp } = before;
    const maxLv = ruleNum('UserLvMax', 100);
    exp += n;
    let ups = 0;
    while (level < maxLv && needForNext(level) > 0 && exp >= needForNext(level)) { exp -= needForNext(level); level++; ups++; }
    const s = state.load();
    s.userRank = { level, exp };
    state.save();
    // Ranking up recovers stamina (Fusion/StaminaRecoverLevelUp.csv)
    if (ups) {
        const rec = T('Fusion/StaminaRecoverLevelUp.csv');
        let gain = 0; for (let l = before.level + 1; l <= level; l++) gain += Number((rec.find((r) => Number(r.Lv) === l) || {}).GetStamina) || 0;
        if (gain) setStamina(stamina().value + gain);
    }
    return { before, after: { level, exp } };
}
// Character level cap = player rank + master rank increase (UserProfileUseCase / LimitPlusUseCase. 100 + 2 = 102 in base data)
function characterMaxLevel() {
    const mr = require('./master_rank').rank(); // current master rank (lib/master_rank.js)
    const plus = tables().rankBonus.filter((r) => Number(r.MasterRank) <= mr).reduce((a, r) => a + (Number(r.UpCharacterLevelLimit) || 0), 0);
    return userRank().level + plus;
}

// Overlay stamina and rank on UserData
function overlayUserData(u) {
    const st = stamina();
    const r = userRank();
    const out = { ...u, stamina: st.value, lastStaminaRecoverUnixTime: st.at, level: r.level, exp: r.exp, recoverGemDailyCount: gemRecoverCount(), master_rank: require('./master_rank').rank() }; // update_user_data etc. carry the base data's master rank (0)
    const lf = state.load().lastFormation; // Most recent sortie party (lib/quest.js)
    if (lf) out.last_battle_formation = lf;
    const node = state.load().worldMapNodeId; // World map position (lib/quest.js: latest cleared main quest)
    if (node) out.worldMapNodeId = node;
    return out;
}

// ---- stamina recovery with gems (GroundRule/StoneRecovery.csv: use count -> cost, recovery) ----
let stoneCache = null;
function stoneRecoveryTable() {
    if (stoneCache) return stoneCache;
    stoneCache = T('GroundRule/StoneRecovery.csv').filter((r) => r.Flag !== 'False').map((r) => ({ useCount: Number(r.UseCount), value: Number(r.Value) || 0, cost: parseCost(r.Item) }));
    return stoneCache;
}
const jstDay = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
function gemRecoverCount() { const g = state.load().gemRecover; return g && g.day === jstDay() ? g.count : 0; }
function setGemRecoverCount(n) { const s = state.load(); s.gemRecover = { day: jstDay(), count: n }; state.save(); }

// ---- equipment ----
// Stat types (StatusType in EquipmentList.csv)
const EQ_STAT = { 1: 'Hp', 2: 'PhysicalAttack', 3: 'PhysicalDefence', 4: 'MagicalAttack', 5: 'MagicalDefence', 6: 'Technique', 8: 'PhysicalAndMagicalAttack' }; // Mapping confirmed with 603 pieces of equipment in the base data
const statRow = (type) => ({ type, ...masterData.zeroStat() });
// Equipment base value (statusList type 1) at level. round(initial + increase × (Lv − 1))
function equipmentBase(itemId, level) {
    const m = tables().equip[itemId];
    const row = statRow(1);
    if (!m) return row;
    for (const i of [1, 2]) {
        const k = EQ_STAT[m['StatusType' + i]];
        if (k) row[k] += Math.round(Number(m['InitStatus' + i] || 0) + Number(m['UpStatus' + i] || 0) * (level - 1));
    }
    return row;
}
const equipmentRarity = (itemId) => tables().rarity[itemId] || 1;
const equipmentNeedExp = (itemId, level) => (tables().eqLevel[String(equipmentRarity(itemId))] || [])[level] || 0; // Lv → Lv+1
function makeEquipment(itemId) {
    const bl = equipmentRarity(itemId) >= 4 ? 2 : 1; // Record: SSR is obtained at limit break 2, R/SR at 1
    return {
        Id: state.newId(), MasterEquipmentId: itemId, MaxLevel: bl * 10, CurrentLevel: 1, MaxExp: equipmentNeedExp(itemId, 1), CurrentExp: 0,
        MaxBreakLimitCount: ruleNum('EquipmentLimitBrakeMax', 5), break_limit: bl, OwnerCharacterCategory: 0, OwnerCharacterId: null,
        currentEnchantId: null, previewEnchantId: null, HasLocked: false, DateOfAcquisition: nowSec(),
        statusList: [equipmentBase(itemId, 1), statRow(2), statRow(3)], enchantList: []
    };
}
const isEquipmentItem = (id) => !!tables().equip[id];

// ---- amulets ----
// Base stats (status_list type 1) have the same shape as equipment (initial + increase × (Lv − 1)). Limit break is 2 for SSR, 1 otherwise (record: SSR_0008 is 2, max Lv20).
// Random extra effects are drawn with EquipmentEnchant/Amulet*.csv (amuletEffect):
//   grade    AmuletGradeHitWeight (weights per rarity. For SSR, 3 / 4 / 5 are 600 / 325 / 75)
//   skill    AbilityGroupId1 -> AmuletRandomAbility (skill) -> AmuletSkillValue (min-max per grade, step width for draws)
//   stat     AbilityGroupId2 -> AmuletRandomAbility (StatusType) -> AmuletStatusValue (min-max % per grade)
//   The 4 in the base data (skill 7100001 grade 4 = 12, 7200002 grade 3 = 90, stat M.ATK grade 3 = 4.5, etc.) all fall in these ranges
const AM_STAT = { 1: 'Hp', 2: 'PhysicalAttack', 3: 'PhysicalDefence', 4: 'MagicalAttack', 5: 'MagicalDefence', 6: 'Technique' };
const isAmuletItem = (id) => !!tables().amulet[id];
function amuletBase(itemId, level) {
    const m = tables().amulet[itemId];
    const row = { type: 1, Hp: 0, PhysicalAttack: 0, PhysicalDefence: 0, MagicalAttack: 0, MagicalDefence: 0, Technique: 0 };
    if (!m) return row;
    for (const i of [1, 2]) { const k = AM_STAT[m['StatusType' + i]]; if (k) row[k] += Math.round(Number(m['InitStatus' + i] || 0) + Number(m['UpStatus' + i] || 0) * (level - 1)); }
    return row;
}
let amEffCache = null;
function amuletEffectTables() {
    if (amEffCache) return amEffCache;
    const group = {}; for (const r of T('EquipmentEnchant/AmuletRandomAbility.csv')) (group[r.AbilityGroupId] = group[r.AbilityGroupId] || []).push(r);
    const skill = {}; for (const r of T('EquipmentEnchant/AmuletSkillValue.csv')) skill[r.Grade + '|' + r.SkillGroupId] = r;
    const status = {}; for (const r of T('EquipmentEnchant/AmuletStatusValue.csv')) status[r.Grade + '|' + r.StatusType] = r;
    const grade = {}; for (const r of T('EquipmentEnchant/AmuletGradeHitWeight.csv')) grade[r.Rarity] = [r.BeginnerGradeWeight, r.IntermediateGradeWeight, r.AdvancedGradeWeight, r.SpecialGradeWeight, r.SuperGradeWeight].map(Number);
    amEffCache = { group, skill, status, grade };
    return amEffCache;
}
function pickWeighted(list, w) {
    const total = list.reduce((a, x) => a + w(x), 0);
    let r = Math.random() * total;
    for (const x of list) { r -= w(x); if (r < 0) return x; }
    return list[list.length - 1];
}
// Min to max in step increments with equal probability
function pickRange(min, max, step) {
    const n = step > 0 ? Math.floor((max - min) / step + 1e-9) : 0;
    return Math.round((min + step * Math.floor(Math.random() * (n + 1))) * 100) / 100;
}
function amuletEffect(itemId) {
    const t = amuletEffectTables();
    const m = tables().amulet[itemId] || {};
    const w = t.grade[String(tables().rarity[itemId] || 1)] || [1, 0, 0, 0, 0];
    const grade = pickWeighted([1, 2, 3, 4, 5], (g) => w[g - 1] || 0);
    const out = { skill_id: null, skill_effect_value: 0, skill_effect_grade: 0, status_type: 0, status_effect_value: 0, status_effect_grade: 0, status3: null };
    const sk = (t.group[m.AbilityGroupId1] || []).filter((r) => r.SkillGroupId);
    if (sk.length) {
        const s = pickWeighted(sk, (r) => Number(r.Rate) || 0);
        const v = t.skill[grade + '|' + s.SkillGroupId];
        if (v) Object.assign(out, { skill_id: Number(s.SkillGroupId), skill_effect_value: pickRange(Number(v.EffectValueMin), Number(v.EffectValueMax), Number(v.LotteryRange)), skill_effect_grade: grade });
    }
    const st = (t.group[m.AbilityGroupId2] || []).filter((r) => Number(r.StatusType) > 0);
    if (st.length) {
        const s = pickWeighted(st, (r) => Number(r.Rate) || 0);
        const v = t.status[grade + '|' + s.StatusType];
        if (v) {
            const val = pickRange(Number(v.PerMin), Number(v.PerMax), Number(v.LotteryRange));
            Object.assign(out, { status_type: Number(s.StatusType), status_effect_value: val, status_effect_grade: grade, status3: { [AM_STAT[s.StatusType]]: val } });
        }
    }
    return out;
}
function makeAmulet(itemId) {
    const rarity = tables().rarity[itemId] || 1;
    const bl = rarity >= 4 ? 2 : 1;
    const zero = (type) => ({ type, Hp: 0, PhysicalAttack: 0, PhysicalDefence: 0, MagicalAttack: 0, MagicalDefence: 0, Technique: 0 });
    const eff = amuletEffect(itemId);
    return {
        id: state.newId(), master_amulet_id: itemId, max_level: bl * 10, current_level: 1, max_exp: (tables().amLevel[String(rarity)] || [])[1] || 0, current_exp: 0,
        max_break_limit_count: 5, break_limit: bl, owner_character_category: 0, owner_character_id: null, has_locked: false, date_of_acquisition: nowSec(),
        skill_id: eff.skill_id, skill_effect_value: eff.skill_effect_value, skill_effect_grade: eff.skill_effect_grade,
        status_type: eff.status_type, status_effect_value: eff.status_effect_value, status_effect_grade: eff.status_effect_grade,
        status_list: [amuletBase(itemId, 1), zero(2), { ...zero(3), ...(eff.status3 || {}) }]
    };
}

// ---- granting ----
// list: [{ sheet_type, master_id, amount }] (same shape as item_format_list in responses).
// Returns: { asset: player_all_asset, given: what was actually granted (item_format_list shape), unsupported: [...] }
// Random tickets held as plain item counts (exchanged before shops opened them on receipt) are opened here.
// Called when user data loads; does nothing once none are left
function openHeldTickets() {
    for (const id of Object.keys(tables().randomTicket)) {
        const n = amount(id);
        if (n <= 0) continue;
        engage.setItemAmount(id, 0);
        grant([{ sheet_type: 1, master_id: id, amount: n }]);
        console.log('opened held ' + id + ' x' + n);
    }
}
function newAsset() { return { items: new Set(), equipment: [], amulets: [], main: [], support: [], skills: [], stone: false, stamina: false }; }
function grant(list, acc = newAsset()) {
    const gacha = require('./gacha');
    const s = state.load();
    const given = [];
    const unsupported = [];
    for (const it of list || []) {
        const id = it.master_id || it.RewardItemId || it.ItemId;
        const n = Number(it.amount != null ? it.amount : it.Count) || 0;
        const sheet = Number(it.sheet_type != null ? it.sheet_type : it.SheetType) || 1;
        if (!id || n <= 0) continue;
        if (sheet === 2) {
            // Characters. Add if not owned; convert to fragments if owned
            for (let i = 0; i < n; i++) {
                if (!gacha.ownedIds().has(id)) {
                    const made = gacha.makeCharacter(id);
                    (made.isMain ? s.mainCharacters : s.supportCharacters).push(made.character);
                    (made.isMain ? acc.main : acc.support).push(made.character);
                    if (made.skills[0] && made.skills[0].master_skill_id) s.skillRows.push(made.skills[0]);
                    acc.skills.push(...made.skills);
                    state.save();
                } else {
                    const f = duplicateFragment(id);
                    if (f) { add(f.id, f.amount); acc.items.add(f.id); }
                }
            }
            given.push({ sheet_type: 2, master_id: id, amount: n });
        } else if (sheet === 4) {
            // Drop box (choose one from Reward/RewardBoxTable.csv)
            for (let i = 0; i < n; i++) {
                const picked = require('./reward').pickBox(id);
                if (picked) given.push(...grant([picked], acc).given);
            }
        } else if (isEquipmentItem(id)) {
            for (let i = 0; i < n; i++) {
                const e = makeEquipment(id);
                s.newEquipment = s.newEquipment || [];
                s.newEquipment.push(e);
                acc.equipment.push(e);
            }
            state.save();
            given.push({ sheet_type: 1, master_id: id, amount: n });
        } else if (isAmuletItem(id)) {
            for (let i = 0; i < n; i++) {
                const a = makeAmulet(id);
                s.newAmulets = s.newAmulets || [];
                s.newAmulets.push(a);
                acc.amulets.push(a);
            }
            state.save();
            given.push({ sheet_type: 1, master_id: id, amount: n });
        } else if (tables().randomTicket[id]) {
            // Random tickets (Item_Rand_*): cannot be held (not stackable, no ownership record), so they are converted to their contents (RewardId draw) on receipt
            for (let i = 0; i < n; i++) given.push(...grant(require('./reward').roll(tables().randomTicket[id]), acc).given);
        } else if (tables().pack[id]) {
            for (const p of tables().pack[id]) given.push(...grant([{ sheet_type: 1, master_id: p.id, amount: p.amount * n }], acc).given);
        } else if (id === 'Item_Direct_Stamina') {
            setStamina(stamina().value + n); acc.stamina = true; given.push({ sheet_type: 1, master_id: id, amount: n });
        } else if (id === 'Item_Direct_Rank') {
            addUserExp(n); acc.stamina = true; given.push({ sheet_type: 1, master_id: id, amount: n });
        } else if (/^(Item_Stone_Paid|Item_Direct_)/.test(id)) {
            unsupported.push({ sheet_type: sheet, master_id: id, amount: n });
        } else {
            add(id, n);
            if (id === 'Item_Stone_Free') acc.stone = true; else acc.items.add(id);
            given.push({ sheet_type: 1, master_id: id, amount: n });
        }
    }
    if (unsupported.length) console.log(L('inventory: 付与できないもの', 'inventory: cannot grant'), JSON.stringify(unsupported));
    return { acc, given, unsupported };
}
// Fragments when obtaining an owned character (FragmentCount in Character.csv. R 5, SR 20, SSR 50. Matches gacha records)
function duplicateFragment(characterId) {
    const fid = tables().fragment[characterId];
    const row = masterData.tables().chars[characterId];
    if (!fid || !row) return null;
    return { id: fid, amount: Number(row[22]) || 0 };
}
// Bonus for a newly obtained character (goes into the gacha BonusList. Record: matches 20 fragments, 50 free gems, 5 master runes)
//   fragments: GroundRule's New_Acquisition_Character_Bonus_Fragment
//   gems:      GroundRule's New_Acquisition_Character_Bonus_FreeGem
//   join reward: JoinedReword/JoinedReword.csv (per character, with period)
function newCharacterBonus(characterId) {
    const out = [];
    const fid = tables().fragment[characterId];
    if (fid) out.push({ sheet_type: 1, master_id: fid, amount: ruleNum('New_Acquisition_Character_Bonus_Fragment', 20) });
    out.push({ sheet_type: 1, master_id: 'Item_Stone_Free', amount: ruleNum('New_Acquisition_Character_Bonus_FreeGem', 50) });
    const now = Date.now();
    for (const r of tables().joined[characterId] || []) {
        if ((r.StartDate && parseJst(r.StartDate) > now) || (r.EndDate && parseJst(r.EndDate) < now)) continue;
        if (r.ItemID && Number(r.Amount) > 0) out.push({ sheet_type: 1, master_id: r.ItemID, amount: Number(r.Amount) });
    }
    return out;
}
// Convert grant/consumption results into the player_all_asset shape of responses
function assetOf(acc, extraItems = []) {
    const out = {};
    const ids = [...new Set([...acc.items, ...extraItems])];
    if (ids.length) out.AllItemList = ids.map(itemRow);
    if (acc.equipment.length) out.EquipmentList = acc.equipment;
    if ((acc.amulets || []).length) out.amulet_list = acc.amulets;
    if (acc.main.length) { out.MainCharacter = acc.main; out.MainCharacterSkill = acc.skills; }
    if (acc.support.length) out.SupportCharacter = acc.support;
    return out;
}

// Consumption. need: { item ID: count }. If insufficient, return { error } and reduce nothing
function consume(need) {
    for (const [id, n] of Object.entries(need)) if (amount(id) < n) return { error: L(`${id} が足りません(所持 ${amount(id)}、必要 ${n})`, `Not enough ${id} (have ${amount(id)}, need ${n})`), id, have: amount(id), need: n };
    for (const [id, n] of Object.entries(need)) add(id, -n);
    return { ok: true, ids: Object.keys(need) };
}
// "ITEM:Item_xxx x10\nItem:..." to { id: count }
function parseCost(text) {
    const out = {};
    for (const m of String(text || '').matchAll(/(?:ITEM:|Item:)?([A-Za-z0-9_]+)x(\d+)/gi)) out[m[1]] = (out[m[1]] || 0) + Number(m[2]);
    return out;
}

module.exports = {
    tables, ruleNum, amount, add, itemRow, stones, setStones, stamina, setStamina, userData, userRank, addUserExp, characterMaxLevel, overlayUserData,
    equipmentBase, equipmentRarity, equipmentNeedExp, makeEquipment, isEquipmentItem, isAmuletItem, makeAmulet, amuletBase, amuletEffect, grant, newAsset, openHeldTickets, assetOf, consume, parseCost, duplicateFragment, newCharacterBonus, parseJst, stoneRecoveryTable, gemRecoverCount, setGemRecoverCount, STONES_DEFAULT
};
