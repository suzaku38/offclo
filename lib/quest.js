// Stamina, rewards, exp and clear counts for quests (start, win, end, skip).
//   POST /v1/quest/start        { questId }                 consume stamina (and event tickets). Response { quest_seed: '' }
//   POST /v1/battle/win         { questId, battleId, ... }  draw and grant rewards, add exp to the formation's characters
//   POST /v1/quest/end          { quest_id, is_clear }      count clears
//   POST /v1/quest/skip         { questId, skipCount }      consume stamina × count and grant rewards × count (no character exp, as in the records)
//   POST /v1/quest/skip_daily          for each daily-reward group set, the highest open and cleared quest today, for the remaining receipt count (no stamina)
//   POST /v1/quest/skip_sub_quest_bulk cleared sub-quests, up to the daily limit, newest chapter first, until stamina runs out
//   POST /v1/quest/skip_tower_quest    this week's tower, up to highest floor reached − 10 (each floor's first-clear reward)
//   POST /v1/battle/fail        for quests in GroundRule's NoStaminaCostOnFailedQuest_QuestTypes, refund the stamina taken at start
//
// Rewards are derived from the master (AcquireGold, AcquireExp, AcquirePlayerRankExp, DropRewardId, FirstClearRewardId, DailyRewardId in Quest/*.csv, and Reward/*.csv).
// Checked with 10 records that the shape of gold, exp and drops matches:
//   - normal_drop_list  = gold (AcquireGold) + DropRewardId draw
//   - first_drop_list   = FirstClearRewardId on the first clear
//   - daily_drop_list   = on the first clear of the day, DailyRewardId "coefficient" times (Quest/QuestDailyReward.csv; once a day per group set)
//   - at max player rank, rank exp × 100 gold (exp_to_gold_list). Records: 10 -> 1000, 20 -> 2000, 30 -> 3000
//   - quests not in the master (tower, recollection, etc.) and gold-quest enemy rewards use the record of the same quest if any
// The response shape follows the record of the same quest (or the newest one if none).
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');
const inventory = require('./inventory');
const reward = require('./reward');
const growth = require('./growth');
const campaign = require('./campaign');
const replay = require('./replay');

const ROOT = path.join(__dirname, '..');
const shop = () => require('./shop');
const clone = (o) => JSON.parse(JSON.stringify(o));
let baseCache = null;
const baseUser = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')).result);
const today = () => { const d = new Date(Date.now() + 9 * 3600 * 1000); return d.toISOString().slice(0, 10); }; // JST date (day change)

// Master file -> quest type (mapping confirmed with UserQuestList in the base data)
const TYPE_OF_FILE = { 'MainQuest.csv': 1, 'SubQuest.csv': 2, 'InvasionQuest.csv': 3, 'SpQuest.csv': 4, 'TowerQuest.csv': 5, 'EventQuest.csv': 8, 'GuildQuest.csv': 9, 'MasterQuest.csv': 10, 'StarForceQuest.csv': 11, 'AbyssalMazeQuest.csv': 17, 'OracleLiberatorQuest.csv': 18 };
let cache = null;
function tables() {
    if (cache) return cache;
    const T = (f) => shop().readTable(f);
    const quest = {};
    for (const f of fs.readdirSync(path.join(require('./paths').MASTER_CSV, 'Quest')).filter((x) => x.endsWith('.csv'))) {
        let rows; try { rows = T('Quest/' + f); } catch (e) { continue; }
        for (const r of rows) if (r.QuestId && ('DropRewardId' in r || 'FirstClearRewardId' in r)) quest[r.QuestId] = { ...r, _file: f, _type: TYPE_OF_FILE[f] || 0 };
    }
    const group = {}; for (const r of T('Quest/QuestGroup.csv')) group[r.QuestGroupId] = r;
    // Group set -> { limit, coefficient } (currently valid row)
    const daily = {};
    const now = Date.now();
    for (const r of T('Quest/QuestDailyReward.csv')) {
        if ((r.StartAt && inventory.parseJst(r.StartAt) > now) || (r.EndAt && inventory.parseJst(r.EndAt) < now)) continue;
        for (const id of String(r.TargetQuestGroupSetIdList || '').split(/\s+/).filter(Boolean)) daily[id] = { limit: Number(r.DailyRewardLimit) || 1, coefficient: Number(r.DailyRewardCoefficient) || 1 };
    }
    // Reprint (re-event) challenge quests: drops by (the event's NewEventFlag, the quest's RecommendLevel) (Reward/ReEventRewardList.csv)
    const eventOfGroup = {};
    for (const r of T('Event/Event.csv')) for (const g of String(r.QuestGroupId || '').split('|').filter(Boolean)) eventOfGroup[g] = r;
    const reReward = {};
    for (const r of T('Reward/ReEventRewardList.csv')) reReward[r.NewEventFlag + '|' + r.RecommendLevel] = r.RewardId;
    cache = { quest, group, daily, eventOfGroup, reReward };
    return cache;
}
// Reprint challenge quests (they cost reprint tickets) give reprint event stamps (Item_Re_EventPoint) instead of the
// original event's points, and their own player rank exp
const isReprint = (q) => !!q && Number(q.ConsumeReEventTicket) > 0;
const reTicketId = () => inventory.tables().rule.Item_Re_EventTicket_Id || 'Item_Re_EventTicket';
function reprintRewardId(q) {
    const ev = tables().eventOfGroup[q.QuestGroupId];
    return tables().reReward[(ev ? ev.NewEventFlag : 'False') + '|' + q.RecommendLevel] || '';
}
const rankExpOf = (q) => Number(q && (isReprint(q) && q.ReEventAcquirePlayerRankExp ? q.ReEventAcquirePlayerRankExp : q.AcquirePlayerRankExp)) || 0;
const questOf = (id) => tables().quest[id] || null;
const groupSetOf = (q) => (q && tables().group[q.QuestGroupId] ? tables().group[q.QuestGroupId].QuestGroupSetId : '');

// ---- clear counts (UserQuestList) ----
function userQuest(id) {
    const s = state.load();
    const saved = (s.questClears || {})[id];
    const base = (baseUser().UserQuestList || []).find((u) => u.MasterQuestId === id);
    const q = questOf(id);
    const row = saved ? { ...saved } : base ? { ...base } : { MasterQuestId: id, MasterQuestType: q ? q._type : 0, TotalClearCount: 0, DailyClearCount: 0, DailySkipCount: 0, DailyItemUseCount: 0 };
    if (row._day && row._day !== today()) { row.DailyClearCount = 0; row.DailySkipCount = 0; row.DailyItemUseCount = 0; }
    return row;
}
// Monday 00:00 JST. Reprints share a group set with regular events, but use type 12.
function skipWeek() {
    return Math.floor((Date.now() + 9 * 3600000 - 4 * 86400000) / (7 * 86400000));
}
function weeklyRow(id, add = 0) {
    const q = questOf(id);
    const group = groupSetOf(q);
    if (!group || q._type === 5) return null;
    const type = isReprint(q) ? 12 : q._type;
    const s = state.load();
    const week = skipWeek();
    if (s.weeklySkips?.week !== week) s.weeklySkips = { week, rows: {} };
    const rows = s.weeklySkips.rows;
    const key = type + ':' + group;
    const row = rows[key] ||= { MasterQuestGroupSetId: group, MasterQuestType: type, WeeklySkipCount: 0 };
    row.WeeklySkipCount += add;
    return row;
}
function countClear(id, n, skipped) {
    const s = state.load();
    s.questClears = s.questClears || {};
    const row = userQuest(id);
    row.TotalClearCount += n;
    row.DailyClearCount += n;
    if (skipped) {
        row.DailySkipCount += n;
        weeklyRow(id, n);
    }
    row._day = today();
    s.questClears[id] = row;
    state.save();
    require('./mission').onQuestClear(questOf(id), id, n); // Clear missions
    return publicRow(row);
}
const publicRow = (r) => { const { _day, ...rest } = r; return rest; };

