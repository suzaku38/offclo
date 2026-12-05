// Server settings (data/config.json). Read at startup and reloaded when the file changes (no restart needed).
// Missing entries use the defaults below. Example: data/config.example.json.
//
//   masterGuid              master data zip to serve (files/<GUID>.zip). The base one if absent
//                           (rewritten by tools/add_event_story_groups.py and extend_login_bonus.py)
//   language                master data language ("ja" / "en"). Build en beforehand with tools/build_lang_master.py.
//                           Only texts (character names, skills, items, quest names, etc.) change. UI parts (buttons, etc.) and scenarios stay Japanese
//   acquisitionOrderByName  sort the character list's "acquisition order" by name (true / false)
//   lan                     also accept connections from other devices on the network, e.g. a phone (true / false. Default false = this PC only.
//                           Restart after changing it. server.js)
//   title                   title screen (response of title/get_title_info)
//     preset                preset id (data/title_presets.json, built by tools/build_title_presets.js). Entries written below override just those entries
//     background            background prefab name (e.g. mo_title_fiveanniversary_01. Empty = client default)
//     bgm                   BGM ID (e.g. bgm_page_0041)
//     logoScale             logo size (1 = original size)
//   assets                where the assets (game files) are. Relative to the server folder, or absolute (restart after changing. lib/paths.js)
//     public                browser client and web-side files (default: public)
//     masterZip             folder with the master data zips (default: files)
//     masterCsv             folder with the master data CSVs (default: data/master_csv)
//     pcResource            PC version assets (default: legeclox_cl/legeclox_cl_Data/resource)
const fs = require('fs');
const path = require('path');

const FILE = process.env.CONFIG_FILE || path.join(__dirname, '..', 'data', 'config.json');
const DEFAULTS = {
    masterGuid: null,
    language: 'ja',
    acquisitionOrderByName: true,
    lan: false,
    title: {}
};
// Title screen defaults (when neither preset nor individual values are written)
const TITLE_DEFAULT = { background: 'mo_title_fiveanniversary_01', bgm: 'bgm_page_0041', logoScale: 0.65 };

// Overlay settings on the defaults (objects are merged deeply)
function merge(base, over) {
    if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && base[k] && !Array.isArray(base[k]) ? merge(base[k], v) : v;
    return out;
}

let current = merge(DEFAULTS, {});
let loadedMtime = -1;
function load() {
    let st;
    try { st = fs.statSync(FILE); } catch (e) {
        if (loadedMtime !== 0) { current = merge(DEFAULTS, {}); loadedMtime = 0; }
        return current;
    }
    if (st.mtimeMs === loadedMtime) return current;
    try {
        const raw = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^﻿/, ''));
        current = merge(DEFAULTS, raw);
        if (loadedMtime !== -1) console.log(langEn() ? 'Reloaded config.json' : 'config.json を読み直しました');
    } catch (e) {
        // Keep the previous settings if the file is half-written or invalid
        console.log(langEn() ? 'Cannot read config.json (keeping the previous settings):' : 'config.json が読めません(前の設定のまま):', e.message);
    }
    loadedMtime = st.mtimeMs;
    return current;
}

// Return a setting. Nested values can be fetched with dots, e.g. get('title.bgm')
function get(key) {
    const cfg = load();
    if (!key) return cfg;
    return key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), cfg);
}

// Title screen values: defaults <- preset <- individually written entries
let presetCache = null;
function titlePresets() {
    if (presetCache) return presetCache;
    try { presetCache = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'title_presets.json'), 'utf8').replace(/^﻿/, '')).presets || []; } catch (e) { presetCache = []; }
    return presetCache;
}
function title() {
    const t = get('title') || {};
    let base = TITLE_DEFAULT;
    if (t.preset) {
        const p = titlePresets().find((x) => x.id === t.preset);
        if (p) base = { background: p.background, bgm: p.bgm, logoScale: p.logoScale };
        else console.log(langEn() ? 'config.json: title.preset not found (using the default title):' : 'config.json: title.preset が見つかりません(既定のタイトル):', t.preset);
    }
    const out = { ...base };
    for (const k of ['background', 'bgm', 'logoScale']) if (t[k] !== undefined) out[k] = t[k];
    return out;
}

load();
module.exports = { get, load, title, titlePresets, DEFAULTS, FILE };
