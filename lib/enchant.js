// Equipment enchantment (enchant books add 3 effects to equipment).
//   POST /v1/baggage/enchantEquipmentStart        { targetEquipmentUserId, enchantItemMasterId, lock_slot_numbers }
//        use one enchant book and gold to create candidates (previewEnchantId and alter* in enchantList)
//   POST /v1/baggage/enchantEquipmentFix          { targetEquipmentUserId }
//        adopt the candidates (move to current*, rebuild the equipment statusList type 2 = flat / type 3 = %)
//   POST /v1/baggage/enchant_equipment_start_bulk { target_equipment_user_id, enchant_item_master_id, lock_slot_numbers,
//                                                   wish_type_list, wish_level, enchant_count }
//        conditional enchant: rebuild candidates up to enchant_count times until the condition is met (each time uses a book and gold)
// Response shapes follow the real server's records (data/replay/baggage_enchant*.json).
//
// What is known from master data:
//   - books and effect kinds: EquipmentEnchant/Enchant.csv (book in EnchantItemList -> EnchantID. If EquipmentPartsType is not 0, it is part-specific)
//   - cost: EquipmentEnchant/EnchantCost.csv (gold per book rarity)
//   - effect ranges: EquipmentEnchant/EnchantStatus.csv (effects and min/max per grade 1-6 × part 1-4)
//   - effect numbers (currentType / alterType in enchantList): conversion table in the client's TemporaryEquipmentEnchantDetail (Ghidra)
//       1-5 = flat HP / attack / defense / magic / resist, 6-10 = the same as %, 11-21 = special % (STAT_COLUMNS)
// Unknown (the real server's draw rates are not public). Decided here as follows:
//   - grade likelihood: GRADE_WEIGHT (expert books match 15 records: grade 3 x13, grade 2 x2. Others are guesses)
//   - effect kind: chosen uniformly from those available for the grade/part, without duplicates across the 3 slots. Value uniform between min and max
//   - the "5-step scale" of conditions (wish_level): value ÷ max for the grade, mapped to 5 steps (rounded up)
//   - locked slots (lock_slot_numbers, counted from 1): the current effect is copied into the candidate as is
const state = require('./state');
const { L } = require('./lang');
const inventory = require('./inventory');

const shop = () => require('./shop');
const items = () => require('./character_items');
const clone = (o) => JSON.parse(JSON.stringify(o));

// Grade weights per book type (R beginner / SR advanced / SSR expert / special (part-specific))
const GRADE_WEIGHT = {
    R: { 1: 100 },
    SR: { 1: 30, 2: 70 },
    SSR: { 2: 15, 3: 85 },
    SPECIAL: { 4: 55, 5: 35, 6: 10 }
};
const SLOTS = 3;
// EnchantStatus.csv column -> effect number
const STAT_COLUMNS = [
    ['HP', 1], ['ATK', 2], ['DEF', 3], ['MATK', 4], ['MDEF', 5],
    ['HPPer', 6], ['ATKPer', 7], ['DEFPer', 8], ['MATKPer', 9], ['MDEFPer', 10],
    ['DEXPer', 11], ['PDMPer', 12], ['MDMPer', 13], ['NDMPer', 14], ['SKILLPer', 15], ['AOEPer', 16],
    ['DEFResPer', 17], ['MDEFResPer', 18], ['DEFPenPer', 19], ['MDEFPenPer', 20], ['CRITPer', 21]
];
// effect number -> equipment statusList field (1-5 are type 2 = flat, 6-10 are type 3 = %. 11+ do not go into statusList)
const STATUS_KEY = { 1: 'Hp', 2: 'PhysicalAttack', 3: 'PhysicalDefence', 4: 'MagicalAttack', 5: 'MagicalDefence' };

let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => shop().readTable(f);
    const book = {}; // book ID -> { enchantId, part }
    for (const r of T('EquipmentEnchant/Enchant.csv')) {
        for (const id of String(r.EnchantItemList || '').split(/\s+/).filter(Boolean)) book[id] = { enchantId: r.EnchantID, part: Number(r.EquipmentPartsType) || 0 };
    }
    const cost = {}; for (const r of T('EquipmentEnchant/EnchantCost.csv')) cost[String(r.Rarity)] = inventory.parseCost(r.Cost);
    const range = {}; // `${grade}|${part}` -> [{ type, min, max }]
    for (const r of T('EquipmentEnchant/EnchantStatus.csv')) {
        const list = [];
        for (const [col, type] of STAT_COLUMNS) {
            if (r['Apply' + col] !== 'True') continue;
            const min = Number(r[col + 'Min']), max = Number(r[col + 'Max']);
            if (Number.isFinite(min) && Number.isFinite(max) && max > 0) list.push({ type, min, max });
        }
        range[r.Grade + '|' + r.EquipmentPartsType] = list;
    }
    const rarity = {}; const part = {};
    for (const r of T('Item/ItemList.csv')) rarity[r.ItemId] = Number(r.Rarity) || 0;
    for (const r of T('Item/EquipmentList.csv')) part[r.ItemId] = Number(r.PartsType) || 0;
    cache = { book, cost, range, rarity, part };
    return cache;
}