// ---- stars (achievements) and trials ----
// The client judges them in battle and sends them with battle/win: achievementList [{ battleConditionId, index }] (stars:
// "clear once", "within N turns", ...), trialList [{ battleConditionId, index, rewardId }] (trials, with a reward the first time).
// They are saved to state.achievements / state.trials (same shape as AchievementList / TrialList of load_user_data) and returned by
// load_user_data and update_user_data (achievementList / trialList). The base data's lists are kept.
// Group star totals: QuestGroup.AchievementRewardIdList "7:RewardId\n14:RewardId..." gives a reward when the group's star count reaches it
// (achievement_total_reward_list)
const achKey = (x) => [x.MasterQuestId, x.MasterAchievementId, x.AchievementIndex].join('|');
const trialKey = (x) => [x.MasterQuestId, x.MasterTrialId, x.TrialIndex].join('|');
function mergeLists(base, saved, key) {
    const have = new Set(base.map(key));
    return base.concat(saved.filter((x) => !have.has(key(x))));
}
const achievementList = () => mergeLists(baseUser().AchievementList || [], state.load().achievements || [], achKey);
const trialList = () => mergeLists(baseUser().TrialList || [], state.load().trials || [], trialKey);
function groupStars(groupId) {
    const quests = new Set(Object.values(tables().quest).filter((x) => x.QuestGroupId === groupId).map((x) => x.QuestId));
    return achievementList().filter((x) => quests.has(x.MasterQuestId)).length;
}
// Save the stars and trials of one win. Returns { trialRewards, totalRewards } (rolled, not granted yet)
function saveAchievements(q, questId, b) {
    const out = { trialRewards: [], totalRewards: [], added: 0 };
    const ach = Array.isArray(b.achievementList) ? b.achievementList : [];
    const tri = Array.isArray(b.trialList) ? b.trialList : [];
    if (!ach.length && !tri.length) return out;
    const type = q ? q._type : 0;
    const battleId = b.battleId || (q && q.BattleId) || questId;
    const groupId = q ? q.QuestGroupId : '';
    const before = groupId ? groupStars(groupId) : 0;
    const s = state.load();
    s.achievements = s.achievements || [];
    s.trials = s.trials || [];
    const haveA = new Set(achievementList().map(achKey));
    for (const a of ach) {
        if (!a || !a.battleConditionId) continue;
        const row = { quest_type: type, MasterQuestId: questId, MasterAchievementId: String(a.battleConditionId), BattleId: battleId, AchievementIndex: String(Number(a.index) || 0) };
        if (haveA.has(achKey(row))) continue;
        haveA.add(achKey(row)); s.achievements.push(row); out.added++;
    }
    const haveT = new Set(trialList().map(trialKey));
    for (const t of tri) {
        if (!t || !t.battleConditionId) continue;
        const row = { quest_type: type, MasterQuestId: questId, MasterTrialId: String(t.battleConditionId), BattleId: battleId, TrialIndex: String(Number(t.index) || 0) };
        if (haveT.has(trialKey(row))) continue;
        haveT.add(trialKey(row)); s.trials.push(row);
        if (t.rewardId && reward.exists(t.rewardId)) out.trialRewards.push(...reward.roll(t.rewardId));
    }
    state.save();
    const g = groupId && tables().group[groupId];
    if (g && g.AchievementRewardIdList && out.added) {
        const after = groupStars(groupId);
        for (const line of String(g.AchievementRewardIdList).split(/\s+/).filter(Boolean)) {
            const m = line.match(/^(\d+):(.+)$/);
            if (m && before < Number(m[1]) && after >= Number(m[1]) && reward.exists(m[2])) out.totalRewards.push(...reward.roll(m[2]));
        }
    }
    return out;
}

// ---- main story progress ----
// The client unlocks content by the latest cleared main quest: Part × 1000000 + Chapter × 1000 must reach the PartId/ChapterId
// of ReleaseContentsSetting.csv (ReleaseContentUseCase.GetReleaseStatus / QuestUseCase.GetLatestClearedMainQuestProgress).
// UserData.worldMapNodeId is the NodeId of the latest cleared main quest (base data: 85 = Main_123_01_m).
// Main line = the chaptered rows of MainQuest.csv in file order, without the optional challenge quests (MainQuestType 2, "_w").
const mainLine = () => Object.values(tables().quest).filter((q) => q._file === 'MainQuest.csv' && q.Chapter && q.MainQuestType !== '2');
function latestMain() {
    let last = null;
    for (const q of mainLine()) if (userQuest(q.QuestId).TotalClearCount > 0) last = q;
    return last;
}
const mainProgress = (q) => (q ? Number(q.Part) * 1000000 + Number(q.Chapter) * 1000 : 0);
function mainStatus() {
    const q = latestMain();
    const s = state.load();
    const progress = mainProgress(q);
    const released = shop().readTable('ReleaseContentsSetting/ReleaseContentsSetting.csv')
        .filter((r) => r.PartId && Number(r.PartId) * 1000000 + Number(r.ChapterId) * 1000 <= progress)
        .map((r) => ({ content: Number(r.UnlockContent), name: r.ContentName }));
    return {
        latest: q ? { questId: q.QuestId, part: Number(q.Part), chapter: Number(q.Chapter), section: Number(q.Section), name: q.Name } : null,
        worldMapNodeId: q ? q.NodeId : null,
        added: ((s.mainAdvance || {}).added || []).length,
        released
    };
}
function saveNode() {
    const q = latestMain();
    const s = state.load();
    if (q) s.worldMapNodeId = q.NodeId; else delete s.worldMapNodeId;
}
// Mark the main line cleared in order, up to the last quest of the given chapter (no rewards, no missions).
// The quests added here are remembered in state.mainAdvance.added so that resetMain can take them back
function advanceMain(part, chapter) {
    const line = mainLine();
    let idx = -1;
    line.forEach((q, i) => { if (Number(q.Part) === part && Number(q.Chapter) === chapter) idx = i; });
    if (idx < 0) throw new Error(L('その章のメインクエストがありません: ', 'No main quest in that chapter: ') + part + '-' + chapter);
    const s = state.load();
    s.questClears = s.questClears || {};
    s.mainAdvance = s.mainAdvance || { added: [] };
    let n = 0;
    for (const q of line.slice(0, idx + 1)) {
        const row = userQuest(q.QuestId);
        if (row.TotalClearCount > 0) continue;
        row.TotalClearCount = 1;
        s.questClears[q.QuestId] = row;
        s.mainAdvance.added.push(q.QuestId);
        n++;
    }
    saveNode();
    state.save();
    return n;
}
function resetMain() {
    const s = state.load();
    const added = (s.mainAdvance || {}).added || [];
    for (const id of added) if (s.questClears) delete s.questClears[id];
    delete s.mainAdvance;
    saveNode();
    state.save();
    return added.length;
}

// ---- daily reward receipt count (per group set) ----
function dailyReceived(setId) {
    const d = (state.load().dailyReward || {})[setId];
    if (d && d.day === today()) return d.count;
    if (d) return 0;
    const b = (baseUser().daily_reward_received_list || []).find((x) => x.quest_group_set_id === setId);
    return b ? 0 : 0; // Base data dates are in the past, so count from 0
}
function markDaily(setId) {
    const s = state.load();
    s.dailyReward = s.dailyReward || {};
    s.dailyReward[setId] = { day: today(), count: dailyReceived(setId) + 1 };
    state.save();
    return { quest_group_set_id: setId, daily_reward_received_count: s.dailyReward[setId].count };
}

