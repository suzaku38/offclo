#!/usr/bin/env python
"""
Extract the background image, Spine and layout of title screens (background prefabs mo_*) from asset bundles.

  python tools/extract_title.py mo_title_fiveanniversary_01 [other names ...]
  python tools/extract_title.py --all        (all prefabs starting with mo_. Takes time)

Input: public/pcr/background/prefabs/<name>.prefab  (composite prefab containing the background image and Spine layers)
      public/pcr/background/prefabs/eventdata/<name>/...  (image and Spine assets referenced by the prefab)
Output: data/viewer_cache/title/<name>/
  layout.json     placement of each layer within the screen (1280x720) (background -> Spine order; things behind come first)
  bg.png          background image
  spine/<layer name>/   <layer name>.skel / .atlas / texture .png / skeletondata.json

Reading the layout assumes "the parent (CharaImage etc.) is placed at the screen center at scale 1 and position 0"
(all mo_title_* / mo_event* checked are like that). Exceptions are written to warnings in layout.json.
The original assets are not rewritten. Requires: pip install UnityPy
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract_character import load_env, jsonable, write  # noqa: E402  (uses the same loading code as character extraction)
from asset_root import ASSET_ROOT, CACHE_ROOT, asset_path  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
PREFAB_DIR = os.path.join(ASSET_ROOT, 'background', 'prefabs')
OUT_DIR = os.path.join(CACHE_ROOT, 'title')
CANVAS = (1280, 720)


def prefab_path(name):
    for cand in (name + '.prefab', name + '.prefab.gz'):
        p = os.path.join(PREFAB_DIR, cand)
        if os.path.isfile(p):
            return p
    return None


def asset_dir(dep):
    """Turn 'background/prefabs/eventdata/...' in the dependency list into the actual folder"""
    return asset_path(*dep.split('/'))   # If not in the PC version, the browser version


def read_nodes(env):
    """Read GameObject / RectTransform / MonoBehaviour with parent/child order. Returns: (roots, deps)"""
    gos, trs, mbs, deps = {}, {}, {}, []
    for o in env.objects:
        t = o.type.name
        try:
            if t == 'GameObject':
                gos[o.path_id] = o.read_typetree()
            elif t in ('Transform', 'RectTransform'):
                trs[o.path_id] = o.read_typetree()
            elif t == 'MonoBehaviour':
                mbs.setdefault(o.read_typetree()['m_GameObject']['m_PathID'], []).append(o.read_typetree())
            elif t == 'AssetBundle':
                deps = list(o.read().m_Dependencies)
        except Exception:
            pass
    return gos, trs, mbs, deps


_sprite_cache = {}


def find_sprite_bundle(deps, sprite_pid):
    """Find in the dependency list the image bundle holding the Sprite (internal ID) the prefab's Image points to. Returns: bundle path"""
    for dep in deps:
        if not re.search(r'\.(png|jpg)$', dep, re.I) or '/spine/' in dep.lower():
            continue
        path = asset_dir(dep)
        if not os.path.isfile(path):
            continue
        if path not in _sprite_cache:
            try:
                _sprite_cache[path] = {o.path_id for o in load_env(path).objects if o.type.name == 'Sprite'}
            except Exception:
                _sprite_cache[path] = set()
        if sprite_pid in _sprite_cache[path]:
            return path
    return None


_mat_cache = {}


def find_material_texture(deps, material_pid):
    """Find the material with internal ID material_pid among the .mat files in the dependency list and return the image bundle its _MainTex points to. Returns: bundle path"""
    for dep in deps:
        if not dep.lower().endswith('.mat'):
            continue
        path = asset_dir(dep)
        if not os.path.isfile(path):
            continue
        if path not in _mat_cache:
            try:
                env = load_env(path)
                mat = next((o for o in env.objects if o.type.name == 'Material'), None)
                ab = next((o for o in env.objects if o.type.name == 'AssetBundle'), None)
                tex_pid = None
                if mat is not None:
                    d = mat.read_typetree()
                    tex_pid = next((v['m_Texture']['m_PathID'] for k, v in d['m_SavedProperties']['m_TexEnvs'] if k == '_MainTex'), None)
                _mat_cache[path] = ({o.path_id for o in env.objects if o.type.name == 'Material'}, tex_pid, list(ab.read().m_Dependencies) if ab else [])
            except Exception:
                _mat_cache[path] = (set(), None, [])
        pids, tex_pid, mat_deps = _mat_cache[path]
        if material_pid not in pids or not tex_pid:
            continue
        for d2 in mat_deps:
            if not re.search(r'\.(png|jpg)$', d2, re.I):
                continue
            p2 = asset_dir(d2)
            if os.path.isfile(p2):
                try:
                    if any(o.path_id == tex_pid for o in load_env(p2).objects if o.type.name == 'Texture2D'):
                        return p2
                except Exception:
                    pass
    return None


