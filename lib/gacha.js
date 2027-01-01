// Endpoints for gacha, character stories and user data (load_user_data).
// Draws follow the probabilities of the rate tables taken from the real server (data/gacha_providing*.json).
// Newly obtained characters are recorded in lib/state.js's save file and reflected in load_user_data.
//
// New characters' stats (StatusList) are computed from the master data CSV (data/master_csv/) (lib/master.js).
// The formula was confirmed to match the real data of all 102 owned characters.
//
// Known simplifications:
//  - new characters get only their initial skill (other slots empty). Support characters get no skills
//  - combat power (TotalBattlePower / CharaBattlePower) uses the formula in lib/battle_power.js
//  - duplicates give fragments (FragmentCount in Character.csv); new characters give a bonus (20 fragments, 50 free gems, join reward). Per-button bonuses (bonus_reward) are granted too
//  - guaranteed slots are detected from the button/gacha names "SSR… guaranteed" / "SR or higher… guaranteed" (if not met, the last slot is redrawn)
//  - costs (gems, tickets) are consumed in lib/inventory.js. Paid gems are deducted from the free balance
//  - except for free gachas with no roll limit (is_free and max_roll_number >= UNLIMITED_ROLLS), which consume nothing
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const crypto = require('crypto');
const state = require('./state');
const masterData = require('./master');
const breakLimit = require('./breaklimit');
const classUp = require('./classup');
const inventory = require('./inventory');

const ROOT = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/^﻿/, ''));
const clone = (o) => JSON.parse(JSON.stringify(o));

const collab = require('./collab_gacha');
const cache = {};
const cached = (key, fn) => (key in cache ? cache[key] : (cache[key] = fn()));

// ---- base data ----
const baseUser = () => cached('baseUser', () => readJson('public/v1/user/load_user_data.json'));
const master = () => cached('master', () => {
    const g = collab.extend(collab.readGacha(path.join(ROOT, 'public/v1/master/load_master_data.json')).data.result.master_gacha);
    return {
        tableByGachaId: Object.fromEntries(g.gacha_base_info.map((x) => [x.gacha_id, x.first_table_id])),
        buttonById: Object.fromEntries(g.gacha_button_setting.map((x) => [x.button_id, x])),
        detail: g.gacha_detail_info,
        groupById: Object.fromEntries(g.gacha_group.map((x) => [x.gacha_group_id, x])),
        settings: g.gacha_group_setting
    };
});

// ---- Free gacha with no roll limit ----
// A gacha with is_free and max_roll_number >= UNLIMITED_ROLLS (Sp00039, the pre-shutdown free 10-pull gacha in this repository's master data)
// does not consume its button cost (a dedicated ticket). In case the client decides whether the button can be pressed from the ticket count,
// the player always keeps at least one of that ticket.
// Its roll counts are always reported to the client as 0 (today 0), so the roll limit and daily limit never block it.
// (With max_roll_number 0 the client treats the gacha as used up and hides it from the gacha screen.)
const UNLIMITED_ROLLS = 999999;
const unlimitedFree = (groupId) => { const g = master().groupById[groupId]; return !!(g && g.is_free && Number(g.max_roll_number) >= UNLIMITED_ROLLS); };
function keepFreeTickets() {
    const m = master();
    for (const s of m.settings || []) {
        if (!unlimitedFree(s.gacha_group_id)) continue;
        for (const d of (m.detail || []).filter((x) => x.gacha_id === s.gacha_id)) {
            const price = (m.buttonById[d.button_setting] || {}).price;
            if (price && price.amount > 0 && price.master_id !== 'Item_Stone_Free' && price.master_id !== 'Item_Stone_Paid') {
                const have = inventory.amount(price.master_id);
                if (have < price.amount) inventory.add(price.master_id, price.amount - have);
            }
        }
    }
}
const providing = () => cached('providing', () => ({
    ratio: readJson('data/gacha_providing.json'),
    selectPick: readJson('data/gacha_providing_select_pick.json')
}));
const tableItems = (tableId) => {
    const p = providing();
    if (tableId === collab.table) return collabRates().result.master_gacha.providing_ratio_item;
    const t = (tableId.startsWith('First_SelectPick') ? p.selectPick : p.ratio)[tableId];
    return t ? t.result.master_gacha.providing_ratio_item : null;
};
// Template taken from the real server's responses (HAR)
const tpl = (name) => cached('tpl:' + name, () => readJson('data/gacha/' + name));

