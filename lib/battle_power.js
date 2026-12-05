// Formula for the main character's combat power (TotalBattlePower).
// Combat power is computed only by the server (the client just displays/sums the received value,
// and has no class that reads CombatPower/CombatPowerCalculation.csv). So, using the master coefficients as a clue,
// the formula was derived from the 52 main characters in the base data and 7 character/equip records.
//
//   power = round( B × M )
//   B (stat part; the stats of the main and the linked support, counted as TotalStatus + additions such as equipment)
//     = (total HP) × 0.05
//     + A × 2 × (1 + 0.3 × main DEX / 1000)    … A = main max(P.ATK, M.ATK) + support max(P.ATK, M.ATK)
//     + (total P.DEF) × 2 + (total M.DEF) × 2         crit rate is DEX / 10 % (BattleFormula.GetBasicCriticalRateValue), crit part 0.3
//   M (multiplier; every term is a multiple of 0.01)
//     = 1 + 0.1 × main limit-break stage + 0.03 × total cost of set skills
//       + 0.02 × total limit-break stage of equipment (equipment skill Lv; enchantment does not matter)
//       + 0.1 × support limit-break stage + 0.05 × number of ability nodes (NodeType 2001-2003) on the support's training board
//       + 0.1 × support class_level (from the support-only formula; not verified with main-side records)
//       + main class-up part (class_level 1 -> 0.1, 2 -> 0.2-0.3, 3 -> 0.5; breakdown not confirmed)
//   Talent Lv is determined by the limit-break stage (UserCharacterHelper.GetUserCharacterTalentSkillIndex = min(stage, count) − 1), so
//   the master's MainCharacterTalentLv and MainCharacterStarAmount are included in the "0.1 × limit-break stage" above.
//   Support-only CharaBattlePower = round( W × (1 + 0.1 × limit-break stage + 0.05 × ability nodes + 0.1 × class_level) )
//     W is B of that support alone without the crit term (exact match for 50 supports)
// Verification: the 33 mains without a link match exactly. The 19 with a link also match exactly, except for the main class-up part.
//       The 7 character/equip records match exactly via recompute between any 2 of them (29 pairs). character/link records match too.
//
// Because some terms have an unknown breakdown (class-up etc.), the new combat power is obtained by back-calculating M from the current power
// (M is a multiple of 0.01, so rounding recovers it exactly) and replacing only the changed terms (equipment, link partner, skills).
// B is recomputed from stats, so changes in the link partner's stats (limit break, affection boosts, etc.) are reflected too.
const shop = () => require('./shop'); // Required lazily to avoid a circular dependency

const add = (a, b, k) => ((a && a[k]) || 0) + ((b && b[k]) || 0);
const stats = (row) => ({ T: row.StatusList.TotalStatus, A: row.AdditionalStatus || row.additional_status });
const maxAtk = (s) => Math.max(add(s.T, s.A, 'PhysicalAttack'), add(s.T, s.A, 'MagicalAttack'));

// B: main / sup are character rows (sup is null if absent). main's AdditionalStatus can be overridden
function baseValue(main, sup, mainAdditional) {
    const m = { T: main.StatusList.TotalStatus, A: mainAdditional || main.AdditionalStatus };
    const s = sup ? stats(sup) : null;
    const sum = (k) => add(m.T, m.A, k) + (s ? add(s.T, s.A, k) : 0);
    const atk = maxAtk(m) + (s ? maxAtk(s) : 0);
    return sum('Hp') * 0.05 + atk * 2 * (1 + 0.3 * add(m.T, m.A, 'Technique') / 1000) + sum('PhysicalDefence') * 2 + sum('MagicalDefence') * 2;
}

let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => shop().readTable(f);
    const skillCost = {}; // skill group ID -> cost (setting type 10 = All_Cost)
    for (const f of ['Skill/SkillListActive.csv', 'Skill/SkillListPassive.csv', 'Skill/SkillListMaster.csv']) {
        for (const r of T(f)) if (!r.SkillEffectGroupingId && r.SkillSettingType === '10') skillCost[r.SkillGroupId] = Number(r.FirstSettingValue) || 0;
    }
    const nodeType = {}; // "board type:node ID" -> node type
    for (const r of T('TrainingBoard/TrainingNode.csv')) nodeType[r.BoardType + ':' + r.NodeId] = Number(r.NodeType);
    cache = { skillCost, nodeType };
    return cache;
}
const skillCost = (ids) => (ids || []).reduce((a, id) => a + (tables().skillCost[id] || 0), 0);
// number of ability nodes (2001-2003) on the support's training board
function abilityNodes(trainingNodes, supportId) {
    const t = tables().nodeType;
    return (trainingNodes || []).filter((n) => n.MasterCharacterId === supportId && (n.Level || 0) > 0)
        .filter((n) => { const k = t[n.BoardType + ':' + n.NodeId]; return k >= 2001 && k <= 2999; }).length;
}

