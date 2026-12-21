// Character viewer (/admin/viewer). View standing art and SD illustrations with Spine animation.
// Extracting Spine data from asset bundles (tools/extract_character.py) runs only as needed when a character is selected.
// Results are placed in data/viewer_cache/<ID>/ (original assets are not rewritten).
const fs = require('fs');
const { L } = require('./lang');
// Viewer messages are shown in English. The original Japanese is kept as the first argument; change to (ja) => ja to show it.
const T = L;
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');
const masterData = require('./master');

const ROOT = path.join(__dirname, '..');
const { SOURCE: ASSET_SOURCE, ASSET_ROOT, WEB_ROOT, CACHE_ROOT } = require('./asset_root');
console.log(L('ビューアーのアセット:', 'Viewer assets:'), ASSET_SOURCE === 'pc' ? L('PC 版(', 'PC version (') + ASSET_ROOT + ')' : L('ブラウザ版(', 'browser version (') + ASSET_ROOT + ')');
const CHAR_DIR = path.join(ASSET_ROOT, 'characters');
const CACHE_DIR = CACHE_ROOT;
const PYTHON = process.env.PYTHON || 'python';
const RARITY = { 2: 'R', 3: 'SR', 4: 'SSR', 6: 'MSSR' };
const ADV_DIR = path.join(ASSET_ROOT, 'adv');
const ADV_CACHE = path.join(CACHE_DIR, 'adv');
const KINDS = { still: ['.jpg', '.png'], back: ['.png', '.jpg'] };