// ---- reward calculation (one run) ----
// Returns: each drop list of quest_result_temp. Nothing is granted yet
function rollRewards(questId, opts = {}) {
    const q = questOf(questId);
    const lists = { first_drop_list: [], first_normal_drop_list: [], stage_clear_drop_list: [], quest_group_clear_drop_list: [], quest_group_normal_clear_drop_list: [], daily_drop_list: [], normal_drop_list: [], event_ticket_drop_list: [], gold_quest_defeated_enemy_reward_list: [], exp_to_gold_list: [] };
    const rec = opts.record ? opts.record.quest_result_temp : null;
    if (!q) {
        // Quests not in the master: rewards from the record of the same quest (first-clear ones only on the first clear)
        if (rec && opts.sameQuest) {
            for (const k of Object.keys(lists)) if (Array.isArray(rec[k])) lists[k] = clone(rec[k]);
            if (!opts.firstClear) { lists.first_drop_list = []; lists.first_normal_drop_list = []; lists.quest_group_clear_drop_list = []; }
        }
        return { lists, q };
    }
    const gold = Number(q.AcquireGold) || 0;
    if (gold > 0) lists.normal_drop_list.push({ sheet_type: 1, master_id: 'Item_Currency_Gold', amount: gold });
    const dropId = isReprint(q) ? reprintRewardId(q) || q.DropRewardId : q.DropRewardId;
    if (dropId) {
        // Campaign drop multiplier (sub-quests. lib/campaign.js)
        const mul = campaign.dropMultiplier(q);
        lists.normal_drop_list.push(...reward.roll(dropId).map((f) => (mul > 1 ? { ...f, amount: f.amount * mul } : f)));
    }
    if (opts.firstClear && q.FirstClearRewardId) lists.first_drop_list.push(...reward.roll(q.FirstClearRewardId));
    if (q.DailyRewardId) {
        const setId = groupSetOf(q);
        const rule = tables().daily[setId] || { limit: 1, coefficient: 1 };
        if (dailyReceived(setId) < rule.limit + campaign.dailyRewardBonus(q, setId)) {
            lists.daily_drop_list.push(...reward.roll(q.DailyRewardId, rule.coefficient));
            opts.daily = markDaily(setId);
        }
    }
    // Things not derived from the master, such as gold-quest enemy rewards: use the record of the same quest if any
    if (rec && opts.sameQuest) {
        for (const k of ['gold_quest_defeated_enemy_reward_list', 'event_ticket_drop_list', 'stage_clear_drop_list']) if (Array.isArray(rec[k])) lists[k] = clone(rec[k]);
        if (opts.firstClear && Array.isArray(rec.quest_group_clear_drop_list)) lists.quest_group_clear_drop_list = clone(rec.quest_group_clear_drop_list);
    }
    // Gold quests: mimic rewards from the kills the client sends (battle/win) or drawn for skips
    if (/^Sp_Gold_/.test(q.QuestId)) lists.gold_quest_defeated_enemy_reward_list = goldEnemyRewards(opts.goldKills || simulateGoldKills(q));
    // Ticket-funded reprints award one Score Attack Coin per four tickets.
    if (isReprint(q) && !opts.freeSkip) {
        lists.normal_drop_list.push({ sheet_type: 1, master_id: 'Item_Currency_ScoreAttackCoin', amount: Math.floor(Number(q.ConsumeReEventTicket) / 4) });
    }
    // Offline bonuses: four reprint tickets and one guild coin per stamina.
    // Free daily/tower skips and ticket-funded reprints do not farm these currencies.
    const st = opts.freeSkip || isReprint(q) ? 0 : Number(q.ConsumeStamina) || 0;
    lists.event_ticket_drop_list = st > 0 ? [{ sheet_type: 1, master_id: reTicketId(), amount: st * 4 }] : [];
    if (st > 0) lists.normal_drop_list.push({ sheet_type: 1, master_id: 'Item_Currency_Guild', amount: st });
    return { lists, q };
}

// ---- gold quests (Sp_Gold): mimic rewards ----
// Per defeated enemy one of miss / hit / jackpot (Character/EnemyReward.csv by CharacterID and Lv: RewardID / HitRewardId / JackpotRewardId).
// gold_quest_defeated_enemy_reward_list has three rows per enemy kind (jackpotType 0 miss, 1 hit, 2 jackpot) with value = kills × reward.
// Records (Sp_Gold_13 skip): Ch504900499 Lv80 5/15/2 -> 90000 / 330000 / 52000 (18000 / 22000 / 26000 each)
let enemyRewardCache = null;
const enemyReward = (id, lv) => {
    if (!enemyRewardCache) { enemyRewardCache = {}; for (const r of shop().readTable('Character/EnemyReward.csv')) enemyRewardCache[r.CharacterID + '|' + r.Lv] = r; }
    return enemyRewardCache[id + '|' + lv];
};
const rewardGold = (id) => (id ? reward.roll(id) : []).filter((x) => x.master_id === 'Item_Currency_Gold').reduce((a, x) => a + (Number(x.amount) || 0), 0);
function goldEnemyRewards(kills) {
    const out = [];
    for (const k of kills || []) {
        const row = enemyReward(k.characterId, k.level);
        if (!row) continue;
        const n = [Number(k.killCountMiss) || 0, Number(k.killCountHit) || 0, Number(k.killCountJackpot) || 0];
        [row.RewardID, row.HitRewardId, row.JackpotRewardId].forEach((id, t) => out.push({ jackpotType: t, rewardSheetType: 1, rewardItemId: 'Item_Currency_Gold', rewardValue: n[t] * rewardGold(id), killCountMiss: n[0], killCountHit: n[1], killCountJackpot: n[2] }));
    }
    return out;
}
// Kills for a skip: one battle of BattleIdList at random, every enemy defeated, each drawn by MissWeight / HitWeight / JackpotWeight.
// Battle rows: units after the first row of a battle have "dummy" in the first column (records: 32 enemies per Sp_Gold_13 battle)
let goldBattleCache = null;
function goldBattleUnits(battleId) {
    if (!goldBattleCache) {
        goldBattleCache = {};
        const dir = require('path').join(require('./paths').MASTER_CSV, 'Battle');
        for (const f of require('fs').readdirSync(dir).filter((n) => /^Battle_SpGold.*\.csv$/i.test(n))) {
            let cur = null;
            for (const r of shop().readTable('Battle/' + f, { raw: true })) {
                if (Object.values(r)[0] !== 'dummy' && r.BattleID) cur = (goldBattleCache[r.BattleID] = []);
                if (cur && /^E/.test(r.FormationId || '') && r.CharacterId) cur.push({ id: r.CharacterId, code: r.Code, lv: Number(r.Level) });
            }
        }
    }
    return goldBattleCache[battleId] || [];
}
function simulateGoldKills(q) {
    const ids = String(q.BattleIdList || '').split(/\r?\n/).filter(Boolean);
    const kills = {};
    for (const u of goldBattleUnits(ids[Math.floor(Math.random() * ids.length)])) {
        const row = enemyReward(u.id, u.lv);
        if (!row) continue;
        const k = kills[u.id + '|' + u.lv] || (kills[u.id + '|' + u.lv] = { characterId: u.id, code: u.code, level: u.lv, killCountMiss: 0, killCountHit: 0, killCountJackpot: 0 });
        const w = [Number(row.MissWeight) || 0, Number(row.HitWeight) || 0, Number(row.JackpotWeight) || 0];
        const x = Math.random() * (w[0] + w[1] + w[2]);
        const t = x < w[0] ? 0 : x < w[0] + w[1] ? 1 : 2;
        k[['killCountMiss', 'killCountHit', 'killCountJackpot'][t]]++;
    }
    return Object.values(kills).sort((a, b) => (a.characterId < b.characterId ? -1 : 1));
}
// Gold-quest enemy rewards into item_format shape
const goldQuestItems = (list) => (list || []).filter((x) => x.rewardItemId && x.rewardValue > 0).map((x) => ({ sheet_type: x.rewardSheetType || 1, master_id: x.rewardItemId, amount: x.rewardValue }));
// What to grant (all lists)
const DROP_KEYS = ['first_drop_list', 'first_normal_drop_list', 'stage_clear_drop_list', 'quest_group_clear_drop_list', 'quest_group_normal_clear_drop_list', 'daily_drop_list', 'normal_drop_list', 'event_ticket_drop_list', 'exp_to_gold_list', 'achievement_total_reward_list'];
function grantLists(lists, acc) {
    const all = DROP_KEYS.flatMap((k) => lists[k] || []).concat(goldQuestItems(lists.gold_quest_defeated_enemy_reward_list));
    return inventory.grant(all, acc);
}

