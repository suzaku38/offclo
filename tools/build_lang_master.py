"""
Build master data (zip) with the language switched. Currently English (en) only (the overseas master at hand is English).

How it works:
    Based on the master data the server currently serves (masterGuid in data/config.json, or the base one if none),
    replace only the text columns of rows whose IDs match the overseas master data (data/en_master/*.zip, English content) with English.
    The overseas version is older than the Japanese one (fewer characters and events), so replacing it whole would make characters in the save missing from the master and crash.
    Therefore rows and columns stay Japanese. Rows not in the overseas version (new characters, events) stay in Japanese.

    Columns replaced: those where the Japanese value contains Japanese (kana/kanji) and the English value is non-empty and contains no Japanese.
    ID-like columns (no Japanese) are not changed. Columns that use Japanese values as IDs are checked with the --dry-run list and added to EXCLUDE.

    Text the overseas version lacks can be filled with machine translations in data/en_extra/ (tools/translate_en_extra.py,
    character names and voice lines). They are applied after the overseas master, only to cells still in Japanese.

    The built zip is files/<ID>.zip. Which source zip it was built from is written to data/lang_masters.json.
    The server looks at "language": "en" in data/config.json and serves the English version matching the current masterGuid (no restart needed;
    the game reloads master data when restarted from the title screen).
    After changing masterGuid (rebuilding with tools/add_event_story_groups.py etc.), run this tool again.

How the client reads CSV (Ghidra: Base.Utils.CsvDataParser.Normalize / GetLineDataString):
    - while the number of '"' is odd, the next line is joined into one record
    - split by commas, then rejoin from a part with an odd number of '"' to the part containing the closing '"'. All '"' are removed (there is no '""' escape for '"')
    Therefore '"' in text is replaced with “ ”. Text containing commas or newlines is enclosed in '"'.

Usage (in the server folder):
    python -I tools/build_lang_master.py             # build the English version
    python -I tools/build_lang_master.py --dry-run   # only show the list of columns to be replaced
"""
import csv
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
import zipfile
from collections import Counter, OrderedDict

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_root import MASTER_ZIP_DIR  # noqa: E402  (assets.masterZip in data/config.json)
FILES = MASTER_ZIP_DIR
CONFIG = os.path.join(ROOT, 'data', 'config.json')
LANG_MAP = os.path.join(ROOT, 'data', 'lang_masters.json')
def master_password():
    password = os.environ.get('OFFCLO_MASTER_PASSWORD')
    if password:
        return password
    path = os.path.join(ROOT, 'data', '_private_original', 'master_zip_password.txt')
    if os.path.isfile(path):
        with open(path, encoding='utf-8-sig') as f:
            return f.read().rstrip('\r\n')
    raise SystemExit('Set OFFCLO_MASTER_PASSWORD or see TRANSLATIONS.md for local setup.')

SEVENZIP = r'C:\Program Files\7-Zip\7z.exe'
# Language -> folder with the overseas master data (zip). If there are several zips, use the one with the newest contents
# (en_master: extracted from captures (HAR) of the English client. master-en.legeclo.johren.games/<GUID>.zip)
SOURCES = {'en': [os.path.join(ROOT, 'data', 'en_master'), os.path.join(ROOT, 'data', 'tw_master')]}

# Columns not replaced (file name: [column names]). Columns whose Japanese values are referenced as IDs from other tables, etc.
EXCLUDE = {
    '*': ['Version'],
    # Text about dates and periods (would become the overseas dates)
    'Event/ReEventGroup.csv': ['ReleaseDateText', 'ReleaseGroupDateText'],
    'Quest/OtherWorldCorridor.csv': ['PeriodText'],
    # Product contents differ from the Japanese version (counts, etc.)
    'ShopStone/StoneServiceTable.csv': ['Name', 'Description'],
}
# Rows not replaced: skills with SkillSettingType 28 reference the SetId in RandomSkillEffectSet.csv by Japanese name ("1:ランダムデバフ（強）")
SKIP_ROW = {'SkillSettingType': {'28'}}
# Tables where the overseas table is used whole because rows cannot be matched (read-only tables whose rows are not referenced by other tables)
#   DownloadTips: loading screen TIPS. Row count and titles differ between the Japanese and overseas versions
WHOLE_TABLE = {'GroundRule/DownloadTips.csv'}

