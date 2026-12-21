"""
Machine-translate the Japanese text the English master lacks (characters the overseas version never got) with a local LLM,
and save it to data/en_extra/ so that tools/build_lang_master.py overlays it.

What it translates:
    - Character/Character.csv  CharacterName  (characters whose name is still Japanese after the English overlay)
    - Character/CharacterVoice.csv  VoiceText, VoiceText2, VoiceText3 (voice lines: My Page, affection, season, engage, ...)
      and VoiceName (fixed labels, taken from the English master, no LLM)
    - Skill/SkillListActive/Passive/Talent.csv  skill names and descriptions (SettingValue columns; SkillSettingType 28 is left alone)
    - Engage/EngageSkill.csv  EffectDescription,  Character/CharacterProfileText.csv  ProfileText (legend episode)
    - Story/StoryList.csv  StoryName,  Quest/CharacterQuest.csv  Name (character story titles and their battles)
    - Character stories with no English version (adv/scenario/*.evsc.bytes; speaker names and lines, tools/evsc.py).
      Only episode 1 by default; episodes 2 and later are bedroom scenes (--episodes 2,3 to translate them, adult content).
      Saved to data/en_assets/scenario_mt/
      ({"name": asset, "lines": {word index: {"ja": ..., "en": ...}}}); tools/build_en_assets.py writes them into the assets.
      These are translated by text (the same Japanese gets the same English). A text the official English version already has
      (same Japanese, same numbers) uses the official English. Otherwise the LLM translates it, given the 4 most similar official
      translations as examples (so the terms and style follow the official ones). Color tags and line breaks must match the Japanese.

Model: PLaMo 3 Translate (GGUF) run by llama.cpp's llama-server. Its chat template takes a system message
"[plamo-translate]" block with target_lang / source_lang / glossary=ja => en lines, then reference context.
Any OpenAI-compatible server with that template works (--url), or the tool starts llama-server itself
(--llama-server and --model) on a random local port and stops it at the end.

Output (data/en_extra/ is in .gitignore; it is derived from the game text):
    data/en_extra/Character/Character.json       {"key": ["CharacterID"], "rows": {id: {"CharacterName": ...}}}
    data/en_extra/Character/CharacterVoice.json  {"key": ["CharacterID", "Index"], "rows": {"id|index": {...}}}
    Rows keep "_src" (hash of the Japanese text). A row whose Japanese text changed is translated again; other rows are kept,
    so the tool can be stopped and run again, and hand edits to the json stay (edit the English, leave "_src").
    Existing names are never replaced: fix a name in Character.json by hand, then run with --redo-voice to retranslate the lines.
    data/en_extra/<table>.json for the text tables: {"mode": "text", "columns": [...], "skip": {...}, "map": {Japanese: {"en": ...}}}
    "_by" is official or llm; "_check" marks a translation whose numbers or line breaks differ from the Japanese (look at it).

Names: built from the English names of the same character in other costumes ("Name (Swimsuit)" etc.) when possible,
otherwise translated by the LLM. Check them before translating the lines (--names-only), because the lines use them as glossary.

Usage (in the server folder):
    python -I tools/translate_en_extra.py --llama-server <path>/llama-server.exe --model <path>/plamo-3-translate-8b-Q4_K_M.gguf --names-only
    python -I tools/translate_en_extra.py --llama-server ... --model ...      # names (missing only) + voice lines
    python -I tools/translate_en_extra.py --url http://127.0.0.1:8080         # use a server already running
    python -I tools/build_lang_master.py                                       # then rebuild the English master
Options: --limit N (translate at most N rows/texts), --redo-voice (translate every voice row again),
         --parts voice,text,general,scenario (what to translate after the names; default all.
             general: event, quest, item and mission names and texts, GENERAL_TABLES),
         --episodes 1,2,3 (which character story episodes; default 1), --chars <CharacterID>,... (only these characters),
         --events (instead of character stories, the event stories sc_event*.evsc.bytes that have no English version)
Scenarios on another machine (Google Colab etc.; tools/scenario_mt.py, tools/colab_scenario_mt.ipynb):
    python -I tools/translate_en_extra.py --export-scenarios jobs.json --episodes 2,3   # no LLM needed
    python -I tools/translate_en_extra.py --export-scenarios jobs_events.json --events  # event stories
    python -I tools/translate_en_extra.py --import-scenarios <folder of the translated json files>
"""
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import time
import urllib.request
import zipfile
from collections import Counter

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_lang_master import ROOT, FILES, SOURCES, client_records, has_ja, open_zip, source_guid  # noqa: E402
from scenario_mt import FULLWIDTH, GLOSSARY, NAME_TAG, Llm, clean, join_ja, parts, translate_messages  # noqa: E402,F401

EXTRA_DIR = os.path.join(ROOT, 'data', 'en_extra')
VOICE_COLS = ('VoiceText', 'VoiceText2', 'VoiceText3')
# Rules seen in the official English names
SOLDIER = {'剣': 'Sword', '槍': 'Spear', '騎': 'Cavalry', '聖': 'Saint', '魔': 'Magic', '射': 'Shooter', '飛': 'Flying', '暗': 'Dark'}


# ---- master data ----
def table(z, name):
    recs = client_records(z.read(name).decode('utf-8').lstrip('\ufeff'))
    ix = {k: i for i, k in enumerate(recs[1][1])}
    return [{k: (f[i] if i < len(f) else '') for k, i in ix.items()} for _, f in recs[2:] if any(x.strip() for x in f)]


def en_zip():
    zips = [os.path.join(d, f) for d in SOURCES['en'] if os.path.isdir(d) for f in os.listdir(d) if f.endswith('.zip')]
    if not zips:
        sys.exit('海外版のマスターデータ(zip)がありません / No overseas master zip: ' + ', '.join(SOURCES['en']))
    return open_zip(max(zips, key=lambda p: max(i.date_time for i in zipfile.ZipFile(p).infolist())))


