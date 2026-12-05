// Small APIs whose real-server traffic could not be recorded (read flags, settings, locks, etc.).
//   Response shapes are guesses based on client definitions (~Api.TemporaryResponse in dump/dump.cs). Not checked against real-server records.
//   Stateful ones (read flags, auto-sell, locks, confirmed) are saved in lib/state.js and overlaid on load_user_data.
//
//   POST /v1/announcement/reset_visual_skip_target   AnnouncementVisualReadCancelApi  response { success }
//   GET  /v1/user/load_simple_user_data              LoadSimpleUserDataApi            response { UserData, paidStoneBalance }
//   POST /v1/user/expired_medal_exchanged            ExpiredMedalExchangedApi         response { player_all_asset, expired_medal_exchanged }
//   POST /v1/recollection/delete_list                RecollectionDeleteListApi        request { master_quest_id_list } (no response struct)
//   POST /v1/adventure/read                          ReadAdvApi                       request { master_quest_group_id } response { adventure_read }
//   POST /v1/story/confirm                           ConfirmCharacterStoryApi         request { IsMainCharacter, PlayerAccountId, MasterCharacterId, MasterStoryIdList } response { UserCharacterStoryList }
//   POST /v1/baggage/set_auto_sell_item              AutoSellItemSettingApi           request { master_item_id_list } response { auto_sell_item_id_list }
//   POST /v1/baggage/lock_item                       LockItemApi                      request { item_id_list } response { item_list } (toggles on each press; same behavior as the baggage/lock record)
//   POST /v1/baggage/lock                            LockApi                          request { equipmentIdList, amulet_id_list } response { equipmentList, amulet_list }
//        (only this one has a real-server record: baggage_lock in captures. Returns the whole target rows with HasLocked toggled)
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const state = require('./state');

const ROOT = path.join(__dirname, '..');
let baseCache = null;
const baseUser = () => baseCache || (baseCache = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'v1', 'user', 'load_user_data.json'), 'utf8').replace(/^﻿/, '')));
const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
// Remove "none" (hidden) and empties from an ID array. In the base data, "hidden" is an empty array
const cleanIds = (v) => (Array.isArray(v) ? v.map(String).filter((x) => x && x.toLowerCase() !== 'none') : []);
const strList = (v) => (Array.isArray(v) ? v.map(String) : []);

// Overlay lock state on the current item rows (counts reflect admin-page grants and engage consumption)
function itemDetail(id) {
    const row = require('./engage').itemRow(id); // Required here to avoid a circular dependency
    const locked = (state.load().lockedItems || {})[id];
    const base = (baseUser().result.ItemList.AllItemList || []).find((i) => i.master_item_id === id);
    return { ...(base || {}), ...row, has_expired_at: base ? base.has_expired_at : false, expired_at: base ? base.expired_at : 0, has_locked: locked === undefined ? !!(base && base.has_locked) : locked };
}

// Overlay read adventures, auto-sell settings, item locks and confirmed stories on load_user_data (result)
function overlay(result) {
    const s = state.load();
    const out = { ...result };
    if ((s.adventureRead || []).length) {
        const have = new Set((result.adventure_read_list || []).map((x) => x.master_quest_group_id));
        out.adventure_read_list = (result.adventure_read_list || []).concat(s.adventureRead.filter((x) => !have.has(x.master_quest_group_id)));
    }
    if (Array.isArray(s.autoSellItems)) out.auto_sell_item_id_list = s.autoSellItems;
    // My-page background and displayed character. Return "none" (hidden) as empty (returned as is, the game looks for an asset named "none" and crashes)
    if (s.mypageBackground) out.UserMyPageBackgroundList = Object.fromEntries(['background_id', 'still_id', 'story_id', 'bgm_id'].map((k) => [k, cleanIds(s.mypageBackground[k])]));
    const locked = s.lockedItems || {};
    if (Object.keys(locked).length && result.ItemList) {
        out.ItemList = {
            ...result.ItemList,
            AllItemList: (result.ItemList.AllItemList || []).map((i) => (Object.prototype.hasOwnProperty.call(locked, i.master_item_id) ? { ...i, has_locked: locked[i.master_item_id] } : i))
        };
    }
    const lockEq = s.lockedEquipment || {};
    const lockAm = s.lockedAmulets || {};
    if ((Object.keys(lockEq).length || Object.keys(lockAm).length) && out.ItemList) {
        out.ItemList = {
            ...out.ItemList,
            EquipmentList: (out.ItemList.EquipmentList || []).map((e) => (Object.prototype.hasOwnProperty.call(lockEq, e.Id) ? { ...e, HasLocked: lockEq[e.Id] } : e)),
            amulet_list: (out.ItemList.amulet_list || []).map((a) => (Object.prototype.hasOwnProperty.call(lockAm, a.id) ? { ...a, has_locked: lockAm[a.id] } : a))
        };
    }
    if (out.shop_stock_info) out.shop_stock_info = require('./shop').overlayStock(out.shop_stock_info);
    const got = new Set(s.totalRewardReceived || []);
    if (got.size) out.mission_total_reward_list = (out.mission_total_reward_list || []).filter((x) => !got.has(x.beginner_mission_total_reward_id))
        .concat([...got].map((id) => ({ beginner_mission_total_reward_id: id, is_received: true })));
    const confirmed = new Set(s.storyConfirmed || []);
    if (confirmed.size) {
        out.UserCharacterStoryList = (result.UserCharacterStoryList || []).map((x) => (confirmed.has(x.MasterCharacterId + '|' + x.StoryId) ? { ...x, IsConfirmed: true } : x));
    }
    // Read flags for selling, equipment, links, skills, feature unlocks (lib/character_items.js)
    return require('./character_items').overlay(out);
}