// ---- characters ----
// If the 9th character of the ID (index 8 from 0) is 1 it is a main, 2 a support (rule seen in the real data of 102 owned characters)
const isMain = (id) => id[8] === '1';
const nowSec = () => Math.floor(Date.now() / 1000);

function ownedIds() {
    const cl = baseUser().result.CharacterList;
    const s = state.load();
    return new Set([...cl.mainCharacterList, ...cl.supportCharacterList, ...s.mainCharacters, ...s.supportCharacters].map((c) => c.master_character_id));
}

const kindList = (main) => (main ? baseUser().result.CharacterList.mainCharacterList : baseUser().result.CharacterList.supportCharacterList);

// Memory book bonus ratios: determined by faction type for mains and support type for supports (looked up from owned characters' real data)
function memoryBookFor(info) {
    return cached('mb:' + (info.isMain ? 'F' + info.forceType : 'S' + info.supportType), () => {
        const hit = kindList(info.isMain).find((c) => {
            const i = masterData.characterInfo(c.master_character_id);
            return i && (info.isMain ? i.forceType === info.forceType : i.supportType === info.supportType);
        });
        return hit ? clone(hit.StatusList.MemoryBookStatusPercent) : masterData.zeroStat();
    });
}

// Create a newly obtained character (level 1, limit break 3, no bonuses). For mains, also return the initial skill rows
function makeCharacter(id) {
    const info = masterData.characterInfo(id);
    const main = info ? info.isMain : isMain(id);
    const c = clone(kindList(main)[0]); // Use the same field shape as owned characters
    const accountId = baseUser().result.UserData.id;
    c.id = state.newId();
    c.player_account_id = accountId;
    c.master_character_id = id;
    c.level = 1;
    c.exp = 0;
    c.break_limit = 3;
    c.favorability_level = 1;
    c.favorability_exp = 0;
    c.class_level = 0;
    c.is_new = true;
    c.battle_join_count = 0;
    c.DateOfAcquisition = nowSec();
    if (info) {
        c.master_status_code = info.code;
        const mb = memoryBookFor(info);
        const r = masterData.computeStats(info, c.level, c.break_limit, masterData.STATS.map((k) => mb[k]));
        const sl = c.StatusList;
        Object.keys(sl).forEach((part) => { sl[part] = masterData.zeroStat(); });
        sl.TotalStatus = r.total;
        sl.CharacterLevelStatus = r.levelPart;
        sl.CurrentBreakLimitStatus = r.breakPart;
        sl.MemoryBookStatusPercent = mb;
        if ('total_base_status' in sl) sl.total_base_status = Object.fromEntries(Object.keys(r.levelPart).map((k) => [k, r.levelPart[k] + r.breakPart[k]]));
    }
    if (main) {
        c.AdditionalStatus = masterData.zeroStat();
    } else {
        c.additional_status = masterData.zeroStat();
        c.LinkedCharacterType = 0;
        c.LinkedCharacterId = '';
        c.additional_link_soldier_type_list = [];
    }
    // The combat power formula is in lib/battle_power.js (for mains, the initial skill cost is included)
    const battlePower = require('./battle_power');
    if (info) {
        if (main) c.TotalBattlePower = battlePower.newMainPower(c, [info.initialSkillId]);
        else c.CharaBattlePower = battlePower.supportPower(c);
    }
    // Mains have 3 skill slots (initial skill + 2 empty)
    const skills = main ? [info ? info.initialSkillId : '', '', ''].map((sid) => ({ id: state.newId(), player_account_id: accountId, master_character_id: id, master_skill_id: sid })) : [];
    return { character: c, skills, isMain: main };
}

