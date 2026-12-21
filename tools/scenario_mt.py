"""
Machine-translate character story and event story scenarios with PLaMo 3 Translate (llama.cpp's llama-server).
Standard library only, so the same code runs here (tools/translate_en_extra.py uses it) and on another machine
such as Google Colab (see tools/colab_scenario_mt.ipynb).

Run on another machine:
    1. Here: python -I tools/translate_en_extra.py --export-scenarios jobs.json --episodes 2,3
       (writes the Japanese lines of the scenarios to translate, with everything the translation needs)
    2. There: python scenario_mt.py --jobs jobs.json --out scenario_mt --url http://127.0.0.1:8080 [--workers 4]
       (llama-server with -np at least --workers). One json per scenario is saved as soon as it is done,
       so it can be stopped and run again; lines already translated are kept
    3. Here: python -I tools/translate_en_extra.py --import-scenarios <folder with the json files>
       then python -I tools/build_en_assets.py

jobs.json: {"version": 1, "speakers": {Japanese speaker: official English}, "names": {Japanese name: English name},
            "files": [{"name": asset name, "heroine": English character name, "story": what the story is (optional; event stories etc.), "msgs": {word index: Japanese}}]}
Output: <out>/<scenario>.json = {"name": asset name, "lines": {word index: {"ja": ..., "en": ...}}}
(the format of data/en_assets/scenario_mt/)
"""
import json
import os
import re
import sys
import threading
import time
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

JA = re.compile(r'[぀-ヿ㐀-鿿！-｠]')  # as tools/build_lang_master.py
# Fixed terms (Japanese => English, as in the official English text)
GLOSSARY = [('隊長', 'Captain'), ('ご主人様', 'Master'), ('主様', 'Master'), ('誠', 'sincerity')]
FULLWIDTH = str.maketrans({'！': '!', '？': '?', '～': '~', '（': '(', '）': ')', '：': ':', '，': ',', '．': '.', '　': ' ', '・': ' ',
                          '「': '"', '」': '"', '『': '"', '』': '"', '、': ', ', '。': '. '})
NAME_TAG = '<name></name>'  # the player's name


def has_ja(s):
    return bool(JA.search(s))


