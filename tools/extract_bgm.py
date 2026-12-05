#!/usr/bin/env python
"""
Extract audio data from BGM (CRI cue sheets .acb.bytes).

  python tools/extract_bgm.py bgm_page_0041 [other IDs ...]
  python tools/extract_bgm.py --all          (all of them. Large)
  python tools/extract_bgm.py --check        (only inspect the content type without extracting)

Input: public/pcr/sound/webgl/bgm/<ID>.acb.bytes  (a Unity asset bundle containing the ACB as a TextAsset)
Output: data/viewer_cache/bgm/<ID>.m4a  (<ID>_1.m4a ... when there are several waveforms)  and  <ID>.json

The waveforms are in the AFS2 (CRI waveform bank) inside the ACB. It was confirmed that this game's BGM is stored not as HCA
but as MP4 (AAC) (bgm_page_0041 on 2026-10-28). It can be played in the browser as is.
If it is HCA / ADX, it is not extracted; only the type is reported (this tool does not convert).
Loop points are in another table of the ACB. They are not read here (the whole track repeats).
The original assets are not rewritten. Requires: pip install UnityPy
"""
import argparse
import json
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract_character import load_env, write  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_root import WEB_ROOT as _WEB  # noqa: E402
BGM_DIR = os.path.join(_WEB, 'sound', 'webgl', 'bgm')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_root import ASSET_ROOT, CACHE_ROOT, WEB_ROOT, asset_path  # noqa: E402
# BGM source stays the browser version (sound/webgl). The format of the PC version's sound/native is unconfirmed
OUT_DIR = os.path.join(CACHE_ROOT, 'bgm')


def bgm_path(bid):
    for cand in (bid + '.acb.bytes', bid + '.acb.bytes.gz'):
        p = os.path.join(BGM_DIR, cand)
        if os.path.isfile(p):
            return p
    return None


def read_acb(path):
    env = load_env(path)
    for obj in env.objects:
        if obj.type.name == 'TextAsset':
            d = obj.read()
            s = d.m_Script
            return s.encode('utf-8', 'surrogateescape') if isinstance(s, str) else bytes(s)
    return None


def kind_of(data):
    """Type of waveform data"""
    if data[4:8] == b'ftyp':
        return 'mp4'
    if data[:4] in (b'HCA\x00', b'\xc8\xc3\xc1\x00'):
        return 'hca'
    if data[:2] == b'\x80\x00':
        return 'adx'
    return 'unknown'


def waves(acb):
    """Read AFS2 and return waveforms as [(id, data)]. None if there is no AFS2 (may be in an external .awb)"""
    i = acb.find(b'AFS2')
    if i < 0:
        return None
    off_size, id_size = acb[i + 5], acb[i + 6]
    count = struct.unpack('<I', acb[i + 8:i + 12])[0]
    align = struct.unpack('<I', acb[i + 12:i + 16])[0] & 0xFFFF or 32
    p = i + 16
    fmt = {2: '<H', 4: '<I'}
    ids = [struct.unpack(fmt[id_size], acb[p + id_size * k:p + id_size * (k + 1)])[0] for k in range(count)]
    p += id_size * count
    offs = [struct.unpack(fmt[off_size], acb[p + off_size * k:p + off_size * (k + 1)])[0] for k in range(count + 1)]
    out = []
    for k in range(count):
        start = (offs[k] + align - 1) // align * align
        out.append((ids[k], acb[i + start:i + offs[k + 1]]))
    return out


def extract(bid, check, log):
    p = bgm_path(bid)
    if not p:
        log(f'{bid}: ファイルがありません')
        return None
    acb = read_acb(p)
    if not acb or acb[:4] != b'@UTF':
        log(f'{bid}: ACB を読めません')
        return None
    ws = waves(acb)
    if ws is None:
        log(f'{bid}: AFS2 がありません(外部の .awb に波形がある形式)')
        return {'id': bid, 'waves': [], 'external': True}
    info = {'id': bid, 'waves': []}
    for n, (wid, data) in enumerate(ws):
        kind = kind_of(data)
        entry = {'index': n, 'waveId': wid, 'type': kind, 'size': len(data)}
        if kind == 'mp4' and not check:
            name = bid + ('.m4a' if n == 0 else f'_{n}.m4a')
            write(os.path.join(OUT_DIR, name), data)
            entry['file'] = name
        info['waves'].append(entry)
    if not check:
        write(os.path.join(OUT_DIR, bid + '.json'), json.dumps(info, ensure_ascii=False, indent=1).encode('utf-8'))
    return info


def main():
    ap = argparse.ArgumentParser(description='BGM の音声を取り出す')
    ap.add_argument('ids', nargs='*', help='BGM の ID(例: bgm_page_0041)')
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--check', action='store_true', help='取り出さずに、波形の種類だけを調べる')
    args = ap.parse_args()
    ids = args.ids
    if args.all or (args.check and not ids):
        ids = sorted(f.split('.acb')[0] for f in os.listdir(BGM_DIR) if '.acb.bytes' in f)
    if not ids:
        ap.print_help()
        return 2
    log = lambda m: print(m, flush=True)
    kinds, multi, fail = {}, [], 0
    for bid in ids:
        info = extract(bid, args.check, log)
        if info is None:
            fail += 1
            continue
        for w in info['waves']:
            kinds[w['type']] = kinds.get(w['type'], 0) + 1
        if len(info['waves']) != 1:
            multi.append((bid, len(info['waves'])))
    log(f'完了: {len(ids) - fail} / {len(ids)} 件。波形の種類: {kinds}' + (f' / 波形が1つでないもの: {multi[:8]}' if multi else ''))
    return 0 if not fail else 1


if __name__ == '__main__':
    sys.exit(main())
