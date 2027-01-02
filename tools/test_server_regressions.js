// Run from the repository root with node tools/test_server_regressions.js.
// Keep all writes to player state in a unique temporary save.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'offclo-test-'));
process.env.USER_STATE_FILE = path.join(dir, 'test.json');
const state = require('../lib/state');
const inventory = require('../lib/inventory');
const gacha = require('../lib/gacha');
const classes = require('../lib/classup');
const config = require('../lib/config');
const https = require('node:https');
const http = require('node:http');
let server;
async function run() {
    // Use the real Express handlers on an ephemeral loopback port.
    const create = https.createServer;
    https.createServer = (_, app) => {
        server = http.createServer(app);
        server.listen = () => http.Server.prototype.listen.call(server, 0, '127.0.0.1');
        return server;
    };
    try { require('../server'); } finally { https.createServer = create; }
    await require('node:events').once(server, 'listening');
    async function post(endpoint, body = {}, platform = 'pcr') {
        const res = await fetch('http://127.0.0.1:' + server.address().port + '/v1/' + endpoint, {
            method: 'POST', headers: { platform, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        const data = await res.json();
        assert.equal(res.status, 200, JSON.stringify(data.error));
        return data.result;
    }
    state.reset();
    const id = 'Ch017400101';
    const { character, skills } = gacha.makeCharacter(id);
    state.load().mainCharacters.push(character);
    state.load().skillRows.push(...skills);
    state.save();
    assert.equal(character.skill_cost_limit, 5);
    const supportCharacterMasterId = gacha.userResult().CharacterList.supportCharacterList[0].master_character_id;
    await post('character/link', { mainCharacterMasterId: id, supportCharacterMasterId });
    for (let level = 1; level <= 4; level++) {
        classes.topUp(id);
        const row = (await post('class_up/level_up', { master_character_id: id }, level % 2 ? 'pcr' : 'dgs')).main_character;
        assert.equal(row.class_level, level);
        assert.equal(row.skill_cost_limit, 6);
        assert.equal(classes.apply(row).skill_cost_limit, 6);
        const loaded = (await post('user/load_user_data')).CharacterList.mainCharacterList.find(c => c.master_character_id === id);
        for (const k of ['skill_cost_limit','class_level','StatusList','AdditionalStatus','TotalBattlePower']) assert.deepEqual(row[k], loaded[k]);
    }
    for (const item of classes.backInfo(id).cost) require('../lib/engage').setItemAmount(item.id, item.amount);
    const back = (await post('class_up/level_down', { master_character_id: id })).main_character;
    assert.equal(back.class_level, 3);
    assert.equal(back.skill_cost_limit, 6);
    const unlink = await post('character/link', { supportCharacterMasterId });
    assert.deepEqual(unlink.linkedMainCharacter.StatusList, back.StatusList);
    const sup = gacha.userResult().CharacterList.supportCharacterList[0];
    state.load().classLevels[sup.master_character_id] = 1;
    assert.equal(classes.apply(sup).skill_cost_limit, undefined);
    state.save();
    for (const paid of [true, false]) {
        const get = config.get;
        config.get = key => key === 'gemsAsPaid' ? paid : get(key);
        inventory.setStones(300);
        await post('payment/get_payment_info');
        inventory.add('Item_Stone_Free', 50);
        for (const ep of ['payment/update_free_currency','user/load_simple_user_data','payment/get_payment_info']) {
            const result = await post(ep, {}, paid ? 'dgs' : 'pcr');
            assert.equal(result.paidStoneBalance, paid ? 350 : 0);
            assert.equal(result.freeStoneBalance, paid ? 0 : 350);
        }
        config.get = get;
    }
    const invasion = () => post('quest/get_invasion').then(r => r.InvasionQuestSlot);
    assert.deepEqual(await invasion(), []);
    const quest = require('../lib/quest');
    quest.advanceMain(1, 28);
    assert.deepEqual((await post('user/update_user_data', {}, 'dgs')).InvasionQuestSlot, []);
    const storyId = 'Main_012_04_s';
    const story = { quest_id: storyId, is_clear: true, skippedScenarios: ['sc_main12_3'] };
    const started = Date.now();
    await post('quest/start', {questId: storyId}, 'dgs');
    const end = await post('quest/end', story, 'dgs');
    assert.ok(Date.now() - started >= 580);
    assert.equal(end.quests[0].MasterQuestId, storyId);
    assert.equal(end.quests[0].TotalClearCount, 1);
    assert.equal(end.quests[0].MasterQuestType, 1);
    assert.deepEqual(await invasion(), []);
    assert.equal(quest.mainStatus().latest.chapter, 29);
    assert.equal(quest.userQuest('Main_012_05_m').TotalClearCount, 0);
    await post('quest/start', {questId: 'Main_012_06_s'}, 'dgs');
    await post('quest/end', {quest_id: 'Main_012_06_s', is_clear: false}, 'dgs');
    assert.equal(quest.mainStatus().latest.chapter, 29);
    state.load().questClears = { Main_013_01_m: { TotalClearCount: 1 } };
    state.save();
    const first = await invasion();
    assert.equal(first.length, 1);
    assert.deepEqual((await post('user/update_user_data', {}, 'dgs')).InvasionQuestSlot, first);
    assert.deepEqual(await invasion(), first);
    inventory.setStamina(500);
    const guildCoin = 'Item_Currency_Guild';
    const coinsBefore = inventory.amount(guildCoin);
    const skip = await post('quest/skip', {questId:'Sub_01_01_Normal_b', skipCount: 10});
    const spent = 10 * quest.questOf('Sub_01_01_Normal_b').ConsumeStamina;
    assert.equal(inventory.amount(guildCoin), coinsBefore + spent);
    assert.equal(skip.player_all_asset.AllItemList.find(x => x.master_item_id === guildCoin).amount, coinsBefore + spent);
    assert.equal(skip.quest_result_temp.event_ticket_drop_list[0].amount, spent * 4);
    assert.equal(skip.InvasionQuestSlot.length, 2);
    assert.deepEqual(await invasion(), skip.InvasionQuestSlot);
    const level50 = slot => require('../lib/shop').readTable('Quest/InvasionQuest.csv').find(q =>
        +q.QuestType === slot.InvasionQuestType && +q.InvasionQuestSubGroup === slot.SubGroupNumber && +q.RecommendLevel === 50).QuestId;
    const battle = { questId: level50(first[0]) };
    const other = skip.InvasionQuestSlot.slice(1);
    await post('quest/start', battle);
    const win = await post('battle/win', battle);
    assert.deepEqual(win.InvasionQuestSlot, other);
    assert.deepEqual(await invasion(), other);
    assert.equal(state.load().invasion.spent, 110);
    const otherQuest = {questId: level50(other[0])};
    await post('quest/start', otherQuest);
    await post('battle/fail', otherQuest);
    assert.deepEqual(await invasion(), other);
    const skipped = await post('quest/skip', { ...otherQuest, skipCount: 1 });
    assert.deepEqual(skipped.InvasionQuestSlot, []);
    assert.deepEqual(await invasion(), []);

    assert.equal(state.load().questStamina, null);
    const slots = require('../lib/invasion').slots;
    delete state.load().invasion; // Isolate the fixed clock from real-time slots above.
    const now = Date.UTC(2027, 0, 1, 15) / 1000;
    assert.equal(slots(99, now).length, 1);
    assert.equal(slots(201, now).length, 4);
    assert.equal(slots(300, now).length, 4);
    const later = slots(0, now + 43200);
    assert.equal(later.length, 1);
    assert.equal(later[0].VisibleEndTime, now + 86400);
    const params = { master_abyssal_maze_id: 'AbyssalMaze_0012', master_season_id: 'Season_12_01', preset_master_id: 'maze_test' };
    const maze = (name, extra = {}) => post('abyssal_maze/' + name, { ...params, ...extra }, 'dgs');
    const ranking = (platform = 'pcr') => post('ranking/load_abyssal_maze_ranking_data',
        {master_abyssal_maze_id: params.master_abyssal_maze_id}, platform);
    const empty = await ranking();
    assert.equal(empty.length, 8);
    assert.ok(empty.every(x => x.self_ranking.rank === 0 && x.ranking_list.length === 0));
    const initial = await maze('update');
    assert.equal(initial.abyssal_maze_selectable_door_list.length, 3);
    assert.deepEqual(await maze('update'), initial);
    assert.equal((await maze('select_preset')).abyssal_maze.selected_preset, true);
    const hp = [{ is_main: true, master_character_id: id, remaining_hp_ratio: 0.75 }];
    for (let i = 1; i <= 10; i++) {
        const d = (await maze('update')).abyssal_maze_selectable_door_list[i % 3];
        const selected = await maze('select_door', {door_id: d.door_id});
        const e = selected.abyssal_maze_selectable_effect_list[0];
        assert.equal(e.abyssal_maze_selectable_door_id, d.door_id);
        await maze('select_effect', {effect_id: e.effect_id});
        const saved = await maze('update');
        assert.deepEqual(saved.abyssal_maze_selected_effect, e);
        const request = { questId: d.master_quest_id, abyssalMazeId: params.master_abyssal_maze_id,
            seasonId: params.master_season_id, abyssalMazeBattleCategoryId: d.master_battle_category_id, remainingHpList: hp };
        await post('quest/start', request);
        const result = await post('battle/win', request);
        assert.equal(result.abyssal_maze.now_position, i + 1);
        assert.deepEqual(result.challenge_character_list, hp);
        assert.equal(result.abyssal_maze_cleared_battle_list.length, i);
        assert.deepEqual(result.abyssal_maze_selectable_door_list, (await maze('update')).abyssal_maze_selectable_door_list);
    }
    const reset = await maze('reset');
    assert.equal(reset.abyssal_maze.now_position, 1);
    assert.equal(reset.abyssal_maze.highest_position, 10);
    assert.deepEqual(reset.challenge_character_list, []);
    const scores = await ranking();
    assert.deepEqual(scores, await ranking('dgs'));
    assert.equal(scores.find(x => x.schedule_id === 88).self_ranking.rank_value, 10);
    assert.equal(scores.filter(x => x.ranking_list.length).length, 1);
    const base = 'http://127.0.0.1:' + server.address().port;
    const before = fs.readFileSync(process.env.USER_STATE_FILE, 'utf8');
    const missing = Object.keys(require('../lib/api_fallback').missing);
    assert.equal(missing.length, 30);
    for (const platform of ['pcr', 'dgs']) {
        for (const key of [...missing, 'future/not_registered']) {
            for (const method of ['GET', 'POST']) {
                const response = await fetch(base + '/v1/' + key + '?event_id=1', { method, headers: { platform } });
                assert.equal(response.status, 200, key);
                assert.equal(response.headers.get('x-offclo-dummy'), key.startsWith('future/') ? 'generic' : 'known', key);
                const { result } = await response.json();
                assert.ok(result && typeof result === 'object', key);
                if (key === 'friend/get_friend_list') assert.deepEqual(result.friend_list, []);
                if (key === 'payment/update_purchasing') assert.equal(result.freeStoneBalance + result.paidStoneBalance, inventory.stones());
            }
        }
    }
    assert.equal((await post('gacha/roll', { gachaId: 'Missing_Test_Id' })).isGachaPeriod, false);
    assert.equal(fs.readFileSync(process.env.USER_STATE_FILE, 'utf8'), before);
    for (const url of ['/v1/missing.png', '/not-an-api', '/pcr/missing.png']) {
        assert.equal((await fetch(base + url)).status, 404, url);
    }
    assert.equal((await fetch(base + '/admin/api/test', {method: 'POST', headers: {origin: 'https://invalid.example'}})).status, 403);
    for (const url of ['announcement/get_all', 'pc_under_banner/get_all', 'master/load_master_data']) {
        const r = await fetch(base + '/v1/' + url);
        assert.equal(r.status, 200, url);
        assert.equal(r.headers.get('x-offclo-dummy'), null, url);
        await r.arrayBuffer();
    }
    // Inject sendFile failures only in this process, without altering real files or permissions.
    const stat = fs.stat;
    try {
        for (const code of ['ENOENT', 'EACCES']) {
            fs.stat = (filename, ...args) => {
                if (!String(filename).endsWith('receive_one_time_operation.json')) return stat(filename, ...args);
                process.nextTick(args.at(-1), Object.assign(new Error(code), { code, status: code === 'EACCES' ? 403 : 404 }));
            };
            const r = await fetch(base + '/v1/user/receive_one_time_operation', {method: 'POST'});
            assert.equal(r.status, 200);
            assert.equal(r.headers.get('x-offclo-dummy'), 'known');
            assert.deepEqual((await r.json()).result.CharacterList.mainCharacterList, []);
        }
    } finally { fs.stat = stat; }
    const gear = require('../lib/character_items').equipmentRows()[0];
    const book = 'Item_Material_Enchant_R_01';
    const engage = require('../lib/engage');
    engage.setItemAmount(book, 5);
    engage.setItemAmount('Item_Currency_Gold', 1000000);
    const equipment = { targetEquipmentUserId: gear.Id, enchantItemMasterId: book };
    const preview = await post('baggage/enchantEquipmentStart', equipment);
    assert.ok(preview.targetEquipment.previewEnchantId);
    const fixed = await post('baggage/enchantEquipmentFix', equipment);
    assert.equal(fixed.targetEquipment.currentEnchantId, preview.targetEquipment.previewEnchantId);
    const assertLocked = (result, i) => {
        const prev = fixed.targetEquipment.enchantList[i];
        const next = result.targetEquipment.enchantList[i];
        assert.ok(prev.currentType);
        assert.deepEqual([next.alterType, next.alterValue, next.alterMaxValue], [prev.currentType, prev.currentValue, prev.currentMaxValue]);
    };
    const single = await post('baggage/enchantEquipmentStart', { ...equipment, lock_slot_numbers: [1, 3] }, 'dgs');
    assertLocked(single, 0);
    assertLocked(single, 2);
    const bulk = await post('baggage/enchant_equipment_start_bulk', {
        target_equipment_user_id: gear.Id, enchant_item_master_id: book, enchant_count: 1, lock_slot_numbers: [2], wish_type_list: []
    });
    assert.equal(bulk.enchant_count, 1);
    assertLocked(bulk, 1);
    assert.equal(inventory.amount(book), 2);

    const ticket = 'Item_Re_EventTicket';
    const reprint = { questId: 'Eve_01_boss_51' };
    const coin = 'Item_Currency_ScoreAttackCoin';
    const coinDrop = r => r.quest_result_temp.normal_drop_list.find(x => x.master_id === coin).amount;
    const initialCoins = inventory.amount(coin);
    const balance = r => r.player_all_asset.AllItemList.find(x => x.master_item_id === ticket).amount;
    engage.setItemAmount(ticket, 1030);
    await post('quest/start', reprint, 'dgs');
    const clear = await post('battle/win', reprint, 'dgs');
    assert.equal(coinDrop(clear), 50);
    assert.equal(balance(clear), 830);
    assert.equal(balance({player_all_asset: clear.items}), 830);
    const once = await post('quest/skip', { ...reprint, skipCount: 0, isBulkSkip: false });
    assert.equal(balance(once), 630);
    const all = await post('quest/skip', { ...reprint, skipCount: 0, isBulkSkip: true }, 'dgs');
    assert.equal(coinDrop(once), 50);
    assert.equal(coinDrop(all), 150);
    assert.equal(balance(all), 30);
    assert.deepEqual(once.WeeklySkipQuest, { MasterQuestGroupSetId: 'EVE_001', MasterQuestType: 12, WeeklySkipCount: 1 });
    assert.deepEqual(all.WeeklySkipQuest, { ...once.WeeklySkipQuest, WeeklySkipCount: 4 });
    const weekly = () => gacha.userResult().WeeklySkipQuestList.filter(r => r.MasterQuestGroupSetId === 'EVE_001');
    assert.deepEqual(weekly().find(r => r.MasterQuestType === 12), all.WeeklySkipQuest);
    assert.equal(weekly().find(r => r.MasterQuestType === 8).WeeklySkipCount, 0);
    state.load().weeklySkips.week--;
    assert.equal(weekly().find(r => r.MasterQuestType === 12).WeeklySkipCount, 0);
    assert.equal(all.userQuest.TotalClearCount - once.userQuest.TotalClearCount, 3);
    assert.equal(inventory.amount(ticket), 30);
    assert.deepEqual(all.quest_result_temp.event_ticket_drop_list, []);
    assert.ok(!all.quest_result_temp.normal_drop_list.some(x => x.master_id === guildCoin));
    for (const endpoint of ['quest/start', 'quest/skip']) {
        const denied = await fetch(base + '/v1/' + endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...reprint, isBulkSkip: true, skipCount: 0 })
        });
        assert.equal(denied.status, 400);
        assert.equal(inventory.amount(ticket), 30);
        assert.equal(quest.userQuest(reprint.questId).TotalClearCount, all.userQuest.TotalClearCount);
    }
    const expensive = require('../lib/shop').readTable('Quest/EventQuest.csv').find(x => Number(x.ConsumeReEventTicket) === 400);
    engage.setItemAmount(ticket, 899);
    const capped = await post('quest/skip', { questId: expensive.QuestId, skipCount: 3, isBulkSkip: false });
    assert.equal(balance(capped), 99);
    assert.equal(capped.userQuest.DailySkipCount, 2);
    const normal = 'Sub_01_01_Normal_b';
    const free = quest.rollRewards(normal, { freeSkip: true }).lists;
    assert.deepEqual(free.event_ticket_drop_list, []);
    assert.ok(!free.normal_drop_list.some(x => x.master_id === guildCoin));
    assert.equal(quest.rollRewards(normal).lists.event_ticket_drop_list[0].amount, 4 * quest.questOf(normal).ConsumeStamina);
    assert.equal(coinDrop(capped), 200);
    assert.equal(inventory.amount(coin), initialCoins + 450);
    assert.ok(!quest.rollRewards(normal).lists.normal_drop_list.some(x => x.master_id === coin));

    const sr = 'Item_Tool_Stamina_SR';
    const rankModule = require('../lib/master_rank');
    const originalRank = rankModule.rank;
    try {
        const day = Math.floor((Date.now() / 1000 + 9 * 3600) / 86400);
        for (const [rank, extra, gap] of [[0,0,1],[1,2,1],[5,4,1],[10,7,1],[15,9,1],[20,12,35]]) {
            state.reset();
            rankModule.rank = () => rank;
            state.load().masterRankBonusDay = day - gap;
            state.save();
            await post('login_bonus/receive', {}, 'dgs');
            await post('login_bonus/receive');
            const gifts = (await post('present/list')).presentList;
            const bottles = gifts.filter(p => p.masterContentId === sr);
            assert.deepEqual(bottles.map(p => p.amount), extra ? [2,extra * Math.min(30,gap)] : [2]);
            if (rank) assert.equal(gifts.find(p => p.masterContentId === 'Item_Tool_Stamina_R').amount, rank * Math.min(30,gap));
            const before = inventory.amount(sr);
            await post('present/receive', {presentIdList: bottles.map(p => p.id)});
            assert.equal(inventory.amount(sr), before + 2 + extra * Math.min(30,gap));
        }
    } finally { rankModule.rank = originalRank; }
    const collab = require('../lib/collab_gacha');
    const getConfig = config.get;
    const getMaster = async (path, platform) => {
        const response = await fetch(base + '/v1/master/' + path, { headers: {platform} });
        assert.equal(response.status, 200);
        return (await response.json()).result.master_gacha;
    };
    let buttonId;
    try {
        for (const [lang, platform] of [['ja','pcr'], ['en','dgs']]) {
            config.get = k => k === 'language' ? lang : getConfig(k);
            const data = await getMaster('load_master_data', platform);
            const groups = data.gacha_group.filter(x => x.gacha_group_id === collab.group);
            assert.equal(groups.length, 1);
            assert.equal(groups[0].gacha_tab_name === 'Free + Collab', lang === 'en');
            assert.ok(groups[0].is_free && groups[0].max_roll_number >= 999999);
            assert.ok(data.gacha_group.some(x => x.gacha_group_id === 'Sp00039'));
            assert.equal(data.gacha_base_info.find(x => x.gacha_id === collab.gacha).first_table_id, collab.table);
            assert.equal(data.gacha_group_setting.find(x => x.gacha_group_id === collab.group).gacha_id, collab.gacha);
            buttonId = data.gacha_detail_info.find(x => x.gacha_id === collab.gacha).button_setting;
            assert.equal(data.gacha_button_setting.find(x => x.button_id === buttonId).roll_number, 10);
        }
    } finally { config.get = getConfig; }
    const rates = async id => (await getMaster('load_gacha_providing_ratio_master_data?firstTableId=' + id, 'dgs')).providing_ratio_item;
    const original = new Set((await rates(collab.source)).map(x => x.item_format.master_id));
    const pool = await rates(collab.table);
    const extra = pool.filter(x => !original.has(x.item_format.master_id));
    assert.equal(original.size, 346);
    assert.equal(extra.length, 34);
    assert.equal(new Set(pool.map(x => x.item_format.master_id)).size, 380);
    const units = rows => rows.reduce((sum,x) => sum + Math.round(+x.providing_ratio * 100000), 0);
    assert.equal(units(pool), 10000000);
    for (const kind of [31,32]) assert.equal(units(pool.filter(x => x.gacha_display_parts_type === kind)), 1500000);
    const chars = require('../lib/shop').readTable('Character/Character.csv');
    for (const row of extra) {
        const id = row.item_format.master_id;
        assert.equal(chars.find(c => c.CharacterID === id).Rarity, '4');
        assert.equal(gacha.makeCharacter(id).isMain, row.gacha_display_parts_type === 31);
    }
    const ticketId = 'Item_Ticket_Gacha_R10_420';
    await post('user/load_user_data');
    const tickets = inventory.amount(ticketId);
    const rng = Math.random;
    try {
        for (const entry of [extra[0],extra.at(-1),pool[0]]) {
            const index = pool.indexOf(entry);
            const sample = (units(pool.slice(0, index)) + units([entry]) / 2) / 10000000;
            Math.random = () => sample;
            const r = await post('gacha/roll', {gachaGroupId:collab.group, gachaId:collab.gacha, buttonId, appearNumber:1}, 'dgs');
            const pulls = r.GachaEmisions.GachaEmissions;
            assert.equal(pulls.length, 10);
            assert.equal(pulls[0].ItemId, entry.item_format.master_id);
            assert.ok(pulls.some(p => pool.some(x => x.item_format.master_id === p.ItemId && x.gacha_display_parts_type >= 31)));
            assert.equal(inventory.amount(ticketId), tickets);
            assert.equal(r.UserAssetGachaGroupList.find(x => x.gachaGroupId === collab.group).gachaList[0].buttonList[0].totalCount, 0);
        }
    } finally { Math.random = rng; }
    state.reset();
    const ids = ['BeginnerMission_Day_01_003', 'BeginnerMission_Day_01_002'];
    state.load().missions = Object.fromEntries(ids.map(MissionId => [MissionId, { MissionId, MissionType: 3, IsAchieved: true, IsReceived: false, Progress: 1 }]));
    const claim = async list => (await post('mission/receive_reward', { mission_type: 3, mission_id_list: list })).MissionProgressList.map(m => m.MissionId);
    assert.deepEqual(await claim([ids[0]]), [ids[0]]);
    assert.deepEqual(await claim([ids[0]]), []);
    assert.equal(state.load().missions[ids[1]].IsReceived, false);
    assert.ok((await claim([])).includes(ids[1]));
    state.load().presents = [{ id: 1, message: 'マスターランク2のマスターランクボーナスです。' }];
    try {
        config.get = k => k === 'language' ? 'en' : getConfig(k);
        assert.equal((await post('present/list')).presentList[0].message, 'Master Rank 2 bonus.');
    } finally { config.get = getConfig; }
    console.log('Regression checks passed');
}
run().then(() => finish(0), e => { console.error(e); finish(1); });
function finish(code) {
    if (server) server.close();
    fs.rmSync(process.env.USER_STATE_FILE, { force: true });
    fs.rmdirSync(dir);
    process.exit(code);
}