def extract_texture_png(bundle, out_png, log):
    env = load_env(bundle)
    for obj in env.objects:
        if obj.type.name == 'Texture2D':
            d = obj.read()
            os.makedirs(os.path.dirname(out_png), exist_ok=True)
            d.image.save(out_png)
            return d.m_Name
    log(f'  ! テクスチャが見つかりません: {bundle}')
    return None


def extract_layer_spine(layer, deps, out_root, log):
    """Find in the dependency list the skeletondata with the same name as the layer (GameObject name) and extract the assets in the same folder"""
    # Layer names and file names sometimes differ in case (2nd anniversary: S / s), so search in lowercase
    key = layer.lower()
    hit = next((d for d in deps if d.lower().endswith('/' + key + '_skeletondata.asset')), None)
    if not hit:
        log(f'  ! {layer}: skeletondata が依存リストにありません')
        return None
    folder = os.path.dirname(asset_dir(hit))
    out = os.path.join(out_root, 'spine', layer)
    got = {}
    for name in sorted(os.listdir(folder)):
        if name.endswith('.gz') or not (name.lower().startswith(key + '.') or name.lower().startswith(key + '_')):
            continue
        path = os.path.join(folder, name)
        try:
            env = load_env(path)
        except Exception as e:
            log(f'  ! 読み込めません: {name} ({e})')
            continue
        for obj in env.objects:
            t = obj.type.name
            try:
                if t == 'TextAsset':
                    d = obj.read()
                    raw = d.m_Script.encode('utf-8', 'surrogateescape')
                    if name.endswith('.skel.bytes'):
                        write(os.path.join(out, layer + '.skel'), raw); got['skel'] = layer + '.skel'
                    elif name.endswith('.atlas.txt'):
                        write(os.path.join(out, layer + '.atlas'), raw); got['atlas'] = layer + '.atlas'
                elif t == 'Texture2D':
                    d = obj.read()
                    os.makedirs(out, exist_ok=True)
                    d.image.save(os.path.join(out, d.m_Name + '.png'))
                    got.setdefault('textures', []).append(d.m_Name + '.png')
                elif t == 'MonoBehaviour' and name.endswith('_skeletondata.asset'):
                    tree = obj.read_typetree()
                    if 'scale' in tree:
                        write(os.path.join(out, 'skeletondata.json'), json.dumps(jsonable(tree), ensure_ascii=False, indent=1).encode('utf-8'))
                        got['scale'] = tree['scale']
            except Exception as e:
                log(f'  ! {name} の {t} を取り出せません: {e}')
    return got


