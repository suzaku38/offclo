// Event dates: hold a past board game (Legeroku) or Abyssal Maze season again, starting today.
//
// The client decides whether these events are open from the Start/End of its master data (BoardGame/BoardGameData.csv,
// AbyssalMaze/AbyssalMaze.csv). So the server moves the dates of the chosen event, and of the rows that belong to it,
// forward by whole days (the time of day and the length stay the same), and serves the result as another master data zip:
//   - the zip normally served (lib/config.js masterGuid / language) is copied with only the changed CSVs replaced,
//     under an ID made from the source ID and the schedule (files/<ID>.zip). Entries other than the changed CSVs are copied byte for byte.
//   - the server reads the same moved dates (lib/shop.js readTable calls applyRows), so shops and missions agree with the client.
// State: state.eventSchedule = { boardgame: { id, days }, abyssal: { id, days } }  (days = how many days the dates move)
//
// Rows moved with each event (a row moves if it belongs to the event; "in the period" = a date in the row lies in the
// original period, one day of margin on each side):
//   board game: BoardGameData (the event), BoardGameCampaign (in the period), DiceList (its dice items),
//               LimitedMission (Legeroku missions in the period), ShopTable / GoodsTable (its shop, in the period)
//   Abyssal Maze: AbyssalMaze (the season), TenmeiBuff (the season), SpecialCharacterGroup (its boosted character group),
//               ShopTable / GoodsTable (its shop, in the period)
// The playing side (board_game/*, abyssal_maze/* APIs) is separate from this module.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const state = require('./state');
const { L } = require('./lang');
const paths = require('./paths');

const DAY = 86400000;
const JST = 9 * 3600000;
const PASSWORD = 'ajR%Lv3x-_6W$c@E'; // the master data zip's password (same as tools/build_lang_master.py)
const DATE_RE = /(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?=[ T]\d{1,2}:\d{2})/g;

const shop = () => require('./shop');
// "2026-10-01 0:00:00" / "2026/10/06 23:59:59" (JST) -> ms
function parseDate(s) {
    const m = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(s || ''));
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - JST : NaN;
}
// Move every date in a cell by days, keeping its separator, zero padding and time
function shiftText(text, days) {
    return String(text).replace(DATE_RE, (all, y, sep, mo, d) => {
        const t = new Date(Date.UTC(+y, +mo - 1, +d) + days * DAY);
        const pad = (v, like) => (like.length === 2 ? String(v).padStart(2, '0') : String(v));
        return t.getUTCFullYear() + sep + pad(t.getUTCMonth() + 1, mo) + sep + pad(t.getUTCDate(), d);
    });
}
const datesOf = (row) => Object.values(row).map(parseDate).filter((t) => !isNaN(t));
const inPeriod = (row, w) => datesOf(row).some((t) => t >= w.start - DAY && t <= w.end + DAY);

// ---- event kinds ----
const KINDS = {
    boardgame: {
        name: L('れじぇろく(すごろく)', 'Legeroku (board game)'),
        file: 'BoardGame/BoardGameData.csv', idCol: 'BoardGameId', nameCol: 'BoardGameName',
        rules: (ev, w) => {
            const dice = [ev.RegularItemId, ev.LimitedItemId].filter(Boolean);
            const out = [
                { file: 'BoardGame/BoardGameData.csv', match: (r) => r.BoardGameId === ev.BoardGameId },
                { file: 'BoardGame/BoardGameCampaign.csv', match: (r) => inPeriod(r, w) },
                { file: 'Item/DiceList.csv', match: (r) => dice.includes(r.ItemId) },
                { file: 'Mission/LimitedMission.csv', match: (r) => /legeroku/i.test(r.LogoId || '') && inPeriod(r, w) }
            ];
            if (ev.BoardGameShopId) out.push(...shopRules(ev.BoardGameShopId, w));
            return out;
        }
    },
    abyssal: {
        name: L('アビサルメイズ', 'Abyssal Maze'),
        file: 'AbyssalMaze/AbyssalMaze.csv', idCol: 'AbyssalMazeId', nameCol: 'ScheduleId',
        rules: (ev, w) => [
            { file: 'AbyssalMaze/AbyssalMaze.csv', match: (r) => r.AbyssalMazeId === ev.AbyssalMazeId },
            { file: 'AbyssalMaze/TenmeiBuff.csv', match: (r) => r.AbyssalMazeId === ev.AbyssalMazeId },
            { file: 'AbyssalMaze/SpecialCharacterGroup.csv', match: (r) => r.SpecialBoostedCharacterGroupId === ev.SpecialBoostedCharacterGroupId },
            ...(ev.ShopId ? shopRules(ev.ShopId, w) : [])
        ]
    }
};
function shopRules(shopId, w) {
    return [
        { file: 'Shop/ShopTable.csv', match: (r) => r.ShopId === shopId && inPeriod(r, w) },
        { file: 'Shop/GoodsTable.csv', match: (r) => r.ShopId === shopId && inPeriod(r, w) }
    ];
}