class Llm:
    def __init__(self, url):
        self.url = url.rstrip('/')

    def translate(self, text, glossary=(), context='', temperature=0.0):
        sys_txt = '[plamo-translate]\ntarget_lang=en\nsource_lang=ja\n' + ''.join('glossary=%s => %s\n' % g for g in glossary) + '---\n' + context
        body = {'messages': [{'role': 'system', 'content': sys_txt}, {'role': 'user', 'content': text}],
                'temperature': temperature, 'max_tokens': 1024}
        req = urllib.request.Request(self.url + '/v1/chat/completions', json.dumps(body).encode('utf-8'), {'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=300) as r:
            return json.load(r)['choices'][0]['message']['content']


def clean(s):
    s = s.translate(FULLWIDTH).replace('\r', '')
    s = re.sub(r'\s*\n\s*', ' ', s)
    return re.sub(r' {2,}', ' ', s).strip()


def join_ja(s):
    """Join the manual line breaks of Japanese text (the English text has none; the client wraps it)"""
    lines = [x.strip() for x in s.replace('\r', '').split('\n') if x.strip()]
    out = ''
    for x in lines:
        out += (' ' if out and re.match(r'[A-Za-z0-9]', out[-1]) and re.match(r'[A-Za-z0-9]', x[0]) else '') + x
    return out


def parts(n):
    return re.sub(r'[（(][^（）()]*[）)]', '', n), re.findall(r'[（(]([^（）()]*)[）)]', n)


# Kana => romaji, for a few kana the model leaves in an otherwise English line (sounds and voices)
_KANA = dict(zip(
    'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをんがぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽぁぃぅぇぉゃゅょゎゔ',
    'a i u e o ka ki ku ke ko sa shi su se so ta chi tsu te to na ni nu ne no ha hi fu he ho ma mi mu me mo ya yu yo ra ri ru re ro wa wo n '
    'ga gi gu ge go za ji zu ze zo da ji zu de do ba bi bu be bo pa pi pu pe po a i u e o ya yu yo wa vu'.split()))
MAX_ROMAJI = 10  # at most this many kana are romanized; more means the line was not really translated


def romanize(s):
    """Replace kana in s with romaji (katakana as hiragana; small ya/yu/yo join the kana before; small tsu doubles
    the next consonant; ー repeats the last vowel)"""
    s = ''.join(chr(ord(c) - 0x60) if 'ァ' <= c <= 'ヶ' else c for c in s)
    out = []
    for i, c in enumerate(s):
        if c in 'ゃゅょ' and out and out[-1][1] and out[-1][1][-1] == 'i' and len(out[-1][1]) > 1:
            r = out.pop()[1][:-1]
            r = (r if r in ('sh', 'ch', 'j') else r + 'y') + _KANA[c][-1]
            out.append((None, r))
        elif c == 'っ':
            out.append((c, ''))
        elif c == 'ー':
            prev = next((x[1] for x in reversed(out) if x[1]), '')
            out.append((c, prev[-1] if prev and prev[-1] in 'aiueo' else '-'))
        elif c in _KANA:
            r = _KANA[c]
            if out and out[-1][0] == 'っ':
                out[-1] = ('っ', r[0] if r[0] not in 'aiueon' else '')
            out.append((c, r))
        else:
            out.append((None, c))
    return ''.join(x[1] for x in out)


SPEAKER_CONTEXT = ('Speaker name shown above a line in a story of a fantasy game: a character name, or a role such as a girl or a clerk. '
                   'Output only the English label.')


def translate_messages(llm, msgs, lines, heroine, speakers, gl_names, budget=None, story=None):
    """Translate the speaker names and lines of one scenario.
    story: what the story is (told to the LLM, e.g. 'an event story'). Without it, the character story of heroine
    msgs: {word index (int): Japanese} (tools/evsc.py messages()), lines: {"index": {"ja", "en"}} (updated in place),
    speakers: Japanese speaker => official English, gl_names: Japanese name => English name (glossary).
    budget: [number of texts still allowed] or None (no limit). Returns a Counter (speaker, line, ng)"""
    prev = []
    cnt = Counter()
    speaker = ''
    for i in sorted(msgs):
        s = msgs[i]
        key = str(i)
        is_speaker = (i + 1) in msgs  # the speaker comes right before the line
        if not has_ja(s):
            if is_speaker:
                speaker = 'Captain' if s == NAME_TAG else s
            continue
        old = lines.get(key)
        if old and old.get('ja') == s and old.get('en') and not old.get('_check'):
            if is_speaker:
                speaker = old['en']
            else:
                prev = (prev + ['%s: %s' % (speaker, old['en'])])[-3:]
            continue
        if budget is not None and budget[0] <= 0:
            break
        if is_speaker:
            base = parts(s)[0]
            en = speakers.get(s) or ('???' if set(s) <= set('？?') else None) or gl_names.get(s) or gl_names.get(base)
            if not en:
                en = clean(llm.translate(s, [g for g in GLOSSARY if g[0] in s], SPEAKER_CONTEXT))
            lines[key] = {'ja': s, 'en': en}
            speaker = en
            cnt['speaker'] += 1
            continue
        ja = join_ja(s.replace('$n', '\n'))
        gl = [g for g in GLOSSARY if g[0] in ja] + [(a, b) for a, b in gl_names.items() if a in ja]
        ctx = ('A scene from %s in a Japanese fantasy strategy game. The player character is the Captain (隊長). '
               '%s stands for the player\'s name: keep it exactly as it is. This line is spoken by %s.%s'
               % (story or 'the character story of ' + heroine, NAME_TAG, speaker or 'the narrator', ('\nPrevious lines:\n' + '\n'.join(prev)) if prev else ''))
        best = None
        near = None  # English with a few kana left: used (romanized) only if no try is clean
        for temp in (0.0, 0.3, 0.6):
            en = clean(llm.translate(ja, gl[:24], ctx, temp)).replace('……', '...').replace('…', '...')  # as the official text
            shape = en and '<|plamo' not in en and len(en) < len(ja) * 8 + 40
            ok = shape and not has_ja(en)
            tag_ok = en.count(NAME_TAG) == ja.count(NAME_TAG)
            if ok and (best is None or tag_ok > best[0]):
                best = (tag_ok, en)
            if ok and tag_ok:
                break
            left = [c for c in en if JA.match(c)]
            if shape and not ok and len(left) <= MAX_ROMAJI and all(c in 'ー' or '぀' <= c <= 'ヿ' for c in left):
                r = romanize(en)
                if not has_ja(r) and (near is None or (tag_ok, -len(left)) > near[0]):
                    near = ((tag_ok, -len(left)), (tag_ok, r))
        if best is None and near:
            best = near[1]
            cnt['romaji'] += 1
        if best:
            lines[key] = {'ja': s, 'en': best[1]}
            if not best[0]:
                lines[key]['_check'] = 'name tag'
            prev = (prev + ['%s: %s' % (speaker, best[1])])[-3:]
            cnt['line'] += 1
        else:
            lines.pop(key, None)
            cnt['ng'] += 1
        if budget is not None:
            budget[0] -= 1
    return cnt


def stem(name):
    return name.split('/')[-1].split('.')[0]


def load_json(p):
    try:
        with open(p, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save_json(p, d):
    os.makedirs(os.path.dirname(p) or '.', exist_ok=True)
    tmp = p + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
        f.write('\n')
    os.replace(tmp, p)


def run_jobs(jobs, out_dir, url, workers=1):
    """Translate every scenario of jobs.json into out_dir (one json per scenario, saved when it is done)"""
    llm = Llm(url)
    speakers, names = jobs.get('speakers', {}), jobs.get('names', {})
    files = jobs['files']
    lock = threading.Lock()
    state = {'done': 0, 't0': time.time()}

    def one(job):
        p = os.path.join(out_dir, stem(job['name']) + '.json')
        d = load_json(p)
        d['name'] = job['name']
        lines = d.setdefault('lines', {})
        msgs = {int(k): v for k, v in job['msgs'].items()}
        cnt = translate_messages(llm, msgs, lines, job.get('heroine', ''), speakers, names, story=job.get('story'))
        save_json(p, d)
        with lock:
            state['done'] += 1
            el = time.time() - state['t0']
            left = el / state['done'] * (len(files) - state['done'])
            print('%d / %d  %s: %s  (%.0f min, about %.0f min left)' % (state['done'], len(files), stem(job['name']), dict(cnt), el / 60, left / 60), flush=True)

    if workers <= 1:
        for job in files:
            one(job)
    else:
        with ThreadPoolExecutor(workers) as ex:
            for f in [ex.submit(one, job) for job in files]:
                f.result()


def main(argv):
    def opt(n, d=None):
        for i, a in enumerate(argv):
            if a == n and i + 1 < len(argv):
                return argv[i + 1]
            if a.startswith(n + '='):
                return a.split('=', 1)[1]
        return d
    jobs_path, out_dir, url = opt('--jobs'), opt('--out'), opt('--url')
    if not (jobs_path and out_dir and url):
        sys.exit(__doc__)
    jobs = load_json(jobs_path)
    if jobs.get('version') != 1:
        sys.exit('not a jobs file: ' + jobs_path)
    run_jobs(jobs, out_dir, url, int(opt('--workers', '1')))
    print('finished: %d scenarios in %s' % (len(jobs['files']), out_dir))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
