// Guild and chat (not implemented by design). Endpoints so that pressing the buttons does not bounce back to the title with a network error.
//   Display: return recorded responses (data/guild/*.json are copies from captures/)
//     guild/get_guild_profile  the browser version returns get_guild_profile_member.json ("in a guild") if it exists, otherwise "no guild"; the PC version (winr) records "no guild"
//     guild/get_candidate_list, guild/search_guild  list of recruiting guilds (recorded)
//   Changes (create, apply, leave, approve, settings, etc.): change nothing and return guild_error_code 2501.
//     The client (GuildUseCase.GuildErrorAction) goes "back to my page" on 2501 (2502 goes to guild top). It is not treated as a network error
//   Chat: sending returns errorMessage ("chat is not available"); read-related calls are empty
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data', 'guild');
const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')).result; } catch (e) { return null; } };
// Native clients (PC version winr, Android dgs) are "not in a guild"
const isPc = (req) => ['winr', 'dgs'].includes(String(req.headers.platform || '').toLowerCase());
const GUILD_ERROR_TO_MYPAGE = 2501;

// Dummy chat message (real-server shape: comment holds the sender's profile, type and text as JSON. type 0 = text).
// With 0 messages the chat screen stays dark and cannot be operated, so one notice is added
function dummyMessages(roomId) {
    const comment = JSON.stringify({ profile: { name: 'サーバー', profileCharacterMasterId: 'Ch000100101', profileFrameMasterId: 'Item_PlayerIconFrame_0000' }, type: 0, body: 'このサーバーでは、チャットは使えません。' });
    return { messages: [{ id: 1, originalId: 0, roomId: Number(roomId) || 0, senderId: 1, receiverId: 0, comment }], errorMessage: null };
}

module.exports = function register(app) {
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const profile = (req) => read(isPc(req) ? 'get_guild_profile_none.json' : 'get_guild_profile_member.json') || { guild_internal_data: [], guild_master_force_change_data: [], join_restriction_release_date: 0 };

    app.all('/v1/guild/get_guild_profile', (req, res) => res.json({ result: profile(req) }));
    const candidates = () => read('get_candidate_list.json') || { request_list: [], recruit_list: [] };
    app.all('/v1/guild/get_candidate_list', (req, res) => res.json({ result: candidates() }));
    app.all('/v1/guild/search_guild', (req, res) => {
        // Filter by name (other conditions are ignored)
        const name = String((req.query && req.query.guild_name) || body(req).guild_name || '');
        const c = candidates();
        res.json({ result: { request_list: [], recruit_list: name ? c.recruit_list.filter((g) => String(g.guild_name).includes(name)) : c.recruit_list } });
    });

    // Changes: do nothing and return the error code that goes back to my page
    const writes = ['create', 'send_join_request', 'cancel_join_request', 'leave', 'disband', 'accept_join_request', 'reject_join_request', 'exile_member', 'change_master', 'change_roll', 'update_setting', 'update_information_message'];
    for (const ep of writes) {
        app.all('/v1/guild/' + ep, (req, res) => {
            console.log(L(`guild/${ep}: ギルド機能は未実装のため、何もしません(guild_error_code ${GUILD_ERROR_TO_MYPAGE})`, `guild/${ep}: guilds are not implemented, doing nothing (guild_error_code ${GUILD_ERROR_TO_MYPAGE})`));
            const p = profile(req);
            res.json({ result: { guild_id: 0, request_list: [], guild_internal_data: p.guild_internal_data, guild_error_code: GUILD_ERROR_TO_MYPAGE } });
        });
    }

    // Chat
    app.all('/v1/chat/message', (req, res) => res.json({ result: { errorMessage: L('このサーバーでは、チャットは使えません。', 'Chat is not available on this server.') } }));
    app.all('/v1/chat/read_status', (req, res) => res.json({ result: { status: [] } }));
    app.all('/v1/chat/read_state', (req, res) => { const b = body(req); res.json({ result: { state: { roomId: b.roomId || 0, otherId: b.otherId || 0, readMessageId: b.readMessageId || 0 } } }); });
};
module.exports.dummyMessages = dummyMessages;
