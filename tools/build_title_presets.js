// Build the list of title screen presets (data/title_presets.json).
//   node tools/build_title_presets.js
// Usage: { "title": { "preset": "<id>" } } in data/config.json. Writing background, bgm or logoScale overrides only that item of the preset
//
// List contents:
//   default        the client's default title (empty background and BGM. A response also used by the real server)
//   title_*        title-only animations (mo_title_*, those in the asset fileInfo). Confirmed: 5th anniversary 01
//   memory_*       my-page memory backgrounds (Item/MyPageMemoryBackgroundList.csv). Seasonal, collab and main story animations.
//                  Name from the item name, BGM from the event using the same animation (Event/Event.csv). Unconfirmed whether they display as title backgrounds
//   bgm_*          event BGM only (background is the client default). Includes events without animations such as New Year and swimsuit
const fs = require('fs');
const path = require('path');
const shop = require('../lib/shop');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'title_presets.json');

const presets = [{ id: 'default', name: 'クライアントの既定のタイトル', background: '', bgm: '', logoScale: 1, verified: true }];

// Title-only (from the asset list)
const TITLE_NAMES = { '2nd': '2 周年', fiveanniversary: '5 周年', halfanniversary: 'ハーフアニバーサリー' };
let fileInfo = '';
const PUBLIC = require('../lib/paths').PUBLIC; // Asset location (assets.public in data/config.json)
for (const f of [path.join(ROOT, 'data', 'winr_static', 'fileInfo'), path.join(PUBLIC, 'pcr', 'fileInfo'), path.join(PUBLIC, 'pcg', 'fileInfo')]) { try { fileInfo += fs.readFileSync(f, 'utf8'); } catch (e) { /* skip if absent */ } }
const titles = [...new Set(fileInfo.match(/\bmo_title_[A-Za-z0-9]+_\d+\b/g) || [])].sort();
for (const t of titles) {
    const m = t.match(/^mo_title_([A-Za-z0-9]+)_(\d+)$/);
    presets.push({ id: 'title_' + m[1] + '_' + m[2], name: (TITLE_NAMES[m[1]] || m[1]) + ' ' + m[2], background: t, bgm: m[1] === 'fiveanniversary' ? 'bgm_page_0041' : '', logoScale: 0.65, verified: t === 'mo_title_fiveanniversary_01' });
}

// My-page memory backgrounds (event and main story animations)
const items = {}; for (const r of shop.readTable('Item/ItemList.csv')) items[r.ItemId] = r;
const events = shop.readTable('Event/Event.csv');
// BGM: BGM of the event using the same animation (mo_eventNN) (PrefabPath in Event.csv). If none, the event with a matching name
const prefixOf = (p) => (String(p).match(/^(mo_event\d+|Chara_Event\d+|event_Story\d+)/) || [])[1] || '';
const bgmOf = (name, prefab) => {
    const pre = prefixOf(prefab);
    let e = pre ? events.find((x) => x.PrefabPath && prefixOf(x.PrefabPath) === pre) : null;
    if (!e) {
        const base = name.replace(/[（(][ⅠⅡⅢⅣⅤ0-9]+[）)]\s*$/, '').replace(/\s/g, '');
        e = events.find((x) => base && x.EventName.replace(/\s/g, '').includes(base));
    }
    return e ? { bgm: e.BgmResourceId || '', event: e.EventName.replace(/\n/g, '') } : { bgm: '', event: '' };
};
for (const r of shop.readTable('Item/MyPageMemoryBackgroundList.csv')) {
    if (!r.PrefabPath) continue;
    const raw = (items[r.ItemId] || {}).Name || r.ItemId;
    const name = raw.replace(/^メモリー[:：]\s*/, '').replace(/^「(.*)」$/, '$1');
    const ev = bgmOf(name, r.PrefabPath);
    presets.push({ id: 'memory_' + r.ItemId.replace(/^Item_MyPageMemory_/, ''), name, background: r.PrefabPath, bgm: ev.bgm, logoScale: 0.65, verified: false, event: ev.event || undefined });
}

// Event BGM only (background is the client default). So events without animations (New Year, swimsuit, etc.) can also be chosen
for (const e of events) {
    if (!e.BgmResourceId) continue;
    const name = e.EventName.replace(/\n/g, '');
    presets.push({ id: 'bgm_' + e.EventId, name: name + '(BGM のみ)', background: '', bgm: e.BgmResourceId, logoScale: 1, verified: false, event: name });
}

fs.writeFileSync(OUT, JSON.stringify({ note: 'tools/build_title_presets.js が作る。data/config.json の title.preset に id を書く', presets }, null, 1));
const count = (k) => presets.filter((p) => p.id.startsWith(k)).length;
console.log(`${path.relative(ROOT, OUT)}: ${presets.length} 件(既定 1・タイトル専用 ${count('title_')}・思い出背景 ${count('memory_')}(BGM あり ${presets.filter((p) => p.id.startsWith('memory_') && p.bgm).length})・イベントの BGM のみ ${count('bgm_')})`);
for (const k of ['クリスマス', '正月', 'バレンタイン', 'ハロウィン', '水着', 'コラボ']) console.log(' ', k + ':', presets.filter((p) => p.name.includes(k) || (p.event || '').includes(k)).map((p) => p.id + ' ' + p.name).slice(0, 4).join(' / '));
