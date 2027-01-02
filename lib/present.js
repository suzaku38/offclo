// Login bonuses, present box, stamina recovery. (Missions are in lib/mission.js)
//   POST /v1/login_bonus/receive        advance and grant one day of each active login bonus not yet received today
//                                       (period in LoginBonus/LoginBonusList.csv, days in LoginBonusSetting.csv -> reward ID. After the last day it returns to day 1)
//   GET  /v1/present/list               state.presents (unclaimed) and receipt history (records + those received on this server)
//   POST /v1/present/receive            { presentIdList }
//   POST /v1/present/receive_bulk       all of them
//   POST /v1/user/recover_stamina       { RecoveryItemType: 'Item'(SR, +50)/ 'ItemLow'(R, +10)/ 'Gem', recover_count }
//                                       recovery amounts are in Item/ToolList.csv. Gems use GroundRule/StoneRecovery.csv (cost and recovery per use count of the day)
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const inventory = require('./inventory');
const reward = require('./reward');
const replay = require('./replay');

const ROOT = path.join(__dirname, '..');
const shop = () => require('./shop');
const clone = (o) => JSON.parse(JSON.stringify(o));
let baseCache = null;
const baseUser = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result);
const nowSec = () => Math.floor(Date.now() / 1000);
const JST = 9 * 3600;
const dayStart = (t) => Math.floor((t + JST) / 86400) * 86400 - JST; // Midnight JST (seconds)
const today = () => new Date((nowSec() + JST) * 1000).toISOString().slice(0, 10);

let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => shop().readTable(f);
    const groups = T('LoginBonus/LoginBonusList.csv');
    const days = {}; for (const r of T('LoginBonus/LoginBonusSetting.csv')) (days[r.LoginBonusGroupId] = days[r.LoginBonusGroupId] || []).push({ day: Number(r.AppearNumber), rewardId: r.RewardId });
    for (const k of Object.keys(days)) days[k].sort((a, b) => a.day - b.day);
    const tool = {}; for (const r of T('Item/ToolList.csv')) tool[r.ItemId] = Number(r.EffectValue) || 0;
    cache = { groups, days, tool };
    return cache;
}
const parseDate = (s) => inventory.parseJst(s);

// ---- login bonuses ----
function loginBonusRows() {
    const s = state.load();
    const saved = s.loginBonus || {};
    const base = baseUser().UserLoginBonusList || [];
    const ids = new Set([...base.map((x) => x.login_bonus_group_id), ...Object.keys(saved)]);
    return [...ids].map((id) => saved[id] || base.find((x) => x.login_bonus_group_id === id));
}
function receiveLoginBonus() {
    const s = state.load();
    s.loginBonus = s.loginBonus || {};
    const now = Date.now();
    const start = dayStart(nowSec());
    const rows = new Map(loginBonusRows().map((r) => [r.login_bonus_group_id, r]));
    const list = [];
    const acc = inventory.newAsset();
    for (const g of tables().groups) {
        const from = parseDate(g.Start), to = parseDate(g.End);
        if ((from && from > now) || (to && to < now)) continue;
        const days = tables().days[g.LoginBonusGroupId] || [];
        if (!days.length) continue;
        const cur = rows.get(g.LoginBonusGroupId) || { login_bonus_group_id: g.LoginBonusGroupId, day_progress: 0, last_received: 0 };
        if (cur.last_received >= start) continue; // Already received today
        const last = days[days.length - 1].day;
        if (cur.day_progress >= last && g.LoginBonusType !== '1') continue; // Limited-time ones end on the last day
        const day = cur.day_progress >= last ? 1 : cur.day_progress + 1;
        const set = days.find((d) => d.day === day);
        const items = set ? reward.roll(set.rewardId) : [];
        const granted = inventory.grant(items, acc);
        list.push({ LoginBonusGroupId: g.LoginBonusGroupId, AppearNumber: day, item_format_list: granted.given, present_item_format_list: [] });
        s.loginBonus[g.LoginBonusGroupId] = { login_bonus_group_id: g.LoginBonusGroupId, day_progress: day, last_received: nowSec() };
    }
    if (list.length) s.loginDays = (s.loginDays == null ? baseUser().LoginDay || 0 : s.loginDays) + 1;
    state.save();
    // One gift per login day, even when no calendar group is active.
    if ((s.dailyStaminaGiftAt || 0) < start) {
        s.dailyStaminaGiftAt = start;
        addPresent({ sheet_type: 1, master_id: 'Item_Tool_Stamina_SR', amount: 2 },
            L('\u30ed\u30b0\u30a4\u30f3\u30dc\u30fc\u30ca\u30b9', 'Daily login bonus.'));
    }
    masterRankBonus();
    masterEnhanceBonus();
    require('./mission').onLogin(); // Login missions
    return { list, acc, bonusDay: start };
}