// Raw table (without the moves: read from the CSV files directly)
const rawTable = (rel) => shop().readTable(rel, { raw: true });
function events(kind) {
    const k = KINDS[kind];
    return rawTable(k.file).map((r) => ({ id: r[k.idCol], name: r[k.nameCol], start: r.Start, end: r.End, row: r })).filter((e) => e.id && !isNaN(parseDate(e.start)));
}
function schedule() {
    const s = state.load().eventSchedule || {};
    const out = {};
    for (const kind of Object.keys(KINDS)) if (s[kind] && s[kind].id && Number.isInteger(s[kind].days)) out[kind] = s[kind];
    return out;
}
// Tower of Champions (always on): the client lists a tower only while now is within its QuestGroup Start..End
// (QuestUseCase.GetTowerQuestAccessorList), and the last weeks in the master are past. The last four weekly rows
// (TOWER_001, one each of A-D) move forward by whole multiples of 28 days so that one of them holds this week;
// the weekday and the A -> B -> C -> D order stay as in the master (same as lib/quest.js currentTowerGroup).
function towerRule(now = Date.now()) {
    const rows = rawTable('Quest/QuestGroup.csv').filter((r) => r.QuestGroupSetId === 'TOWER_001' && !isNaN(parseDate(r.QuestGroupStart)))
        .sort((a, b) => parseDate(a.QuestGroupStart) - parseDate(b.QuestGroupStart));
    const last = rows.slice(-4);
    if (last.length < 4) return null;
    const n = Math.floor((now - parseDate(last[0].QuestGroupStart)) / (28 * DAY));
    if (n <= 0) return null;
    const starts = new Set(last.map((r) => r.QuestGroupStart));
    return { file: 'Quest/QuestGroup.csv', match: (r) => r.QuestGroupSetId === 'TOWER_001' && starts.has(r.QuestGroupStart), days: n * 28 };
}
// Rules of the scheduled events: [{ file, match, days }]
let ruleCache = { key: null, rules: [] };
function activeRules() {
    const sc = schedule();
    const tower = towerRule();
    const key = JSON.stringify(sc) + '|' + (tower ? tower.days : 0);
    if (ruleCache.key === key) return ruleCache.rules;
    const rules = tower ? [tower] : [];
    for (const [kind, v] of Object.entries(sc)) {
        const ev = events(kind).find((e) => e.id === v.id);
        if (!ev) continue;
        const w = { start: parseDate(ev.start), end: parseDate(ev.end) };
        for (const r of KINDS[kind].rules(ev.row, w)) rules.push({ ...r, days: v.days });
    }
    ruleCache = { key, rules };
    return rules;
}
// lib/shop.js readTable: move the dates of the rows that belong to a scheduled event
function applyRows(rel, rows) {
    const rules = activeRules().filter((r) => r.file === rel);
    if (!rules.length) return rows;
    return rows.map((row) => {
        const hit = rules.find((r) => r.match(row));
        if (!hit) return row;
        const out = {};
        for (const [k, v] of Object.entries(row)) out[k] = typeof v === 'string' ? shiftText(v, hit.days) : v;
        return out;
    });
}

// Days to move an event so that it starts today (JST) at its own time of day; yesterday if that time has not come yet
function daysToToday(startText, now = Date.now()) {
    const start = parseDate(startText);
    const day = (t) => Math.floor((t + JST) / DAY);
    let days = day(now) - day(start);
    if (start + days * DAY > now) days -= 1;
    return days;
}
function activate(kind, id) {
    if (!KINDS[kind]) throw new Error(L('種類が違います: ', 'Unknown kind: ') + kind);
    const ev = events(kind).find((e) => e.id === id);
    if (!ev) throw new Error(L('イベントがありません: ', 'No such event: ') + id);
    const s = state.load();
    s.eventSchedule = { ...(s.eventSchedule || {}), [kind]: { id, days: daysToToday(ev.start) } };
    state.save();
    return status();
}
function deactivate(kind) {
    const s = state.load();
    if (s.eventSchedule) delete s.eventSchedule[kind];
    state.save();
    return status();
}
function status() {
    const sc = schedule();
    const out = {};
    for (const kind of Object.keys(KINDS)) {
        const list = events(kind).map((e) => ({ id: e.id, name: e.name, start: e.start, end: e.end }));
        const v = sc[kind];
        const cur = v && list.find((e) => e.id === v.id);
        out[kind] = {
            name: KINDS[kind].name,
            events: list,
            active: cur ? { id: cur.id, name: cur.name, days: v.days, start: shiftText(cur.start, v.days), end: shiftText(cur.end, v.days), open: parseDate(shiftText(cur.end, v.days)) >= Date.now() } : null
        };
    }
    return out;
}