// Raise affection to at least the given level. Only characters below it are recomputed (affection, exp, stats) and returned
// (the affection bonus goes into the "flat addition" of the final value calculation. For supports it also goes into total_base_status)
function withMinFavorability(c, level) {
    if (!level || c.favorability_level >= level) return c;
    const info = masterData.characterInfo(c.master_character_id);
    if (!info) return c;
    const out = clone(c);
    const sl = out.StatusList;
    const bonus = masterData.favorabilityBonus(info.id, level);
    out.favorability_level = level;
    out.favorability_exp = masterData.favoriteExp(level);
    sl.FavorabilityStatus = bonus;
    masterData.STATS.forEach((k) => {
        const part = (name) => (sl[name] && sl[name][k]) || 0;
        const flat = part('TrainingBoardStatusValue') + bonus[k] + part('ClassUpStatus') + part('TenmeiMasteryEnhancementUpStatus');
        const pct = part('MemoryBookStatusPercent') + part('TrainingBoardStatusPercent') + part('MasterRankStatusPercent') + part('LegendMasteryPercent') + part('LegendMasteryStatusPercent');
        sl.TotalStatus[k] = Math.floor(((sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + flat) * (100 + pct) + 50) / 100);
        if (sl.total_base_status) sl.total_base_status[k] = sl.CharacterLevelStatus[k] + sl.CurrentBreakLimitStatus[k] + bonus[k] + part('ClassUpStatus') + part('TrainingBoardStatusValue');
    });
    return require('./battle_power').updateRowPower(c, out, info.isMain); // The combat power formula is in lib/battle_power.js
}


// ---- sort "acquisition order" by name ----
// The game's character list has no button to sort by name. So each character's acquisition time (DateOfAcquisition) is reassigned to follow kana order of names.
// Then the list's "acquisition order" becomes name order as is (switching ascending/descending also works as is).
// To disable, write {"acquisitionOrderByName": false} in data/config.json (lib/config.js reloads it, so no restart is needed).
const NAME_ORDER_BASE = 1700000000; // Base time for the reassigned acquisition times (November 2023; advanced by 60 seconds per character)
// Name comparison. The Android build's Node (nodejs-mobile) has no Intl, so fall back to a simple comparison
// that ignores punctuation/spaces and compares digit runs as numbers
const NAME_PUNCT = /[\s\u3000・、。,.!?！？~〜ー\-―…「」『』()（）\[\]【】:：'"]/g;
function simpleNameCompare(a, b) {
    const split = (s) => String(s).replace(NAME_PUNCT, '').match(/\d+|\D+/g) || [];
    const x = split(a), y = split(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const nx = /^\d/.test(x[i]) && /^\d/.test(y[i]);
        const d = nx ? Number(x[i]) - Number(y[i]) : (x[i] < y[i] ? -1 : x[i] > y[i] ? 1 : 0);
        if (d) return d;
    }
    return x.length - y.length;
}
function nameOrderedAcquisition(characterList) {
    if (require('./config').get('acquisitionOrderByName') === false) return characterList;
    const nameOf = (c) => { try { const row = masterData.tables().chars[c.master_character_id]; return row ? String(row[2]) : ''; } catch (e) { return ''; } };
    const coll = typeof Intl !== 'undefined' ? new Intl.Collator('ja', { numeric: true, ignorePunctuation: true }) : { compare: simpleNameCompare };
    const all = [];
    for (const key of ['mainCharacterList', 'supportCharacterList']) (characterList[key] || []).forEach((c, i) => all.push({ key, i, name: nameOf(c), id: String(c.master_character_id) }));
    // By name -> within the same name (costume variants), by character ID
    all.sort((a, b) => coll.compare(a.name, b.name) || a.id.localeCompare(b.id));
    const out = { ...characterList };
    for (const key of ['mainCharacterList', 'supportCharacterList']) out[key] = (characterList[key] || []).slice();
    all.forEach((x, rank) => { out[x.key][x.i] = { ...out[x.key][x.i], DateOfAcquisition: NAME_ORDER_BASE + rank * 60 }; });
    return out;
}

// ---- gacha history (gacha/list) ----
const jstDayStart = () => Math.floor((nowSec() + 9 * 3600) / 86400) * 86400 - 9 * 3600;

function buildList() {
    const base = clone(tpl('list_0.json').result);
    const s = state.load();
    const day = jstDayStart();
    const groups = base.UserAssetGachaGroupList.filter((g) => !s.gachaHistory[g.gachaGroupId]).concat(Object.values(clone(s.gachaHistory)));
    groups.forEach((g) => g.gachaList.forEach((gl) => gl.buttonList.forEach((b) => {
        if (b.lastUpdateTime < day) b.dailyCount = 0; // Reset the daily count when the date changes
        if (unlimitedFree(g.gachaGroupId)) { b.totalCount = 0; b.dailyCount = 0; } // free gacha with no roll limit
    })));
    base.UserAssetGachaGroupList = groups;
    base.UserAssetSelectPickCharacterList = base.UserAssetSelectPickCharacterList
        .filter((c) => !s.selectPick[c.gacha_group_id])
        .concat(Object.entries(s.selectPick).flatMap(([group, ids]) => ids.map((id) => ({ gacha_group_id: group, master_character_id: id, select_pick_reset_count: (s.selectPickReset || {})[group] || 0 }))));
    return base;
}

function recordHistory(groupId, gachaId, appearNumber, buttonId) {
    const s = state.load();
    const day = jstDayStart();
    const g = s.gachaHistory[groupId] || (s.gachaHistory[groupId] = { gachaGroupId: groupId, lastGachaId: gachaId, gachaList: [], selectPickResetCount: 0 });
    g.lastGachaId = gachaId;
    let gl = g.gachaList.find((x) => x.gachaId === gachaId);
    if (!gl) g.gachaList.push((gl = { gachaId, appearNumber, buttonList: [] }));
    let b = gl.buttonList.find((x) => x.buttonId === buttonId);
    if (!b) gl.buttonList.push((b = { buttonId, totalCount: 0, dailyCount: 0, lastUpdateTime: 0 }));
    if (b.lastUpdateTime < day) b.dailyCount = 0;
    b.totalCount += 1;
    b.dailyCount += 1;
    b.lastUpdateTime = nowSec();
}

// ---- draws ----
// data/gacha_force.json: with {"enabled": true, "rarities": ["4"]}, only characters of that rarity appear (R=2, SR=3, SSR=4, MSSR=6). Reloaded every time, so no restart is needed
function forcedItems(items) {
    let cfg = null;
    try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'gacha_force.json'), 'utf8')); } catch (e) { return items; }
    if (!cfg || !cfg.enabled) return items;
    const want = (cfg.rarities || ['4']).map(String);
    const sub = items.filter((it) => {
        const f = it.item_format;
        const info = f && f.sheet_type === 2 ? masterData.characterInfo(f.master_id) : null;
        return info && want.includes(String(info.rarity));
    });
    return sub.length ? sub : items;
}