def extract_title(name, log):
    p = prefab_path(name)
    if not p:
        log(f'{name}: プレハブがありません')
        return False
    env = load_env(p)
    gos, trs, mbs, deps = read_nodes(env)
    # Parent/child (the order of m_Children is the draw order; earlier ones are drawn behind)
    by_go = {t['m_GameObject']['m_PathID']: pid for pid, t in trs.items()}
    roots = [pid for pid, t in trs.items() if t['m_Father']['m_PathID'] == 0]
    if len(roots) != 1:
        log(f'{name}: ルートが1つではありません')
        return False
    out_root = os.path.join(OUT_DIR, name)
    warnings, layers = [], []

    def walk(tid, depth, active):
        t = trs[tid]
        go = gos.get(t['m_GameObject']['m_PathID'], {})
        gname = go.get('m_Name', '?')
        act = active and bool(go.get('m_IsActive', 1))
        rt = {
            'name': gname, 'active': act, 'depth': depth,
            'anchoredPosition': [t.get('m_AnchoredPosition', {}).get('x', 0), t.get('m_AnchoredPosition', {}).get('y', 0)],
            'scale': [t['m_LocalScale']['x'], t['m_LocalScale']['y']],
            'size': [t.get('m_SizeDelta', {}).get('x', 0), t.get('m_SizeDelta', {}).get('y', 0)],
            'pivot': [t.get('m_Pivot', {}).get('x', 0.5), t.get('m_Pivot', {}).get('y', 0.5)],
            'anchorMin': [t.get('m_AnchorMin', {}).get('x', 0.5), t.get('m_AnchorMin', {}).get('y', 0.5)],
            'anchorMax': [t.get('m_AnchorMax', {}).get('x', 0.5), t.get('m_AnchorMax', {}).get('y', 0.5)],
        }
        for mb in mbs.get(t['m_GameObject']['m_PathID'], []):
            if 'skeletonDataAsset' in mb:
                rt['kind'] = 'spine'
                rt['startingAnimation'] = mb.get('startingAnimation') or ''
                rt['startingLoop'] = bool(mb.get('startingLoop', 1))
                rt['color'] = [mb.get('m_Color', {}).get(k, 1.0) for k in 'rgba']
            elif 'm_Sprite' in mb and (mb['m_Sprite'].get('m_PathID') or mb.get('m_Material', {}).get('m_PathID')):
                # Unity's Image draws with the material's main texture when Sprite is empty (mo_event07_03 / 04, etc.)
                rt['kind'] = 'image'
                rt['spritePathId'] = mb['m_Sprite'].get('m_PathID', 0)
                rt['materialPathId'] = mb.get('m_Material', {}).get('m_PathID', 0)
                rt['enabled'] = bool(mb.get('m_Enabled', 1))
                rt['color'] = [mb.get('m_Color', {}).get(k, 1.0) for k in 'rgba']

        if 'kind' in rt:
            # Coordinates with the origin at the bottom-left of the screen, +y upward. Assumes the parent is the same size as the screen (1280x720) with its origin at the bottom-left.
            #   anchor reference point = pivot position within the anchor range  ->  pivot position = reference point + anchoredPosition
            #   width = anchor range width + sizeDelta  ->  draw area = scaled by scale around the pivot
            cw, ch = CANVAS
            amin, amax, sd, pv = rt['anchorMin'], rt['anchorMax'], rt['size'], rt['pivot']
            w = (amax[0] - amin[0]) * cw + sd[0]
            h = (amax[1] - amin[1]) * ch + sd[1]
            px = amin[0] * cw + (amax[0] - amin[0]) * cw * pv[0] + rt['anchoredPosition'][0]
            py = amin[1] * ch + (amax[1] - amin[1]) * ch * pv[1] + rt['anchoredPosition'][1]
            sx, sy = rt['scale']
            rt['origin'] = [px, py]   # Position where the Spine origin (skeleton root) is placed
            rt['rect'] = {'x': px - pv[0] * w * sx, 'y': py - pv[1] * h * sy, 'w': w * sx, 'h': h * sy}
        if depth > 0 and 'kind' not in rt:  # Container (CharaImage etc.). Check its conditions as a parent
            if rt['scale'] != [1.0, 1.0] or rt['anchoredPosition'] != [0.0, 0.0]:
                warnings.append(f'{gname}: 親が、等倍・位置0ではありません(配置がずれる可能性)')
        if 'kind' in rt:
            layers.append(rt)
        for c in t.get('m_Children', []):
            if c['m_PathID'] in trs:
                walk(c['m_PathID'], depth + 1, act)

    walk(roots[0], 0, True)
    # Background image (bg/bg.png in the dependency list) and Spine assets
    manifest = []
    n_img = 0
    for L in layers:
        if L['kind'] == 'image':
            bundle = find_sprite_bundle(deps, L.get('spritePathId')) if L.get('spritePathId') else None
            if not bundle and L.get('materialPathId'):
                bundle = find_material_texture(deps, L['materialPathId'])
                if bundle:
                    L['source'] = 'material'   # Sprite is empty and the material's _MainTex image is used (shader behavior is not reproduced)
            if bundle:
                name_png = 'bg.png' if n_img == 0 else f'image{n_img}.png'
                if extract_texture_png(bundle, os.path.join(out_root, name_png), log):
                    L['file'] = name_png
                    manifest.append(name_png)
                    n_img += 1
            if 'file' not in L:
                warnings.append(f"{L['name']}: 画像を取り出せませんでした")
        elif L['kind'] == 'spine':
            got = extract_layer_spine(L['name'], deps, out_root, log)
            if got and 'skel' in got and 'atlas' in got:
                L['dir'] = 'spine/' + L['name']
                L['skel'] = got['skel']
                L['atlas'] = got['atlas']
                L['textures'] = got.get('textures', [])
                L['skeletonScale'] = got.get('scale', 1.0)
                manifest.append(L['dir'])
            else:
                L['missing'] = True
                warnings.append(f"{L['name']}: Spine の素材が揃いません")
    layout = {'name': name, 'canvas': list(CANVAS), 'layers': layers, 'warnings': warnings}
    write(os.path.join(out_root, 'layout.json'), json.dumps(layout, ensure_ascii=False, indent=1).encode('utf-8'))
    log(f'{name}: レイヤー {len(layers)} 件(背景 {sum(1 for l in layers if l["kind"] == "image")} / Spine {sum(1 for l in layers if l["kind"] == "spine")})' + (f' 警告 {len(warnings)} 件' if warnings else ''))
    return True


def main():
    ap = argparse.ArgumentParser(description='タイトル画面の素材を取り出す')
    ap.add_argument('names', nargs='*', help='プレハブ名(例: mo_title_fiveanniversary_01)')
    ap.add_argument('--all', action='store_true', help='mo_ で始まるプレハブすべて')
    args = ap.parse_args()
    names = args.names
    if args.all:
        names = sorted({re.sub(r'\.prefab(\.gz)?$', '', f) for f in os.listdir(PREFAB_DIR) if f.startswith('mo_') and re.search(r'\.prefab(\.gz)?$', f)})
    if not names:
        ap.print_help()
        return 2
    log = lambda m: print(m, flush=True)
    ok = sum(1 for n in names if extract_title(n, log))
    log(f'完了: {ok} / {len(names)} 件')
    return 0 if ok == len(names) else 1


if __name__ == '__main__':
    sys.exit(main())