// ---- master data zip (ZipCrypto, as the original) ----
function keysOf() {
    const k = [0x12345678, 0x23456789, 0x34567890];
    for (const c of Buffer.from(PASSWORD, 'latin1')) update(k, c);
    return k;
}
const CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
const crcByte = (crc, b) => (CRC[(crc ^ b) & 0xff] ^ (crc >>> 8)) >>> 0;
function update(k, c) {
    k[0] = crcByte(k[0], c);
    k[1] = (Math.imul((k[1] + (k[0] & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    k[2] = crcByte(k[2], k[1] >>> 24);
}
const streamByte = (k) => { const t = (k[2] | 2) & 0xffff; return (Math.imul(t, t ^ 1) >>> 8) & 0xff; };
function decrypt(buf) {
    const k = keysOf(); const out = Buffer.alloc(buf.length);
    for (let i = 0; i < buf.length; i++) { const c = buf[i] ^ streamByte(k); update(k, c); out[i] = c; }
    return out.subarray(12);
}
function encrypt(data, crc) {
    const head = crypto.randomBytes(12); head[11] = crc >>> 24;
    const src = Buffer.concat([head, data]); const k = keysOf(); const out = Buffer.alloc(src.length);
    for (let i = 0; i < src.length; i++) { const c = src[i]; out[i] = c ^ streamByte(k); update(k, c); }
    return out;
}
function readZip(buf) {
    let eocd = buf.length - 22;
    while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
    if (eocd < 0) throw new Error('not a zip');
    const count = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
    const list = [];
    for (let i = 0; i < count; i++) {
        if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
        const n = buf.readUInt16LE(p + 28), x = buf.readUInt16LE(p + 30), c = buf.readUInt16LE(p + 32);
        list.push({ central: buf.subarray(p, p + 46 + n + x + c), name: buf.subarray(p + 46, p + 46 + n).toString('utf8'), flags: buf.readUInt16LE(p + 8), method: buf.readUInt16LE(p + 10), csize: buf.readUInt32LE(p + 20), offset: buf.readUInt32LE(p + 42) });
        p += 46 + n + x + c;
    }
    const ends = list.map((e) => e.offset).sort((a, b) => a - b);
    const cdStart = buf.readUInt32LE(eocd + 16);
    for (const e of list) {
        const n = buf.readUInt16LE(e.offset + 26), x = buf.readUInt16LE(e.offset + 28);
        e.dataStart = e.offset + 30 + n + x;
        e.end = ends.find((o) => o > e.offset) || cdStart; // local header + data (+ data descriptor)
    }
    return list;
}
function entryText(buf, e) {
    let data = buf.subarray(e.dataStart, e.dataStart + e.csize);
    if (e.flags & 1) data = decrypt(data);
    return (e.method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
}
function writeZip(buf, list, replaced) {
    const parts = []; const central = []; let offset = 0;
    for (const e of list) {
        const text = replaced.get(e.name);
        if (text === undefined) {
            const local = buf.subarray(e.offset, e.end);
            const c = Buffer.from(e.central); c.writeUInt32LE(offset, 42);
            parts.push(local); central.push(c); offset += local.length;
            continue;
        }
        const raw = Buffer.from(text, 'utf8');
        const crc = zlib.crc32(raw);
        const data = encrypt(zlib.deflateRawSync(raw, { level: 9 }), crc);
        const name = Buffer.from(e.name, 'utf8');
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(1 | (e.flags & 0x800), 6); local.writeUInt16LE(8, 8);
        e.central.copy(local, 10, 12, 16); // time and date of the original entry
        local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22);
        local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
        const c = Buffer.from(e.central);
        c.writeUInt16LE(1 | (e.flags & 0x800), 8); c.writeUInt16LE(8, 10); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt32LE(offset, 42);
        parts.push(local, name, data); central.push(c); offset += 30 + name.length + data.length;
    }
    const cd = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(list.length, 8); eocd.writeUInt16LE(list.length, 10);
    eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...parts, cd, eocd]);
}
// Move the dates in a client CSV (same columns as data/master_csv: the 2nd record is the English header). Only the date cells of matching rows change
function shiftCsv(text, rules) {
    const recs = []; let cells = []; let cs = 0; let q = false; let i = 0;
    for (; i <= text.length; i++) {
        const ch = text[i];
        if (q) { if (ch === '"') { if (text[i + 1] === '"') i++; else q = false; } continue; }
        if (ch === '"') { q = true; continue; }
        if (ch === ',' || ch === '\n' || ch === '\r' || i === text.length) {
            cells.push([cs, i]);
            if (ch !== ',') {
                if (ch === '\r' && text[i + 1] === '\n') i++;
                if (!(i === text.length && cells.length === 1 && cs === i)) recs.push(cells);
                cells = [];
            }
            cs = i + 1;
        }
    }
    const val = ([a, b]) => { const s = text.slice(a, b); return s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s; };
    const head = (recs[1] || []).map(val);
    const edits = [];
    for (const r of recs.slice(2)) {
        const row = Object.fromEntries(head.map((h, j) => [h, r[j] ? val(r[j]) : '']));
        const hit = rules.find((x) => x.match(row));
        if (!hit) continue;
        // QuestUseCase.GetInvasionQuestAccessorList splits Name on ASCII space.
        if (hit.invasionName) {
            const [a, b] = r[head.indexOf('Name')];
            edits.push([a, b, text.slice(a, b).replace(/ /g, '\u00a0')]);
            continue;
        }
        for (const span of r) { const s = text.slice(span[0], span[1]); const t = shiftText(s, hit.days); if (t !== s) edits.push([span[0], span[1], t]); }
    }
    let out = ''; let at = 0;
    for (const [a, b, t] of edits) { out += text.slice(at, a) + t; at = b; }
    return { text: out + text.slice(at), changed: edits.length };
}
// ID of the zip with the moved dates: made from the source ID and the schedule (the same inputs give the same ID)
function variantGuid(src, sc) {
    const h = crypto.createHash('sha1').update('event_schedule|' + src + '|' + JSON.stringify(sc)).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
// server.js currentMasterGuid: the zip to serve. Builds files/<ID>.zip the first time
let built = {};
function masterGuid(src) {
    const sc = schedule();
    const tower = towerRule();
    if (tower) sc.tower = tower.days;
    if (require('./config').get('language') === 'en') sc.invasionNames = 1;
    if (!Object.keys(sc).length) return src;
    const guid = variantGuid(src, sc);
    const dest = path.join(paths.MASTER_ZIP, guid + '.zip');
    if (built[guid] || fs.existsSync(dest)) { built[guid] = true; return guid; }
    try {
        const buf = fs.readFileSync(path.join(paths.MASTER_ZIP, src + '.zip'));
        const list = readZip(buf);
        const rules = activeRules().slice();
        if (sc.invasionNames) rules.push({ file: 'Quest/InvasionQuest.csv', invasionName: true,
            match: r => /^Invasion_/.test(r.QuestId) && /[a-z]/i.test(r.Name) && r.Name.includes(' ') });
        const replaced = new Map();
        const report = [];
        for (const file of [...new Set(rules.map((r) => r.file))]) {
            const e = list.find((x) => x.name === file);
            if (!e) continue;
            const r = shiftCsv(entryText(buf, e), rules.filter((x) => x.file === file));
            if (r.changed) { replaced.set(file, r.text); report.push(`${file} ${r.changed}`); }
        }
        const out = writeZip(buf, list, replaced);
        // Check: same entries, and the changed CSVs read back as written
        const back = readZip(out);
        if (back.length !== list.length || back.some((e, i) => e.name !== list[i].name)) throw new Error('entry list differs');
        for (const [file, text] of replaced) if (entryText(out, back.find((e) => e.name === file)) !== text) throw new Error('readback differs: ' + file);
        fs.writeFileSync(dest + '.tmp', out);
        fs.renameSync(dest + '.tmp', dest);
        // Remove zips this module made before (they are not used any more)
        const s = state.load();
        const prev = s.eventScheduleZips || [];
        for (const g of prev) if (g !== guid) { try { fs.unlinkSync(path.join(paths.MASTER_ZIP, g + '.zip')); } catch (e) { /* already gone */ } }
        s.eventScheduleZips = [guid];
        state.save();
        built = { [guid]: true };
        console.log(L('イベント日程: マスターデータを作りました ', 'Event schedule: built master data ') + guid + ' (' + report.join(', ') + ')');
        return guid;
    } catch (e) {
        console.log(L('イベント日程: マスターデータを作れません(元のまま配ります): ', 'Event schedule: cannot build master data (serving the original): ') + e.message);
        return src;
    }
}

module.exports = { applyRows, masterGuid, activate, deactivate, status, shiftText, daysToToday, KINDS };
