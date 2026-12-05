#!/usr/bin/env python
"""
Extract Spine data from character asset bundles (public/pcr/characters/<ID>/avatar/...).

  python tools/extract_character.py 000100101 [other IDs ...]
  python tools/extract_character.py --all            (all characters. Takes time)

Output: data/viewer_cache/<ID>/
  standing/ , sd/        ... complete Spine data
      <name>.skel         skeleton (binary. Spine 3.8)
      <name>.atlas        atlas
      <page image>.png     textures (converted from Unity's compressed formats to PNG)
      skeletondata.json   contents of Unity's SkeletonDataAsset (scale, etc.)
      prefab.json         playback settings in the Unity prefab
  expression.json         expression variant definitions (FacialExpressionDataAsset)
  manifest.json           list of extracted files

The original assets are not rewritten. Requires: pip install UnityPy
"""
import argparse
import gzip
import json
import os
import re
import sys

import UnityPy

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_root import ASSET_ROOT, CACHE_ROOT, WEB_ROOT, asset_path  # noqa: E402
CHAR_DIR = os.path.join(ASSET_ROOT, 'characters')
OUT_DIR = CACHE_ROOT


def load_env(path):
    data = open(path, 'rb').read()
    if data[:2] == b'\x1f\x8b':  # Decompress those stored gzip-compressed for delivery
        data = gzip.decompress(data)
    return UnityPy.load(data)


def jsonable(o):
    """Turn UnityPy read results into a JSON-serializable form"""
    if isinstance(o, dict):
        return {str(k): jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [jsonable(v) for v in o]
    if isinstance(o, bytes):
        return {'__bytes__': len(o)}
    if isinstance(o, (str, int, float, bool)) or o is None:
        return o
    return str(o)


def write(path, data, mode='wb'):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode) as f:
        f.write(data)


def extract_spine(folder, out_sub, manifest, log):
    """folder = .../avatar/<standing|sd>. Extract skel, atlas, material (textures) in export/ and skeletondata"""
    export = os.path.join(folder, 'export')
    if not os.path.isdir(export):
        return
    for name in sorted(os.listdir(export)):
        path = os.path.join(export, name)
        if not os.path.isfile(path) or name.endswith('.gz'):
            continue
        try:
            env = load_env(path)
        except Exception as e:  # Continue with the others even if a bundle is broken
            log(f'  ! 読み込めません: {name} ({e})')
            continue
        for obj in env.objects:
            t = obj.type.name
            try:
                if t == 'TextAsset':
                    d = obj.read()
                    raw = d.m_Script.encode('utf-8', 'surrogateescape')
                    if name.endswith('.skel.bytes'):
                        out = os.path.join(out_sub, d.m_Name.removesuffix('.skel') + '.skel')
                    elif name.endswith('.atlas.txt'):
                        out = os.path.join(out_sub, d.m_Name.removesuffix('.atlas') + '.atlas')
                    else:
                        out = os.path.join(out_sub, d.m_Name)
                    write(out, raw)
                    manifest.append(os.path.relpath(out, OUT_DIR).replace('\\', '/'))
                elif t == 'Texture2D':
                    d = obj.read()
                    out = os.path.join(out_sub, d.m_Name + '.png')
                    os.makedirs(os.path.dirname(out), exist_ok=True)
                    d.image.save(out)
                    manifest.append(os.path.relpath(out, OUT_DIR).replace('\\', '/'))
                elif t == 'MonoBehaviour' and name.endswith('_skeletondata.asset'):
                    tree = obj.read_typetree()
                    if 'm_Script' in tree and False:
                        pass
                    out = os.path.join(out_sub, 'skeletondata.json')
                    # There are both SkeletonDataAsset and SpineAtlasAsset. Append with names
                    existing = {}
                    if os.path.exists(out):
                        existing = json.load(open(out, encoding='utf-8'))
                    existing[tree.get('m_Name', 'unnamed')] = jsonable(tree)
                    write(out, json.dumps(existing, ensure_ascii=False, indent=1), 'w')
                    manifest.append(os.path.relpath(out, OUT_DIR).replace('\\', '/'))
            except Exception as e:
                log(f'  ! {name} の {t} を取り出せません: {e}')


def extract_character(cid, log):
    base = os.path.join(CHAR_DIR, cid, 'avatar')
    if not os.path.isdir(base):
        log(f'{cid}: アセットのフォルダがありません')
        return False
    out_root = os.path.join(OUT_DIR, cid)
    manifest = []
    for part in ('standing', 'sd'):
        folder = os.path.join(base, part)
        if os.path.isdir(folder):
            extract_spine(folder, os.path.join(out_root, part), manifest, log)
    # Expression variants
    expr = os.path.join(base, 'standing', 'facialexpressiondataasset.asset')
    if os.path.isfile(expr):
        try:
            env = load_env(expr)
            for obj in env.objects:
                if obj.type.name == 'MonoBehaviour':
                    out = os.path.join(out_root, 'expression.json')
                    write(out, json.dumps(jsonable(obj.read_typetree()), ensure_ascii=False, indent=1), 'w')
                    manifest.append(f'{cid}/expression.json')
        except Exception as e:
            log(f'  ! 表情データを取り出せません: {e}')
    # Prefab playback settings (AnimationAvatar etc.)
    for part in ('standing', 'sd'):
        folder = os.path.join(base, part)
        if not os.path.isdir(folder):
            continue
        for name in os.listdir(folder):
            if name.endswith('.prefab') and not name.startswith('sg_'):
                try:
                    env = load_env(os.path.join(folder, name))
                    trees = []
                    for obj in env.objects:
                        if obj.type.name == 'MonoBehaviour':
                            try:
                                trees.append(jsonable(obj.read_typetree()))
                            except Exception:
                                pass
                    if trees:
                        out = os.path.join(out_root, part, 'prefab.json')
                        write(out, json.dumps(trees, ensure_ascii=False, indent=1), 'w')
                        manifest.append(f'{cid}/{part}/prefab.json')
                except Exception as e:
                    log(f'  ! {name} を読み込めません: {e}')
    write(os.path.join(out_root, 'manifest.json'), json.dumps(sorted(set(manifest)), ensure_ascii=False, indent=1), 'w')
    log(f'{cid}: {len(set(manifest))} ファイルを取り出しました')
    return True


def main():
    ap = argparse.ArgumentParser(description='キャラのSpineデータを取り出す')
    ap.add_argument('ids', nargs='*', help='キャラID(例: 000100101)。"Ch" は付けない')
    ap.add_argument('--all', action='store_true', help='全キャラを処理する')
    args = ap.parse_args()
    ids = args.ids
    if args.all:
        ids = sorted(d for d in os.listdir(CHAR_DIR) if os.path.isdir(os.path.join(CHAR_DIR, d)))
    ids = [re.sub(r'^Ch', '', i) for i in ids]
    if not ids:
        ap.print_help()
        return 2
    log = lambda m: print(m, flush=True)
    ok = sum(1 for cid in ids if extract_character(cid, log))
    log(f'完了: {ok} / {len(ids)} 体')
    return 0 if ok == len(ids) else 1


if __name__ == '__main__':
    sys.exit(main())