function alwaysNew() {
    try { const c = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'gacha_force.json'), 'utf8')); return !!(c && c.enabled && c.alwaysNew); } catch (e) { return false; }
}

// Guaranteed rarity (3 = SSR, 2 = SR or higher). Only when written in the name/description
function guaranteedRarity(buttonId, group) {
    const text = [buttonId, group && group.name, group && group.description].filter(Boolean).join(' ');
    if (/SSR[^@\s]{0,6}確定/.test(text)) return 3;
    if (/SR以上[^@\s]{0,6}確定/.test(text)) return 2;
    return 0;
}
// Tens digit of the rate display category (gacha_display_parts_type): 1 = R, 2 = SR, 3 = SSR
function rarityOf(items, f) {
    const it = items.find((x) => x.item_format === f || (x.item_format.master_id === f.master_id && x.item_format.sheet_type === f.sheet_type));
    return it ? Math.floor(Number(it.gacha_display_parts_type) / 10) : 0;
}

function draw(items, n) {
    items = forcedItems(items);
    const total = items.reduce((a, it) => a + Number(it.providing_ratio), 0);
    const out = [];
    for (let i = 0; i < n; i++) {
        let r = Math.random() * total;
        let pick = items[items.length - 1];
        for (const it of items) {
            r -= Number(it.providing_ratio);
            if (r < 0) { pick = it; break; }
        }
        out.push(pick.item_format);
    }
    return out;
}

const pendingPayments = {}; // paymentId -> result (returned by update_use_currency)

