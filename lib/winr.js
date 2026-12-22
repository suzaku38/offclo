// Support for the PC version (DMM GAMES PLAYER client, platform=winr).
//   - tellme.legend-clover.net  POST /v1/tell-me-domain         … returns the environment name "prod" (body is 4 bytes without quotes)
//   - asset.legend-clover.net   GET  /winr/<Name>               … returns PC version assets (legeclox_cl/legeclox_cl_Data/resource/<Name>) as is
//   - asset.legend-clover.net   GET  /dgs/<Name>                … the same for the Android DMM store version (android_assets/dgs/<Name>)
//   - POST /v1/user/link_player_account_for_dmm_game_player      … ignores DMM credentials (games_id etc.) and returns fixed player info
//   Other /v1/... are the same as the browser version (only the platform header is winr), so the existing handlers are used as is.
// The asset location can be changed with assets.pcResource in data/config.json (or the WINR_RESOURCE_DIR environment variable) (lib/paths.js).
const fs = require('fs');
const { L } = require('./lang');
const path = require('path');
const langAssets = require('./lang_assets');

const ROOT = path.join(__dirname, '..');
const RESOURCE = require('./paths').PC_RESOURCE;
const ANDROID = require('./paths').ANDROID_RESOURCE;
const apkAssets = require('./apk_assets');
const STATIC = path.join(ROOT, 'data', 'winr_static'); // Copies of the real server's fileInfo and winr (same content as captures/20261028204923)
// Same values as the real-server response (record in captures/20261028204923)
const PLAYER = { playerId: 10000001, applicationUserPassword: '0000000000000000000000000000000000000000000000000000000000000000' };

module.exports = (app) => {
    app.post('/v1/tell-me-domain', (req, res) => {
        res.set('Content-Type', 'application/json').send('prod');
    });

    app.post('/v1/user/link_player_account_for_dmm_game_player', (req, res) => {
        res.json({ result: PLAYER });
    });

    // PC version assets
    app.get('/winr/*', (req, res) => sendAsset(req, res, 'winr', RESOURCE, STATIC));
    // Android (DMM store version, platform=dgs) assets. Same layout as winr: fileInfo, dgs (build list) and the bundles
    app.get('/dgs/*', (req, res) => sendAsset(req, res, 'dgs', ANDROID, null));

    console.log(L('PC 版(winr)アセット:', 'PC version (winr) assets:'), RESOURCE, fs.existsSync(RESOURCE) ? '' : L('(見つかりません)', '(not found)'));
    if (fs.existsSync(ANDROID)) console.log(L('Android 版(dgs)アセット:', 'Android version (dgs) assets:'), ANDROID);
};

// Return one asset of a native client (winr / dgs) from its folder
function sendAsset(req, res, platform, dir, keepDir) {
    const rel = decodeURIComponent(req.path).slice(platform.length + 2);
    // With "language": "en", look for assets with English UI text (lib/lang_assets.js) first. On Android these are only the files
    // changed after the asset pack was built (shipped in the game APK's server.zip), so they come before the pack
    const en = langAssets.resolve(platform, rel);
    if (en) return res.set({ 'Content-Type': 'binary/octet-stream', 'Cache-Control': 'no-cache' }).sendFile(en, { etag: false, lastModified: false });
    // Android standalone build: the assets are in the asset pack APK (lib/apk_assets.js)
    if (apkAssets.send(res, platform, rel)) return;
    // The PC game keeps fileInfo and winr open in its own folder (EBUSY), so they are served from a dedicated copy (data/winr_static)
    const keep = keepDir && path.join(keepDir, rel);
    const file = keep && (rel === 'fileInfo' || rel === platform) && fs.existsSync(keep) ? keep : path.join(dir, rel);
    if (!(file.startsWith(dir + path.sep) || (keepDir && file.startsWith(keepDir + path.sep))) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        console.log(L(platform + ': ファイルがありません', platform + ': file not found'), rel);
        return res.status(404).end();
    }
    res.set('Content-Type', 'binary/octet-stream');
    res.sendFile(file, { etag: false, lastModified: false, headers: { 'Cache-Control': 'no-cache' } });
}
