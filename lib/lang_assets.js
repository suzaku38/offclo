// Serve assets with English UI text (built by tools/build_en_assets.py into data/en_assets/out) when "language": "en" in data/config.json.
//   asset lists:  /pcg/fileInfo, /pcr/fileInfo, /winr/fileInfo, /dgs/fileInfo -> data/en_assets/out/<pcg|pcr|winr|dgs>.fileInfo
//   files:      /pcg/<name>, /pcr/<name> (browser version) -> data/en_assets/out/web/<name>, /winr/<name> (PC version) -> data/en_assets/out/winr/<name>,
//               /dgs/<name> (Android DMM store version) -> data/en_assets/out/dgs/<name>
//   Files without an English version return the Japanese one as before (the list's Hash stays Japanese, so the client uses it).
// Switching back to Japanese restores the Japanese Hashes in the list, so the client re-fetches the Japanese files.
const fs = require('fs');
const path = require('path');
const config = require('./config');

const OUT = path.join(__dirname, '..', 'data', 'en_assets', 'out');
const DIR_OF = { pcg: 'web', pcr: 'web', winr: 'winr', dgs: 'dgs' };

// platform: 'pcg' | 'pcr' | 'winr' | 'dgs', rel: the path after it (e.g. 'fileInfo', 'ui/shop/....png'). Return the location of the English file if any
function resolve(platform, rel) {
    if (String(config.get('language') || 'ja') !== 'en' || !DIR_OF[platform]) return null;
    const file = rel === 'fileInfo' ? path.join(OUT, platform + '.fileInfo') : path.join(OUT, DIR_OF[platform], rel);
    if (!file.startsWith(OUT + path.sep)) return null;
    try { return fs.statSync(file).isFile() ? file : null; } catch (e) { return null; }
}

// English version of the master the server returns (gacha names/descriptions, etc. public/v1/master/load_master_data)
// (built by tools/build_en_server_master.py into data/en_assets/out/server/load_master_data)
const SERVER_MASTER = path.join(OUT, 'server', 'load_master_data');

// Rewrite only the gacha prefix. Stream the much larger reward data unchanged.
let servedMaster;
function sendMaster(res, next) {
    const en = String(config.get('language') || 'ja') === 'en';
    const file = en && fs.existsSync(SERVER_MASTER) ? SERVER_MASTER : path.join(require('./paths').REPO_PUBLIC, 'v1/master/load_master_data.json');
    const stamp = fs.statSync(file).mtimeMs;
    if (!servedMaster || servedMaster.en !== en || servedMaster.file !== file || servedMaster.stamp !== stamp) {
        const { extend, readGacha } = require('./collab_gacha');
        const { data, offset } = readGacha(file);
        extend(data.result.master_gacha, en);
        const json = JSON.stringify(data);
        servedMaster = { en, file, stamp, offset, body: Buffer.from(offset ? json.slice(0, -2) : json) };
    }
    const { offset, body } = servedMaster;
    res.type('application/json');
    if (!offset) return res.send(body);
    if (res.req.method === 'HEAD') return res.end();
    const tail = fs.createReadStream(file, { start: offset });
    tail.on('error', next);
    res.once('close', () => tail.destroy());
    res.write(body);
    return tail.pipe(res);
}

// Entry point for the browser version (/pcg/, /pcr/). Placed before the gzip check in server.js
function middleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (/^\/v1\/master\/load_master_data(\.json)?$/.test(req.path)) {
        return sendMaster(res, next);
    }
    // Game page (index.html): append the file modification time to the URL of the English build (Build/*.data.gz).
    // So the browser does not keep using the previous build (the URL changes every rebuild, forcing a re-fetch)
    const page = /^\/(pcg|pcr)\/(index\.html)?$/.exec(req.path);
    if (page && String(config.get('language') || 'ja') === 'en') {
        const html = path.join(require('./paths').PUBLIC, 'pcr', 'index.html');
        try {
            const text = fs.readFileSync(html, 'utf8').replace(/(\/[^"]+\.data\.gz)"/g, (all, p) => {
                const f = resolve(page[1], 'Build' + p.slice(p.lastIndexOf('/')));
                return f ? p + '?en=' + Math.floor(fs.statSync(f).mtimeMs) + '"' : all;
            });
            return res.set('Cache-Control', 'no-cache').type('html').send(text);
        } catch (e) { return next(); }
    }
    const m = /^\/(pcg|pcr)\/(.+)$/.exec(req.path);
    if (!m) return next();
    let rel;
    try { rel = decodeURIComponent(m[2]); } catch (e) { return next(); }
    const file = resolve(m[1], rel);
    if (!file) return next();
    res.set({ 'Content-Type': rel === 'fileInfo' ? 'binary/octet-stream' : 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.sendFile(file, { etag: false, lastModified: false });
}

module.exports = { resolve, middleware };