function roll(req, res) {
    const b = req.body || {};
    const m = master();
    const tableId = m.tableByGachaId[b.gachaId] || (b.gachaGroupId ? `First_${b.gachaGroupId}_01` : '');
    const items = tableId ? tableItems(tableId) : null;
    if (!items) {
        console.log(L('gacha: 排出の一覧がありません', 'gacha: no lineup data for'), b.gachaGroupId, b.gachaId, L('(テーブル', '(table'), tableId + ')');
        return require('./api_fallback').reply(req, res, 'missing lineup');
    }
    const button = m.buttonById[b.buttonId];
    const count = (button && button.roll_number) || Number(b.tryRollCount) || 1;
    // Cost (gems, tickets, friend points). Paid gems are deducted from the free balance
    // Free gachas with no roll limit consume nothing (see unlimitedFree above)
    const free = unlimitedFree(b.gachaGroupId);
    const price = free ? null : button && button.price;
    const payId = price && price.amount > 0 ? (price.master_id === 'Item_Stone_Paid' ? 'Item_Stone_Free' : price.master_id) : null;
    if (free) keepFreeTickets();
    if (payId) {
        const paid = inventory.consume({ [payId]: price.amount });
        if (paid.error) { console.log('gacha:', paid.error); return res.status(400).json({ error: paid.error }); }
    }
    const drawn = draw(items, count);
    // Guaranteed slot: if the button name, button description or gacha name says "SSR… guaranteed" / "SR or higher… guaranteed" and no character meets it, redraw the last slot under that condition
    const detailRow = (m.detail || []).find((d) => d.gacha_id === b.gachaId && d.button_setting === b.buttonId);
    const need = guaranteedRarity([b.buttonId, detailRow && detailRow.button_sales_text].filter(Boolean).join(' '), m.groupById[b.gachaGroupId]);
    if (need && count > 1 && !drawn.some((f) => rarityOf(items, f) >= need)) {
        const pool = items.filter((it) => rarityOf(items, it.item_format) >= need);
        if (pool.length) { drawn[drawn.length - 1] = draw(pool, 1)[0]; console.log(L(`gacha: 確定枠(レア度 ${need} 以上)で最後の 1 枠を引き直し`, `gacha: re-drew the last slot for the guarantee (rarity ${need}+)`)); }
    }

    // Organize results (save new characters)
    const owned = ownedIds();
    const s = state.load();
    const newMain = [];
    const newSupport = [];
    const newSkills = [];
    let pickup = false;
    const gained = [], bonus = [];
    const emissions = drawn.map((f) => {
        let isNew = false;
        if (f.sheet_type === 2 && !owned.has(f.master_id)) {
            isNew = true;
            owned.add(f.master_id);
            const made = makeCharacter(f.master_id);
            (made.isMain ? newMain : newSupport).push(made.character);
            (made.isMain ? s.mainCharacters : s.supportCharacters).push(made.character);
            newSkills.push(...made.skills);
            if (made.skills[0] && made.skills[0].master_skill_id) s.skillRows.push(made.skills[0]);
        }
        // Owned characters give fragments (FragmentCount in Character.csv); new characters give a bonus (20 fragments, 50 free gems)
        if (f.sheet_type === 2 && !isNew) { const d = inventory.duplicateFragment(f.master_id); if (d) gained.push({ sheet_type: 1, master_id: d.id, amount: d.amount }); }
        if (f.sheet_type === 2 && isNew) bonus.push(...inventory.newCharacterBonus(f.master_id));
        if (f.sheet_type !== 2) gained.push({ sheet_type: f.sheet_type, master_id: f.master_id, amount: f.amount || 1 });
        const hit = items.find((it) => it.item_format.master_id === f.master_id);
        if (hit && hit.is_pickup) pickup = true;
        // For checking the effect: with "alwaysNew": true in gacha_force.json, return "new" even when owned (saved content does not change)
        return { SheetType: f.sheet_type, ItemId: f.master_id, Value: f.amount || 1, IsNew: isNew || (f.sheet_type === 2 && alwaysNew()), EquipmentUserAssetId: null };
    });
    recordHistory(b.gachaGroupId, b.gachaId, b.appearNumber || 1, b.buttonId);
    require('./mission').onGacha(b.gachaGroupId, 1); // Gacha missions
    state.save();

    // Per-button bonus (bonus_reward in gacha_detail_info, e.g. medals)
    const detail = (m.detail || []).find((d) => d.gacha_id === b.gachaId && d.button_setting === b.buttonId);
    if (detail) bonus.push(...(detail.bonus_reward || []));
    const gainAcc = inventory.grant(gained).acc;
    const bonusList = require('./reward').merge(bonus);
    const bonusAcc = inventory.grant(bonusList).acc;
    const twoStep = !!(price && price.master_id === 'Item_Stone_Free' && price.amount > 0);

    const result = clone(tpl(twoStep ? 'use_currency_SelectPick00232.json' : 'roll_Sp00039.json').result);
    result.player_all_asset = { ...inventory.assetOf(gainAcc, payId && payId !== 'Item_Stone_Free' ? [payId] : []), MainCharacter: newMain, MainCharacterSkill: newSkills };
    if (!result.player_all_asset.AllItemList) result.player_all_asset.AllItemList = [];
    if (newSupport.length) result.player_all_asset.SupportCharacter = newSupport;
    result.bonus_player_all_asset = { AllItemList: inventory.assetOf(bonusAcc).AllItemList || [] };
    result.CurrentGachaInfo = { GachaGroupId: b.gachaGroupId, GachaId: b.gachaId, ButtonId: b.buttonId, TryRollCount: count, AppearNumber: b.appearNumber || 1 };
    result.BonusList = bonusList;
    result.GachaEmisions = { GachaEmissions: emissions, IsContainsPickUpCharacter: pickup };
    result.UserAssetGachaGroupList = buildList().UserAssetGachaGroupList;
    result.UserAssetBoxGachaGroupList = null;
    result.isGachaPeriod = true;
    Object.assign(result, require('./mission').progressLists());
    result.freeStoneBalance = inventory.stones();
    console.log(`gacha: ${b.gachaGroupId}/${b.gachaId} x${count} (${L('テーブル', 'table')} ${tableId}) ${L('新しいキャラ', 'new chars')}: ${newMain.length + newSupport.length}`);

    if (!twoStep) return res.json({ result });

    // When drawing with gems, return "payment start" first and the result in the following update_use_currency (same flow as the real server)
    const paymentId = crypto.randomUUID();
    const created = new Date().toISOString().replace('Z', '000Z');
    const unprocessed = [{
        Id: Math.floor(Math.random() * 1e8) + 1e8, DmmXgPaymentId: paymentId, PlayerId: baseUser().result.UserData.id, Status: 0, ProductCategory: 2, ExchangeCount: 1,
        PurchaseActionType: 'GachaRoll', PurchaseActionId1: b.buttonId, PurchaseActionId2: b.gachaGroupId, PurchaseActionId3: b.gachaId, PurchaseActionId4: String(b.appearNumber || 1),
        PaidWith: null, CreatedAt: created, UpdatedAt: created
    }];
    result.paymentId = paymentId;
    result.status = 'complete';
    result.unprocessedList = unprocessed;
    pendingPayments[paymentId] = { result };
    const start = clone(tpl('roll_SelectPick00232.json'));
    start.result.paymentId = paymentId;
    start.result.status = 'start';
    start.result.freeStoneBalance = inventory.stones();
    start.result.unprocessedList = unprocessed;
    res.json(start);
}