// Terms of M that change when re-assigning. p = { sup, equips, skillIds, trainingNodes }
function variablePart(p) {
    let v = 0.02 * (p.equips || []).reduce((a, e) => a + (e.break_limit || 0), 0) + 0.03 * skillCost(p.skillIds);
    if (p.sup) v += 0.1 * (p.sup.break_limit || 0) + 0.05 * abilityNodes(p.trainingNodes, p.sup.master_character_id) + 0.1 * (p.sup.class_level || 0);
    return v;
}

// From the current combat power (value in state before), compute the combat power in state after.
// before / after = { main, mainAdditional, sup, equips, skillIds, trainingNodes }
// dM: the changed part of M (limit break +0.1 per stage, etc.)
function recompute(power, before, after, dM = 0) {
    const b0 = baseValue(before.main, before.sup, before.mainAdditional);
    if (!(power > 0) || !(b0 > 0)) return power;
    // For real-server values, M lands on a multiple of 0.01. Values that do not (old approximations, etc.) are used without rounding
    // (if nothing changed, the original value is returned as is)
    const raw = power / b0;
    const grid = Math.round(raw * 100) / 100;
    const m = (Math.abs(raw - grid) <= 0.5 / b0 + 1e-9 ? grid : raw) - variablePart(before) + variablePart(after) + dM;
    return Math.round(baseValue(after.main, after.sup, after.mainAdditional) * m);
}

// ---- limit break, class-up, affection, newly obtained characters (used from lib/breaklimit.js, classup.js, gacha.js) ----
const fs = require('fs');
const path = require('path');
let baseCache = null;
const base = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result);
// The support that was linked to this main in the base data (the row's combat power is the value with this partner)
const baseSupportOf = (mainId) => base().CharacterList.supportCharacterList.find((s) => s.LinkedCharacterId === mainId) || null;

// Coefficient per multiplier term (CombatPower/CombatPowerCalculation.csv)
const PER_BREAK_LIMIT = 0.1; // One limit-break stage (talent Lv and star count; confirmed with base data)
const PER_CLASS_LEVEL = 0.1; // MasterClass. Class Lv1 matches the base data. Lv2/3 have examples of 0.2-0.3 and 0.5; breakdown not confirmed

// Support-only combat power (CharaBattlePower). Exact match for 50 supports in the base data
function supportPower(row) {
    const T = row.StatusList.TotalStatus, A = row.additional_status || {};
    const g = (k) => add(T, A, k);
    const w = g('Hp') * 0.05 + Math.max(g('PhysicalAttack'), g('MagicalAttack')) * 2 + g('PhysicalDefence') * 2 + g('MagicalDefence') * 2;
    const m = 1 + PER_BREAK_LIMIT * (row.break_limit || 0) + 0.05 * abilityNodes(require('./training').currentNodes(), row.master_character_id) + PER_CLASS_LEVEL * (row.class_level || 0);
    return Math.round(w * m);
}

// Combat power when a main row's stats/stages change (oldRow -> newRow). Limit-break and class differences are added to the multiplier
function mainRowChanged(power, oldRow, newRow) {
    const sup = baseSupportOf(newRow.master_character_id);
    const dM = PER_BREAK_LIMIT * ((newRow.break_limit || 0) - (oldRow.break_limit || 0)) + PER_CLASS_LEVEL * ((newRow.class_level || 0) - (oldRow.class_level || 0));
    return recompute(power, { main: oldRow, sup }, { main: newRow, sup }, dM);
}

// Combat power of a newly obtained main (no equipment, no link)
function newMainPower(row, skillIds) {
    const m = 1 + PER_BREAK_LIMIT * (row.break_limit || 0) + PER_CLASS_LEVEL * (row.class_level || 0) + 0.03 * skillCost(skillIds);
    return Math.round(baseValue(row, null) * m);
}

// Mains not in the base data (characters obtained on this server) have no real-server value to start from, so compute directly with the formula.
// p = { main, mainAdditional, sup, equips, skillIds, trainingNodes } (same shape as recompute's after)
function fullMainPower(p) {
    const m = 1 + PER_BREAK_LIMIT * (p.main.break_limit || 0) + PER_CLASS_LEVEL * (p.main.class_level || 0) + variablePart(p);
    return Math.round(baseValue(p.main, p.sup, p.mainAdditional) * m);
}

// Fix a character row's combat power for the change oldRow -> newRow (shared by mains and supports)
function updateRowPower(oldRow, newRow, isMain) {
    if (isMain) { if (newRow.TotalBattlePower) newRow.TotalBattlePower = mainRowChanged(oldRow.TotalBattlePower, oldRow, newRow); }
    else if (newRow.CharaBattlePower != null) newRow.CharaBattlePower = supportPower(newRow);
    return newRow;
}

module.exports = { baseValue, variablePart, recompute, skillCost, abilityNodes, supportPower, mainRowChanged, newMainPower, fullMainPower, updateRowPower, baseSupportOf };
