// Bulk unlock of my-page backgrounds (data/mypage_unlock.json made by tools/install_mypage_backgrounds.py). Does nothing if the file is absent.
// Mark backgrounds and memories as owned and character stories as read, overlaid on load_user_data. Saved state is not changed.
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'mypage_unlock.json');
const FIRST_ID = 900000000;     // Ids of the overlaid read rows. A range that does not overlap the real data

let cache;
function data() {
    if (cache === undefined) {
        try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { cache = null; }
    }
    return cache;
}

function overlay(result) {
    const d = data();
    if (!d) return result;
    const have = new Set(result.ItemList.AllItemList.map((i) => i.master_item_id));
    const items = d.items.filter((id) => !have.has(id)).map((id) => ({ master_item_id: id, amount: 1, has_expired_at: false, expired_at: 0, has_locked: false }));
    const key = (x) => x.MasterCharacterId + '|' + x.StoryId;
    const account = result.UserData.id;
    const rows = result.UserCharacterStoryList.map((x) => (x.IsRead ? x : { ...x, IsRead: true, IsConfirmed: true }));
    const read = new Set(rows.map(key));
    const stories = d.stories.filter((x) => !read.has(key(x))).map((x, i) => ({ Id: FIRST_ID + i, PlayerAccountId: account, ...x, IsRead: true, IsConfirmed: true }));
    return {
        ...result,
        ItemList: { ...result.ItemList, AllItemList: result.ItemList.AllItemList.concat(items) },
        UserCharacterStoryList: rows.concat(stories)
    };
}

module.exports = { overlay };