// ---- registration ----
// User data (load_user_data result): the base data with saved changes overlaid. Also used for update_character_info (lib/legend_mastery.js)
function userResult() {
    require('./inventory').openHeldTickets();
    const base = baseUser();
    const s = state.load();
    const cl = base.result.CharacterList;
    const known = new Set(base.result.UserCharacterStoryList.map((x) => x.MasterCharacterId + '|' + x.StoryId));
    const overlaid = {
        ...base.result,
        UserData: { ...base.result.UserData, ...state.profile() },
        FavoriteUserCharacter: Array.isArray(s.favorites) ? s.favorites : base.result.FavoriteUserCharacter,
        CharacterList: nameOrderedAcquisition({
            ...cl,
            mainCharacterList: cl.mainCharacterList.concat(s.mainCharacters).map((c) => withMinFavorability(classUp.apply(breakLimit.apply(c)), s.minFavorability)),
            supportCharacterList: cl.supportCharacterList.concat(s.supportCharacters).map((c) => withMinFavorability(classUp.apply(breakLimit.apply(c)), s.minFavorability))
        }),
        SetSkillList: base.result.SetSkillList.concat(s.skillRows),
        UserCharacterStoryList: base.result.UserCharacterStoryList.concat(s.storyRead.filter((x) => !known.has(x.MasterCharacterId + '|' + x.StoryId)))
    };
    // Overlay item counts (admin grants, engage consumption) and engaged characters / upgraded skills
    // Finally overlay read flags, auto-sell, locks and confirmations (lib/simple_apis.js)
    // Also overlay quest clear counts, stamina, rank (lib/quest.js) and login bonuses (lib/present.js), legend mastery levels (lib/legend_mastery.js) and the master rank (lib/master_rank.js)
    return require('./master_rank').overlay(require('./legend_mastery').overlay(require('./training').overlay(require('./growth').overlay(require('./mission').overlay(require('./present').overlay(require('./quest').overlay(require('./simple_apis').overlay(require('./mypage_unlock').overlay(require('./engage').overlay(overlaid))))))))));
}