# Language -> folder with extra translations for text the overseas master lacks (made by tools/translate_en_extra.py).
# <folder>/<table path>.json = {"key": [column names], "rows": {"value|value": {column: text}}}. Applied after the overseas master,
# only to cells still in Japanese. Keys starting with "_" are notes
EXTRAS = {'en': os.path.join(ROOT, 'data', 'en_extra')}
# Voice lines: the speech balloon (Alter.UI.CharacterVoiceWindowBehaviour, TextMeshPro) shows only 4 lines and does not grow.
# Lines longer than this many characters get a <size=N%> rich text tag so that they fit (smaller font for longer lines, at least 60%).
# The Japanese lines are at most about 20 full-width characters x 4 lines, which is about 37-40 English characters x 4 lines
VOICE_FIT = {'en': ('Character/CharacterVoice.csv', ('VoiceText', 'VoiceText2', 'VoiceText3'), 145)}

JA = re.compile(r'[\u3040-\u30ff\u3400-\u9fff\uff01-\uff60]')


def has_ja(s):
    return bool(JA.search(s))


# ---- read the same way as the client ----
def client_records(text):
    """One record at a time (original string, list of column values). While '"' is odd, join the next line"""
    lines = text.split('\n')
    out = []
    i = 0
    while i < len(lines):
        start = i
        rec = lines[i]
        q = rec.count('"')
        i += 1
        while q % 2 == 1 and i < len(lines):
            rec += '\n' + lines[i]
            q += lines[i].count('"')
            i += 1
        out.append(('\n'.join(lines[start:i]), client_fields(rec.rstrip('\r'))))
    return out


def client_fields(rec):
    if rec.count('"') < 2:
        return rec.split(',')
    out = []
    buf = None
    for p in rec.split(','):
        if buf is None:
            if p.count('"') % 2 == 1:
                buf = p
            else:
                out.append(p.replace('"', ''))
        else:
            buf += ',' + p
            if '"' in p:
                out.append(buf.replace('"', ''))
                buf = None
    return out


def client_quote(v):
    if '"' in v:
        n = [0]

        def curly(m):
            n[0] += 1
            return '“' if n[0] % 2 else '”'
        v = re.sub('"', curly, v)
    if ',' in v or '\n' in v:
        return '"' + v + '"'
    return v


def write_record(fields):
    return ','.join(client_quote(f) for f in fields)


# ---- tables ----
def header_keys(header):
    """Append the occurrence count of the same name to column names (there are several empty column names)"""
    seen = Counter()
    keys = []
    for h in header:
        keys.append((h, seen[h]))
        seen[h] += 1
    return keys


def pick_key(jp_rows, jp_keys, shared):
    """Columns for matching rows: sets of columns without Japanese (1-4 columns, from the left) whose values do not overlap.
    For a single column, only columns with no empties. For sets, empties are also used as values (SkillEffectGroupingId in the skill table, etc.)"""
    from itertools import combinations
    cand = [i for i, k in enumerate(jp_keys) if k in shared and k[0] not in ('Version', '')]
    cand = [i for i in cand if all(not has_ja(r[i] if i < len(r) else '') for r in jp_rows)][:8]

    def unique(cols):
        vals = [tuple(r[c] if c < len(r) else '' for c in cols) for r in jp_rows]
        return len(set(vals)) == len(vals)
    for c in cand:
        if all(c < len(r) and r[c] for r in jp_rows) and unique([c]):
            return [c]
    for n in (2, 3, 4):
        for cols in combinations(cand, n):
            if unique(list(cols)):
                return list(cols)
    # No non-overlapping key set (tables with duplicated rows): use the set with the most distinct values and match by position within the same key
    best = None
    for n in (1, 2, 3, 4):
        for cols in combinations(cand, n):
            d = len(set(tuple(r[c] if c < len(r) else '' for c in cols) for r in jp_rows))
            if best is None or d > best[0]:
                best = (d, list(cols))
    if best and best[0] >= len(jp_rows) * 0.5:
        return best[1] + ['#']
    return None


