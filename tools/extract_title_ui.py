#!/usr/bin/env python
"""
Read the logo and background locations of the title screen (UITitlePage) from the client itself.

  python tools/extract_title_ui.py          → data/title_ui_layout.json

Input: public/pcr/Build/prod_production_*.data.gz  (UnityWebData. The UITitlePage prefab is in resources.assets of data.unity3d inside)
What is read (all parent/child placements computed in coordinates with the origin at the bottom-left of the 1280x720 screen, +y upward):
  TitleLogoGroup1st / TitleLogoGroup2nd   logo placement groups (1st upper left, 2nd lower and near center)
    TitleLogoBack   logo picture (TitleLogo.png, 716x434)
    Logo            text logo (TitleLogoX.png. Child of TitleLogoFront)
  000CharacterRoot  background prefabs (mo_*) are placed under this. Outputs its offset from the screen center (bgOffset)
Which group is used at runtime cannot be told from this prefab (switched in code).
The original assets are not rewritten. Requires: pip install UnityPy
"""
import glob
import json
import os
import struct
import sys

import UnityPy

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_root import WEB_ROOT  # noqa: E402
BUILD = os.path.join(WEB_ROOT, 'Build')
OUT = os.path.join(ROOT, 'data', 'title_ui_layout.json')
CANVAS = (1280.0, 720.0)


def load_data_unity3d():
    files = sorted(glob.glob(os.path.join(BUILD, 'prod_production_*.data.gz')))
    if not files:
        raise SystemExit('Build の data.gz が見つかりません')
    path = files[-1]  # The newest of the date-stamped names
    with open(path, 'rb') as f:
        if f.read(16) != b'UnityWebData1.0\x00':
            raise SystemExit('UnityWebData ではありません: ' + path)
        head = struct.unpack('<I', f.read(4))[0]
        pos, ent = 20, {}
        while pos < head:
            off, size, nlen = struct.unpack('<III', f.read(12))
            ent[f.read(nlen).decode()] = (off, size)
            pos += 12 + nlen
        off, size = ent['data.unity3d']
        f.seek(off)
        return os.path.basename(path), f.read(size)