function bookKind(itemId) {
    const b = tables().book[itemId];
    if (b && b.part) return 'SPECIAL';
    return /_SSR_/.test(itemId) ? 'SSR' : /_SR_/.test(itemId) ? 'SR' : 'R';
}
function pickWeighted(weights) {
    const list = Object.entries(weights).filter(([, w]) => w > 0);
    let x = Math.random() * list.reduce((a, [, w]) => a + w, 0);
    for (const [k, w] of list) { if ((x -= w) < 0) return Number(k); }
    return Number(list[list.length - 1][0]);
}
const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
// Which step (1-5) the value is relative to the grade's max
const levelOf = (value, max) => (max > 0 ? Math.min(5, Math.max(1, Math.ceil(5 * value / max))) : 5);

// Both enchant requests send 1-based slot numbers.
function lockSlots(b) {
    const slots = b.lock_slot_numbers;
    return new Set(Array.isArray(slots) ? slots.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= SLOTS).map(n => n - 1) : []);
}

function roll(row, itemId, locked) {
    const t = tables();
    const part = t.part[row.MasterEquipmentId] || 1;
    const list = clone(row.enchantList && row.enchantList.length ? row.enchantList : []);
    while (list.length < SLOTS) list.push({ currentType: 0, currentValue: 0, currentMaxValue: 0, alterType: 0, alterValue: 0, alterMaxValue: 0 });
    const used = new Set();
    for (let i = 0; i < SLOTS; i++) {
        if (locked.has(i) && list[i].currentType) {
            list[i].alterType = list[i].currentType; list[i].alterValue = list[i].currentValue; list[i].alterMaxValue = list[i].currentMaxValue;
            used.add(list[i].currentType);
        }
    }
    const grades = [];
    for (let i = 0; i < SLOTS; i++) {
        if (locked.has(i) && list[i].currentType) { grades.push(0); continue; }
        // Choose a grade. If the grade/part has no effect left that is not already attached, use another grade
        const weights = { ...GRADE_WEIGHT[bookKind(itemId)] };
        let grade = 0, cands = [];
        while (Object.keys(weights).length) {
            grade = pickWeighted(weights);
            cands = (t.range[grade + '|' + part] || []).filter((c) => !used.has(c.type));
            if (cands.length) break;
            delete weights[grade];
        }
        if (!cands.length) { list[i].alterType = 0; list[i].alterValue = 0; list[i].alterMaxValue = 0; grades.push(0); continue; }
        const c = cands[Math.floor(Math.random() * cands.length)];
        used.add(c.type);
        list[i].alterType = c.type; list[i].alterValue = randInt(c.min, c.max); list[i].alterMaxValue = c.max;
        grades.push(grade);
    }
    const out = clone(row);
    out.enchantList = list;
    out.previewEnchantId = t.book[itemId].enchantId;
    return out;
}
// Whether the conditional enchant is satisfied (any unlocked slot has a wished effect with scale >= wish_level)
function satisfied(row, locked, wishTypes, wishLevel) {
    return row.enchantList.some((e, i) => !locked.has(i) && e.alterType && (!wishTypes.length || wishTypes.includes(e.alterType)) && levelOf(e.alterValue, e.alterMaxValue) >= wishLevel);
}
// Adopt the candidates
function fix(row) {
    const out = clone(row);
    out.enchantList = (out.enchantList || []).map((e) => (e.alterType
        ? { currentType: e.alterType, currentValue: e.alterValue, currentMaxValue: e.alterMaxValue, alterType: 0, alterValue: 0, alterMaxValue: 0 }
        : { ...e, alterType: 0, alterValue: 0, alterMaxValue: 0 }));
    out.currentEnchantId = out.previewEnchantId || out.currentEnchantId;
    out.previewEnchantId = null;
    const blank = (type) => ({ type, Hp: 0, PhysicalAttack: 0, PhysicalDefence: 0, MagicalAttack: 0, MagicalDefence: 0, Technique: 0, PhysicalAndMagicalAttack: 0 });
    const flat = blank(2), pct = blank(3);
    for (const e of out.enchantList) {
        if (e.currentType >= 1 && e.currentType <= 5) flat[STATUS_KEY[e.currentType]] += e.currentValue;
        else if (e.currentType >= 6 && e.currentType <= 10) pct[STATUS_KEY[e.currentType - 5]] += e.currentValue;
    }
    out.statusList = [(row.statusList || [])[0] || blank(1), flat, pct];
    return out;
}