def localize_table(name, jp_text, en_text, report):
    jp = client_records(jp_text)
    en = client_records(en_text)
    if len(jp) < 3 or len(en) < 3:
        return None
    jp_keys = header_keys(jp[1][1])
    en_keys = header_keys(en[1][1])
    shared = set(jp_keys) & set(en_keys)
    en_col = {k: i for i, k in enumerate(en_keys)}
    data = [(i, raw, f) for i, (raw, f) in enumerate(jp) if i >= 2 and any(x.strip() for x in f)]
    rows = [f for _, _, f in data]
    key = pick_key(rows, jp_keys, shared)
    if not key:
        if any(has_ja(x) for r in rows for x in r):
            report.append((name, None, {}, 0))
        return None
    occ = key[-1] == '#'  # Also use the position within the same key
    cols = [c for c in key if c != '#']
    kname = [jp_keys[c] for c in cols]

    def keyer():
        seen = Counter()

        def k(vals):
            vals = tuple(vals)
            if not occ:
                return vals
            seen[vals] += 1
            return vals + (seen[vals],)
        return k
    ek = keyer()
    en_index = {}
    for raw, f in en[2:]:
        if not any(x.strip() for x in f):
            continue
        en_index.setdefault(ek(f[en_col[k]] if en_col[k] < len(f) else '' for k in kname), f)
    jk = keyer()
    excl = set(EXCLUDE.get('*', [])) | set(EXCLUDE.get(name, []))
    replaced = Counter()
    samples = {}
    matched = 0
    out = [raw for raw, _ in jp[:2]]
    data_map = {i: (raw, f) for i, raw, f in data}
    for i in range(2, len(jp)):
        raw, f = jp[i]
        if i not in data_map:
            out.append(raw)
            continue
        e = en_index.get(jk(f[c] if c < len(f) else '' for c in cols))
        if not e or any(jp_keys[c][0] in SKIP_ROW and c < len(f) and f[c] in SKIP_ROW[jp_keys[c][0]] for c in range(len(jp_keys))):
            out.append(raw)
            continue
        matched += 1
        nf = list(f)
        changed = False
        for c, k in enumerate(jp_keys):
            if c >= len(nf) or k not in shared or k[0] in excl:
                continue
            ec = en_col[k]
            ev = e[ec] if ec < len(e) else ''
            if has_ja(nf[c]) and ev.strip() and not has_ja(ev) and ev != nf[c]:
                if k not in samples:
                    samples[k] = (nf[c], ev)
                nf[c] = ev
                replaced[k] += 1
                changed = True
        out.append(write_record(nf) if changed else raw)
    report.append((name, [jp_keys[c][0] for c in cols] + (['(何番目か)'] if occ else []), {k: (replaced[k], samples[k]) for k in replaced}, matched, len(rows)))
    if not replaced:
        return None
    return '\n'.join(out)


