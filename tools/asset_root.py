"""Decide the asset location and output destination (cache) used by the viewer's extraction.

  If PC version assets (assets.pcResource in data/config.json) exist, prefer them (non-Crunch, higher-quality textures).
  Otherwise the browser version (pcr under assets.public). The environment variable VIEWER_ASSET_SOURCE=web switches back to the browser version.
  Outputs are also separated: PC version -> data/viewer_cache_pc, browser version -> data/viewer_cache (so extracted results are not mixed).
  Same rules as lib/asset_root.js.
  Asset locations can be changed with "assets" in data/config.json (read the same way as lib/paths.js; missing items use the default locations).
"""
import json
import os

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))


def _assets():
    try:
        with open(os.path.join(ROOT, 'data', 'config.json'), encoding='utf-8-sig') as f:
            a = json.load(f).get('assets') or {}
        return a if isinstance(a, dict) else {}
    except (OSError, ValueError):
        return {}


_DEFAULTS = {
    'public': 'public',
    'masterZip': 'files',
    'masterCsv': os.path.join('data', 'master_csv'),
    'pcResource': os.path.join('legeclox_cl', 'legeclox_cl_Data', 'resource'),
}
_SET = _assets()


def _resolve(key):
    v = _SET.get(key)
    v = v.strip() if isinstance(v, str) and v.strip() else _DEFAULTS[key]
    return os.path.abspath(os.path.join(ROOT, v))


PUBLIC_DIR = _resolve('public')
MASTER_ZIP_DIR = _resolve('masterZip')
MASTER_CSV_DIR = _resolve('masterCsv')
WEB_ROOT = os.path.join(PUBLIC_DIR, 'pcr')
PC_ROOT = os.environ.get('WINR_RESOURCE_DIR') or _resolve('pcResource')

SOURCE = 'pc' if (os.environ.get('VIEWER_ASSET_SOURCE', '').lower() != 'web' and os.path.isdir(os.path.join(PC_ROOT, 'characters'))) else 'web'
ASSET_ROOT = PC_ROOT if SOURCE == 'pc' else WEB_ROOT
CACHE_ROOT = os.path.join(ROOT, 'data', 'viewer_cache_pc' if SOURCE == 'pc' else 'viewer_cache')


def asset_path(*parts):
    """Return the PC version's file (folder) if present, otherwise the browser version's"""
    p = os.path.join(ASSET_ROOT, *parts)
    if os.path.exists(p):
        return p
    return os.path.join(WEB_ROOT, *parts)