// ---- master rank daily bonus (stamina potion R in the present box) ----
// Count = DailyStaminaItem in MasterRankBonus.csv (sum up to the current rank; 2 at rank 2) × days since last time (up to 30).
// Matches 3 recorded presents (10 after ~5 days, 24 after ~12 days, 60 after a long gap)
function masterRankBonus() {
    const s = state.load();
    const u = baseUser().UserData;
    const mr = require('./master_rank').rank(); // current master rank (lib/master_rank.js)
    const perDay = inventory.tables().rankBonus.filter((r) => Number(r.MasterRank) <= mr).reduce((a, r) => a + (Number(r.DailyStaminaItem) || 0), 0);
    if (!perDay) return null;
    const dayNo = (sec) => Math.floor((sec + JST) / 86400);
    const last = s.masterRankBonusDay != null ? s.masterRankBonusDay : dayNo(Math.floor((parseDate(u.lastLoginTime) || Date.now()) / 1000));
    const days = Math.min(30, dayNo(nowSec()) - last);
    if (days <= 0) return null;
    s.masterRankBonusDay = dayNo(nowSec());
    state.save();
    const srPerDay = 2 + Math.floor(mr / 2);
    addPresent({ sheet_type: 1, master_id: 'Item_Tool_Stamina_SR', amount: srPerDay * days },
        L(`\u30de\u30b9\u30bf\u30fc\u30e9\u30f3\u30af${mr}\u30dc\u30fc\u30ca\u30b9`, `Master Rank ${mr} bonus.`));
    return addPresent({ sheet_type: 1, master_id: 'Item_Tool_Stamina_R', amount: perDay * days }, `マスターランク${mr}のマスターランクボーナスです。`);
}

// ---- master enhancement daily bonus (treasure keys in the present box) ----
// Count = DailyItem_Ticket_Gold_EX of LegendMastery/MasterMastery.csv summed up to the master enhancement level
// (1 key at Lv1, +1 at Lv10, 20, 30 and 40) × days since last time (up to 30). The first time gives one day's worth
function masterEnhanceBonus() {
    const perDay = require('./legend_mastery').masterEffect('DailyItem_Ticket_Gold_EX');
    if (!perDay) return null;
    const s = state.load();
    const dayNo = (sec) => Math.floor((sec + JST) / 86400);
    const now = dayNo(nowSec());
    const days = Math.min(30, now - (s.masterEnhanceBonusDay != null ? s.masterEnhanceBonusDay : now - 1));
    if (days <= 0) return null;
    s.masterEnhanceBonusDay = now;
    state.save();
    const lv = require('./legend_mastery').levels().master;
    return addPresent({ sheet_type: 1, master_id: 'Item_Ticket_Gold_EX', amount: perDay * days },
        L(`マスター強化Lv${lv}のボーナスです。`, `Master Enhancement Lv${lv} bonus.`));
}