def apply_extra(text, extra):
    """Overlay the extra translations on one table. Returns (new text or None, number of cells)"""
    recs = client_records(text)
    if len(recs) < 3:
        return None, 0
    ix = {}
    for i, h in enumerate(recs[1][1]):
        ix.setdefault(h, i)
    out = [raw for raw, _ in recs[:2]]
    cnt = 0
    if extra.get('mode') == 'text':
        # {"mode": "text", "columns": [...], "skip": {column: [values]}, "map": {Japanese text: {"en": English}}}
        mp = extra.get('map', {})
        cols = [i for i, h in enumerate(recs[1][1]) if h in extra.get('columns', [])]
        skip = extra.get('skip', {})
        for raw, f in recs[2:]:
            if any(k in ix and ix[k] < len(f) and f[ix[k]] in v for k, v in skip.items()):
                out.append(raw)
                continue
            nf = list(f)
            for i in cols:
                e = (mp.get(nf[i]) or {}).get('en', '') if i < len(nf) and has_ja(nf[i]) else ''
                if isinstance(e, str) and e.strip() and not has_ja(e):
                    nf[i] = e
                    cnt += 1
            out.append(write_record(nf) if nf != f else raw)
        return ('\n'.join(out) if cnt else None), cnt
    if any(k not in ix for k in extra.get('key', [])):
        return None, 0
    rows = extra.get('rows', {})
    for raw, f in recs[2:]:
        row = rows.get('|'.join(f[ix[k]] if ix[k] < len(f) else '' for k in extra['key']))
        if row:
            nf = list(f)
            changed = False
            for c, v in row.items():
                if c.startswith('_') or c not in ix or not isinstance(v, str) or not v.strip() or has_ja(v):
                    continue
                i = ix[c]
                # Optional exact-source guard for manual corrections to existing English.
                expected = row.get('_expected', {})
                if i < len(nf) and (nf[i] == expected[c] if c in expected else has_ja(nf[i])):
                    nf[i] = v
                    changed = True
                    cnt += 1
            if changed:
                out.append(write_record(nf))
                continue
        out.append(raw)
    return ('\n'.join(out) if cnt else None), cnt


# The overseas master contains a chatbot reply in three swimsuit Gabriel lines.
GABRIEL_LINES = {
    'chs_gabriel_mizugi_0001': "Ta-da! Here's your little sister in her swimsuit, Big Brother! Feel like going to the beach with Gab now? I'd love to see you in your swimsuit too... Hehehe.",
    'chs_gabriel_mizugi_0009': 'With this outfit, I can finally try that one thing. Cover myself in chocolate and say, "Eat me..." A life-sized chocolate little sister... Want one, Big Brother? I hope you\'ll enjoy every last bite... Hehehe.',
    'chs_gabriel_mizugi_0020': "You really can't get enough of your little sister in a swimsuit, Big Brother. I can always feel your burning gaze on me, you know? At this rate, I might get heatstroke... I guess you\'ll have to nurse me back to health in bed.",
}


def fit_voice(text, cols, limit):
    """Put a <size=N%> tag in front of long lines. Returns (new text or None, number of lines)"""
    recs = client_records(text)
    ci = [i for i, h in enumerate(recs[1][1]) if h in cols]
    out = [raw for raw, _ in recs[:2]]
    cnt = 0
    for raw, f in recs[2:]:
        nf = list(f)
        for i in ci:
            v = nf[i] if i < len(nf) else ''
            if v == "I'm still learning and can't help with that. Do you need help with anything else?" and f[1] == 'Ch009404101' and f[8] in GABRIEL_LINES:
                nf[i] = v = GABRIEL_LINES[f[8]]
            if len(v) > limit and not has_ja(v) and not v.startswith('<size'):
                nf[i] = '<size=%d%%>' % max(60, int(100 * (limit / len(v)) ** 0.5)) + v
                cnt += 1
        out.append(write_record(nf) if nf != f else raw)
    return ('\n'.join(out) if cnt else None), cnt


# ---- settings ----
def load_json(p, default):
    try:
        with open(p, encoding='utf-8-sig') as f:
            return json.load(f)
    except Exception:
        return default