module.exports = function register(app) {
    // My-page background, displayed character (still), story, BGM (ChangeMyPageBackgroundApi).
    //   Save { background_id: [], still_id: [], story_id: [], bgm_id: [] } to state.mypageBackground (excluding "none" = hidden),
    //   and overlay on UserMyPageBackgroundList in load_user_data. Response is { result: [] } as in the records
    app.all('/v1/user/change_mypage_background', (req, res) => {
        const b = body(req);
        const arr = cleanIds;
        const s = state.load();
        s.mypageBackground = { background_id: arr(b.background_id), still_id: arr(b.still_id), story_id: arr(b.story_id), bgm_id: arr(b.bgm_id) };
        state.save();
        console.log('user/change_mypage_background:', JSON.stringify(s.mypageBackground));
        res.json({ result: [] });
    });

    app.all('/v1/announcement/reset_visual_skip_target', (req, res) => res.json({ result: { success: 'true' } }));

    app.all('/v1/user/load_simple_user_data', (req, res) => {
        // Stamina and rank are the current values from lib/inventory.js
        const ud = require('./inventory').overlayUserData({ ...baseUser().result.UserData, ...(state.load().profile || {}) });
        res.json({ result: { UserData: ud, paidStoneBalance: 0 } });
    });

    // Expired medal exchange. Offline, expired medals are assumed not to occur, so return no exchange
    app.all('/v1/user/expired_medal_exchanged', (req, res) => res.json({ result: { player_all_asset: [], expired_medal_exchanged: null } }));

    // Deletion from the recollection list. recollection/get_list replays records, so deletion is not saved
    app.all('/v1/recollection/delete_list', (req, res) => res.json({ result: [] }));

    app.all('/v1/adventure/read', (req, res) => {
        const id = String(body(req).master_quest_group_id || '');
        const s = state.load();
        s.adventureRead = s.adventureRead || [];
        const exist = (baseUser().result.adventure_read_list || []).concat(s.adventureRead).find((x) => x.master_quest_group_id === id);
        let row = exist;
        if (!row) {
            row = { id: state.newId(), player_account_id: baseUser().result.UserData.id, master_quest_group_id: id };
            s.adventureRead.push(row);
            state.save();
        }
        res.json({ result: { adventure_read: row } });
    });

    app.all('/v1/story/confirm', (req, res) => {
        const b = body(req);
        const charId = String(b.MasterCharacterId || '');
        const ids = strList(b.MasterStoryIdList);
        const s = state.load();
        s.storyConfirmed = s.storyConfirmed || [];
        for (const sid of ids) {
            const k = charId + '|' + sid;
            if (!s.storyConfirmed.includes(k)) s.storyConfirmed.push(k);
        }
        state.save();
        // The response is that character's story rows (base data + those read on this server) marked as confirmed
        const rows = baseUser().result.UserCharacterStoryList.concat(s.storyRead || []).filter((x) => x.MasterCharacterId === charId);
        const seen = new Set();
        const list = rows.filter((x) => (seen.has(x.StoryId) ? false : seen.add(x.StoryId)))
            .map((x) => (ids.includes(x.StoryId) ? { ...x, IsConfirmed: true } : x));
        res.json({ result: { UserCharacterStoryList: list } });
    });

    app.all('/v1/baggage/set_auto_sell_item', (req, res) => {
        const ids = strList(body(req).master_item_id_list);
        const s = state.load();
        s.autoSellItems = ids;
        state.save();
        res.json({ result: { auto_sell_item_id_list: ids } });
    });

    app.all('/v1/baggage/lock_item', (req, res) => {
        const ids = strList(body(req).item_id_list);
        const s = state.load();
        s.lockedItems = s.lockedItems || {};
        for (const id of ids) s.lockedItems[id] = !itemDetail(id).has_locked;
        state.save();
        res.json({ result: { item_list: ids.map(itemDetail) } });
    });

    // Cumulative beginner mission rewards (MissionReceiveTotalRewardApi). Rewards: Mission/BeginnerMissionTotalReward.csv -> Reward/DecisionRewardTable.csv.
    // Things that cannot be given (amulets, paid gems) are logged but listed in item_format_list. In the base data all 5 are already received, so this is normally not called
    app.all('/v1/mission/receive_total_reward', (req, res) => {
        const shop = require('./shop');
        const ids = strList(body(req).total_reward_id_list);
        const s = state.load();
        s.totalRewardReceived = s.totalRewardReceived || [];
        const groups = Object.fromEntries(shop.readTable('Mission/BeginnerMissionTotalReward.csv').map((r) => [r.BeginnerMissionTotalRewardId, String(r.RewardIdList || '').split(/\s+/).filter(Boolean)]));
        const rewards = shop.readTable('Reward/DecisionRewardTable.csv');
        const formats = []; const items = [];
        const baseGot = new Set((baseUser().result.mission_total_reward_list || []).filter((x) => x.is_received).map((x) => x.beginner_mission_total_reward_id));
        for (const id of ids) {
            if (s.totalRewardReceived.includes(id) || baseGot.has(id)) { console.log(L('mission/receive_total_reward: 受け取り済み', 'mission/receive_total_reward: already received'), id); continue; }
            s.totalRewardReceived.push(id);
            for (const rid of groups[id] || []) {
                for (const r of rewards.filter((x) => Object.values(x)[1] === rid)) {
                    const row = Object.values(r); // 0 version, 1 reward ID, 2 sheet type, 3 item ID, 4 count
                    const f = { sheet_type: Number(row[2]), master_id: row[3], amount: Number(row[4]) || 1 };
                    formats.push(f);
                    const e = shop.expand(f.sheet_type, f.master_id, f.amount);
                    if (e.unsupported.length) console.log(L('mission/receive_total_reward: 渡せない報酬', 'mission/receive_total_reward: reward cannot be granted'), f.master_id);
                    else items.push(...e.items);
                }
            }
        }
        const { changed, asset } = shop.grant(items, []);
        state.save();
        const base = baseUser().result;
        res.json({
            result: {
                item_format_list: formats,
                present_item_format_list: [],
                player_all_asset: { ...asset, AllItemList: [...changed].map(itemDetail) },
                MissionProgressList: [],
                mission_total_reward_list: overlay({ mission_total_reward_list: base.mission_total_reward_list }).mission_total_reward_list,
                userData: { ...base.UserData, ...(s.profile || {}) },
                limited_mission_progress_list: []
            }
        });
    });

    // Equipment/amulet locks. IDs not found are not included in the response
    app.all('/v1/baggage/lock', (req, res) => {
        const b = body(req);
        const eqIds = (Array.isArray(b.equipmentIdList) ? b.equipmentIdList : []).map(String);
        const amIds = (Array.isArray(b.amulet_id_list) ? b.amulet_id_list : []).map(String);
        const s = state.load();
        s.lockedEquipment = s.lockedEquipment || {};
        s.lockedAmulets = s.lockedAmulets || {};
        const list = baseUser().result.ItemList;
        const equipmentList = [];
        for (const id of eqIds) {
            // Current rows including newly obtained and enhanced equipment (lib/character_items.js)
            const e = require('./character_items').equipmentRows().find((x) => String(x.Id) === id);
            if (!e) { console.log(L('baggage/lock: 装備が見つかりません', 'baggage/lock: equipment not found'), id); continue; }
            const now = Object.prototype.hasOwnProperty.call(s.lockedEquipment, id) ? s.lockedEquipment[id] : !!e.HasLocked;
            s.lockedEquipment[id] = !now;
            equipmentList.push({ ...e, HasLocked: !now });
        }
        const amuletList = [];
        for (const id of amIds) {
            const a = (list.amulet_list || []).find((x) => String(x.id) === id);
            if (!a) { console.log(L('baggage/lock: アミュレットが見つかりません', 'baggage/lock: amulet not found'), id); continue; }
            const now = Object.prototype.hasOwnProperty.call(s.lockedAmulets, id) ? s.lockedAmulets[id] : !!a.has_locked;
            s.lockedAmulets[id] = !now;
            amuletList.push({ ...a, has_locked: !now });
        }
        state.save();
        res.json({ result: { equipmentList, amulet_list: amuletList } });
    });
};

module.exports.overlay = overlay;