const equipmentRow = (id) => items().equipmentRows().find((e) => String(e.Id) === String(id)) || null;
function save(row) {
    const s = state.load();
    s.equipPatch = s.equipPatch || {};
    const k = String(row.Id);
    s.equipPatch[k] = { ...(s.equipPatch[k] || {}), currentEnchantId: row.currentEnchantId, previewEnchantId: row.previewEnchantId, enchantList: row.enchantList, statusList: row.statusList };
    state.save();
}
// Cost per attempt (1 book + gold)
function costOf(itemId) {
    const need = { [itemId]: 1 };
    for (const [id, n] of Object.entries(tables().cost[String(tables().rarity[itemId] || 4)] || {})) need[id] = (need[id] || 0) + n;
    return need;
}
function check(row, itemId) {
    const b = tables().book[itemId];
    if (!row) return L('装備が見つかりません', 'Equipment not found');
    if (!b) return L('エンチャント書ではありません: ', 'Not an enchant book: ') + itemId;
    const part = tables().part[row.MasterEquipmentId] || 0;
    if (b.part && b.part !== part) return L('この装備の部位には使えない書です: ', 'This book cannot be used on this equipment slot: ') + itemId;
    return null;
}
const ownerRow = (row) => (row.OwnerCharacterId ? items().charRow(row.OwnerCharacterId) : null);

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const fail = (res, ep, msg) => { console.log(ep + ':', msg); return res.status(400).json({ error: msg }); };

    app.all('/v1/baggage/enchantEquipmentStart', (req, res) => {
        const b = body(req);
        const row = equipmentRow(b.targetEquipmentUserId);
        const err = check(row, b.enchantItemMasterId);
        if (err) return fail(res, 'enchantEquipmentStart', err);
        const need = costOf(b.enchantItemMasterId);
        const used = inventory.consume(need);
        if (used.error) return fail(res, 'enchantEquipmentStart', used.error);
        const out = roll(row, b.enchantItemMasterId, lockSlots(b));
        save(out);
        console.log(`enchantEquipmentStart: ${row.MasterEquipmentId} ${b.enchantItemMasterId} → ${out.enchantList.map((e) => e.alterType + ':' + e.alterValue + '/' + e.alterMaxValue).join(' ')}`);
        const cost = {}; for (const [id, n] of Object.entries(need)) cost[id] = { sheet_type: 1, master_id: id, amount: n };
        res.json({ result: { cost_items: cost, targetEquipment: equipmentRow(row.Id), player_all_asset: { AllItemList: Object.keys(need).map(inventory.itemRow) }, MissionProgressList: [], limited_mission_progress_list: [] } });
    });

    app.all('/v1/baggage/enchantEquipmentFix', (req, res) => {
        const b = body(req);
        const row = equipmentRow(b.targetEquipmentUserId);
        if (!row) return fail(res, 'enchantEquipmentFix', L('装備が見つかりません: ', 'Equipment not found: ') + b.targetEquipmentUserId);
        if (!row.previewEnchantId) return fail(res, 'enchantEquipmentFix', L('確定する候補がありません', 'No candidate to confirm'));
        const out = fix(row);
        save(out);
        const now = equipmentRow(row.Id);
        console.log(`enchantEquipmentFix: ${row.MasterEquipmentId} ${now.currentEnchantId} → ${now.enchantList.map((e) => e.currentType + ':' + e.currentValue).join(' ')}`);
        res.json({ result: { main_character: ownerRow(now), targetEquipment: now, MissionProgressList: [], limited_mission_progress_list: [] } });
    });

    app.all('/v1/baggage/enchant_equipment_start_bulk', (req, res) => {
        const b = body(req);
        const itemId = b.enchant_item_master_id;
        const row = equipmentRow(b.target_equipment_user_id);
        const err = check(row, itemId);
        if (err) return fail(res, 'enchant_equipment_start_bulk', err);
        const locked = lockSlots(b);
        const wishTypes = (b.wish_type_list || []).map(Number).filter(Boolean);
        const wishLevel = Number(b.wish_level) || 1;
        const max = Math.max(1, Number(b.enchant_count) || 1);
        const one = costOf(itemId);
        // Only run as many times as affordable
        const affordable = Math.min(...Object.entries(one).map(([id, n]) => Math.floor((Number(inventory.amount(id)) || 0) / n)));
        if (affordable < 1) return fail(res, 'enchant_equipment_start_bulk', L('書かゴールドが足りません', 'Not enough books or gold'));
        let out = row, count = 0, ok = false;
        while (count < Math.min(max, affordable) && !ok) {
            out = roll(row, itemId, locked);
            count++;
            ok = satisfied(out, locked, wishTypes, wishLevel);
        }
        const need = {}; for (const [id, n] of Object.entries(one)) need[id] = n * count;
        const used = inventory.consume(need);
        if (used.error) return fail(res, 'enchant_equipment_start_bulk', used.error);
        save(out);
        console.log(`enchant_equipment_start_bulk: ${row.MasterEquipmentId} ${itemId} ${count}${L(' 回', ' times')}${ok ? L('(条件を満たした)', ' (requested result reached)') : ''} → ${out.enchantList.map((e) => e.alterType + ':' + e.alterValue + '/' + e.alterMaxValue).join(' ')}`);
        res.json({ result: { cost_items: Object.entries(need).map(([id, n]) => ({ sheet_type: 1, master_id: id, amount: n })), targetEquipment: equipmentRow(row.Id), player_all_asset: { AllItemList: Object.keys(need).map(inventory.itemRow) }, enchant_count: count, as_requested: ok, MissionProgressList: [], limited_mission_progress_list: [] } });
    });
};

module.exports.roll = roll;
module.exports.fix = fix;
module.exports.levelOf = levelOf;