function listCharacters() {
    const t = masterData.tables();
    const out = [];
    for (const folder of fs.readdirSync(CHAR_DIR, { withFileTypes: true })) {
        if (!folder.isDirectory()) continue;
        const id = 'Ch' + folder.name;
        const row = t.chars[id];
        const info = masterData.characterInfo(id);
        const meta = masterData.listMeta()[id] || {};
        const avatar = path.join(CHAR_DIR, folder.name, 'avatar');
        out.push({
            id,
            folder: folder.name,
            name: row ? (masterData.displayName(id) || row[2]) : T('(マスターに無い)', '(not in master data)'),
            rarity: row ? (RARITY[row[5]] || row[5] || '') : '',
            kind: info ? (info.isMain ? 'main' : 'support') : 'other',
            variant: meta.variant || '', variantKey: meta.variantKey || '', version: meta.version || '', attr: meta.attr || '', force: meta.force || '', soldier: meta.soldier || '',
            standing: fs.existsSync(path.join(avatar, 'standing', 'export')),
            sd: fs.existsSync(path.join(avatar, 'sd', 'export')),
            extracted: fs.existsSync(path.join(CACHE_DIR, folder.name, 'manifest.json'))
        });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
}

// ---- title screen (background prefabs mo_*) ----
const TITLE_DIR = path.join(ASSET_ROOT, 'background', 'prefabs');
const TITLE_CACHE = path.join(CACHE_DIR, 'title');
// BGM source stays the browser version (sound/webgl). The format of the PC version's sound/native is unconfirmed
const BGM_DIR = path.join(WEB_ROOT, 'sound', 'webgl', 'bgm');

// Collect background prefab and BGM combinations from real-server get_title_info records (captures/*)
function observedTitleInfo() {
    const out = {};
    const capDir = path.join(ROOT, 'captures');
    if (!fs.existsSync(capDir)) return out;
    for (const d of fs.readdirSync(capDir)) {
        const idx = path.join(capDir, d, 'index.jsonl');
        if (!fs.existsSync(idx)) continue;
        for (const line of fs.readFileSync(idx, 'utf8').split(/\r?\n/)) {
            if (!line.includes('get_title_info')) continue;
            try {
                const r = JSON.parse(line);
                if (!r.file) continue;
                const j = JSON.parse(fs.readFileSync(path.join(capDir, d, r.file), 'utf8').replace(/^\uFEFF/, '')).result;
                if (!j || !j.background_prefab_name) continue;
                const o = out[j.background_prefab_name] = out[j.background_prefab_name] || { bgm: j.bgm_resource_id, logoScale: j.logo_scale, count: 0 };
                o.count++;
            } catch (e) { /* skip unreadable records */ }
        }
    }
    return out;
}

function listTitles() {
    const names = [...new Set(fs.readdirSync(TITLE_DIR).filter((f) => /^mo_.+\.prefab(\.gz)?$/.test(f)).map((f) => f.replace(/\.prefab(\.gz)?$/, '')))].sort();
    const src = masterData.titleSources();
    const allEvents = masterData.eventLogoList().map((e) => ({ name: e.name, logo: e.logo, start: e.start }));
    const obs = observedTitleInfo();
    const bgmExists = (id) => !!id && (fs.existsSync(path.join(BGM_DIR, id + '.acb.bytes')) || fs.existsSync(path.join(BGM_DIR, id + '.acb.bytes.gz')));
    return names.map((name) => {
        const events = (src.events[name] || []).slice().sort((a, b) => a.start.localeCompare(b.start));
        const observed = obs[name] || null;
        const estimated = [...new Set(events.map((e) => e.bgm).filter(Boolean))];
        // Basis of a combination: real-device record > same row in the master (Event.csv) > unknown
        const pair = observed ? { bgm: observed.bgm, status: 'confirmed' } : estimated.length ? { bgm: estimated.join(' / '), status: 'estimated' } : { bgm: '', status: 'unknown' };
        const bgmFiles = {};
        [observed && observed.bgm, ...estimated].filter(Boolean).forEach((id) => { bgmFiles[id] = bgmExists(id); });
        return {
            name,
            kind: name.startsWith('mo_title') ? 'anniversary' : events.length ? 'event' : 'other',
            events, observed, pair, bgmFiles,
            memory: src.memory[name] ? { itemId: src.memory[name].itemId, version: src.memory[name].version } : null,
            logo: matchEventLogo(name, events, src.memory[name], allEvents),
            extracted: fs.existsSync(path.join(TITLE_CACHE, name, 'layout.json'))
        };
    });
}

// ---- event logo for a title (background prefab) ----
// Matching is by event name, not ID (IDs sometimes disagree). In order of strength of evidence:
//   row     : LogoResourceId on the same row as the background prefab in master Event.csv
//   name    : the XX in the memory background item description "This is the memory of event 'XX'" matches an event name (notation differences ignored)
//   similar : if no event name matches, the closest name (bigram similarity 0.7 or higher)
const normName = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s\u3000・、。,.!?~〜ー\-―…「」『』()\[\]【】:]/g, '');
const bigrams = (s) => { const o = new Set(); for (let i = 0; i < s.length - 1; i++) o.add(s.slice(i, i + 2)); return o; };
function dice(a, b) {
    const A = bigrams(a), B = bigrams(b);
    if (!A.size || !B.size) return 0;
    let n = 0;
    for (const x of A) if (B.has(x)) n++;
    return (2 * n) / (A.size + B.size);
}
function matchEventLogo(titleName, rowEvents, memory, events) {
    const withLogo = rowEvents.filter((e) => e.logo);
    if (withLogo.length) {
        const ids = [...new Set(withLogo.map((e) => e.logo))];
        return { id: ids[0], basis: 'row', eventName: withLogo[0].name, alternatives: ids.slice(1), score: 1 };
    }
    const m = memory && /イベント「(.+?)」/.exec(memory.itemDesc || '');
    if (!m) return null;
    const want = normName(m[1]);
    let group = events.filter((e) => normName(e.name) === want);
    let basis = 'name', score = 1;
    if (!group.length) {
        let best = 0, bestName = '';
        for (const e of events) { const d = dice(want, normName(e.name)); if (d > best) { best = d; bestName = normName(e.name); } }
        if (best < 0.7) return null;
        group = events.filter((e) => normName(e.name) === bestName);
        basis = 'similar';
        score = Math.round(best * 100) / 100;
    }
    group = group.slice().sort((a, b) => a.start.localeCompare(b.start));
    const ids = [...new Set(group.map((e) => e.logo))];
    // When several events share a name (reruns etc.), pick the first and keep the rest as candidates
    return { id: ids[0], basis, eventName: group[0].name, alternatives: ids.slice(1), score };
}