// Player rank exp. At max rank, convert to × 100 gold
function rankExp(n, lists) {
    const before = inventory.userRank();
    const maxLv = inventory.ruleNum('UserLvMax', 100);
    if (n <= 0) return { before, after: before, added: 0 };
    if (before.level >= maxLv) { lists.exp_to_gold_list.push({ sheet_type: 1, master_id: 'Item_Currency_Gold', amount: n * 100 }); return { before, after: before, added: 0 }; }
    const r = inventory.addUserExp(n);
    return { before: r.before, after: r.after, added: n };
}
const needRank = (lv) => inventory.tables().rank[lv] || 0;

// ---- formation (characters that receive exp) ----
// ---- formation (save mainCharacterIdList, formationId, actionPriority from battle/win and battle/fail requests) ----
// Saved to state.formations (key "quest type|group ID") and state.lastFormation (UserData.last_battle_formation).
// The group ID is used only when the base data's battle_formation_list has per-group rows for that quest type (weekday, master, event, etc.)
function formationKey(q) {
    const type = q ? q._type : 0;
    const grouped = (baseUser().battle_formation_list || []).some((f) => f.type && f.type.quest_type === type && f.type.quest_group_id);
    return { type, group: grouped && q ? q.QuestGroupId : '' };
}
function saveFormation(q, b) {
    const mains = Array.isArray(b.mainCharacterIdList) ? b.mainCharacterIdList.filter(Boolean) : [];
    if (!mains.length) return;
    const info = { battle_formation: mains, action_priority: Array.isArray(b.actionPriority) ? b.actionPriority : mains.map((_, i) => i + 1), formation_id: Array.isArray(b.formationId) ? b.formationId : mains.map((_, i) => 'A0' + (i + 1)) };
    const k = formationKey(q);
    const s = state.load();
    s.formations = s.formations || {};
    s.formations[k.type + '|' + k.group] = { type: { has_setting: true, quest_type: k.type, quest_group_id: k.group, quest_id: '' }, battle_formation_info_list: info };
    s.lastFormation = info;
    state.save();
}
// Overlay saved formations on the base battle_formation_list
function formationList() {
    const saved = state.load().formations || {};
    const list = (baseUser().battle_formation_list || []).map((f) => saved[f.type.quest_type + '|' + (f.type.quest_group_id || '')] || f);
    const have = new Set(list.map((f) => f.type.quest_type + '|' + (f.type.quest_group_id || '')));
    for (const [k, f] of Object.entries(saved)) if (!have.has(k)) list.push(f);
    return list;
}
function formationOf(q) {
    const u = { ...baseUser(), battle_formation_list: formationList() };
    const type = q ? q._type : 0;
    const list = (u.battle_formation_list || []).filter((f) => f.type && f.type.quest_type === type);
    const hit = list.find((f) => f.type.quest_group_id && q && f.type.quest_group_id === q.QuestGroupId) || list.find((f) => !f.type.quest_group_id) || null;
    const mains = ((hit ? hit.battle_formation_info_list : u.UserData.last_battle_formation) || {}).battle_formation || [];
    return mains.filter(Boolean);
}
function supportsOf(mainIds) {
    const links = {};
    const cl = baseUser().CharacterList;
    for (const c of [...cl.supportCharacterList, ...(state.load().supportCharacters || [])]) links[c.master_character_id] = c.LinkedCharacterId || null;
    Object.assign(links, state.load().links || {});
    return Object.keys(links).filter((sid) => mainIds.includes(links[sid]));
}

// ---- consumption of stamina etc. ----
const groupItemCost = (q) => { const g = q && tables().group[q.QuestGroupId]; return g && g.ConsumeItem ? inventory.parseCost(g.ConsumeItem) : {}; };
function consumeForStart(q, times = 1) {
    const st = inventory.stamina();
    const cost = (Number(q && q.ConsumeStamina) || 0) * times;
    const warn = [];
    if (cost > 0) {
        if (st.value < cost) warn.push(L(`スタミナが足りません(${st.value} / ${cost})`, `Not enough stamina (${st.value} / ${cost})`));
        inventory.setStamina(Math.max(0, st.value - cost));
    }
    const need = {};
    if (q && Number(q.ConsumeReEventTicket) > 0) need[reTicketId()] = Number(q.ConsumeReEventTicket) * times;
    // Gold-quest keys: QuestGroup ConsumeItem ("Item:Item_Ticket_Gold_EXx1") per run
    for (const [id, n] of Object.entries(groupItemCost(q))) need[id] = (need[id] || 0) + n * times;
    for (const [id, n] of Object.entries(need)) {
        const have = inventory.amount(id);
        if (have < n) warn.push(L(`${id} が足りません(${have} / ${n})`, `Not enough ${id} (${have} / ${n})`));
        inventory.add(id, -Math.min(have, n));
    }
    if (warn.length) console.log('quest: ', warn.join(' / '));
    return { before: st.value, after: inventory.stamina().value, items: Object.keys(need) };
}

// ---- response templates ----
function template(ep, questId) {
    const { entry, how } = replay.lookup(ep, { questId, quest_id: questId });
    if (!entry) return { resp: null, same: false };
    const same = how === 'exact' || how === 'same-id' || ((entry.request || {}).questId || (entry.request || {}).quest_id) === questId;
    return { resp: clone(entry.response), same };
}
function fillResult(qrt, v) {
    Object.assign(qrt, {
        before_user_rank: v.rank.before.level, after_user_rank: v.rank.after.level,
        before_user_rank_exp: v.rank.before.level >= inventory.ruleNum('UserLvMax', 100) ? 0 : v.rank.before.exp,
        after_user_rank_exp: v.rank.after.level >= inventory.ruleNum('UserLvMax', 100) ? 0 : v.rank.after.exp,
        before_need_user_rank_exp: needRank(v.rank.before.level), after_need_user_rank_exp: needRank(v.rank.after.level),
        before_stamina: v.stamina.before, after_stamina: v.stamina.after,
        add_user_rank_exp: v.rank.added, add_character_exp: v.charExp || 0, character_exp_info_list: v.expInfo || [],
        event_reward_info: null, achievement_total_reward_list: []
    }, v.lists);
    return qrt;
}

