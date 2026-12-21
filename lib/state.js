// Save the player's changes (characters gained from gacha, read stories, gacha history, etc.) to data/state/user_state.json.
// The base user data taken from the real server (public/v1/user/load_user_data.json) is not rewritten;
// these changes are overlaid when building the load_user_data response.
const fs = require('fs');
const path = require('path');

// The save location can be changed with the USER_STATE_FILE environment variable (so a test server does not overwrite the main save file)
const FILE = process.env.USER_STATE_FILE || path.join(__dirname, '..', 'data', 'state', 'user_state.json');

const defaults = () => ({
    nextId: 190000000,        // IDs assigned to newly obtained characters etc.
    mainCharacters: [],       // Main characters gained from gacha (added to mainCharacterList in load_user_data)
    supportCharacters: [],    // Same for support characters
    skillRows: [],            // Initial skills of newly obtained main characters (added to SetSkillList)
    minFavorability: 0,       // If not 0, return all characters' affection raised to at least this level
    storyRead: [],            // Character stories marked as read (added to UserCharacterStoryList)
    gachaHistory: {},         // gachaGroupId -> gacha history (reflected in gacha/list)
    selectPick: {},           // gachaGroupId -> array of selected pickup character IDs
    profile: {},              // Profile changes (name / profileMessage / profileCharacterMasterId / profileFrameMasterId). Overlaid on UserData
    favorites: null,          // Array of favorite character IDs (null keeps the base data)
    itemAmounts: {},          // Item ID -> count (replaces the base data count. Admin-page grants and engage consumption)
    classLevels: {},          // Character ID -> class stage (raised on this server. Overlaid on load_user_data only when greater than the base data stage)
    breakLimits: {},          // Character ID -> limit-break stage (raised on this server. Overlaid on load_user_data only when greater than the base data stage)
    engaged: [],              // IDs of characters engaged on this server (added to engaged_character_id_list; skills replaced with the upgraded ones)
    adventureRead: [],        // Adventures marked as read (added to adventure_read_list. lib/simple_apis.js)
    autoSellItems: null,      // Array of item IDs to auto-sell (null keeps the base data)
    lockedItems: {},          // Item ID -> locked or not (replaces has_locked in AllItemList)
    lockedEquipment: {},      // Equipment Id -> locked or not (replaces HasLocked in EquipmentList)
    lockedAmulets: {},        // Amulet id -> locked or not (replaces has_locked in amulet_list)
    storyConfirmed: [],       // Character stories marked as confirmed ("character ID|story ID". Sets IsConfirmed in UserCharacterStoryList)
    shopStock: {},            // "shop ID|product ID" -> remaining (replaces stock in shop_stock_info. lib/shop.js)
    totalRewardReceived: [],  // IDs of received cumulative mission rewards (sets is_received in mission_total_reward_list)
    // The following are for lib/character_items.js
    equipOwner: {},           // Equipment Id -> owner character ID (null if unequipped)
    soldEquipment: [],        // Ids of sold equipment (removed from EquipmentList)
    soldAmulets: [],          // ids of sold amulets (removed from amulet_list)
    links: {},                // Support character ID -> linked main character ID (null if unlinked)
    skillSets: {},            // Main character ID -> array of set skill IDs (replaces that character's row in SetSkillList)
    contentsRead: [],         // IDs of read feature unlocks (added to contents_release_read_list)
    selectPickReset: {}       // Gacha group ID -> number of pickup reselections
});

let state = null;
let stamp = '';  // mtime and size of the file as last read or written by this server

const fileStamp = () => { try { const st = fs.statSync(FILE); return st.mtimeMs + ':' + st.size; } catch (e) { return ''; } };

// The file is read again when it changed outside this server (edited by hand while the server runs), so the
// edit is used instead of being overwritten by the next save.
function load() {
    const now = fileStamp();
    if (state && now === stamp) return state;
    try {
        state = { ...defaults(), ...JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^﻿/, '')) };
    } catch (e) {
        // Missing or unreadable (e.g. half-written by an editor): keep what is in memory
        if (!state) state = defaults();
    }
    stamp = now;
    return state;
}

function save() {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(state || load(), null, 1));
    stamp = fileStamp();
}

// Reset the saved state to the initial state
function reset() {
    state = defaults();
    save();
}

function newId() {
    return load().nextId++;
}

// Saved profile (name, message, etc.) to overlay on the user data.
// The base data's default name is Japanese ("プレイヤー"), so with "language": "en" an unchanged name is shown as "Player"
function profile() {
    const p = load().profile || {};
    return require('./lang').isEn() && !p.name ? { name: 'Player', ...p } : p;
}

module.exports = { load, save, reset, newId, profile };
