// Where the assets (game files) are. Can be changed with "assets" in data/config.json (restart the server after changing).
// Relative paths are counted from the server folder (the folder with server.js). Absolute paths also work. Missing items use the defaults below.
//   public     browser client and web-side files (pcr/, pcg/, Build/, StreamingAssets/, ifr.html, etc.)   default: public
//   masterZip  folder holding the master data zips (<GUID>.zip)                                          default: files
//   masterCsv  folder with the CSVs extracted from the master data zip                                   default: data/master_csv
//   pcResource PC version assets (the WINR_RESOURCE_DIR environment variable takes precedence if set)    default: legeclox_cl/legeclox_cl_Data/resource
//   androidResource  Android (DMM store version, platform=dgs) assets (DGS_RESOURCE_DIR takes precedence)  default: android_assets/dgs
// Server data (the new-account templates in public/v1/ etc.) is always read from public/ in the server folder, whatever is set here.
// tools/asset_root.py reads the same settings.
const path = require('path');
const config = require('./config');

const ROOT = path.join(__dirname, '..');
const DEFAULTS = {
    public: 'public',
    masterZip: 'files',
    masterCsv: path.join('data', 'master_csv'),
    pcResource: path.join('legeclox_cl', 'legeclox_cl_Data', 'resource'),
    androidResource: path.join('android_assets', 'dgs')
};
const set = config.get('assets') || {};
const resolve = (key) => {
    const v = typeof set[key] === 'string' && set[key].trim() ? set[key].trim() : DEFAULTS[key];
    return path.resolve(ROOT, v);
};

module.exports = {
    ROOT,
    REPO_PUBLIC: path.join(ROOT, 'public'), // Server data (public/v1/ etc.)
    PUBLIC: resolve('public'),
    MASTER_ZIP: resolve('masterZip'),
    MASTER_CSV: resolve('masterCsv'),
    // Normalize env-var paths too (path.resolve), so forward slashes match path.sep in the asset path guard on Windows
    PC_RESOURCE: process.env.WINR_RESOURCE_DIR ? path.resolve(process.env.WINR_RESOURCE_DIR) : resolve('pcResource'),
    ANDROID_RESOURCE: process.env.DGS_RESOURCE_DIR ? path.resolve(process.env.DGS_RESOURCE_DIR) : resolve('androidResource')
};