// The map and user refresh must agree even before invasions unlock.
function invasion(spent = 0, cleared) {
    const unlock = inventory.tables().rule.InvasionUnlockQuestID;
    if (unlock && !userQuest(unlock).TotalClearCount) return [];
    return require('./invasion').slots(spent, undefined, cleared);
}
const storyOnly = q => q?._file === 'MainQuest.csv' && q.MainQuestType === '3' && !q.BattleId;

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const extraAsset = (acc, ids) => inventory.assetOf(acc, ids);

    let storyStart, storyEnd;
    app.all('/v1/quest/get_invasion', (req, res) => {
        const slots = invasion();
        if (storyEnd) {
            const id = storyEnd;
            storyEnd = null;
            console.log('[story-map] refresh', id, 'clears', userQuest(id).TotalClearCount,
                'node', state.load().worldMapNodeId, 'invasions', slots.length);
        }
        res.json({ result: { InvasionQuestSlot: slots } });
    });

    app.all('/v1/quest/start', (req, res) => {
        const b = body(req);
        const q = questOf(b.questId);
        storyStart = storyOnly(q) ? { id: q.QuestId, time: Date.now() } : null;
        storyEnd = null;
        if (isReprint(q) && inventory.amount(reTicketId()) < Number(q.ConsumeReEventTicket)) {
            return res.status(400).json({ error: 'Not enough reprint tickets' });
        }
        const used = consumeForStart(q);
        const s = state.load();
        s.questStamina = { questId: b.questId, before: used.before, cost: used.before - used.after }; // Used for before_stamina of battle/win and the refund of battle/fail
        state.save();
        console.log(`quest/start: ${b.questId} ${L('スタミナ', 'stamina')} ${used.before} → ${used.after}`);
        // Gold quests (Sp_Gold, mimics) need a seed: the client builds the drop lottery's random generator from it, and with ''
        // it had none and crashed (NullReference in CharacterDeadLogic.LotteryJackpot) when a mimic died.
        // Like the records: a signed 64-bit number for Sp_Gold, '' for other quests
        const seed = /^Sp_Gold_/.test(String(b.questId || '')) ? require('crypto').randomBytes(8).readBigInt64LE().toString() : '';
        res.json({ result: { quest_seed: seed } });
    });

    app.all('/v1/battle/win', (req, res) => {
        const b = body(req);
        const questId = b.questId;
        const q = questOf(questId);
        const { resp, same } = template('battle/win', questId);
        const out = resp || { result: { quest_result_temp: {} } };
        const r = out.result;
        // Tower: on this week's tower, a floor not yet climbed counts as a first clear (first-clear rewards per floor every week)
        const tower = q && q._file === 'TowerQuest.csv' ? towerRecord() : null;
        const firstClear = tower ? Number(q.FloorNumber) > tower.CurrentClearedFloor : userQuest(questId).TotalClearCount === 0;
        if (tower) { tower.CurrentClearedFloor = Math.max(tower.CurrentClearedFloor, Number(q.FloorNumber)); tower.HighestFloor = Math.max(tower.HighestFloor || 0, Number(q.FloorNumber)); saveTower(tower); }
        const maze = q?._type === 17 ? require('./abyssal_maze') : null;
        if (maze && !maze.canWin(b)) return res.status(400).json({ error: 'No matching selected maze battle' });
        const opts = { record: r, sameQuest: same, firstClear, goldKills: Array.isArray(b.goldQuestDefeatedEnemyCharacterList) ? b.goldQuestDefeatedEnemyCharacterList : null };
        const { lists } = rollRewards(questId, opts);
        if (maze) {
            if (q.StageClearRewardId && maze.firstWin(b)) lists.stage_clear_drop_list = reward.roll(q.StageClearRewardId);
            Object.assign(r, maze.win(b));
        }
        const ach = saveAchievements(q, questId, b);
        lists.first_drop_list.push(...ach.trialRewards);
        lists.achievement_total_reward_list = ach.totalRewards;
        if (ach.added || ach.trialRewards.length) console.log(L(`battle/win: ${questId} 星 +${ach.added}、試練報酬 ${ach.trialRewards.length} 件、星の合計報酬 ${ach.totalRewards.length} 件`, `battle/win: ${questId} stars +${ach.added}, trial rewards ${ach.trialRewards.length}, star total rewards ${ach.totalRewards.length}`));
        const rank = rankExp(rankExpOf(q), lists);
        // Exp: formation mains and their linked supports
        const charExp = Number(q && q.AcquireExp) || 0;
        // Characters that receive exp are those sortied (mainCharacterIdList, supportCharacterIdList in the request). If none, the saved formation
        const reqMains = Array.isArray(b.mainCharacterIdList) ? b.mainCharacterIdList.filter(Boolean) : [];
        const mains = reqMains.length ? reqMains : formationOf(q);
        const reqSups = Array.isArray(b.supportCharacterIdList) ? b.supportCharacterIdList.filter(Boolean) : null;
        const ids = [...mains, ...(reqSups && reqMains.length ? reqSups : supportsOf(mains))];
        saveFormation(q, b);
        const expInfo = [];
        const mainRows = [], supRows = [];
        // Quests without character exp (gold quests) still list every sortied character, unchanged (records: Sp_Gold_13).
        // An empty list made the result screen show placeholder levels (999 / 111)
        {
            for (const id of ids) {
                const row = growth.currentRow(id);
                if (!row) continue;
                const g = charExp > 0 ? growth.addExp(row, charExp) : { before: { level: row.level, exp: row.exp || 0 }, after: { level: row.level, exp: row.exp || 0 } };
                const before = growth.expInLevel(id, g.before.level, g.before.exp);
                const after = growth.expInLevel(id, g.after.level, g.after.exp);
                expInfo.push({ characterId: id, beforeLevel: g.before.level, afterLevel: g.after.level, beforeExp: before.inLevel, beforeRequiredExp: before.required, afterExp: after.inLevel, afterRequiredExp: after.required, maxLevel: inventory.characterMaxLevel() });
                const now = growth.currentRow(id);
                (mains.includes(id) ? mainRows : supRows).push(now);
            }
        }
        const granted = grantLists(lists, inventory.newAsset());
        const st = state.load().questStamina;
        const stamina = { before: st && st.questId === questId ? st.before : inventory.stamina().value, after: inventory.stamina().value };
        fillResult(r.quest_result_temp || (r.quest_result_temp = {}), { rank, stamina, lists, charExp, expInfo });
        // One object like the records ([] when none). An array was not read by the client, so its count stayed 0 and the daily bulk receipt badge stayed lit
        r.daily_reward_received = opts.daily || [];
        if (st && st.questId === questId) {
            state.load().questStamina = null;
            state.save();
            r.InvasionQuestSlot = invasion(st.cost, q);
        } else r.InvasionQuestSlot = invasion(0, q);
        r.mainCharacterList = mainRows;
        r.battle_formation_list = formationList();
        r.supportCharacterList = supRows;
        const asset = extraAsset(granted.acc, isReprint(q) ? [reTicketId()] : []);
        r.player_all_asset = asset;
        r.items = { AllItemList: asset.AllItemList || [] };
        r.userData = inventory.overlayUserData(inventory.userData());
        r.userQuestTreasureBox = [];
        // The tower records in battle/win records are the recorder's (TOWER_D, floors 1-3): return this save's, or the client shows their floors
        if (tower || 'TowerQuestRecord' in r) r.TowerQuestRecord = towerRecord();
        Object.assign(r, require('./mission').progressLists());
        if (r.freeStoneBalance != null || granted.acc.stone) r.freeStoneBalance = inventory.stones();
        console.log(L(`battle/win: ${questId}${q ? '' : '(マスターに無い)'} 付与 ${granted.given.length} 件${firstClear ? '(初回)' : ''} 経験値 ${charExp} × ${expInfo.length} 体`, `battle/win: ${questId}${q ? '' : ' (not in master data)'} granted ${granted.given.length}${firstClear ? ' (first clear)' : ''} exp ${charExp} × ${expInfo.length} characters`));
        res.json(out);
    });

    // Sub-quest bulk skip settings: save what the client sends and return it (also as SubQuestSkipFilter in load_user_data).
    // This used to replay a record, whose chapter selection (chapter_selections [9] etc.) is the recorder's: on a save with
    // fewer chapters the skip popup read past its chapter list and froze
    app.all('/v1/quest/sub_quest_skip_filter', (req, res) => {
        const b = body(req);
        const chapters = b.chapter_selections || b.chapterSelections;
        const prev = skipFilter();
        const f = {
            ...prev,
            chapter_selections: Array.isArray(chapters) ? chapters.map(Number).filter((n) => Number.isInteger(n) && n >= 0) : prev.chapter_selections,
            item_tool_stamina_r_enabled: b.item_tool_stamina_enabled_r === undefined ? prev.item_tool_stamina_r_enabled : b.item_tool_stamina_enabled_r ? 1 : 0,
            item_tool_stamina_sr_enabled: b.item_tool_stamina_enabled_sr === undefined ? prev.item_tool_stamina_sr_enabled : b.item_tool_stamina_enabled_sr ? 1 : 0
        };
        for (const k of ['normal_skip_count', 'normal_assault_skip_count', 'hard_skip_count', 'hard_assault_skip_count']) if (b[k] !== undefined) f[k] = Number(b[k]) || 0;
        const s = state.load();
        s.subQuestSkipFilter = f;
        state.save();
        console.log('quest/sub_quest_skip_filter:', JSON.stringify(f.chapter_selections), Object.keys(b).join(','));
        res.json({ result: { SubQuestSkipFilter: f } });
    });

    app.all('/v1/quest/end', (req, res) => {
        const b = body(req);
        const id = b.quest_id || b.questId;
        const row = b.is_clear === false || b.is_clear === 'false' ? publicRow(userQuest(id)) : countClear(id, 1, false);
        const q = questOf(id);
        if (row.TotalClearCount > 0 && q && q._file === 'MainQuest.csv') { saveNode(); state.save(); } // world map position = latest cleared main quest
        if (storyOnly(q)) {
            const start = storyStart;
            storyStart = null;
            const elapsed = start?.id === id ? Date.now() - start.time : -1;
            const cleared = b.is_clear !== false && b.is_clear !== 'false';
            // Pixel test: allow the scene transition to settle on instant story skips.
            // Only defer the reply. Never delay the save or synthesize another clear.
            const android = req.headers.platform === 'dgs' || process.env.OFFCLO_ANDROID;
            const wait = android && cleared && elapsed >= 0 ? Math.max(0, 600 - elapsed) : 0;
            const result = { quests: [row], unlock_content_list: [], ...require('./mission').progressLists() };
            console.log('[story-map] end', id, 'clear', cleared, 'count', row.TotalClearCount,
                'type', row.MasterQuestType, 'skipped', b.skippedScenarios?.length || 0, 'elapsed', elapsed, 'wait', wait);
            const send = () => {
                storyEnd = id;
                if (!res.destroyed) res.json({ result });
            };
            if (wait) return setTimeout(send, wait);
            return send();
        }
        const { resp } = template('quest/end', id);
        const r = (resp && resp.result) || {};
        res.json({ result: { ...r, quests: [row], unlock_content_list: r.unlock_content_list || [], ...require('./mission').progressLists() } });
    });

    app.all('/v1/quest/skip', (req, res) => {
        const b = body(req);
        const questId = b.questId;
        const q = questOf(questId);
        // "All" (isBulkSkip with skipCount 0): as many as today's clear limit and stamina allow. Quests without a daily limit
        // (SP quests, etc.) go by stamina alone; quests with neither are one run. Otherwise skipCount 0 is one run (records: SP / master quests)
        let times = Math.max(1, Number(b.skipCount) || 1);
        if (b.isBulkSkip && !Number(b.skipCount) && q) {
            const limit = Number(q.DailyQuestClearLimit) ? Number(q.DailyQuestClearLimit) + (q._file === 'SubQuest.csv' ? subQuestLimitBonus(q) : 0) : Infinity;
            const cost = Number(q.ConsumeStamina) || 0;
            let n = Math.min(limit - userQuest(questId).DailyClearCount, cost > 0 ? Math.floor(inventory.stamina().value / cost) : Infinity);
            // Quests that cost items (gold-quest keys): as many as the items allow
            for (const [id, per] of Object.entries(groupItemCost(q))) n = Math.min(n, Math.floor(inventory.amount(id) / per));
            times = isReprint(q) ? n : Math.max(1, Number.isFinite(n) ? n : 1);
        }
        if (isReprint(q)) {
            const affordable = Math.floor(inventory.amount(reTicketId()) / Number(q.ConsumeReEventTicket));
            times = Math.min(affordable, Math.floor(times));
            if (times < 1) return res.status(400).json({ error: 'Not enough reprint tickets' });
        }
        const { resp, same } = template('quest/skip', questId);
        const out = resp || { result: { quest_result_temp: {} } };
        const r = out.result;
        const used = consumeForStart(q, times);
        const all = { first_drop_list: [], first_normal_drop_list: [], stage_clear_drop_list: [], quest_group_clear_drop_list: [], quest_group_normal_clear_drop_list: [], daily_drop_list: [], normal_drop_list: [], event_ticket_drop_list: [], gold_quest_defeated_enemy_reward_list: [], exp_to_gold_list: [] };
        let rank = null, daily = null;
        for (let i = 0; i < times; i++) {
            const opts = { record: r, sameQuest: same, firstClear: false };
            const { lists } = rollRewards(questId, opts);
            const rk = rankExp(rankExpOf(q), lists);
            rank = rank ? { before: rank.before, after: rk.after, added: rank.added + rk.added } : rk;
            if (opts.daily) daily = opts.daily;
            for (const k of Object.keys(all)) all[k].push(...(lists[k] || []));
        }
        for (const k of ['normal_drop_list', 'daily_drop_list', 'event_ticket_drop_list']) all[k] = reward.merge(all[k]);
        const granted = grantLists(all, inventory.newAsset());
        fillResult(r.quest_result_temp || (r.quest_result_temp = {}), { rank, stamina: used, lists: all, charExp: 0, expInfo: [] });
        r.daily_reward_received = daily || [];
        r.userQuest = countClear(questId, times, true);
        r.WeeklySkipQuest = weeklyRow(questId);
        r.InvasionQuestSlot = invasion(used.before - used.after, q);
        ownAchievements(r);
        r.UserData = inventory.overlayUserData(inventory.userData());
        r.player_all_asset = extraAsset(granted.acc, used.items);
        Object.assign(r, require('./mission').progressLists());
        if (r.freeStoneBalance != null || granted.acc.stone) r.freeStoneBalance = inventory.stones();
        console.log(L(`quest/skip: ${questId} × ${times} スタミナ ${used.before} → ${used.after} 付与 ${granted.given.length} 件`, `quest/skip: ${questId} × ${times} stamina ${used.before} → ${used.after} granted ${granted.given.length}`));
        res.json(out);
    });

    // Bulk skip (daily, sub-quest, tower). Targets are chosen in runBulk. Response shape follows the records
    for (const ep of ['quest/skip_daily', 'quest/skip_sub_quest_bulk', 'quest/skip_tower_quest']) {
        app.all('/v1/' + ep, (req, res) => {
            const { entry } = replay.lookup(ep, body(req));
            const out = entry ? clone(entry.response) : { result: {} };
            const r = out.result || (out.result = {});
            const run = runBulk(ep, body(req));
            ownAchievements(r);
            r.quest_result_temp = fillResult(r.quest_result_temp || {}, { rank: run.rank, stamina: run.stamina, lists: run.lists, charExp: 0, expInfo: [] });
            const granted = grantLists(run.lists, inventory.newAsset());
            const ud = inventory.overlayUserData(inventory.userData());
            for (const k of ['UserData', 'userData', 'user_data']) if (k in r) r[k] = ud;
            if (ep === 'quest/skip_tower_quest') { r.userQuestList = run.rows; r.TowerQuestRecord = towerRecord(); r.items = { AllItemList: inventory.assetOf(granted.acc).AllItemList || [] }; }
            else {
                r.user_quest_list = run.rows;
                r.daily_reward_received_list = run.daily;
                r.WeeklySkipQuestList = [...new Set(run.rows.map(row => weeklyRow(row.MasterQuestId)).filter(Boolean))];
            }
            if (ep === 'quest/skip_sub_quest_bulk' || 'InvasionQuestSlot' in r) r.InvasionQuestSlot = invasion(run.stamina.before - run.stamina.after);
            r.player_all_asset = inventory.assetOf(granted.acc, []);
            const ml = require('./mission').progressLists();
            for (const k of ['MissionProgressList', 'mission_progress_list']) if (k in r) r[k] = ml.MissionProgressList;
            if ('limited_mission_progress_list' in r) r.limited_mission_progress_list = ml.limited_mission_progress_list;
            if (r.freeStoneBalance != null || granted.acc.stone) r.freeStoneBalance = inventory.stones();
            console.log(L(`${ep}: ${run.rows.length} クエスト、付与 ${granted.given.length} 件、スタミナ ${run.stamina.before} → ${run.stamina.after}`, `${ep}: ${run.rows.length} quests, granted ${granted.given.length}, stamina ${run.stamina.before} → ${run.stamina.after}`));
            res.json(out);
        });
    }

    // On defeat: for quests in GroundRule's NoStaminaCostOnFailedQuest_QuestTypes, refund the stamina taken at start
    app.all('/v1/battle/fail', (req, res) => {
        const b = body(req);
        const s = state.load();
        const st = s.questStamina;
        const q = questOf(b.questId);
        const free = String(inventory.tables().rule.NoStaminaCostOnFailedQuest_QuestTypes || '').split(',').map(Number);
        if (st && st.questId === b.questId && st.cost > 0 && q && free.includes(q._type)) {
            inventory.setStamina(inventory.stamina().value + st.cost);
            s.questStamina = null;
            state.save();
            console.log(L(`battle/fail: ${b.questId} スタミナ ${st.cost} を返却`, `battle/fail: ${b.questId} refunded ${st.cost} stamina`));
        }
        saveFormation(q, b); // Save the formation even on defeat
        const { entry } = replay.lookup('battle/fail', b);
        const out = entry ? clone(entry.response) : { result: {} };
        if (st && st.questId === b.questId && s.questStamina) {
            s.questStamina = null;
            state.save();
            out.result.InvasionQuestSlot = invasion(st.cost);
        } else if (out.result && 'InvasionQuestSlot' in out.result) out.result.InvasionQuestSlot = invasion();
        if (out.result) { out.result.userData = inventory.overlayUserData(inventory.userData()); out.result.MissionProgressList = []; out.result.limited_mission_progress_list = []; }
        res.json(out);
    });
};