// ---- presents ----
// Translate on display so existing gifts and history follow the current language.
function localizeGift(p) {
    const match = /^マスターランク(\d+)のマスターランクボーナスです。$/.exec(p.message);
    return match ? { ...p, message: L(p.message, `Master Rank ${match[1]} bonus.`) } : p;
}
function presentHistory() {
    const s = state.load();
    const { entry } = replay.lookup('present/list', {});
    const rec = entry && entry.response.result ? entry.response.result.presentHistoryList || [] : [];
    return [...(s.presentHistory || []), ...rec].slice(0, 100);
}
function receivePresents(ids) {
    const s = state.load();
    s.presents = s.presents || [];
    const want = ids ? new Set(ids.map(Number)) : null;
    const ok = [];
    const acc = inventory.newAsset();
    const given = [];
    s.presents = s.presents.filter((p) => {
        if (want && !want.has(Number(p.id))) return true;
        const g = inventory.grant([{ sheet_type: p.sheetType, master_id: p.masterContentId, amount: p.amount }], acc);
        given.push(...g.given);
        ok.push(p);
        s.presentHistory = [{ presentId: p.id, sheetType: p.sheetType, masterContentId: p.masterContentId, amount: p.amount, message: p.message, receivedAt: nowSec() }, ...(s.presentHistory || [])].slice(0, 100);
        return false;
    });
    state.save();
    return { ok, acc, given };
}
// Put into the present box (used by other modules)
function addPresent(item, message) {
    const s = state.load();
    s.presents = s.presents || [];
    const p = { id: state.newId(), sheetType: Number(item.sheet_type) || 1, masterContentId: item.master_id, amount: Number(item.amount) || 0, message: message || '', reservedAt: nowSec(), receiptDeadlineAt: nowSec() + 30 * 86400 };
    s.presents.push(p);
    state.save();
    return p;
}

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const stoneFields = () => ({ xgHttpStatus: 205, platformId: null, deviceId: null, ratingId: null, type: null, paymentId: null, status: null, productList: [], paidStoneBalance: 0, freeStoneBalance: inventory.stones() });

    app.all('/v1/login_bonus/receive', (req, res) => {
        const r = receiveLoginBonus();
        console.log(`login_bonus/receive: ${r.list.map((x) => x.LoginBonusGroupId + ' ' + L(x.AppearNumber + '日目', 'day ' + x.AppearNumber)).join(', ') || L('受け取るものなし', 'nothing to receive')}`);
        res.json({ result: { BonusDay: r.bonusDay, BonusList: r.list, player_all_asset: inventory.assetOf(r.acc), present_count: (state.load().presents || []).length, ...stoneFields() } });
    });

    app.all('/v1/present/list', (req, res) => {
        res.json({ result: { presentList: (state.load().presents || []).map(localizeGift), presentHistoryList: presentHistory().map(localizeGift) } });
    });
    const sendReceive = (res, r) => res.json({
        result: {
            successfulPresentList: r.ok.map(localizeGift), failedPresentListByReceiptDeadline: [], failedPresentListByExpiration: [], failedPresentListByPossessionLimit: [],
            player_all_asset: inventory.assetOf(r.acc), item_format_list: r.given, notification: [], present_count: (state.load().presents || []).length, ...stoneFields()
        }
    });
    app.all('/v1/present/receive', (req, res) => sendReceive(res, receivePresents(body(req).presentIdList || [])));
    app.all('/v1/present/receive_bulk', (req, res) => sendReceive(res, receivePresents(null)));

    app.all('/v1/user/recover_stamina', (req, res) => {
        const b = body(req);
        const type = String(b.RecoveryItemType || '');
        const n = Math.max(1, Number(b.recover_count) || 1);
        const st = inventory.stamina();
        let itemId = null, gain = 0, gemPaid = 0;
        if (type === 'Item' || type === 'ItemLow') {
            itemId = type === 'Item' ? 'Item_Tool_Stamina_SR' : 'Item_Tool_Stamina_R';
            const used = inventory.consume({ [itemId]: n * inventory.ruleNum('ItemStaminaRecoveryNeedItemCount', 1) });
            if (used.error) return res.status(400).json({ error: used.error });
            gain = (tables().tool[itemId] || 0) * n;
        } else {
            // Gems: cost depends on the use count of the day (GroundRule/StoneRecovery.csv. 1st/2nd 90, 3rd/4th 120 … recovery 120)
            const table = inventory.stoneRecoveryTable();
            const used = inventory.gemRecoverCount();
            const need = {};
            for (let i = 1; i <= n; i++) {
                const row = table.find((r) => r.useCount === used + i);
                if (!row) return res.status(400).json({ error: L('今日は、これ以上魔宝石で回復できません', 'No more gem recoveries today') });
                for (const [id, a] of Object.entries(row.cost)) need[id] = (need[id] || 0) + a;
                gain += row.value;
            }
            const paid = inventory.consume(need);
            if (paid.error) return res.status(400).json({ error: paid.error });
            gemPaid = need.Item_Stone_Free || 0;
            inventory.setGemRecoverCount(used + n);
        }
        inventory.setStamina(st.value + gain);
        console.log(`user/recover_stamina: ${type} × ${n} ${L('スタミナ', 'stamina')} ${st.value} → ${inventory.stamina().value}${gemPaid ? L(' 魔宝石 -', ' gems -') + gemPaid : ''}`);
        res.json({ result: { userData: inventory.overlayUserData(inventory.userData()), PayGemAmount: 0, NoPayGemAmount: gemPaid, ItemMasterId: itemId, ItemAmount: itemId ? inventory.amount(itemId) : 0 } });
    });
};

// Overlay login bonus receipt status on load_user_data
function overlay(result) {
    const s = state.load();
    const out = { ...result };
    if (Object.keys(s.loginBonus || {}).length) out.UserLoginBonusList = loginBonusRows();
    if (s.loginDays != null) out.LoginDay = s.loginDays;
    return out;
}
module.exports.overlay = overlay;
module.exports.addPresent = addPresent;