def main():
    build, data = load_data_unity3d()
    env = UnityPy.load(data)
    objs = list(env.files.values())[0].files['resources.assets'].objects
    go, go_rt = {}, {}
    for pid, o in objs.items():
        if o.type.name == 'GameObject':
            t = o.read_typetree()
            go[pid] = t
            for c in t['m_Component']:
                cp = c['component']['m_PathID']
                if cp in objs and objs[cp].type.name in ('RectTransform', 'Transform'):
                    go_rt[pid] = cp
    rt_go = {v: k for k, v in go_rt.items()}
    cache = {}

    def rt(pid):
        if pid not in cache:
            cache[pid] = objs[go_rt[pid]].read_typetree()
        return cache[pid]

    def children(pid):
        return [rt_go[c['m_PathID']] for c in rt(pid)['m_Children'] if c['m_PathID'] in rt_go]

    def find_child(pid, name):
        return next((c for c in children(pid) if go[c]['m_Name'] == name), None)

    roots = [p for p, t in go.items() if t['m_Name'] == 'UITitlePage' and p in go_rt]
    page = max(roots, key=lambda p: len(children(p)))   # The one with more children is the complete prefab

    # ---- compute world (screen) position and bounds by Unity's RectTransform rules ----
    # State: pivot world position W, cumulative scale S, own size (w,h: own units), pivot (0..1)
    def solve(parent_state, pid):
        t = rt(pid)
        pw, ph = parent_state['size']
        ppv = parent_state['pivot']
        amin, amax = t.get('m_AnchorMin', {'x': .5, 'y': .5}), t.get('m_AnchorMax', {'x': .5, 'y': .5})
        piv = t.get('m_Pivot', {'x': .5, 'y': .5})
        ap = t.get('m_AnchoredPosition', t.get('m_LocalPosition', {'x': 0, 'y': 0}))
        sd = t.get('m_SizeDelta', {'x': 0, 'y': 0})
        # Anchor reference point and own pivot position in the parent's local coordinates (origin at the parent's pivot)
        left, bottom = -ppv[0] * pw, -ppv[1] * ph
        ax = left + (amin['x'] + (amax['x'] - amin['x']) * piv['x']) * pw
        ay = bottom + (amin['y'] + (amax['y'] - amin['y']) * piv['y']) * ph
        w = (amax['x'] - amin['x']) * pw + sd['x']
        h = (amax['y'] - amin['y']) * ph + sd['y']
        lx, ly = ax + ap['x'], ay + ap['y']
        S = parent_state['S']
        sc = t['m_LocalScale']
        return {'W': (parent_state['W'][0] + S * lx, parent_state['W'][1] + S * ly), 'S': S * sc['x'], 'Sy': parent_state['Sy'] * sc['y'],
                'size': (w, h), 'pivot': (piv['x'], piv['y'])}

    def rect_of(st):
        w, h = st['size']
        sx, sy = st['S'], st['Sy']
        return {'x': st['W'][0] - st['pivot'][0] * w * sx, 'y': st['W'][1] - st['pivot'][1] * h * sy, 'w': w * sx, 'h': h * sy}

    def fix(parent_state_for_Sy):
        return parent_state_for_Sy

    root_state = {'W': (CANVAS[0] / 2, CANVAS[1] / 2), 'S': 1.0, 'Sy': 1.0, 'size': CANVAS, 'pivot': (0.5, 0.5)}
    # solve uses only S for positions (assumes equal x and y scale; on this screen everything is scale 1 or uniform)
    state = {page: root_state}

    def chain(names):
        pid, st = page, root_state
        for n in names:
            pid = find_child(pid, n)
            if pid is None:
                raise SystemExit('見つかりません: ' + '/'.join(names))
            st = solve(st, pid)
            state[pid] = st
        return pid, st

    out = {'canvas': list(CANVAS), 'source': build, 'groups': {}, 'notes': []}
    for grp in ('1st', '2nd'):
        gid, gst = chain(['AnimationRoot', 'TitleLogoGroup' + grp])
        g = {'active': bool(go[gid]['m_IsActive']), 'pivot': [gst['W'][0], gst['W'][1]], 'pieces': []}
        back_id = find_child(gid, 'TitleLogoBack')
        front_id = find_child(gid, 'TitleLogoFront')
        bst = solve(gst, back_id)
        g['pieces'].append({'name': 'TitleLogoBack', 'texture': 'TitleLogo', 'rect': rect_of(bst), 'active': bool(go[back_id]['m_IsActive'])})
        fst = solve(gst, front_id)
        logo_id = find_child(front_id, 'Logo')
        lst = solve(fst, logo_id)
        g['pieces'].append({'name': 'Logo', 'texture': 'TitleLogoX', 'rect': rect_of(lst), 'active': bool(go[logo_id]['m_IsActive'])})
        out['groups'][grp] = g

    # Background (mo_*) location: FootageGroup2nd/000CharacterRoot. The background prefab root stretches to fill this rect, so
    # the picture's reference is the center of this rect. Its offset from the screen center is bgOffset
    cid, cst = chain(['AnimationRoot', 'DefaultTitle', 'FootageGroup2nd', '000CharacterRoot'])
    r = rect_of(cst)
    cx, cy = r['x'] + r['w'] / 2, r['y'] + r['h'] / 2
    out['characterRoot'] = {'rect': r, 'center': [cx, cy], 'active': bool(go[cid]['m_IsActive'])}
    out['bgOffset'] = [cx - CANVAS[0] / 2, cy - CANVAS[1] / 2]
    out['notes'].append('どのロゴのグループ(1st / 2nd)が、実行時に使われるかは、このプレハブからは分からない')
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'wb') as f:
        f.write(json.dumps(out, ensure_ascii=False, indent=1).encode('utf-8'))
    print('出力:', OUT)
    for k, g in out['groups'].items():
        print(f' グループ {k}: pivot={tuple(round(v) for v in g["pivot"])}')
        for p in g['pieces']:
            print('   ', p['name'], p['texture'], {a: round(b) for a, b in p['rect'].items()})
    print(' 000CharacterRoot rect', {a: round(b) for a, b in r.items()}, '→ bgOffset', [round(v, 1) for v in out['bgOffset']])


if __name__ == '__main__':
    main()