def base_guid():
    src = open(os.path.join(ROOT, 'server.js'), encoding='utf8').read()
    m = re.search(r'BASE_MASTER_GUID\s*=\s*"([0-9a-f-]{36})"', src)
    if not m:
        sys.exit('server.js から、基準のマスターデータの ID(BASE_MASTER_GUID)を、読み取れません')
    return m.group(1)


def source_guid():
    g = load_json(CONFIG, {}).get('masterGuid')
    if g and re.match(r'^[0-9a-f-]{36}$', g) and os.path.exists(os.path.join(FILES, g + '.zip')):
        return g
    return base_guid()


def open_zip(p):
    z = zipfile.ZipFile(p)
    z.setpassword(master_password().encode())
    return z


def main(argv):
    lang = 'en'
    for a in argv:
        if a.startswith('--lang='):
            lang = a.split('=', 1)[1]
    if lang not in SOURCES:
        sys.exit('この言語の元データがありません: %s(使えるのは %s)' % (lang, ', '.join(SOURCES)))
    zips = [os.path.join(d, f) for d in SOURCES[lang] if os.path.isdir(d) for f in os.listdir(d) if f.endswith('.zip')]
    if not zips:
        sys.exit('海外版のマスターデータ(zip)がありません: ' + ', '.join(SOURCES[lang]))
    en_path = max(zips, key=lambda p: max(i.date_time for i in zipfile.ZipFile(p).infolist()))
    src = source_guid()
    src_path = os.path.join(FILES, src + '.zip')
    print('元(日本語): files/%s.zip' % src)
    print('翻訳元(%s): %s' % (lang, os.path.relpath(en_path, ROOT)))

    jz = open_zip(src_path)
    ez = open_zip(en_path)
    en_names = set(ez.namelist())
    changed = OrderedDict()
    report = []
    for n in jz.namelist():
        if n.endswith('/') or not n.endswith('.csv') or n not in en_names:
            continue
        jt = jz.read(n).decode('utf-8')
        et = ez.read(n).decode('utf-8', errors='replace').lstrip('\ufeff')
        if n in WHOLE_TABLE:
            # Only when the headers (first 2 rows) are the same
            if et.split('\n', 2)[:2] == jt.lstrip('﻿').split('\n', 2)[:2] and et != jt:
                changed[n] = et
                print('%s: 海外版の表をまるごと使う' % n)
            continue
        r = localize_table(n, jt, et, report)
        if r is not None:
            changed[n] = r

    # Extra translations (data/<lang>_extra/): text of characters/events the overseas version does not have
    extra_total = 0
    xdir = EXTRAS.get(lang)
    if xdir and os.path.isdir(xdir):
        jnames = set(jz.namelist())
        for dp, _, fs in os.walk(xdir):
            for fn in sorted(fs):
                if not fn.endswith('.json'):
                    continue
                n = os.path.relpath(os.path.join(dp, fn), xdir).replace(os.sep, '/')[:-5] + '.csv'
                if n not in jnames:
                    continue
                extra = load_json(os.path.join(dp, fn), None)
                if not extra:
                    continue
                r, cnt = apply_extra(changed.get(n) or jz.read(n).decode('utf-8'), extra)
                if r is not None:
                    changed[n] = r
                    extra_total += cnt
                    print('%s: 追加の訳 / extra translations %d 項目 (%s)' % (n, cnt, os.path.relpath(os.path.join(dp, fn), ROOT)))

    if lang in VOICE_FIT:
        n, cols, limit = VOICE_FIT[lang]
        if n in jz.namelist():
            r, cnt = fit_voice(changed.get(n) or jz.read(n).decode('utf-8'), cols, limit)
            if r is not None:
                changed[n] = r
                print('%s: 長いセリフの文字を小さくする / smaller font for long lines: %d' % (n, cnt))

    total = extra_total
    for item in report:
        if item[1] is None:
            print('  [突き合わせる列なし] %s' % item[0])
            continue
        name, key, cols, matched, nrows = item
        if not cols:
            continue
        print('%s(キー %s、一致 %d / %d 行)' % (name, '+'.join(key), matched, nrows))
        for k, (cnt, (a, b)) in cols.items():
            total += cnt
            print('    %-28s %5d  %s → %s' % (k[0] + ('#%d' % k[1] if k[1] else ''), cnt, a.replace('\n', ' ')[:30], b.replace('\n', ' ')[:40]))
    print('置き換え: %d ファイル、%d 項目' % (len(changed), total))
    if '--dry-run' in argv or not changed:
        return 0

    if not os.path.exists(SEVENZIP):
        sys.exit('7-Zip が見つかりません: ' + SEVENZIP)
    # Same source and same translation give the same ID (rebuilding does not force the client to reload)
    h = hashlib.sha1()
    h.update(src.encode())
    h.update(lang.encode())
    for n, t in changed.items():
        h.update(n.encode())
        h.update(t.encode('utf-8'))
    guid = str(uuid.uuid5(uuid.NAMESPACE_URL, 'legendcloverx-lang:' + h.hexdigest()))
    new_zip = os.path.join(FILES, guid + '.zip')
    tmp = tempfile.mkdtemp(prefix='master_lang_')
    try:
        for n, t in changed.items():
            p = os.path.join(tmp, *n.split('/'))
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, 'wb') as f:
                f.write(t.encode('utf-8'))
        shutil.copyfile(src_path, new_zip)
        listfile = os.path.join(tmp, '_list.txt')
        with open(listfile, 'w', encoding='utf-8') as f:
            f.write('\n'.join(changed.keys()))
        r = subprocess.run([SEVENZIP, 'u', '-tzip', '-mem=ZipCrypto', '-p' + master_password(), '-mcu=on', '-scsUTF-8', new_zip, '@' + listfile],
                           cwd=tmp, capture_output=True, text=True, encoding='utf8', errors='replace')
        if r.returncode != 0:
            os.remove(new_zip)
            sys.exit('zip の更新に失敗しました:\n' + (r.stdout + r.stderr)[-600:])
        a = sorted(x.filename for x in zipfile.ZipFile(src_path).infolist())
        b = sorted(x.filename for x in zipfile.ZipFile(new_zip).infolist())
        if a != b:
            os.remove(new_zip)
            sys.exit('項目の名前の一覧が、元の zip と一致しません(%d / %d)。中止しました' % (len(a), len(b)))
        nz = open_zip(new_zip)
        for n, t in changed.items():
            if nz.read(n).decode('utf-8') != t:
                os.remove(new_zip)
                sys.exit('書いた内容が一致しません: ' + n)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    m = load_json(LANG_MAP, {})
    old = (m.get(src) or {}).get(lang)
    if isinstance(old, list):
        # A list (the server uses the first zip that exists): put the new one first and keep the others as fallbacks
        m.setdefault(src, {})[lang] = [guid] + [g for g in old if g != guid]
    else:
        m.setdefault(src, {})[lang] = guid
    with open(LANG_MAP, 'w', encoding='utf-8') as f:
        json.dump(m, f, ensure_ascii=False, indent=2)
        f.write('\n')
    used = [g for s in m.values() for v in s.values() for g in ([v] if isinstance(v, str) else v)]
    if isinstance(old, str) and old != guid and old not in used and os.path.exists(os.path.join(FILES, old + '.zip')):
        os.remove(os.path.join(FILES, old + '.zip'))
    print('作りました: files/%s.zip(%s、元 %s)' % (guid, lang, src))
    print('使うには、data/config.json の "language" を "%s" にする(日本語に戻すには "ja") / To use it, set "language" in data/config.json to "%s" ("ja" for Japanese)' % (lang, lang))
    # Also re-export the CSVs the admin viewer uses for display (data/master_csv_<lang>/)
    import export_lang_csv
    export_lang_csv.export(lang)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