// ---- bulk skip ----
const emptyLists = () => ({ first_drop_list: [], first_normal_drop_list: [], stage_clear_drop_list: [], quest_group_clear_drop_list: [], quest_group_normal_clear_drop_list: [], daily_drop_list: [], normal_drop_list: [], event_ticket_drop_list: [], gold_quest_defeated_enemy_reward_list: [], exp_to_gold_list: [] });
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
const todayWeek = () => WEEK[new Date(Date.now() + 9 * 3600 * 1000).getUTCDay()];
const cleared = (id) => userQuest(id).TotalClearCount > 0;
// One quest times times (rewards, rank exp, clear count). Accumulate into acc
function runQuest(questId, times, acc, opts = {}) {
    const q = questOf(questId);
    for (let i = 0; i < times; i++) {
        const o = { firstClear: !!opts.firstClear, freeSkip: !opts.spendsStamina };
        const { lists } = rollRewards(questId, o);
        const rk = rankExp(rankExpOf(q), lists);
        acc.rank = acc.rank ? { before: acc.rank.before, after: rk.after, added: acc.rank.added + rk.added } : rk;
        if (o.daily) acc.daily.push(o.daily);
        for (const k of Object.keys(acc.lists)) acc.lists[k].push(...(lists[k] || []));
    }
    acc.rows.push(countClear(questId, times, true));
}
// Tower: this week's tower (QuestGroup period. If past, rotate A -> B -> C -> D weekly from the last period)
function currentTowerGroup() {
    const all = shop().readTable('Quest/QuestGroup.csv').filter((g) => g.QuestGroupSetId === 'TOWER_001' && g.QuestGroupStart);
    const now = Date.now();
    const started = all.filter((g) => inventory.parseJst(g.QuestGroupStart) <= now).sort((a, b) => inventory.parseJst(a.QuestGroupStart) - inventory.parseJst(b.QuestGroupStart));
    const last = started[started.length - 1];
    if (!last) return 'TOWER_A';
    if (inventory.parseJst(last.QuestGroupEnd) >= now) return last.QuestGroupId;
    const order = ['TOWER_A', 'TOWER_B', 'TOWER_C', 'TOWER_D'];
    const weeks = Math.floor((now - inventory.parseJst(last.QuestGroupStart)) / (7 * 86400 * 1000));
    return order[(order.indexOf(last.QuestGroupId) + weeks) % order.length];
}
function towerRecord() {
    const s = state.load();
    const base = baseUser().TowerQuestRecord || { HighestFloor: 0, CurrentQuestGroupId: '', CurrentClearedFloor: 0, CurrentUpdatedAt: 0 };
    const rec = { ...base, ...(s.tower || {}) };
    const g = currentTowerGroup();
    if (rec.CurrentQuestGroupId !== g) { rec.CurrentQuestGroupId = g; rec.CurrentClearedFloor = 0; }
    return rec;
}
function saveTower(rec) { const s = state.load(); s.tower = { ...rec, CurrentUpdatedAt: Math.floor(Date.now() / 1000) }; state.save(); }
const towerFloors = (g) => Object.values(tables().quest).filter((q) => q._file === 'TowerQuest.csv' && q.QuestGroupId === g).sort((a, b) => Number(a.FloorNumber) - Number(b.FloorNumber));

