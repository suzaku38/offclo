// Last resort for game API calls only. Never fabricate rewards, purchases or credentials.
// Keys are the unregistered sa21 routes found in the API inventory. Real routes run first.
const inventory = require('./inventory');
const state = require('./state');
const empty = () => ({});
const items = () => ({ EquipmentList: [], amulet_list: [], AllItemList: [] });
const monthly = () => ({ ageType: 0, amount: 0 });
const balances = () => ({ paidStoneBalance: 0, freeStoneBalance: inventory.stones() });
const presentCount = () => (state.load().presents || []).length;
const userData = () => inventory.overlayUserData({ ...inventory.userData(), ...state.profile() });
const friends = () => ({
    friend_list: [], friend_request_list: [], friend_apply_list: [],
    friend_notify_status: { has_friend_request: false, has_receivable_friend_coin: false, has_sendable_friend_coin: false },
    MissionProgressList: [], limited_mission_progress_list: []
});
const search = () => ({ user_list: [] });
const blocked = () => ({ ...friends(), block_player: null, target_deleted: true });
const noLink = () => ({ player_account_id: '', application_user_password: '', reason: 'offline', is_deleted: false });
const noAccount = () => ({ playerId: '', applicationUserPassword: '' });
const noPurchase = () => ({
    xgHttpStatus: 205, platformId: null, deviceId: null, ratingId: null, type: 'payment',
    paymentId: '', status: 'cancel', ...balances(), unprocessedList: [], MonthlyPurchased: monthly(),
    shop_service_available_list: [], present_count: presentCount(), items: items(),
    item_format_list: [], present_item_format_list: []
});
const slot = () => ({ slot_user_data: {
    total_play_count: 0, is_bonus: false, play_bonus_game_count: 0, rest_bonus_game_count: 0,
    last_design_id: 0, total_design_reward_item_format_list: []
} });
const missing = {
    'account_link_auth/player_profile': () => ({ find_result: false, is_deleted: false, player_account_id: 0,
        name: '', rank: 0, master_rank: 0, last_login_time: '', profile_character_master_id: '', profile_frame_resource_id: '' }),
    'account_link_un_auth/account_link': noLink,
    'account_link_un_auth/account_link_for_make_request': noLink,
    'account_link_un_auth/delete_code': empty,
    'account_link_un_auth/exist_code': () => ({ account_link_code: '', expiration_date: '', find_result: false }),
    'age/monthly_purchased': () => ({ MonthlyPurchased: monthly() }),
    'debug/debug_time': () => ({ serverTime: Math.floor(Date.now() / 1000) }),
    'friend/accept_friend_request': () => ({ ...friends(), friend_accept_status: 0 }),
    'friend/apply_friend_request': () => ({ ...friends(), friend_apply_status: 0, target_deleted: true }),
    'friend/block_friend': blocked,
    'friend/block_player': blocked,
    'friend/get_friend_list': friends,
    'friend/reject_all_friend_request': friends,
    'friend/reject_friend_request': friends,
    'friend/release_block_player': friends,
    'friend/release_friend': friends,
    'friend/search_friend_candidate': search,
    'friend/search_player': search,
    'payment/delete_payment_info': () => ({ xgHttpStatus: 205 }),
    'payment/get_product_purchase_reservation': () => ({ unprocessedList: [] }),
    'payment/start_purchasing': noPurchase,
    'payment/update_purchasing': noPurchase,
    'slot/get_data': slot,
    'slot/play': () => ({ ...slot(), slot_play_data: { design_id: 0, design_reward_item_format_list: [],
        total_reward_item_format_list: [], items: items(),
        bonus_result: { play_count: 0, added_count: 0, design_reward_item_format_list: [] } } }),
    'user/account_logical_delete': () => ({ is_deleted: false }),
    'user/create_player_account': noAccount,
    'user/create_player_account_for_dmm_game_player': noAccount,
    'user/create_player_account_for_make_request': noAccount,
    'user/link_dmm_games_player_account': noAccount,
    'user/receive_dmm_premium': () => ({ isReceivedMonthlyBonus: false, present_count: presentCount() })
};

// For missing data in otherwise implemented handlers. Do not replace validation or access-control errors.
const unavailable = {
    'gacha/roll': () => ({
        isGachaPeriod: false, ...balances(), CurrentGachaInfo: { TryRollCount: 0 },
        GachaEmisions: { GachaEmissions: [], IsContainsPickUpCharacter: false }, BonusList: [],
        player_all_asset: items(), bonus_player_all_asset: items(),
        UserAssetGachaGroupList: require('./gacha').buildList().UserAssetGachaGroupList,
        MissionProgressList: [], limited_mission_progress_list: []
    }),
    'tutorial/skip': () => ({ userData: userData(), player_all_asset: items(), clearedQuest: [] }),
    'user/receive_one_time_operation': () => ({ CharacterList: { mainCharacterList: [], supportCharacterList: [] }, present_count: presentCount() }),
    'user/update_user_data': () => ({ userData: userData(), serverTime: Math.floor(Date.now() / 1000),
        InvasionQuestSlot: Object.values(state.load().invasion?.entries || {}).filter(x => x.VisibleEndTime > Date.now() / 1000),
        achievementList: require('./quest').achievementList(), trialList: require('./quest').trialList(),
        unlock_content_list: [], ...require('./mission').progressLists() }),
    'user/load_mypage_data': () => ({ friend_notify_status: friends().friend_notify_status,
        announce_list: [], present_count: presentCount(), guild_internal_data: [], having_service_expire_list: [],
        expired_medal_exchanged_flag: false, ...require('./mission').progressLists() })
};
const endpoint = req => req.path.replace(/^\/v1\//i, '').replace(/\/$/, '').toLowerCase();
function reply(req, res, reason = 'unregistered') {
    const key = endpoint(req);
    const factory = Object.hasOwn(missing, key) ? missing[key] :
        Object.hasOwn(unavailable, key) ? unavailable[key] : empty;
    const kind = factory === empty && !Object.hasOwn(missing, key) ? 'generic' : 'known';
    console.warn('[API dummy]', reason, kind, req.method, req.path);
    return res.status(200).set('X-Offclo-Dummy', kind).json({ result: factory() });
}
function register(app) {
    // No filenames, admin pages, asset URLs or paths outside /v1.
    const api = /^\/v1\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\/?$/i;
    const handler = (req, res) => reply(req, res);
    // sendFile can report a missing or unreadable response template via next(err).
    // Only normalize file errors on the game routes with a defined substitute.
    app.use((err, req, res, next) => {
        const key = endpoint(req);
        if (res.headersSent || !api.test(req.path) || !Object.hasOwn(unavailable, key)
            || !['ENOENT', 'EACCES', 'EPERM'].includes(err.code)) return next(err);
        return reply(req, res, err.code);
    });
    app.get(api, handler);
    app.post(api, handler);
}
module.exports = { register, reply, missing };
