// Where the viewer's assets live and where extracted results (cache) are stored. Same rules as tools/asset_root.py.
//   If PC version assets (assets.pcResource in data/config.json; lib/paths.js) exist, prefer them (non-Crunch, higher-quality textures).
//   Otherwise the browser version (pcr under assets.public). The environment variable VIEWER_ASSET_SOURCE=web switches back to the browser version.
//   Caches are separate too: PC version -> data/viewer_cache_pc, browser version -> data/viewer_cache
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const paths = require('./paths');
const WEB_ROOT = path.join(paths.PUBLIC, 'pcr');
const PC_ROOT = paths.PC_RESOURCE;
const SOURCE = (process.env.VIEWER_ASSET_SOURCE || '').toLowerCase() !== 'web' && fs.existsSync(path.join(PC_ROOT, 'characters')) ? 'pc' : 'web';
const ASSET_ROOT = SOURCE === 'pc' ? PC_ROOT : WEB_ROOT;
const CACHE_ROOT = path.join(ROOT, 'data', SOURCE === 'pc' ? 'viewer_cache_pc' : 'viewer_cache');

module.exports = { SOURCE, ASSET_ROOT, WEB_ROOT, PC_ROOT, CACHE_ROOT };
