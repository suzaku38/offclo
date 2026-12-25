// sa21 TemporaryResponse fields (AbyssalMaze*Api and BattleWinApi).
// Server-side lotteries are inferred from the master tables, not a capture.
const state = require('./state');
const read = name => require('./shop').readTable('AbyssalMaze/' + name + '.csv');
let cache;
function tables() {
    if (!cache) {
        cache = { quests: require('./shop').readTable('Quest/AbyssalMazeQuest.csv') };
        for (const name of ['AbyssMazeLayer', 'BattleCategorySlot', 'BattleCategoryGroupSet',
            'BattleCategoryGroup', 'BuffEffectSlot', 'BuffEffect']) cache[name] = read(name);
    }
    return cache;
}
function pick(rows, key = 'Weight') {
    let n = Math.random() * rows.reduce((a, r) => a + Number(r[key]), 0);
    return rows.find(r => (n -= Number(r[key])) < 0) || rows[0];
}
function generate(id, pos) {
    const t = tables();
    const layers = t.AbyssMazeLayer.filter(x => x.AbyssalMazeId === id);
    if (layers.length && pos > Math.max(...layers.map(x => +x.End))) return { doors: [], effects: [] };
    const layer = layers.find(x => x.CalcLoopStage === '1' && pos >= +x.Start && pos <= +x.End)
        || layers.find(x => x.CalcLoopStage === '2' && pos % 10 === +x.Start && pos <= +x.End)
        // The first event stops listing ordinary rooms after 50. Reuse its last room of that type.
        || layers.filter(x => x.CalcLoopStage === '2' && pos % 10 === +x.Start).at(-1);
    const slot = layer && pick(t.BattleCategorySlot.filter(x => x.BattleCategorySlotGroupId === layer.BattleCategorySlotGroupId), 'Ratio');
    if (!slot) throw Error('Missing maze slot ' + id + '/' + pos);
    const sets = t.BattleCategoryGroupSet.filter(x => x.BattleCategoryGroupSetId === slot.BattleCategoryGroupSetId);
    const mandatory = sets.filter(x => x.MustLotteryFlag === 'True');
    const doors = [], effects = [], used = new Set();
    for (let i = 0; i < +slot.SlotOfLottery; i++) {
        const set = mandatory[i] || pick(sets.filter(x => !used.has(x)), 'Ratio');
        if (!set) break;
        if (set.UniqueFlag === 'True') used.add(set);
        const group = t.BattleCategoryGroup.filter(x => x.BattleCategoryGroupId === set.BattleCategoryGroupId);
        const unique = group.filter(x => !doors.some(d => d.master_battle_category_id === x.BattleCategoryId));
        const cat = pick(unique.length ? unique : group);
        const quests = t.quests.filter(x => x.QuestGroupId === cat.QuestGroupId);
        const fresh = quests.filter(x => !doors.some(d => d.master_quest_id === x.QuestId));
        const quest = pick(fresh.length ? fresh : quests, 'BattleWeight');
        const door_id = i + 1;
        doors.push({ door_id, master_battle_category_id: cat.BattleCategoryId, master_quest_id: quest.QuestId });
        const slots = t.BuffEffectSlot.filter(x => x.BuffEffectCategoryMaxNumGroupId === cat.BuffEffectCategoryMaxNumGroupId);
        const seen = new Set();
        for (let j = 0; j < +slots[0]?.MaxNumberOfLottery; j++) {
            const pool = slots.map(s => ({ ...s, rows: t.BuffEffect.filter(x =>
                x.BuffEffectCategoryGroupId === s.BuffEffectCategoryGroupId && !seen.has(x.BuffEffectSkillId)) })).filter(s => s.rows.length);
            if (!pool.length) break;
            const buff = pick(pick(pool, 'Ratio').rows);
            seen.add(buff.BuffEffectSkillId);
            effects.push({ effect_id: effects.length + 1, abyssal_maze_selectable_door_id: door_id,
                master_buff_effect_category_group_id: buff.BuffEffectCategoryGroupId,
                master_buff_effect_skill_id: buff.BuffEffectSkillId, value: Number(buff.Parameter) || 0 });
        }
    }
    return { doors, effects };
}
function start(id, previous) {
    return { info: { master_abyssal_maze_id: id, now_position: 1, selected_preset: false,
        selected_door_id: 0, selected_effect_id: 0, highest_position: previous?.info.highest_position || 0 },
        seasonBest: previous?.seasonBest || {}, gained: [], cleared: [], hp: [], ...generate(id, 1) };
}
const door = m => m.doors.find(x => x.door_id === m.info.selected_door_id) || null;
const effect = m => m.effects.find(x => x.effect_id === m.info.selected_effect_id) || null;
function snapshot(m) {
    return { abyssal_maze: m.info, abyssal_maze_selected_door: door(m), abyssal_maze_selected_effect: effect(m),
        abyssal_maze_selectable_door_list: m.doors, abyssal_maze_selectable_effect_list: m.effects,
        abyssal_maze_cleared_battle_list: m.cleared, abyssal_maze_gained_effect_list: m.gained, challenge_character_list: m.hp };
}
function mergeHp(m, rows) {
    if (!Array.isArray(rows)) return;
    for (const r of rows) {
        if (!r?.master_character_id || !Number.isFinite(r.remaining_hp_ratio)) continue;
        const old = m.hp.find(x => x.master_character_id === r.master_character_id && x.is_main === r.is_main);
        if (old) old.remaining_hp_ratio = r.remaining_hp_ratio;
        else m.hp.push({ ...r });
    }
}
function selectEffect(m, b) {
    const e = m.effects.find(x => x.effect_id === +b.effect_id && x.abyssal_maze_selectable_door_id === m.info.selected_door_id);
    if (!e || (effect(m) && effect(m) !== e)) return null;
    const result = { abyssal_maze: m.info, abyssal_maze_selected_effect: e, abyssal_maze_challenge_character_list: m.hp,
        abyssal_maze_gained_effect: null, before_levelup_abyssal_maze_gained_effect: null, leveluped_abyssal_maze_gained_effect: null };
    const buff = tables().BuffEffect.find(x => x.BuffEffectSkillId === e.master_buff_effect_skill_id);
    const target = b.category_series && m.gained.find(g => tables().BuffEffect.some(x =>
        x.BuffEffectSkillId === g.master_buff_effect_skill_id && (x.CategorySeriesId === b.category_series || x.CategorySeriesId.split('_')[0] === b.category_series)));
    if (target) {
        if (!effect(m)) { m.before = { ...target }; target.effect_skill_level++; }
        result.before_levelup_abyssal_maze_gained_effect = m.before;
        result.leveluped_abyssal_maze_gained_effect = target;
    } else if (!buff.CategorySeriesId.startsWith('heal_')) {
        if (!effect(m)) m.gained.push({ master_abyssal_maze_id: m.info.master_abyssal_maze_id,
            gained_position: m.info.now_position, effect_skill_level: 1,
            master_buff_effect_category_group_id: e.master_buff_effect_category_group_id,
            master_buff_effect_skill_id: e.master_buff_effect_skill_id, value: e.value });
        result.abyssal_maze_gained_effect = m.gained.at(-1);
    }
    mergeHp(m, b.remaining_hp_list);
    m.info.selected_effect_id = e.effect_id;
    return result;
}
// LoadAbyssalMazeRankingApi expects an array indexed by TenmeiBuff.ScheduleId.
// Offline, only the local player's recorded results are available.
function ranking(id) {
    const inventory = require('./inventory');
    const user = { ...inventory.userData(), ...state.profile() };
    const best = state.load().abyssalMazes?.[id]?.seasonBest || {};
    return read('TenmeiBuff').filter(x => x.AbyssalMazeId === id).map(row => {
        const score = best[row.SeasonId] || 0;
        const self = {
            rank: score ? 1 : 0, before_rank: 0, rank_value: score,
            player_account_id: user.id, player_name: user.name,
            profile_character_master_id: user.profileCharacterMasterId,
            profile_frame_master_id: user.profileFrameMasterId,
            master_rank: require('./master_rank').rank(), user_rank: inventory.userRank().level
        };
        return { schedule_id: +row.ScheduleId, ranking_mater_id: row.SeasonId, value_description: '',
            self_ranking: self, ranking_list: score ? [self] : [] };
    });
}
module.exports = function register(app) {
    app.post('/v1/ranking/load_abyssal_maze_ranking_data', (req, res) => {
        res.json({ result: ranking(req.body?.master_abyssal_maze_id) });
    });
    for (const action of ['update', 'reset', 'select_preset', 'select_door', 'select_effect']) {
        app.post('/v1/abyssal_maze/' + action, (req, res) => {
            const b = req.body || {};
            const id = b.master_abyssal_maze_id;
            if (!read('AbyssalMaze').some(x => x.AbyssalMazeId === id)) return res.status(400).json({ error: 'Unknown maze' });
            const s = state.load();
            const runs = s.abyssalMazes ||= {};
            if (!runs[id] || action === 'reset') runs[id] = start(id, runs[id]);
            const m = runs[id];
            let result;
            if (action === 'select_preset') {
                m.info.selected_preset = true;
                result = { abyssal_maze: m.info };
            } else if (action === 'select_door') {
                const d = m.doors.find(x => x.door_id === +b.door_id);
                if (d && (!effect(m) || door(m) === d)) {
                    m.info.selected_door_id = d.door_id;
                    result = { abyssal_maze: m.info, abyssal_maze_selected_door: d,
                        abyssal_maze_selectable_effect_list: m.effects.filter(e => e.abyssal_maze_selectable_door_id === d.door_id) };
                }
            } else if (action === 'select_effect') result = selectEffect(m, b);
            else {
                result = snapshot(m);
                if (action === 'update') {
                    result.highest_position = m.info.highest_position;
                    result.preset = require('./preset').slotsOf(b.preset_master_id);
                }
            }
            if (!result) return res.status(400).json({ error: 'Invalid maze selection' });
            state.save();
            res.json({ result });
        });
    }
};
const run = b => state.load().abyssalMazes?.[b.abyssalMazeId];
module.exports.canWin = b => {
    const m = run(b);
    const d = m?.info && door(m);
    return d && d.master_quest_id === b.questId && (!b.abyssalMazeBattleCategoryId || b.abyssalMazeBattleCategoryId === d.master_battle_category_id);
};
module.exports.firstWin = b => run(b).info.now_position > run(b).info.highest_position;
module.exports.win = b => {
    const m = run(b);
    const next = generate(b.abyssalMazeId, m.info.now_position + 1);
    const cat = tables().BattleCategoryGroup.find(x => x.BattleCategoryId === door(m).master_battle_category_id);
    mergeHp(m, b.remainingHpList);
    m.cleared.push({ master_abyssal_maze_id: b.abyssalMazeId, master_quest_id: b.questId, coin_add_amount: +cat.CoinAddAmount || 0 });
    const seasons = read('TenmeiBuff').filter(x => x.AbyssalMazeId === b.abyssalMazeId);
    const { parseJst } = require('./inventory');
    const now = Date.now();
    const season = seasons.find(x => x.SeasonId === b.seasonId)
        || seasons.find(x => parseJst(x.Start) <= now && now <= parseJst(x.End));
    if (season) {
        const best = m.seasonBest ||= {};
        best[season.SeasonId] = Math.max(best[season.SeasonId] || 0, m.info.now_position);
    }
    m.info.highest_position = Math.max(m.info.now_position, m.info.highest_position);
    m.info.now_position++;
    m.info.selected_door_id = m.info.selected_effect_id = 0;
    Object.assign(m, next);
    state.save();
    const r = snapshot(m);
    delete r.abyssal_maze_gained_effect_list;
    delete r.abyssal_maze_selected_door;
    delete r.abyssal_maze_selected_effect;
    return r;
};
module.exports.generate = generate;