const runningTitle = new Map();
function extractTitle(name) {
    if (runningTitle.has(name)) return runningTitle.get(name);
    const p = new Promise((resolve) => {
        const child = spawn(PYTHON, [path.join(ROOT, 'tools', 'extract_title.py'), name], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        child.on('error', (e) => resolve({ ok: false, message: T(`Python を起動できません(${PYTHON}): ${e.message}`, `Cannot start Python (${PYTHON}): ${e.message}`) }));
        child.on('close', () => {
            const ok = fs.existsSync(path.join(TITLE_CACHE, name, 'layout.json'));
            resolve({ ok, message: out.trim().split('\n').slice(-6).join('\n') });
        });
    }).finally(() => runningTitle.delete(name));
    runningTitle.set(name, p);
    return p;
}

// ---- BGM (CRI .acb. The waveforms inside are MP4/AAC) ----
const BGM_CACHE = path.join(CACHE_DIR, 'bgm');
function listBgm() {
    if (!fs.existsSync(BGM_DIR)) return [];
    return fs.readdirSync(BGM_DIR).filter((f) => /\.acb\.bytes(\.gz)?$/.test(f)).map((f) => f.replace(/\.acb\.bytes(\.gz)?$/, '')).sort()
        .map((id) => ({ id, extracted: fs.existsSync(path.join(BGM_CACHE, id + '.m4a')) && hasLoopInfo(id) }));
}
// Caches extracted before loop points were read have no "loop" in the .json; they count as not extracted, so they are extracted again
function hasLoopInfo(id) {
    try { return 'loop' in ((JSON.parse(fs.readFileSync(path.join(BGM_CACHE, id + '.json'), 'utf8')).waves || [])[0] || {}); } catch (e) { return false; }
}
// List for the BGM tab: the file list plus the track name and where it is used (master data)
function listBgmDetails() {
    const src = masterData.bgmSources();
    return listBgm().map((b) => {
        const s = src[b.id] || { title: '', mypage: false, events: [], uses: {} };
        const events = s.events.slice().sort((x, y) => x.start.localeCompare(y.start));
        // bgm_xxx and bgm_xxx_mypage are pairs; only the _mypage one is an item with a name, so the base one borrows it
        const pair = src[b.id + '_mypage'];
        const titleFrom = !s.title && pair && pair.title ? b.id + '_mypage' : '';
        return { ...b, title: s.title || (titleFrom ? pair.title : ''), titleFrom, mypage: s.mypage, events, uses: s.uses };
    });
}
const runningBgm = new Map();
function extractBgm(id) {
    if (runningBgm.has(id)) return runningBgm.get(id);
    const p = new Promise((resolve) => {
        const child = spawn(PYTHON, [path.join(ROOT, 'tools', 'extract_bgm.py'), id], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        child.on('error', (e) => resolve({ ok: false, message: T(`Python を起動できません(${PYTHON}): ${e.message}`, `Cannot start Python (${PYTHON}): ${e.message}`) }));
        child.on('close', () => {
            const ok = fs.existsSync(path.join(BGM_CACHE, id + '.m4a'));
            resolve({ ok, message: out.trim().split('\n').slice(-4).join('\n') });
        });
    }).finally(() => runningBgm.delete(id));
    runningBgm.set(id, p);
    return p;
}

// ---- logos (event logos / title screen logos) ----
const LOGO_CACHE = path.join(CACHE_DIR, 'logo');
const TITLE_LOGO_NAMES = {
    TitleLogo: T('タイトル画面のロゴ(月・四つ葉・キャラのイラスト)', 'Title screen logo (moon, four-leaf clover, character art)'),
    TitleLogoX: T('タイトル画面の文字ロゴ(れじぇくろ! LEGEND CLOVER X指定)', 'Title screen text logo (LEGEND CLOVER X)'),
    TitleLogoMask: T('タイトルロゴの光の演出用マスク', 'Mask for the title logo light effect'),
    TitleLogoXMask: T('タイトル文字ロゴの光の演出用マスク', 'Mask for the title text logo light effect'),
    title_logo_effect: T('タイトルロゴの光の演出', 'Title logo light effect')
};
function listLogos() {
    const have = fs.existsSync(LOGO_CACHE) ? new Set(fs.readdirSync(LOGO_CACHE).filter((f) => f.endsWith('.png')).map((f) => f.slice(0, -4))) : new Set();
    const out = [];
    const seen = new Set();
    for (const e of masterData.eventLogoList()) {
        if (seen.has(e.logo)) continue; // Other events use the same logo (first only)
        seen.add(e.logo);
        out.push({ id: e.logo, kind: 'event', name: e.name, eventId: e.eventId, start: e.start, end: e.end, extracted: have.has(e.logo) });
    }
    for (const [id, name] of Object.entries(TITLE_LOGO_NAMES)) { seen.add(id); out.push({ id, kind: 'title', name, eventId: '', start: '', end: '', extracted: have.has(id) }); }
    for (const id of [...have].sort()) if (!seen.has(id)) out.push({ id, kind: 'other', name: T('マスターのイベントに結びついていないロゴ', 'Logo not linked to any event in the master data'), eventId: '', start: '', end: '', extracted: true });
    // Events in order held, then title screens and others
    const order = { event: 0, title: 1, other: 2 };
    return out.sort((a, b) => order[a.kind] - order[b.kind] || (a.start + a.id).localeCompare(b.start + b.id));
}
let logoJob = null;
function extractLogos() {
    if (logoJob) return logoJob;
    logoJob = new Promise((resolve) => {
        const child = spawn(PYTHON, [path.join(ROOT, 'tools', 'extract_logo.py'), '--all'], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        child.on('error', (e) => resolve({ ok: false, message: T(`Python を起動できません(${PYTHON}): ${e.message}`, `Cannot start Python (${PYTHON}): ${e.message}`) }));
        child.on('close', (code) => resolve({ ok: code === 0, message: out.trim().split('\n').slice(-3).join('\n') }));
    }).finally(() => { logoJob = null; });
    return logoJob;
}

// ---- logo and background layout of the title screen (UITitlePage). Read from the client itself (tools/extract_title_ui.py) ----
const TITLE_UI_FILE = path.join(ROOT, 'data', 'title_ui_layout.json');
let titleUiJob = null;
async function readTitleUi() {
    if (!fs.existsSync(TITLE_UI_FILE)) {
        if (!titleUiJob) {
            titleUiJob = new Promise((resolve) => {
                const child = spawn(PYTHON, [path.join(ROOT, 'tools', 'extract_title_ui.py')], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
                child.on('error', () => resolve());
                child.on('close', () => resolve());
            }).finally(() => { titleUiJob = null; });
        }
        await titleUiJob;
    }
    return JSON.parse(fs.readFileSync(TITLE_UI_FILE, 'utf8').replace(/^\uFEFF/, ''));
}

const running = new Map(); // Do not run extraction of the same character twice at once
function extract(folder) {
    if (running.has(folder)) return running.get(folder);
    const p = new Promise((resolve) => {
        const child = spawn(PYTHON, [path.join(ROOT, 'tools', 'extract_character.py'), folder], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        child.on('error', (e) => resolve({ ok: false, message: T(`Python を起動できません(${PYTHON}): ${e.message}`, `Cannot start Python (${PYTHON}): ${e.message}`) }));
        child.on('close', () => {
            const ok = fs.existsSync(path.join(CACHE_DIR, folder, 'manifest.json'));
            resolve({ ok, message: out.trim().split('\n').slice(-6).join('\n') });
        });
    }).finally(() => running.delete(folder));
    running.set(folder, p);
    return p;
}


// ---- story-scene stills (still) and backgrounds (back) ----
function listImages(kind) {
    const folder = path.join(ADV_DIR, kind);
    const names = new Set();
    for (const f of fs.readdirSync(folder)) {
        const base = f.endsWith('.gz') ? f.slice(0, -3) : f;
        const ext = path.extname(base);
        if (KINDS[kind].includes(ext)) names.add(path.basename(base, ext));
    }
    const cg = kind === 'still' ? masterData.cgStills() : {};
    return [...names].map((name) => {
        const c = cg[name];
        return {
            name,
            label: c ? `${c.characterName} ${c.storyName}` : '',
            role: c ? c.role : '',
            characterId: c ? c.characterId : '',
            extracted: fs.existsSync(path.join(ADV_CACHE, kind, name + '.png'))
        };
    }).sort((a, b) => (a.characterId + a.name).localeCompare(b.characterId + b.name));
}

// Run only one image conversion at a time (both single and bulk conversions)
let imageJob = null; // { kind, total, done, errors: [], running }
function runImageTool(args, onLine) {
    return new Promise((resolve) => {
        const child = spawn(PYTHON, [path.join(ROOT, 'tools', 'extract_image.py'), ...args], { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
        let buf = '';
        let all = '';
        const feed = (d) => {
            buf += d;
            all += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { onLine && onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
        };
        child.stdout.on('data', feed);
        child.stderr.on('data', feed);
        child.on('error', (e) => resolve({ ok: false, message: T(`Python を起動できません(${PYTHON}): ${e.message}`, `Cannot start Python (${PYTHON}): ${e.message}`) }));
        child.on('close', (code) => resolve({ ok: code === 0, message: all.trim().split('\n').slice(-4).join('\n') }));
    });
}

module.exports = function register(app) {
    // Android build: not available (extraction runs Python tools on the PC/browser asset folders). Show a notice instead of a broken page
    if (process.env.OFFCLO_ANDROID) {
        app.all(/^\/admin\/(viewer|api\/viewer)(\/.*)?$/, (req, res) => res.status(404).type('text').send(
            T('キャラビューアは Android 版では使えません。PC 版のサーバーで使ってください。', 'The character viewer is not available in the Android version. Use it with the PC server.')));
        return;
    }
    // Registered after admin.js's guard (this PC only)
    app.get('/admin/viewer', (req, res) => {
        const html = fs.readFileSync(path.join(__dirname, 'viewer', 'viewer.html'), 'utf8').split('__UI_LANG__').join(L('ja', 'en'));
        res.set('Cache-Control', 'no-store').type('html').send(html);
    });
    app.get('/admin/viewer/spine.js', (req, res) => res.sendFile(path.join(__dirname, 'viewer', 'spine-webgl-3.8.js')));
    app.get('/admin/api/viewer/characters', (req, res) => res.json(listCharacters()));
    app.get('/admin/api/viewer/titles', (req, res) => res.json(listTitles()));
    app.get('/admin/api/viewer/bgm', (req, res) => res.json(listBgm()));
    app.get('/admin/api/viewer/bgm-details', (req, res) => res.json(listBgmDetails()));
    app.get('/admin/api/viewer/logos', (req, res) => res.json(listLogos()));
    app.get('/admin/api/viewer/title-ui', async (req, res) => {
        try { res.json(await readTitleUi()); } catch (e) { res.status(500).json({ error: T('タイトル画面の配置を読み取れませんでした: ', 'Could not read the title screen layout: ') + e.message }); }
    });
    app.post('/admin/api/viewer/logos/extract', async (req, res) => res.json(await extractLogos()));
    app.post('/admin/api/viewer/bgm/:id', async (req, res) => {
        if (!/^bgm_[A-Za-z0-9_]+$/.test(req.params.id)) return res.status(400).json({ ok: false, message: 'bad id' });
        res.json(await extractBgm(req.params.id));
    });
    app.post('/admin/api/viewer/title/:name', async (req, res) => {
        if (!/^mo_[A-Za-z0-9_]+$/.test(req.params.name)) return res.status(400).json({ ok: false, message: 'bad name' });
        res.json(await extractTitle(req.params.name));
    });
    app.get('/admin/api/viewer/character/:id', (req, res) => {
        if (!/^Ch[0-9A-Za-z]+$/.test(req.params.id)) return res.status(400).json({ error: 'bad id' });
        const d = masterData.characterDetails(req.params.id, req.query.level, req.query['break']);
        d ? res.json(d) : res.status(404).json({ error: T('マスターに無いキャラです', 'This character is not in the master data') });
    });
    app.post('/admin/api/viewer/extract/:folder', async (req, res) => {
        const folder = String(req.params.folder);
        if (!/^\d{9}$/.test(folder) || !fs.existsSync(path.join(CHAR_DIR, folder))) {
            return res.status(404).json({ ok: false, message: T('そのキャラのアセットはありません', 'There are no assets for that character') });
        }
        if (fs.existsSync(path.join(CACHE_DIR, folder, 'manifest.json'))) return res.json({ ok: true, cached: true });
        const r = await extract(folder);
        res.status(r.ok ? 200 : 500).json(r);
    });

    // Stills and backgrounds
    app.get('/admin/api/viewer/images/:kind', (req, res) => {
        if (!KINDS[req.params.kind]) return res.status(404).json({ error: 'unknown kind' });
        res.json(listImages(req.params.kind));
    });
    app.post('/admin/api/viewer/image/:kind/:name', async (req, res) => {
        const { kind, name } = req.params;
        if (!KINDS[kind] || !/^[A-Za-z0-9_\-]+$/.test(name)) return res.status(404).json({ ok: false, message: T('名前が正しくありません', 'Invalid name') });
        const out = path.join(ADV_CACHE, kind, name + '.png');
        if (fs.existsSync(out)) return res.json({ ok: true, cached: true });
        if (imageJob && imageJob.running) return res.status(409).json({ ok: false, message: T('まとめての変換が実行中です。終わってから、もう一度お試しください', 'A bulk conversion is running. Try again after it finishes') });
        const r = await runImageTool(['--kind', kind, name]);
        const ok = fs.existsSync(out);
        res.status(ok ? 200 : 500).json({ ok, message: r.message });
    });
    app.post('/admin/api/viewer/images/:kind/convert-all', (req, res) => {
        const kind = req.params.kind;
        if (!KINDS[kind]) return res.status(404).json({ ok: false });
        if (imageJob && imageJob.running) return res.status(409).json({ ok: false, message: T('すでに変換を実行中です', 'A conversion is already running'), job: imageJob });
        const total = listImages(kind).length;
        imageJob = { kind, total, done: 0, errors: [], running: true, finished: false };
        const job = imageJob;
        runImageTool(['--kind', kind, '--all'], (line) => {
            const m = line.match(/^PROGRESS (\d+)\/(\d+)/);
            if (m) job.done = Number(m[1]);
            if (line.startsWith('ERROR ')) job.errors.push(line.slice(6));
        }).then((r) => { job.running = false; job.finished = true; job.ok = r.ok; });
        res.json({ ok: true, job });
    });
    app.get('/admin/api/viewer/images-job', (req, res) => res.json(imageJob || { running: false }));
    app.use('/admin/viewer-data', express.static(CACHE_DIR, { etag: false, maxAge: 0 }));
};