def load_extra(name, key):
    p = os.path.join(EXTRA_DIR, *name.split('/'))[:-4] + '.json'
    try:
        with open(p, encoding='utf-8') as f:
            d = json.load(f)
    except FileNotFoundError:
        d = {'key': key, 'rows': {}}
    return p, d


def save_extra(p, d):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    tmp = p + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
        f.write('\n')
    os.replace(tmp, p)


def src_hash(*texts):
    return hashlib.sha1('\x1f'.join(texts).encode('utf-8')).hexdigest()[:16]


# ---- LLM (the client is in scenario_mt.py) ----
def start_server(exe, model):
    port = random.randint(20000, 40000)
    log = open(os.path.join(ROOT, 'output_llama_server.log'), 'w', encoding='utf-8', errors='replace')
    p = subprocess.Popen([exe, '-m', model, '--host', '127.0.0.1', '--port', str(port), '-ngl', '99', '-c', '8192', '-np', '1'],
                         stdout=log, stderr=subprocess.STDOUT)
    url = 'http://127.0.0.1:%d' % port
    for _ in range(300):
        if p.poll() is not None:
            sys.exit('llama-server が終了しました / llama-server exited (see output_llama_server.log)')
        try:
            with urllib.request.urlopen(url + '/health', timeout=2) as r:
                if b'ok' in r.read():
                    return p, url
        except Exception:
            pass
        time.sleep(1)
    p.terminate()
    sys.exit('llama-server が起動しません / llama-server did not start')


# ---- names ----
def build_names(llm, jp_chars, en_chars, need):
    """need: CharacterIDs whose name is missing in English. Returns {id: english name} for new ones"""
    base, tag = {}, {}
    for cid, j in jp_chars.items():
        e = en_chars.get(cid)
        if not e or has_ja(e['CharacterName']):
            continue
        jb, jt = parts(j['CharacterName'])
        eb, et = parts(e['CharacterName'])
        base.setdefault(jb, Counter())[eb.strip()] += 1
        if len(jt) == len(et):
            for a, b in zip(jt, et):
                tag.setdefault(a, Counter())[b] += 1
    cache = {}

    def ask(s, what):
        if s not in cache:
            ctx = {'name': 'Character name in a Japanese fantasy strategy game whose heroines are based on mythology, history and legends. Output only the name in English.',
                   'tag': 'Costume or variant label shown in parentheses after a character name in a fantasy game. Output only the label in English.'}[what]
            cache[s] = clean(llm.translate(s, context=ctx))
        return cache[s]

    def name(b):
        if b in base:
            return base[b].most_common(1)[0][0]
        if b.endswith('・改'):
            return name(b[:-2]) + ' Plus'
        if b.startswith('上級') and b[2:] in base:
            return 'High ' + name(b[2:])
        m = re.match(r'^(.+)・(.)$', b)
        if m and m.group(2) in SOLDIER and (m.group(1) + '・剣') in base:
            return name(m.group(1) + '・剣').rsplit(' ', 1)[0] + ' ' + SOLDIER[m.group(2)]
        if '＆' in b:
            return ' & '.join(name(x) for x in b.split('＆'))
        return ask(b, 'name')

    def label(t):
        if t in tag:
            return tag[t].most_common(1)[0][0]
        if '/' in t:
            return '/'.join(label(x) for x in t.split('/'))
        return ask(t, 'tag')
    out = {}
    for cid in need:
        b, ts = parts(jp_chars[cid]['CharacterName'])
        out[cid] = name(b) + ''.join(' (%s)' % label(t) for t in ts)
    return out


