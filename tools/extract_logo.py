#!/usr/bin/env python
"""
Convert logo images (event logos and title screen logos) to PNG.

  python tools/extract_logo.py --all
  python tools/extract_logo.py Event_TitleLogo_Story_0115 TitleLogoX

Input:
  public/pcr/ui/event/banner/*titlelogo*.png                    event logos (images pointed to by LogoResourceId in Event.csv)
  public/pcr/ui/components/pages/title/materials/titlelogo*.png title screen logos and images for their effects
  (both are Unity asset bundles; the Texture2D inside is extracted)
Output: data/viewer_cache/logo/<texture name>.png   (name is the texture name in the bundle, e.g. Event_TitleLogo_Story_0115)
Already converted ones are skipped (--force redoes them). Prints "PROGRESS current/total name" per image.
The original assets are not rewritten. Requires: pip install UnityPy
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract_character import load_env  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_root import ASSET_ROOT, CACHE_ROOT, WEB_ROOT, asset_path  # noqa: E402
BANNER = os.path.join(ASSET_ROOT, 'ui', 'event', 'banner')
TITLE = os.path.join(ASSET_ROOT, 'ui', 'components', 'pages', 'title', 'materials')
OUT_DIR = os.path.join(CACHE_ROOT, 'logo')
TITLE_FILES = ['titlelogo.png', 'titlelogox.png', 'titlelogomask.png', 'titlelogoxmask.png', 'title_logo_effect.png']


def sources():
    out = []
    for f in sorted(os.listdir(BANNER)):
        if re.search(r'titlelogo', f, re.I) and not f.endswith('.gz'):
            out.append(os.path.join(BANNER, f))
    for f in TITLE_FILES:
        p = os.path.join(TITLE, f)
        if os.path.isfile(p):
            out.append(p)
    return out


def convert(path, only=None, force=False):
    """Returns: (texture name, 'ok' | 'skip'). If only is given, only textures with that name"""
    env = load_env(path)
    for obj in env.objects:
        if obj.type.name != 'Texture2D':
            continue
        d = obj.read()
        if only and d.m_Name not in only:
            return d.m_Name, 'skip'
        out = os.path.join(OUT_DIR, d.m_Name + '.png')
        if os.path.isfile(out) and not force:
            return d.m_Name, 'skip'
        os.makedirs(OUT_DIR, exist_ok=True)
        d.image.save(out)
        return d.m_Name, 'ok'
    raise ValueError('Texture2D がありません')


def main():
    ap = argparse.ArgumentParser(description='ロゴの画像を PNG に変換する')
    ap.add_argument('names', nargs='*', help='テクスチャ名(例: Event_TitleLogo_Story_0115)')
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--force', action='store_true')
    args = ap.parse_args()
    if not args.all and not args.names:
        ap.print_help()
        return 2
    only = None if args.all else set(args.names)
    files = sources()
    done = skipped = errors = 0
    for i, p in enumerate(files, 1):
        # When names are given, open only files whose (lowercase) name matches (to avoid opening everything)
        if only and not any(os.path.basename(p).lower().replace('.png', '') == n.lower() for n in only):
            continue
        try:
            name, state = convert(p, only, args.force)
            done += state == 'ok'
            skipped += state == 'skip'
        except Exception as e:
            errors += 1
            print(f'ERROR {os.path.basename(p)}: {e}', flush=True)
            name = os.path.basename(p)
        print(f'PROGRESS {i}/{len(files)} {name}', flush=True)
    print(f'完了: 変換 {done} 件 / 済み {skipped} 件 / 失敗 {errors} 件', flush=True)
    return 0 if not errors else 1


if __name__ == '__main__':
    sys.exit(main())