// Master enhancement raises the daily clear limit of sub-quests, as the client does
// (QuestUseCase.GetUserDailyClearLimit: DailyQuestClearLimit + LimitPlusUseCase.GetEffectValue).
// Difficulty 1 (normal) / 2 (hard), Adversary = strong-enemy quest. Quests without a limit stay unlimited
const SUB_LIMIT_BONUS = { '1|False': 'UpNormalSubQuestLimit', '1|True': 'UpNormalSubAdversaryQuestLimit', '2|False': 'UpHardSubQuestLimit', '2|True': 'UpHardSubAdversaryQuestLimit' };
function subQuestLimitBonus(q) {
    const col = SUB_LIMIT_BONUS[q.Difficulty + '|' + (q.Adversary === 'True' ? 'True' : 'False')];
    return col ? require('./legend_mastery').masterEffect(col) : 0;
}

function runBulk(ep, b = {}) {
    const acc = { lists: emptyLists(), rank: null, daily: [], rows: [] };
    const st0 = inventory.stamina().value;
    if (ep === 'quest/skip_daily') {
        // For each group set with daily rewards, the cleared quest open today with the highest recommended level, for the remaining receipt count
        // (no stamina used. Record: 1680 -> 1680)
        for (const [setId, rule] of Object.entries(tables().daily)) {
            const groups = new Set(Object.values(tables().group).filter((g) => g.QuestGroupSetId === setId && (!g.QuestGroupWeek || g.QuestGroupWeek.split(/[,、\s]+/).includes(todayWeek()))).map((g) => g.QuestGroupId));
            const cand = Object.values(tables().quest).filter((q) => groups.has(q.QuestGroupId) && q.IsSkip === 'True' && q.DailyRewardId && cleared(q.QuestId))
                .sort((a, b) => Number(b.RecommendLevel) - Number(a.RecommendLevel));
            // Receipt limit + campaign extras (the 2 in the record are +1 from campaigns 510 and 511)
            const left = rule.limit + campaign.dailyRewardBonus(cand[0], setId) - dailyReceived(setId);
            if (left <= 0) continue;
            if (cand[0]) runQuest(cand[0].QuestId, left, acc);
        }
    } else if (ep === 'quest/skip_sub_quest_bulk') {
        // Cleared sub-quests up to the daily limit. Newest chapter, hardest, later episodes first. Stop when stamina runs out (record: 965 -> 5)
        // If the client chose the quests and counts (quest_id_count_list [{ quest_id, skip_count }]), run just those in that order.
        // Otherwise (the recorded form) the server picks them
        const asked = Array.isArray(b.quest_id_count_list) ? b.quest_id_count_list.filter((x) => x && x.quest_id) : [];
        let subs = Object.values(tables().quest).filter((q) => q._file === 'SubQuest.csv' && q.IsSkip === 'True' && cleared(q.QuestId));
        subs.sort((a, b) => Number(b.Chapter) - Number(a.Chapter) || Number(b.Difficulty) - Number(a.Difficulty) || b.QuestId.localeCompare(a.QuestId)); // Record: boss2 -> boss1 -> 05 -> … -> 01
        const want = {};
        if (asked.length) {
            const byId = Object.fromEntries(subs.map((q) => [q.QuestId, q]));
            subs = asked.map((x) => byId[x.quest_id]).filter(Boolean);
            for (const x of asked) want[x.quest_id] = Math.max(0, Number(x.skip_count) || 0);
        }
        for (const q of subs) {
            const limit = Number(q.DailyQuestClearLimit) ? Number(q.DailyQuestClearLimit) + subQuestLimitBonus(q) : 0;
            let left = limit ? limit - userQuest(q.QuestId).DailyClearCount : 0;
            if (q.QuestId in want) left = Math.min(limit ? left : Infinity, want[q.QuestId]);
            const cost = Number(q.ConsumeStamina) || 0;
            const n = Math.min(left, cost > 0 ? Math.floor(inventory.stamina().value / cost) : left);
            if (n <= 0) continue;
            inventory.setStamina(inventory.stamina().value - cost * n);
            runQuest(q.QuestId, n, acc, { spendsStamina: true });
            acc.daily.push([]);
        }
    } else {
        // Tower: this week's tower, up to highest floor reached − 10 (record: highest 79 -> 69). First-clear reward of each floor
        const rec = towerRecord();
        const target = Math.max(0, (rec.HighestFloor || 0) - 10);
        for (const q of towerFloors(rec.CurrentQuestGroupId)) {
            const fl = Number(q.FloorNumber);
            if (fl <= rec.CurrentClearedFloor || fl > target) continue;
            runQuest(q.QuestId, 1, acc, { firstClear: true });
            rec.CurrentClearedFloor = fl;
        }
        saveTower(rec);
    }
    const rk = inventory.userRank();
    return { ...acc, rank: acc.rank || { before: rk, after: rk, added: 0 }, stamina: { before: st0, after: inventory.stamina().value } };
}

