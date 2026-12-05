// Support for the PC version (DMM GAMES PLAYER client, platform=winr).
//   - tellme.legend-clover.net  POST /v1/tell-me-domain         … returns the environment name "prod" (body is 4 bytes without quotes)
//   - asset.legend-clover.net   GET  /winr/<Name>               … returns PC version assets (legeclox_cl/legeclox_cl_Data/resource/<Name>) as is
//   - POST /v1/user/link_player_account_for_dmm_game_player      … ignores DMM credentials (games_id etc.) and returns fixed player info
//   Other /v1/... are the same as the browser version (only the platform header is winr), so the existing handlers are used as is.
// The asset location can be changed with assets.pcResource in data/config.json (or the WINR_RESOURCE_DIR environment variable) (lib/paths.js).
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const RESOURCE = require('./paths').PC_RESOURCE;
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

    app.get('/winr/*', (req, res) => {
        const rel = decodeURIComponent(req.path).replace(/^\/winr\//, '');
        // The game keeps fileInfo and winr open in its own folder (EBUSY), so they are served from a dedicated copy (data/winr_static)
        const keep = path.join(STATIC, rel);
        const file = (rel === 'fileInfo' || rel === 'winr') && fs.existsSync(keep) ? keep : path.join(RESOURCE, rel);
        if (!(file.startsWith(RESOURCE + path.sep) || file.startsWith(STATIC + path.sep)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
            console.log('winr: ファイルがありません', rel);
            return res.status(404).end();
        }
        res.set('Content-Type', 'binary/octet-stream');
        res.sendFile(file, { etag: false, lastModified: false, headers: { 'Cache-Control': 'no-cache' } });
    });

    console.log('PC 版(winr)アセット:', RESOURCE, fs.existsSync(RESOURCE) ? '' : '(見つかりません)');
};