module.exports = function register(app) {
    app.all('/v1/gacha/list', (req, res) => res.json({ result: buildList() }));

    app.all('/v1/gacha/select_character', (req, res) => {
        const groupId = req.body && req.body.gacha_group_id;
        const list = (req.body && req.body.master_character_id_list) || [];
        state.load().selectPick[groupId] = list;
        state.save();
        res.json({ result: { gacha_group_id: groupId, user_select_character_list: list, select_pick_reset_count: 0 } });
    });

    app.all('/v1/gacha/roll', roll);

    // Result of a gem gacha. If the payment ID does not match, pass on to the previous handler
    app.all('/v1/payment/update_use_currency', (req, res, next) => {
        const id = req.body && req.body.paymentId;
        if (id && pendingPayments[id]) {
            const p = pendingPayments[id];
            delete pendingPayments[id];
            return res.json({ result: p.result });
        }
        next();
    });

    // Character story read: record it and reflect it in load_user_data
    app.post('/v1/story/read', (req, res) => {
        const b = req.body || {};
        const s = state.load();
        let story = s.storyRead.find((x) => x.MasterCharacterId === b.MasterCharacterId && x.StoryId === b.MasterStoryId);
        if (!story) {
            story = { Id: state.newId(), PlayerAccountId: b.PlayerAccountId, MasterCharacterId: b.MasterCharacterId, StoryId: b.MasterStoryId, IsRead: true, IsConfirmed: true };
            s.storyRead.push(story);
            state.save();
        }
        res.json({ result: { CharacterStory: story, player_all_asset: [], limited_mission_progress_list: [] } });
    });

    // User data: return the base data with saved changes overlaid
    app.all('/v1/user/load_user_data', (req, res) => {
        keepFreeTickets(); // ticket for the free gacha with no roll limit
        res.json({ ...baseUser(), result: userResult() });
    });
};

function collabRates() {
    return cached('collabRates', () => collab.rates(providing().ratio[collab.source]));
}
module.exports.collabRates = collabRates;
module.exports.buildList = buildList;
module.exports.userResult = userResult;
// for tests
module.exports.makeCharacter = makeCharacter;
module.exports.ownedIds = ownedIds;
// Row of an owned character (base data + those added on this server). null if none
module.exports.findCharacter = (id) => {
    const cl = baseUser().result.CharacterList;
    const s = state.load();
    return [...cl.mainCharacterList, ...cl.supportCharacterList, ...s.mainCharacters, ...s.supportCharacters].find((c) => c.master_character_id === id) || null;
};
module.exports.baseCounts = () => ({ main: baseUser().result.CharacterList.mainCharacterList.length, support: baseUser().result.CharacterList.supportCharacterList.length });
module.exports.withMinFavorability = withMinFavorability;