# ---- skills, engage skills, profiles (translated by text: the same Japanese text gets the same English) ----
# Skill names are in SkillSettingType 26 rows (FirstSettingValue...) and 2 rows (MainSettingValue)
SKILL_COLS = ['MainSettingValue', 'FirstSettingValue', 'SecondSettingValue', 'ThirdSettingValue', 'FourthSettingValue', 'FifthSettingValue', 'SixthSettingValue']
# table -> columns, and rows to leave alone (SkillSettingType 28 uses Japanese names as IDs)
TEXT_TABLES = [
    ('Skill/SkillListActive.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Skill/SkillListPassive.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Skill/SkillListTalent.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Skill/SkillListSupportAbility.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Skill/SkillListSupportPassive.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Skill/SkillListEquipment.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Skill/SkillListEventBonus.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Skill/SkillListAbyssalMazeQuest.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Skill/SkillListOracleLiberator.csv', SKILL_COLS, {'SkillSettingType': ['28']}),
    ('Engage/EngageSkill.csv', ['EffectDescription'], {}),
    ('Character/CharacterProfileText.csv', ['ProfileText'], {}),
    ('Story/StoryList.csv', ['StoryName'], {}),
    ('Quest/CharacterQuest.csv', ['Name'], {}),
]
# Tables of titles (character story episodes and their battles): short, translated like the official titles
TITLE_TABLES = {'Story/StoryList.csv', 'Quest/CharacterQuest.csv'}
UNUSED = {'使用しない', '未使用'}  # placeholders, not shown
# Transparent padding at the end of Japanese skill texts (the English text has none)
PAD = re.compile(r'<color=#[0-9A-Fa-f]{6}00>[＿_\s]*</color>')
TAG = re.compile(r'</?color[^>]*>')
# Fixed terms for skill texts (as in the official English text)
DESC_GLOSSARY = [('自身を中心とした', 'centered on self'), ('マス', 'squares'), ('味方メイン', 'main ally')]
SMALL_WORDS = {'a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'at', 'by', 'with', 'from', 'as'}


def title_case(s):
    w = s.split(' ')
    return ' '.join(x if (i and x.lower() in SMALL_WORDS) or not x[:1].islower() else x[0].upper() + x[1:] for i, x in enumerate(w))


def clean_lines(s):
    """Like clean(), but keeps the line breaks (skill texts keep them in the English version)"""
    s = s.translate(FULLWIDTH).replace('\r', '')
    return '\n'.join(re.sub(r' {2,}', ' ', x).strip() for x in s.split('\n')).strip()


def numbers(s):
    return sorted(re.findall(r'\d+(?:\.\d+)?', s))


def turns_ok(ja, en):
    """Every "N turns" of the Japanese is in the English ("1ターン毎" may become "every turn")"""
    for n in re.findall(r'(\d+)ターン(?!目)', ja):  # 「Nターン目」 is turn N
        if not re.search(r'\b%s[- ]turns?\b' % n, en) and not (n == '1' and re.search(r'\b(1|one|a|every|each) turn\b', en)):
            return False
    return True


def text_cells(jz, ez):
    """(official pairs {ja: en}, official pairs of short texts {'name'|'title': {ja: en}},
    {table: {raw ja: (kind, CharacterID)}} still Japanese after the English overlay)"""
    from build_lang_master import localize_table
    tm, short, jobs = {}, {'name': {}, 'title': {}}, {}
    for n, cols, skip in TEXT_TABLES:
        jt = jz.read(n).decode('utf-8')
        try:
            et = ez.read(n).decode('utf-8', errors='replace').lstrip('﻿')
            loc = localize_table(n, jt, et, []) or jt
        except KeyError:
            loc = jt
        ja, lo = client_records(jt), client_records(loc)
        h = ja[1][1]
        ix = {}
        for i, k in enumerate(h):
            ix.setdefault(k, i)
        ci = [i for i, k in enumerate(h) if k in cols]
        jobs[n] = {}
        for (_, a), (_, b) in zip(ja[2:], lo[2:]):
            g = lambda f, k: f[ix[k]] if k in ix and ix[k] < len(f) else ''
            if any(g(a, k) in v for k, v in skip.items()):
                continue
            kind = ('title' if n in TITLE_TABLES else 'name' if g(a, 'SkillSettingType') in ('26', '2')
                    else 'profile' if 'ProfileText' in cols else 'desc')
            for i in ci:
                v = a[i] if i < len(a) else ''
                if not has_ja(v) or v.strip() in UNUSED:
                    continue
                w = b[i] if i < len(b) else ''
                if w.strip() and not has_ja(w):
                    s = PAD.sub('', v).strip()
                    # Only pairs whose numbers agree (an overseas row can be an older version of the skill)
                    if kind != 'profile' and numbers(s) == numbers(w):
                        short.get(kind, tm).setdefault(s, w.strip())
                    continue
                jobs[n].setdefault(v, (kind, g(a, 'CharacterID')))
    return tm, short, jobs


def translate_texts(llm, jz, ez, en_name, limit):
    tm, short, jobs = text_cells(jz, ez)
    keys = [k for k in tm if len(k) > 4]
    grams = {k: set(k[i:i + 2] for i in range(len(k) - 1)) for k in keys}

    def similar(s, k=4):
        g = set(s[i:i + 2] for i in range(len(s) - 1))
        sc = sorted(((len(g & grams[x]) / (len(g | grams[x]) or 1), x) for x in keys), reverse=True)
        return [x for _, x in sc[:k]]
    short_ctx = {}
    for kind, what in (('name', 'skill names'), ('title', 'titles of character story episodes')):
        ex = sorted(short[kind].items())
        random.Random(1).shuffle(ex)
        short_ctx[kind] = 'These are %s in a fantasy strategy game. Official examples:\n' % what + '\n'.join('JA: %s\nEN: %s' % e for e in ex[:12])
    done = 0
    for n, cells in jobs.items():
        p, d = load_extra(n, None)
        d = {'mode': 'text', 'columns': next(c for t, c, _ in TEXT_TABLES if t == n),
             'skip': next(s for t, _, s in TEXT_TABLES if t == n), 'map': d.get('map', {})}
        mp = d['map']
        cnt = Counter()
        t0 = time.time()
        for v, (kind, cid) in cells.items():
            if v in mp and not mp[v].get('_ng') and 'turns' not in mp[v].get('_check', ''):
                continue
            if limit and done >= limit:
                break
            s = PAD.sub('', v).strip()
            row = {}
            off = short[kind].get(s) if kind in short else tm.get(s)
            if off:
                row = {'en': off, '_by': 'official'}
            elif kind == 'name':
                row = {'en': title_case(clean(llm.translate(s, context=short_ctx['name']))), '_by': 'llm'}
            elif kind == 'title':
                row = {'en': clean(llm.translate(s, [g for g in GLOSSARY if g[0] in s], short_ctx['title'])), '_by': 'llm'}
            elif kind == 'profile':
                ctx = ('Profile text (legend episode) of %s, a heroine of a Japanese fantasy strategy game based on myths, history and legends. '
                       'Translate it as natural English prose.' % en_name.get(cid, ''))
                row = {'en': clean(llm.translate(join_ja(s), [g for g in GLOSSARY if g[0] in s], ctx)), '_by': 'llm'}
            else:
                ctx = ('Official translation examples from the same game (follow their terms and style: ATK, DEF, DMG, squares, turns):\n'
                       + '\n'.join('JA: %s\nEN: %s' % (e.replace('\n', ' / '), tm[e].replace('\n', ' / ')) for e in similar(s)))
                best = None
                for temp in (0.0, 0.3, 0.6, 0.8, 1.0):
                    en = clean_lines(llm.translate(s, [g for g in DESC_GLOSSARY if g[0] in s], ctx, temp))
                    ok_tag = sorted(TAG.findall(en)) == sorted(TAG.findall(s))
                    ok_turn = turns_ok(s, en)
                    ok_nl = en.count('\n') == s.count('\n')
                    ok_num = numbers(en) == numbers(s)
                    score = ok_tag * 8 + ok_turn * 4 + ok_nl * 2 + ok_num
                    if en and not has_ja(en) and (best is None or score > best[0]):
                        best = (score, en)
                    if score >= 14:  # numbers may differ ("1マスにつき" -> "per square")
                        break
                if best and best[0] >= 8:
                    row = {'en': best[1], '_by': 'llm'}
                    if best[0] < 15:
                        row['_check'] = ' '.join(w for bit, w in ((4, 'turns'), (2, 'newlines'), (1, 'numbers')) if not best[0] & bit)
                else:
                    # The color tags got lost: translate without them
                    en = clean_lines(llm.translate(TAG.sub('', s), (), ctx))
                    row = {'en': en, '_by': 'llm', '_check': 'color tags removed'}
            if not row.get('en') or has_ja(row['en']) or '<|plamo' in row['en']:
                row = {'en': '', '_ng': True}
            mp[v] = row
            cnt[row.get('_by', 'ng')] += 1
            done += 1
            if done % 20 == 0:
                save_extra(p, d)
                print('  %s: %d / %d (%.0f 秒 / s)' % (n, sum(cnt.values()), len(cells), time.time() - t0))
        save_extra(p, d)
        print('%s: 対象 %d 文、今回 %s -> %s' % (n, len(cells), dict(cnt), os.path.relpath(p, ROOT)))


# ---- other text the overseas version lacks: event, quest, item and mission names and texts ----
# table, columns, kind ('name': short names and titles, 'text': sentences), what it is (told to the LLM)
GENERAL_TABLES = [
    ('Event/Event.csv', ['EventName'], 'name', 'event names'),
    ('Event/ReEventGroup.csv', ['Summary'], 'text', 'summaries of past events in the event story archive'),
    ('Event/ReEventGroup.csv', ['ReleaseDateText', 'ReleaseGroupDateText'], 'name', 'dates when past events were held (e.g. "Held in August 2024")'),
    ('Quest/EventQuest.csv', ['Name'], 'name', 'names of event quests'),
    ('Quest/QuestGroup.csv', ['Name'], 'name', 'names of quest groups (story chapters and event stages)'),
    ('Quest/QuestGroupSet.csv', ['QuestGroupSetName', 'QuestGroupSetChapterName'], 'name', 'names of quest group sets and chapters'),
    ('Quest/MainQuest.csv', ['Name'], 'name', 'names of main story quests'),
    ('Quest/MainQuestPhaseShiftSet.csv', ['Title'], 'name', 'titles of main story parts'),
    ('Quest/AbyssalMazeQuest.csv', ['Name'], 'name', 'names of Abyssal Maze quests'),
    ('Quest/OracleLiberatorQuest.csv', ['Name'], 'name', 'names of Oracle Liberator quests'),
    ('Quest/RecollectionTower.csv', ['Name'], 'name', 'names of Tower of Recollection floors'),
    ('Quest/StarForceQuest.csv', ['Name'], 'name', 'names of Star Force quests'),
    ('Quest/GuildQuest.csv', ['Name'], 'name', 'names of guild quests'),
    ('Quest/Album.csv', ['Title'], 'name', 'titles of story album entries'),
    ('Quest/Album.csv', ['Summary'], 'text', 'summaries of story album entries'),
    ('BoardGame/BoardGameData.csv', ['BoardGameName'], 'name', 'names of Legeroku (board game) events'),
    ('BoardGame/BoardGameCampaign.csv', ['Name'], 'name', 'names of Legeroku campaigns'),
    ('BoardGame/BoardGameCampaign.csv', ['Description'], 'text', 'descriptions of Legeroku campaigns'),
    ('AbyssalMaze/AbyssalMaze.csv', ['SpecialBoostedDescription', 'RewardObtainmentText'], 'text', 'texts of the Abyssal Maze'),
    ('AbyssalMaze/BuffEffectCategory.csv', ['BuffEffectCategoryText'], 'text', 'buff categories of the Abyssal Maze'),
    ('AbyssalMaze/SpecialCharacterEffect.csv', ['BoostText'], 'text', 'boost texts of the Abyssal Maze'),
    ('AbyssalMaze/TenmeiBuff.csv', ['DisplayText'], 'text', 'buff effects of the Abyssal Maze'),
    ('ForceType/TenmeiType.csv', ['Name'], 'name', 'names of destiny types'),
    ('OracleLiberator/OracleAdmission.csv', ['OracleAdmissionText'], 'text', 'texts of the Oracle Liberator'),
    ('OracleLiberator/OracleBattleEffect.csv', ['OracleBattleEffectText'], 'text', 'battle effects of the Oracle Liberator'),
    ('OracleLiberator/OracleEffectGroup.csv', ['OracleText'], 'text', 'effects of the Oracle Liberator'),
    ('BattleCondition/TrialCondition.csv', ['Explanation'], 'text', 'battle conditions'),
    ('BattleCondition/WinCondition.csv', ['Explanation'], 'text', 'battle victory conditions'),
    ('Item/ItemList.csv', ['Name'], 'name', 'item names'),
    ('Item/ItemList.csv', ['Description'], 'text', 'item descriptions'),
    ('Item/HowToGetByItem.csv', ['HowToGet'], 'text', 'where to get an item'),
    ('Item/PlayerIconFrameList.csv', ['ConditionDescription'], 'text', 'conditions to get a player icon frame'),
    ('Mission/LimitedMission.csv', ['MissionGroupName'], 'name', 'names of limited-time mission groups'),
    ('Mission/LimitedMission.csv', ['VoiceText'], 'text', 'lines a heroine says on the mission screen'),
    ('Mission/LimitedMissionContent.csv', ['MissionDescription'], 'text', 'mission descriptions'),
    ('Mission/NormalMissionContent.csv', ['MissionDescription'], 'text', 'mission descriptions'),
    ('QuestCampaign/QuestCampaign.csv', ['Name'], 'name', 'names of quest campaigns'),
    ('QuestCampaign/QuestCampaign.csv', ['Description'], 'text', 'descriptions of quest campaigns'),
    ('ReceiveFragmentCampaign/ReceiveFragmentCampaign.csv', ['Name'], 'name', 'names of fragment campaigns'),
    ('ReceiveFragmentCampaign/ReceiveFragmentCampaign.csv', ['Description'], 'text', 'descriptions of fragment campaigns'),
    ('LoginBonus/LoginBonusList.csv', ['Title'], 'name', 'login bonus titles'),
    ('ClassUp/ClassUpLevelParameter.csv', ['ClassName'], 'name', 'class names of a character (class up stages)'),
    ('ClassUp/ClassUpLevelParameter.csv', ['EffectDescription'], 'text', 'class up effects'),
    ('ReleaseContentsSetting/ReleaseContentsSetting.csv', ['ContentName'], 'name', 'names of game features that unlock'),
    ('EquipmentEnchant/DoubleEnchantEffect.csv', ['SynergyTwoDescription'], 'text', 'equipment enchant synergy effects'),
    ('GroundRule/DownloadTips.csv', ['Title'], 'name', 'titles of tips shown while downloading'),
    ('GroundRule/DownloadTips.csv', ['Message'], 'text', 'tips shown while downloading'),
    ('FooterCategoryNotice/FooterCategoryNotice.csv', ['Text'], 'text', 'notices on the menu'),
    ('Tutorial/TutorialCommand.csv', ['Text'], 'text', 'tutorial messages'),
]
PLACEHOLDER = re.compile(r'\{\d+\}|<[^>]+>|\$n|\\n')


def general_cells(jz, ez):
    """{table: {"columns": [...], "cells": {raw ja: (kind, what)}, "pairs": {ja: official en}}} still Japanese after the English overlay"""
    from build_lang_master import localize_table
    out = {}
    for n, cols, kind, what in GENERAL_TABLES:
        if n not in jz.namelist():
            continue
        t = out.setdefault(n, {'columns': [], 'cells': {}, 'pairs': {}})
        t['columns'] += cols
        jt = jz.read(n).decode('utf-8')
        try:
            et = ez.read(n).decode('utf-8', errors='replace').lstrip('\ufeff')
            loc = localize_table(n, jt, et, []) or jt
        except KeyError:
            loc = jt
        ja, lo = client_records(jt), client_records(loc)
        h = ja[1][1]
        ci = [i for i, k in enumerate(h) if k in cols]
        for (_, a), (_, b) in zip(ja[2:], lo[2:]):
            for i in ci:
                v = a[i] if i < len(a) else ''
                if not has_ja(v) or v.strip() in UNUSED:
                    continue
                w = b[i] if i < len(b) else ''
                if w.strip() and not has_ja(w):
                    t['pairs'].setdefault(v, w)
                    continue
                t['cells'].setdefault(v, (kind, what))
    return out


def translate_general(llm, jz, ez, gl_names, limit):
    tabs = general_cells(jz, ez)
    allpairs = {k: v for t in tabs.values() for k, v in t['pairs'].items() if len(k) < 200}
    done = 0
    for n, t in tabs.items():
        if not t['cells']:
            continue
        p, d = load_extra(n, None)
        d = {'mode': 'text', 'columns': t['columns'], 'skip': {}, 'map': d.get('map', {})}
        mp = d['map']
        cnt = Counter()
        t0 = time.time()
        pool = t['pairs'] or allpairs
        keys = list(pool)
        grams = {k: set(k[i:i + 2] for i in range(len(k) - 1)) for k in keys}

        def similar(s, k=4):
            g = set(s[i:i + 2] for i in range(len(s) - 1))
            sc = sorted(((len(g & grams[x]) / (len(g | grams[x]) or 1), x) for x in keys), reverse=True)
            return [x for _, x in sc[:k]]
        for v, (kind, what) in t['cells'].items():
            if v in mp and not mp[v].get('_ng') and not mp[v].get('_check'):
                continue
            if limit and done >= limit:
                break
            s = PAD.sub('', v).strip()
            off = allpairs.get(v)
            gl = [g for g in GLOSSARY if g[0] in s] + [(a, b) for a, b in gl_names.items() if a in s]
            ctx = ('These are %s in a Japanese fantasy strategy game (the player is called Captain). %s'
                   'Keep tags such as <color=...>, {0} and $n exactly as they are. Official examples from the same game:\n'
                   % (what, 'Translate as a short title. ' if kind == 'name' else '')
                   + '\n'.join('JA: %s\nEN: %s' % (e.replace('\n', ' / '), pool[e].replace('\n', ' / ')) for e in similar(s)))
            row = None
            if off:
                row = {'en': off, '_by': 'official'}
            else:
                best = None
                for temp in (0.0, 0.3, 0.6, 0.9):
                    en = clean_lines(llm.translate(s, gl[:24], ctx, temp)).replace('……', '...').replace('…', '...')
                    if kind == 'name':
                        en = title_case(en.replace('\n', ' '))
                    if not en or has_ja(en) or '<|plamo' in en or len(en) > len(s) * 8 + 40:
                        continue
                    ok_tag = sorted(PLACEHOLDER.findall(en)) == sorted(PLACEHOLDER.findall(s))
                    ok_nl = en.count('\n') == s.count('\n')
                    ok_num = numbers(en) == numbers(s)
                    score = ok_tag * 4 + ok_nl * 2 + ok_num
                    if best is None or score > best[0]:
                        best = (score, en)
                    if score == 7:
                        break
                if best:
                    row = {'en': best[1], '_by': 'llm'}
                    if best[0] < 7:
                        row['_check'] = ' '.join(w for bit, w in ((4, 'tags'), (2, 'newlines'), (1, 'numbers')) if not best[0] & bit)
            if not row:
                row = {'en': '', '_ng': True}
            mp[v] = row
            cnt[row.get('_by', 'ng')] += 1
            done += 1
            if done % 20 == 0:
                save_extra(p, d)
                print('  %s: %d / %d (%.0f 秒 / s)' % (n, sum(cnt.values()), len(t['cells']), time.time() - t0), flush=True)
        save_extra(p, d)
        print('%s: 対象 %d 文、今回 %s -> %s' % (n, len(t['cells']), dict(cnt), os.path.relpath(p, ROOT)), flush=True)


# ---- scenarios: character stories (episode 1 by default; episodes 2 and later are bedroom scenes) ----
EN_ASSETS = os.path.join(ROOT, 'data', 'en_assets')
SCENARIO_DIR = os.path.join(EN_ASSETS, 'scenario_mt')  # read by tools/build_en_assets.py (shared by the server copies)


def read_file_info(p):
    try:
        with open(p, encoding='utf-8-sig') as f:
            return {x['Name']: x for x in json.load(f)['List']}
    except (OSError, ValueError):
        return {}


def scenario_targets(jz, episodes=('1',), chars=None):
    """[(asset name, CharacterID)] of character story scenarios (the given episodes, and characters if given)
    with no English version: in neither English asset list (all-ages pcg, R18 pcr), the English file is the same as the
    Japanese one, or it is still mostly Japanese"""
    from asset_root import PUBLIC_DIR
    import evsc
    jp = read_file_info(os.path.join(PUBLIC_DIR, 'pcr', 'fileInfo'))
    en = {}
    for k in ('pcr', 'pcg'):  # the all-ages list wins over the R18 list (as tools/build_en_assets.py)
        for n, x in read_file_info(os.path.join(EN_ASSETS, k, 'fileInfo')).items():
            en[n] = (x, k)

    def has_english(n):
        x, k = en.get(n, (None, None))
        p = os.path.join(EN_ASSETS, k or '', *n.split('/'))
        if not x or x['Hash'] == jp[n]['Hash'] or not os.path.exists(p):
            return False
        try:
            msgs = evsc.messages(evsc.asset_script(open(p, 'rb').read()))
        except Exception:
            return False
        return sum(1 for v in msgs.values() if has_ja(v)) * 2 < len(msgs)
    out = []
    if episodes == 'events':
        # Event stories (sc_event<event>_<chapter>_<section>.evsc.bytes, and _koma for the comic panels)
        for n in sorted(jp):
            if re.match(r'^adv/scenario/sc_event\d+_\d+_\d+(_koma)?\.evsc\.bytes$', n) and os.path.exists(os.path.join(PUBLIC_DIR, 'pcr', *n.split('/'))) and not has_english(n):
                out.append((n, ''))
        return out
    for r in table(jz, 'Story/StoryList.csv'):
        m = re.match(r'^Story_Char_(\w+)_(\d+)$', r['StoryId'])
        n = 'adv/scenario/%s.evsc.bytes' % r['AdvResourceID']
        if m and m.group(2) in episodes and (not chars or m.group(1) in chars) and n in jp and os.path.exists(os.path.join(PUBLIC_DIR, 'pcr', *n.split('/'))) and not has_english(n):
            out.append((n, 'Ch' + m.group(1)))
    return out


def official_speakers():
    """Japanese speaker name => official English, from the scenarios that have an English version (character story episode 1 and event stories)"""
    import evsc
    from asset_root import PUBLIC_DIR
    jp = read_file_info(os.path.join(PUBLIC_DIR, 'pcr', 'fileInfo'))
    en = read_file_info(os.path.join(EN_ASSETS, 'pcg', 'fileInfo'))
    spk = {}
    for n in jp:
        ep = os.path.join(EN_ASSETS, 'pcg', *n.split('/'))
        if not re.match(r'adv/scenario/(cs_.*_01|sc_event\d+_\d+_\d+)\.evsc\.bytes$', n) or n not in en or en[n]['Hash'] == jp[n]['Hash'] or not os.path.exists(ep):
            continue
        try:
            js = evsc.strings(evsc.asset_script(open(os.path.join(PUBLIC_DIR, 'pcr', *n.split('/')), 'rb').read()))
            es = evsc.strings(evsc.asset_script(open(ep, 'rb').read()))
        except Exception:
            continue
        if [x[:3] for x in js] != [x[:3] for x in es]:
            continue
        for a, b in zip(js, es):
            if a[1] == evsc.MESSAGE and a[2] == 0 and has_ja(a[3]) and not has_ja(b[3]):
                spk.setdefault(a[3], Counter())[b[3]] += 1
    return {k: c.most_common(1)[0][0] for k, c in spk.items()}


def scenario_jobs(jz, en_name, episodes=('1',), chars=None):
    """jobs of tools/scenario_mt.py for the scenarios to translate: (targets, speakers, [{"name", "heroine", "msgs"}])"""
    import evsc
    from asset_root import PUBLIC_DIR
    targets = scenario_targets(jz, episodes, chars)
    speakers = official_speakers()
    files = []
    for n, cid in targets:
        msgs = evsc.messages(evsc.asset_script(open(os.path.join(PUBLIC_DIR, 'pcr', *n.split('/')), 'rb').read()))
        job = {'name': n, 'heroine': en_name.get(cid, ''), 'msgs': {str(k): v for k, v in msgs.items()}}
        if episodes == 'events':
            job['story'] = 'an event story'
        files.append(job)
    what = 'イベントストーリー / event stories' if episodes == 'events' else '第 %s 話 / episode %s' % ((','.join(episodes),) * 2)
    print('シナリオ / scenarios: %s で英語版の無いもの %d 本(公式の話者名 %d)' % (what, len(targets), len(speakers)))
    return speakers, files


def translate_scenarios(llm, jz, en_name, gl_names, limit, episodes=('1',), chars=None):
    speakers, files = scenario_jobs(jz, en_name, episodes, chars)
    budget = [limit] if limit else None
    for job in files:
        p = os.path.join(SCENARIO_DIR, job['name'].split('/')[-1].split('.')[0] + '.json')
        try:
            with open(p, encoding='utf-8') as f:
                d = json.load(f)
        except (OSError, ValueError):
            d = {}
        d['name'] = job['name']
        lines = d.setdefault('lines', {})
        msgs = {int(k): v for k, v in job['msgs'].items()}
        cnt = translate_messages(llm, msgs, lines, job['heroine'], speakers, gl_names, budget, story=job.get('story'))
        os.makedirs(SCENARIO_DIR, exist_ok=True)
        save_extra(p, d)
        print('  %s: %s' % (job['name'], dict(cnt)))
    print('次に / next: python -I tools/build_en_assets.py (英語のアセットに書き込む / writes them into the English assets)')


def export_scenarios(path, jz, en_name, gl_names, episodes=('1',), chars=None):
    """Write the jobs file for translating on another machine (tools/scenario_mt.py). Scenarios already fully
    translated in data/en_assets/scenario_mt/ are left out; the translated lines of the others are not sent again"""
    speakers, files = scenario_jobs(jz, en_name, episodes, chars)
    todo = []
    for job in files:
        p = os.path.join(SCENARIO_DIR, job['name'].split('/')[-1].split('.')[0] + '.json')
        try:
            with open(p, encoding='utf-8') as f:
                lines = json.load(f).get('lines', {})
        except (OSError, ValueError):
            lines = {}
        left = [k for k, v in job['msgs'].items() if has_ja(v) and not (lines.get(k, {}).get('ja') == v and lines[k].get('en') and not lines[k].get('_check'))]
        if left:
            todo.append(job)
    save_extra(path, {'version': 1, 'speakers': speakers, 'names': gl_names, 'files': todo})
    print('書き出しました / wrote %s: %d 本 / scenarios (%d 本は訳し済み / already translated)' % (path, len(todo), len(files) - len(todo)))


def import_scenarios(src):
    """Copy the output of tools/scenario_mt.py (a folder of json files, or one json file) into data/en_assets/scenario_mt/.
    A scenario already there gets the new lines added (lines translated here are kept)"""
    paths = [os.path.join(src, f) for f in sorted(os.listdir(src)) if f.endswith('.json')] if os.path.isdir(src) else [src]
    cnt = Counter()
    for p in paths:
        try:
            with open(p, encoding='utf-8') as f:
                d = json.load(f)
        except (OSError, ValueError):
            cnt['bad'] += 1
            continue
        name = d.get('name', '')
        if not re.match(r'^adv/scenario/[\w.-]+\.evsc\.bytes$', name) or not isinstance(d.get('lines'), dict):
            cnt['bad'] += 1
            continue
        lines = {k: v for k, v in d['lines'].items() if k.isdigit() and isinstance(v, dict) and isinstance(v.get('ja'), str) and isinstance(v.get('en'), str)}
        out = os.path.join(SCENARIO_DIR, name.split('/')[-1].split('.')[0] + '.json')
        try:
            with open(out, encoding='utf-8') as f:
                cur = json.load(f)
        except (OSError, ValueError):
            cur = {'name': name, 'lines': {}}
        for k, v in lines.items():
            old = cur['lines'].get(k)
            if not (old and old.get('ja') == v['ja'] and old.get('en') and not old.get('_check')):
                cur['lines'][k] = v
        cur['name'] = name
        os.makedirs(SCENARIO_DIR, exist_ok=True)
        save_extra(out, cur)
        cnt['files'] += 1
        cnt['lines'] += len(lines)
    print('取り込みました / imported: %s -> %s' % (dict(cnt), os.path.relpath(SCENARIO_DIR, ROOT)))
    print('次に / next: python -I tools/build_en_assets.py')


# ---- main ----
def main(argv):
    def opt(n, d=None):
        for i, a in enumerate(argv):
            if a == n and i + 1 < len(argv):
                return argv[i + 1]
            if a.startswith(n + '='):
                return a.split('=', 1)[1]
        return d
    url, exe, model = opt('--url'), opt('--llama-server'), opt('--model')
    limit = int(opt('--limit', '0') or 0)
    run = set((opt('--parts') or 'voice,text,general,scenario').split(','))
    episodes = 'events' if '--events' in argv else tuple((opt('--episodes') or '1').split(','))
    chars = set(opt('--chars').split(',')) if opt('--chars') else None
    if opt('--import-scenarios'):
        import_scenarios(opt('--import-scenarios'))
        return 0
    export = opt('--export-scenarios')
    if not url and not (exe and model) and not export:
        sys.exit(__doc__)

    src = source_guid()
    jz = open_zip(os.path.join(FILES, src + '.zip'))
    ez = en_zip()
    print('元(日本語) / source: files/%s.zip' % src)
    jp_chars = {r['CharacterID']: r for r in table(jz, 'Character/Character.csv')}
    en_chars = {r['CharacterID']: r for r in table(ez, 'Character/Character.csv')}
    jp_voice = table(jz, 'Character/CharacterVoice.csv')
    en_voice = {(r['CharacterID'], r['Index']): r for r in table(ez, 'Character/CharacterVoice.csv')}

    # Voice rows still Japanese after the English overlay (no English row, or the English row is Japanese too)
    todo = []
    for r in jp_voice:
        e = en_voice.get((r['CharacterID'], r['Index']))
        if any(has_ja(r[c]) and not (e and e.get(c, '').strip() and not has_ja(e[c])) for c in VOICE_COLS):
            todo.append(r)
    # Fixed voice labels: Japanese VoiceName => English, from rows both versions have
    vname = {}
    for r in jp_voice:
        e = en_voice.get((r['CharacterID'], r['Index']))
        if e and e['VoiceName'] and not has_ja(e['VoiceName']) and has_ja(r['VoiceName']):
            vname.setdefault(r['VoiceName'], Counter())[e['VoiceName']] += 1
    vname = {k: c.most_common(1)[0][0] for k, c in vname.items()}

    server = None
    if not url and not export:
        print('llama-server を起動します / starting llama-server ...')
        server, url = start_server(exe, model)
    llm = Llm(url) if url else None
    try:
        # 1. names
        np_, nd = load_extra('Character/Character.csv', ['CharacterID'])
        need_ids = {r['CharacterID'] for r in todo}
        need_ids |= {cid for cid in jp_chars if has_ja(jp_chars[cid]['CharacterName'])
                     and (cid not in en_chars or has_ja(en_chars[cid]['CharacterName']))}
        new = [cid for cid in sorted(need_ids) if cid not in nd['rows']]
        if new and not llm:
            sys.exit('名前の無いキャラがあります。先に --names-only で名前を作ってください / Some characters have no name yet: run with --names-only first')
        if new:
            for cid, n in build_names(llm, jp_chars, en_chars, new).items():
                nd['rows'][cid] = {'CharacterName': n, '_ja': jp_chars[cid]['CharacterName']}
            save_extra(np_, nd)
        print('名前 / names: %d 件(新規 %d) -> %s' % (len(nd['rows']), len(new), os.path.relpath(np_, ROOT)))
        if '--names-only' in argv:
            return 0

        # English name of each character, and Japanese base name => English base name for the glossary
        en_name = {}
        gl_names = {}
        for cid, j in jp_chars.items():
            e = nd['rows'].get(cid, {}).get('CharacterName')
            if not e and cid in en_chars and not has_ja(en_chars[cid]['CharacterName']):
                e = en_chars[cid]['CharacterName']
            if e:
                en_name[cid] = e
                jb, eb = parts(j['CharacterName'])[0], parts(e)[0].strip()
                if len(jb) >= 2 and eb:
                    gl_names.setdefault(jb, eb)
        if export:
            export_scenarios(export, jz, en_name, gl_names, episodes, chars)
            return 0

        # 2. voice lines
        vp, vd = load_extra('Character/CharacterVoice.csv', ['CharacterID', 'Index'])
        if '--redo-voice' in argv:
            vd['rows'] = {}
        done = ng = 0
        t0 = time.time()
        for r in (todo if 'voice' in run else []):
            k = r['CharacterID'] + '|' + r['Index']
            h = src_hash(*(r[c] for c in VOICE_COLS))
            if vd['rows'].get(k, {}).get('_src') == h and not vd['rows'][k].get('_ng'):
                continue
            if limit and done >= limit:
                break
            speaker = en_name.get(r['CharacterID'], '')
            label = vname.get(r['VoiceName'], r['VoiceName'])
            ctx = ('Speaker: %s, a heroine of a Japanese fantasy strategy game. This is her voice line "%s", spoken to the player, '
                   'whom she calls 隊長 (Captain). Translate it as natural spoken English dialogue that keeps her personality.' % (speaker, label))
            row = {'_src': h}
            if label and not has_ja(label):
                row['VoiceName'] = label
            bad = False
            for c in VOICE_COLS:
                ja = join_ja(r[c])
                if not has_ja(ja):
                    continue
                gl = [g for g in GLOSSARY if g[0] in ja] + [(a, b) for a, b in gl_names.items() if a in ja]
                en = ''
                for temp in (0.0, 0.3, 0.6):
                    en = clean(llm.translate(ja, gl[:24], ctx, temp))
                    if en and not has_ja(en) and '<|plamo' not in en and len(en) < len(ja) * 8 + 40:
                        break
                    en = ''
                if en:
                    row[c] = en
                else:
                    bad = True
            if bad:
                row['_ng'] = True
                ng += 1
            vd['rows'][k] = row
            done += 1
            if done % 20 == 0:
                save_extra(vp, vd)
                print('  %d / %d (%.0f 秒 / s)' % (done, len(todo), time.time() - t0))
        if 'voice' in run:
            save_extra(vp, vd)
            print('ボイス / voice: 対象 %d 行、今回訳した %d 行、訳せなかった欄のある行 %d -> %s' % (len(todo), done, ng, os.path.relpath(vp, ROOT)))

        # 3. skills, engage skills, profiles (by text)
        if 'text' in run:
            translate_texts(llm, jz, ez, en_name, limit)

        # 4. other text: event, quest, item and mission names and texts
        if 'general' in run:
            translate_general(llm, jz, ez, gl_names, limit)

        # 5. character stories (episode 1 unless --episodes)
        if 'scenario' in run:
            translate_scenarios(llm, jz, en_name, gl_names, limit, episodes, chars)
        print('次に / next: python -I tools/build_lang_master.py')
    finally:
        if server:
            server.terminate()
            try:
                server.wait(10)
            except Exception:
                server.kill()
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