// Overlay clear counts, daily reward counts, stamina and rank on load_user_data
// Sub-quest bulk skip settings (saved, else the base data's)
function skipFilter() {
    const base = { player_account_id: (baseUser().UserData || {}).id || 10000001, chapter_selections: [], item_tool_stamina_r_enabled: 1, item_tool_stamina_sr_enabled: 1, normal_skip_count: 0, normal_assault_skip_count: 0, hard_skip_count: 0, hard_assault_skip_count: 0, ...(baseUser().SubQuestSkipFilter || {}) };
    return { ...base, ...(state.load().subQuestSkipFilter || {}) };
}
// Replace the stars and trials in a response built from a record (the recorder's) with this save's.
// The client replaces its own lists with them, so the recorder's lists made quests the player does not have skip targets
// and the result popup stopped with a null reference
function ownAchievements(r) {
    for (const k of ['AchievementList', 'achievement_list']) if (k in r) r[k] = achievementList();
    for (const k of ['TrialList', 'trial_list']) if (k in r) r[k] = trialList();
}
function overlay(result) {
    const s = state.load();
    const out = { ...result, UserData: inventory.overlayUserData(result.UserData || {}) };
    if (s.lastFormation) out.UserData.last_battle_formation = s.lastFormation;
    if (Object.keys(s.formations || {}).length) out.battle_formation_list = formationList();
    const weekly = new Map((result.WeeklySkipQuestList || []).map(r =>
        [r.MasterQuestType + ':' + r.MasterQuestGroupSetId, { ...r, WeeklySkipCount: 0 }]));
    if (s.weeklySkips?.week === skipWeek()) {
        for (const [key, row] of Object.entries(s.weeklySkips.rows)) weekly.set(key, row);
    }
    out.WeeklySkipQuestList = [...weekly.values()];
    const saved = s.questClears || {};
    if (Object.keys(saved).length) {
        const list = (result.UserQuestList || []).map((u) => (saved[u.MasterQuestId] ? publicRow(userQuest(u.MasterQuestId)) : u));
        const have = new Set(list.map((u) => u.MasterQuestId));
        for (const id of Object.keys(saved)) if (!have.has(id)) list.push(publicRow(userQuest(id)));
        out.UserQuestList = list;
    }
    if (s.tower) out.TowerQuestRecord = towerRecord();
    if (s.subQuestSkipFilter) out.SubQuestSkipFilter = skipFilter();
    if ((s.achievements || []).length) out.AchievementList = achievementList();
    if ((s.trials || []).length) out.TrialList = trialList();
    if (Object.keys(s.dailyReward || {}).length && Array.isArray(result.daily_reward_received_list)) {
        out.daily_reward_received_list = result.daily_reward_received_list.map((x) => ({ ...x, daily_reward_received_count: dailyReceived(x.quest_group_set_id) }));
    }
    return out;
}
module.exports.invasion = invasion;
module.exports.overlay = overlay;
module.exports.achievementList = achievementList;
module.exports.trialList = trialList;
module.exports.rollRewards = rollRewards;
module.exports.questOf = questOf;
module.exports.userQuest = userQuest;
module.exports.mainStatus = mainStatus;
module.exports.advanceMain = advanceMain;
module.exports.resetMain = resetMain;
module.exports.groupSetOf = groupSetOf;
module.exports.formationList = formationList;
