#!/usr/bin/env python3
"""
Voice check for Huellas Master (12/11/2026): does the recorded narration say exactly the script?

The TTS voice sometimes reads a different word than the text: on Video 34 it said "1969" where the script,
the subtitles and the research say 1973 (clip 37), and "1974" where they say 1975 (clip 122). This script
listens to the whole voice with the local Vosk recognizer (free, offline), lines the heard words up with the
script word by word (same tokenizer and banded phonetic alignment as align_voiceover_vosk.py) and reports
every stretch where the voice and the text differ, with its time in the voice.

Recognizer slips (a rare name heard as two words, a small word dropped) are filtered out; what is left is
graded 'error' (a figure or year that differs, words the voice skipped or added) or 'review'.

Usage: voice_check_vosk.py --audio V.mp3 --script-file S.txt --model-dir M --language en --output O.json
       [--stt-cache C.json]  (heard words of this very audio, reused when the audio did not change)
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from typing import Dict, List, Optional

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import align_voiceover_vosk as A  # noqa: E402

EN_ORDINALS: Dict[int, List[str]] = {
    1: ['first'], 2: ['second'], 3: ['third'], 4: ['fourth'], 5: ['fifth'], 6: ['sixth'], 7: ['seventh'],
    8: ['eighth'], 9: ['ninth'], 10: ['tenth'], 11: ['eleventh'], 12: ['twelfth'], 13: ['thirteenth'],
    14: ['fourteenth'], 15: ['fifteenth'], 16: ['sixteenth'], 17: ['seventeenth'], 18: ['eighteenth'],
    19: ['nineteenth'], 20: ['twentieth'],
    21: ['twenty', 'first'], 22: ['twenty', 'second'], 23: ['twenty', 'third'], 24: ['twenty', 'fourth'],
    25: ['twenty', 'fifth'], 26: ['twenty', 'sixth'], 27: ['twenty', 'seventh'], 28: ['twenty', 'eighth'],
    29: ['twenty', 'ninth'], 30: ['thirtieth'], 31: ['thirty', 'first'],
}
EN_NUMBER_WORDS = set(A.EN_ONES) | set(A.EN_TENS.values()) | {
    w for words in EN_ORDINALS.values() for w in words
} | {
    'hundred', 'thousand', 'million', 'billion', 'oh', 'point', 'percent',
    'fortieth', 'fiftieth', 'sixtieth', 'seventieth', 'eightieth', 'ninetieth',
    'hundredth', 'thousandth', 'millionth', 'billionth',
    'nineties', 'eighties', 'seventies', 'sixties', 'fifties',
    'forties', 'thirties', 'twenties', 'teens', 'dozen', 'half', 'quarter',
}
ES_NUMBER_WORDS = {
    'cero', 'uno', 'una', 'un', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez',
    'once', 'doce', 'trece', 'catorce', 'quince', 'dieciseis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte',
    'veintiuno', 'veintiun', 'veintidos', 'veintitres', 'veinticuatro', 'veinticinco', 'veintiseis',
    'veintisiete', 'veintiocho', 'veintinueve', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta',
    'ochenta', 'noventa', 'cien', 'ciento', 'doscientos', 'doscientas', 'trescientos', 'trescientas',
    'cuatrocientos', 'cuatrocientas', 'quinientos', 'quinientas', 'seiscientos', 'seiscientas', 'setecientos',
    'setecientas', 'ochocientos', 'ochocientas', 'novecientos', 'novecientas', 'mil', 'millon', 'millones',
    'punto', 'coma', 'primero', 'primera', 'segundo', 'tercero', 'cuarto', 'quinto', 'sexto', 'septimo',
    'octavo', 'noveno', 'decimo', 'por', 'ciento', 'medio', 'media', 'docena',
}
FUNCTION_WORDS = {
    'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'and', 'or', 'as', 'is', 'it', 'its', 'by', 'for', 'that',
    'this', 'was', 'were', 'be', 'from', 'with', 'his', 'her', 'their', 'our', 'we', 'he', 'she', 'they', 'i',
    'el', 'la', 'los', 'las', 'un', 'una', 'de', 'del', 'al', 'y', 'o', 'en', 'a', 'que', 'se', 'su', 'sus',
    'lo', 'le', 'les', 'por', 'con', 'es', 'mas', 'muy', 'ya', 'no',
}


EN_HOMOPHONES = {'to': 'two', 'too': 'two', 'for': 'four', 'fore': 'four', 'won': 'one', 'ate': 'eight'}
# Recognizer confusion the small English model makes often (seventeen / seventy): never reported as an error.
# Stems intentionally avoid colliding with bare single digits ('four', 'six', 'seven', 'nine').
TEEN_TY = {
    'thirteen': 'thir_ty', 'thirty': 'thir_ty', 'fourteen': 'four_ty', 'forty': 'four_ty',
    'fifteen': 'fif_ty', 'fifty': 'fif_ty', 'sixteen': 'six_ty', 'sixty': 'six_ty',
    'seventeen': 'seven_ty', 'seventy': 'seven_ty', 'eighteen': 'eigh_ty', 'eighty': 'eigh_ty',
    'nineteen': 'nine_ty', 'ninety': 'nine_ty',
}
NUMBER_NOISE = {'and', 'y', 'dollar', 'dollars', 'percent', 'por', 'cien', 'dolares', 'o', 'clock', "o'clock", 'oclock'}


def is_number_word(word: str) -> bool:
    w = A.strip_accents_lower(word or '')
    if A.ALIGN_LANG == 'en':
        return w in EN_NUMBER_WORDS or w in EN_HOMOPHONES
    return w in ES_NUMBER_WORDS


def key_similarity(a: str, b: str) -> float:
    if not a and not b:
        return 1.0
    if not a or not b:
        return 0.0
    m = max(len(a), len(b))
    return 1.0 - A.levenshtein_distance(a, b) / m


_SKELETON_CLASS = {
    'b': 'p', 'p': 'p', 'd': 't', 't': 't', 'g': 'k', 'k': 'k', 'c': 'k', 'q': 'k', 'v': 'f', 'f': 'f',
    'z': 's', 's': 's', 'x': 'ks', 'j': 'j', 'l': 'l', 'r': 'r', 'm': 'm', 'n': 'n',
}


def skeleton(text: str) -> str:
    """Consonant outline of a phrase, blind to voicing and vowels: what a slip of the recognizer keeps."""
    s = ''.join(ch for ch in A.strip_accents_lower(text or '') if 'a' <= ch <= 'z')
    for a, b in (('ph', 'f'), ('th', 't'), ('sh', 's'), ('ch', 'k'), ('ck', 'k'), ('gh', ''), ('qu', 'k'), ('ll', 'l')):
        s = s.replace(a, b)
    out: List[str] = []
    for ch in s:
        if ch in 'aeiouyhw':
            continue
        for cc in _SKELETON_CLASS.get(ch, ch):
            if not out or out[-1] != cc:
                out.append(cc)
    return ''.join(out)


def _cardinal(n: int) -> List[str]:
    return A.integer_to_english_words(n) if A.ALIGN_LANG == 'en' else A.integer_to_spanish_words(n)


def _en_ordinal_words(val: int) -> List[str]:
    if val in EN_ORDINALS:
        return list(EN_ORDINALS[val])
    if val <= 0:
        return []
    words = list(A.integer_to_english_words(val))
    last = words[-1]
    irregular = {
        'one': 'first', 'two': 'second', 'three': 'third', 'five': 'fifth',
        'eight': 'eighth', 'nine': 'ninth', 'twelve': 'twelfth',
    }
    if last in irregular:
        words[-1] = irregular[last]
    elif last.endswith('y'):
        words[-1] = last[:-1] + 'ieth'
    else:
        words[-1] = last + 'th'
    return words


def number_alternatives(display_tok: str) -> List[List[str]]:
    """Every way a narrator may read a written figure (only its number words)."""
    core = display_tok.strip('"\'«»()[]¡¿.,;:!?…—–“”‘’')
    low = core.lower()
    alts: List[List[str]] = []
    en = A.ALIGN_LANG == 'en'
    m_time = re.fullmatch(r'(\d{1,2}):(\d{2})', core)
    if m_time:
        h, mm = int(m_time.group(1)), int(m_time.group(2))
        if mm == 0:
            alts += [_cardinal(h)]
            if not en:
                alts += [_cardinal(h) + ['en', 'punto']]
        else:
            alts += [_cardinal(h) + _cardinal(mm)]
            if mm < 10 and en:
                alts += [_cardinal(h) + ['oh'] + _cardinal(mm)]
            if not en:
                alts += [_cardinal(h) + ['y'] + _cardinal(mm)]
        return alts
    def _word_chunk(chunk: str) -> List[str]:
        words = [A.strip_accents_lower(w) for w in re.findall(r'[A-Za-zÀ-ÿ]+', chunk)]
        if en:
            words = [EN_HOMOPHONES.get(w, w) for w in words]
        return [w for w in words if is_number_word(w)]

    matches = list(re.finditer(r'\d+(?:[.,]\d+)*', low))
    if not matches:
        return [_word_chunk(low)]
    parts_alts: List[List[List[str]]] = []
    pos = 0
    for m in matches:
        prefix_words = _word_chunk(low[pos:m.start()])
        if prefix_words:
            parts_alts.append([prefix_words])
        g = m.group(0)
        next_pos = m.end()
        ga: List[List[str]] = []
        if re.fullmatch(r'\d{1,3}(?:[.,]\d{3})+', g):
            val = int(re.sub(r'[.,]', '', g))
        elif re.fullmatch(r'\d+[.,]\d+', g):
            ip, fp = re.split(r'[.,]', g)
            point = 'point' if en else 'punto'
            digits = [w for ch in fp for w in _cardinal(int(ch))]
            ga.append(_cardinal(int(ip)) + [point] + digits)
            if not en:
                ga.append(_cardinal(int(ip)) + ['coma'] + digits)
                ga.append(_cardinal(int(ip)) + ['punto'] + _cardinal(int(fp)))
                ga.append(_cardinal(int(ip)) + ['coma'] + _cardinal(int(fp)))
            if int(fp) == 0:
                ga.append(_cardinal(int(ip)))
            parts_alts.append(ga)
            pos = next_pos
            continue
        else:
            val = int(g)
        ga.append(_cardinal(val))
        if en and 1000 <= val <= 2099 and re.fullmatch(r'\d{4}', g):
            ga.append(A.year_to_english_words(val))
        if en and 110 <= val <= 999 and val % 100 >= 10 and re.fullmatch(r'\d{3}', g):
            ga.append(_cardinal(val // 100) + _cardinal(val % 100))
        if en and 1100 <= val <= 9999 and val % 100 == 0:
            ga.append(_cardinal(val // 100) + ['hundred'])
        if len(g) >= 3 and re.fullmatch(r'\d+', g):
            ga.append([w for ch in g for w in _cardinal(int(ch))])
            if en:
                ga.append([('oh' if ch == '0' else _cardinal(int(ch))[0]) for ch in g])
        if 1 <= val <= 31:
            if en and val in EN_ORDINALS:
                ga.append(list(EN_ORDINALS[val]))
            if not en and val == 1:
                ga.append(['primero'])
        ord_m = re.match(r'(?:st|nd|rd|th)(?![a-z])', low[next_pos:]) if en and val > 0 else None
        if ord_m:
            next_pos += ord_m.end()
            ord_alt = _en_ordinal_words(val)
            if ord_alt:
                if ord_alt in ga:
                    ga.remove(ord_alt)
                ga.insert(0, ord_alt)
                if (
                    len(ord_alt) == 2
                    and ord_alt[0] == 'one'
                    and ord_alt[1] in ('hundredth', 'thousandth', 'millionth', 'billionth')
                ):
                    ga.insert(1, [ord_alt[1]])
        parts_alts.append(ga)
        pos = next_pos
    # Words written out after the figure ("1.2 million", "70 mil") or between figures ("24-to-26") stay in order
    tail_words = _word_chunk(low[pos:])
    if tail_words:
        parts_alts.append([tail_words])
    combos: List[List[str]] = [[]]
    for ga in parts_alts:
        combos = [c + a for c in combos for a in ga][:64]
    return combos


def normalize_heard_numbers(words: List[str]) -> List[str]:
    out: List[str] = []
    for k, raw in enumerate(words):
        w = A.strip_accents_lower(raw)
        if A.ALIGN_LANG == 'en':
            w = EN_HOMOPHONES.get(w, w)
            if w == 'a' and k + 1 < len(words) and A.strip_accents_lower(words[k + 1]) in ('hundred', 'thousand', 'million', 'billion'):
                w = 'one'
        if w in NUMBER_NOISE or not is_number_word(w):
            continue
        out.append(w)
    return out


def _is_subsequence(short: List[str], long: List[str]) -> bool:
    it = iter(long)
    return all(any(x == y for y in it) for x in short)


def _is_vosk_word_split(alts: List[List[str]], heard_words: List[str]) -> bool:
    """True when merging two adjacent heard words (at least one non-number) reproduces a single long expected
    number word with identical consonant skeleton (e.g. Vosk splitting 'seventeen' into 'seven dean')."""
    hw = [A.strip_accents_lower(w) for w in heard_words]
    for k in range(len(hw) - 1):
        a, b = hw[k], hw[k + 1]
        if is_number_word(a) and is_number_word(b):
            continue
        merged_sk = skeleton(a + b)
        if len(merged_sk) < 4:
            continue
        before = normalize_heard_numbers(hw[:k])
        after = normalize_heard_numbers(hw[k + 2:])
        for alt in alts:
            clean_alt = [w for w in alt if w not in NUMBER_NOISE]
            if (
                len(clean_alt) == len(before) + 1 + len(after)
                and clean_alt[:len(before)] == before
                and clean_alt[len(before) + 1:] == after
            ):
                target = clean_alt[len(before)]
                if len(target) >= 5 and skeleton(target) == merged_sk:
                    return True
    return False


def figures_match(expected_alts: List[List[str]], heard_words: List[str]) -> str:
    """'exact', 'soft' (only the seventeen/seventy kind of slip) or ''."""
    heard = normalize_heard_numbers(heard_words)
    cleaned = [[w for w in alt if w not in NUMBER_NOISE] for alt in expected_alts]
    for alt in cleaned:
        if alt == heard:
            return 'exact'
    soft_heard = [TEEN_TY.get(w, w) for w in heard]
    for alt in cleaned:
        if [TEEN_TY.get(w, w) for w in alt] == soft_heard:
            return 'soft'
    return ''


def brk(tok: dict) -> int:
    """Break after a token, except after an initial ("Austin J. Tobin"), which the tokenizer reads as a sentence end."""
    return 0 if re.fullmatch(r'[A-Z]\.', tok['text'].strip('"\'«»()“”‘’')) else tok['breakFlag']


def build_issue(kind: str, severity: str, tokens: List[dict], tok_lo: int, tok_hi: int,
                heard: List[dict], start: float, end: float, extra: Dict) -> dict:
    expected = ' '.join(t['text'] for t in tokens[tok_lo:tok_hi + 1]) if 0 <= tok_lo <= tok_hi else ''
    anchor = tok_lo if tok_lo >= 0 else max(0, tok_hi)
    s_lo = min(anchor, len(tokens) - 1)
    while s_lo > 0 and brk(tokens[s_lo - 1]) < 2:
        s_lo -= 1
    s_hi = max(s_lo, min(max(tok_hi, anchor), len(tokens) - 1))
    while s_hi < len(tokens) - 1 and brk(tokens[s_hi]) < 2:
        s_hi += 1
    sentence = ' '.join(t['text'] for t in tokens[s_lo:s_hi + 1])
    out = {
        'kind': kind,
        'severity': severity,
        'expected': expected,
        'heard': ' '.join(w['word'] for w in heard),
        'startSec': round(start, 2),
        'endSec': round(end, 2),
        'tokenFrom': tok_lo,
        'tokenTo': tok_hi,
        'sentence': sentence,
        'sentenceTokenFrom': s_lo,
        'sentenceTokenTo': s_hi,
        'heardConf': round(sum(w['conf'] for w in heard) / len(heard), 2) if heard else None,
    }
    out.update(extra)
    return out


def split_figure_readings(tokens: List[dict], tok_lo: int, tok_hi: int, heard_words: List[str], start: float,
                          end: float, token_has_figure) -> List[dict]:
    """The number words heard for each figure of tokens tok_lo..tok_hi, when all of them can be told apart and
    every figure was said in one of its own forms. Only the figures read in a form other than the first (the
    usual cardinal) are returned: {'token', 'text', 'heard', 'startSec', 'endSec'}."""
    rem = normalize_heard_numbers(heard_words)
    found: List[dict] = []
    for t in range(tok_lo, tok_hi + 1):
        if token_has_figure(t):
            t_alts = [[w for w in alt if w not in NUMBER_NOISE] for alt in number_alternatives(tokens[t]['text'])]
        else:
            words = [A.strip_accents_lower(w) for w in A.expand_token_to_spoken_words(tokens[t]['text'])]
            if A.ALIGN_LANG == 'en':
                words = [EN_HOMOPHONES.get(w, w) for w in words]
            t_alts = [[w for w in words if is_number_word(w) and w not in NUMBER_NOISE]]
        t_alts = [a for a in t_alts if a] or [[]]
        pick = next((a for a in sorted(t_alts, key=len, reverse=True) if rem[: len(a)] == a), None)
        if pick is None:
            return []
        if token_has_figure(t) and pick and pick != t_alts[0]:
            found.append({'token': t, 'text': tokens[t]['text'], 'heard': ' '.join(pick),
                          'startSec': round(start, 3), 'endSec': round(end, 3)})
        rem = rem[len(pick):]
    return found if not rem else []


def compare_voice_with_script(raw_script: str, stt_words: List[dict], audio_dur: float) -> dict:
    tokens, atoms = A.tokenize_voiceover_script(raw_script)
    matched = A.banded_phonetic_align(atoms, stt_words)
    n_atoms = len(atoms)

    def atom_is_number(i: int) -> bool:
        w = atoms[i]['word']
        return bool(w) and (is_number_word(w) or bool(re.fullmatch(r'\d+', w)))

    def token_has_figure(t: int) -> bool:
        return bool(re.search(r'\d', tokens[t]['text']))

    # ok = heard as written; a figure word only counts as heard when it is the very same word
    ok = [False] * n_atoms
    for i in range(n_atoms):
        j = matched[i]
        if not atoms[i]['word']:
            ok[i] = True
        elif j is None:
            ok[i] = False
        elif atom_is_number(i) and atoms[i]['pkey'] != stt_words[j]['pkey']:
            ok[i] = False
        else:
            ok[i] = True

    issues: List[dict] = []
    # Figures the voice read in a form other than the usual one ("2,500" said "twenty five hundred"): the
    # subtitles write them as they are heard (user, 12/18/2026)
    readings: List[dict] = []
    words_per_sec = 2.6 if A.ALIGN_LANG == 'en' else 2.5

    def last_ok_stt(i: int) -> Optional[int]:
        while i >= 0:
            if ok[i] and matched[i] is not None:
                return matched[i]
            i -= 1
        return None

    def next_ok_stt(i: int) -> Optional[int]:
        while i < n_atoms:
            if ok[i] and matched[i] is not None:
                return matched[i]
            i += 1
        return None

    i = 0
    prev_ok_stt: Optional[int] = None
    while i < n_atoms:
        if ok[i]:
            j = matched[i]
            if j is not None:
                if prev_ok_stt is not None and j - prev_ok_stt > 1:
                    extra = stt_words[prev_ok_stt + 1 : j]
                    strong = [w for w in extra if w['conf'] >= 0.9 and len(w['pkey']) >= 2]
                    if len(strong) >= 3:
                        tok_at = atoms[i]['parentIdx']
                        issues.append(build_issue(
                            'extra', 'error' if len(strong) >= 4 else 'review', tokens, -1, tok_at, extra,
                            extra[0]['start'], extra[-1]['end'], {'reason': 'added', 'tokenFrom': tok_at, 'tokenTo': tok_at - 1},
                        ))
                prev_ok_stt = max(j, prev_ok_stt if prev_ok_stt is not None else j)
            i += 1
            continue
        r_lo = i
        while i < n_atoms and not ok[i]:
            i += 1
        r_hi = i - 1
        has_number = any(atom_is_number(k) for k in range(r_lo, r_hi + 1))
        if has_number:
            # The whole figure: every word of the written number and the number words around it
            while r_lo > 0 and (atoms[r_lo - 1]['parentIdx'] == atoms[r_lo]['parentIdx'] or atom_is_number(r_lo - 1)):
                r_lo -= 1
            while r_hi < n_atoms - 1 and (atoms[r_hi + 1]['parentIdx'] == atoms[r_hi]['parentIdx'] or atom_is_number(r_hi + 1)):
                r_hi += 1
            i = r_hi + 1
        p = last_ok_stt(r_lo - 1)
        n = next_ok_stt(r_hi + 1)
        heard_lo = (p + 1) if p is not None else 0
        heard_hi = (n - 1) if n is not None else len(stt_words) - 1
        heard = stt_words[heard_lo : heard_hi + 1] if heard_hi >= heard_lo else []
        if heard_hi >= heard_lo:
            prev_ok_stt = heard_hi if prev_ok_stt is None else max(prev_ok_stt, heard_hi)
        gap_start = stt_words[p]['end'] if p is not None else 0.0
        gap_end = stt_words[n]['start'] if n is not None else audio_dur
        run_atoms = atoms[r_lo : r_hi + 1]
        spoken_atoms = [a for a in run_atoms if a['word']]
        if not spoken_atoms:
            continue
        tok_lo = run_atoms[0]['parentIdx']
        tok_hi = run_atoms[-1]['parentIdx']
        expected_sec = len(spoken_atoms) / words_per_sec
        gap_sec = max(0.0, gap_end - gap_start)
        start = heard[0]['start'] if heard else gap_start
        end = heard[-1]['end'] if heard else gap_end
        mean_conf = (sum(w['conf'] for w in heard) / len(heard)) if heard else 0.0

        if has_number:
            alts: List[List[str]] = [[]]
            for t in range(tok_lo, tok_hi + 1):
                if token_has_figure(t):
                    t_alts = number_alternatives(tokens[t]['text'])
                else:
                    words = [A.strip_accents_lower(w) for w in A.expand_token_to_spoken_words(tokens[t]['text'])]
                    if A.ALIGN_LANG == 'en':
                        words = [EN_HOMOPHONES.get(w, w) for w in words]
                    t_alts = [[w for w in words if is_number_word(w)]]
                alts = [a + b for a in alts for b in t_alts][:256]
            heard_words = [w['word'] for w in heard]
            readings.extend(split_figure_readings(tokens, tok_lo, tok_hi, heard_words, start, end, token_has_figure))
            verdict = figures_match(alts, heard_words)
            if verdict:
                continue
            heard_nums = normalize_heard_numbers(heard_words)
            if not heard_nums:
                # Nothing recognised as a figure there: a person listens (the recognizer may have missed it)
                issues.append(build_issue('changed', 'review', tokens, tok_lo, tok_hi, heard, start, end,
                                          {'reason': 'figure-unheard'}))
                continue
            num_conf = [w['conf'] for w in heard if normalize_heard_numbers([w['word']])]
            sure = bool(num_conf) and min(num_conf) >= 0.8
            # Fewer figure words than written while there was time to say them all ("one by one" heard "one"):
            # the recognizer lost some, which only a person can tell apart from a skipped word
            if sure and any(
                len(heard_nums) < len(clean_alt)
                and gap_sec >= max(expected_sec, len(clean_alt) / words_per_sec) * 0.6
                and _is_subsequence(heard_nums, clean_alt)
                for clean_alt in ([w for w in alt if w not in NUMBER_NOISE] for alt in alts)
            ):
                sure = False
            if sure and _is_vosk_word_split(alts, heard_words):
                sure = False
            issues.append(build_issue('changed', 'error' if sure else 'review', tokens, tok_lo, tok_hi, heard,
                                      start, end, {'reason': 'figure'}))
            continue

        if not heard:
            if len(spoken_atoms) >= 3 and gap_sec < expected_sec * 0.35:
                issues.append(build_issue('missing', 'error', tokens, tok_lo, tok_hi, heard, start, end,
                                          {'reason': 'skipped'}))
            elif len(spoken_atoms) >= 4 and gap_sec < expected_sec * 0.6:
                issues.append(build_issue('missing', 'review', tokens, tok_lo, tok_hi, heard, start, end,
                                          {'reason': 'skipped'}))
            continue

        # Acronyms and code letters are spelled out by the voice; the recognizer cannot read letters back
        run_tokens = [tokens[t]['text'].strip('"\'«»()[]¡¿.,;:!?…—–“”‘’') for t in range(tok_lo, tok_hi + 1)]
        if all(
            re.fullmatch(r'[A-Z]{2,6}', t) or re.search(r'\d', t) or A.strip_accents_lower(t) in FUNCTION_WORDS
            for t in run_tokens if t
        ) and any(re.fullmatch(r'[A-Z]{2,6}', t) or re.search(r'\d', t) for t in run_tokens):
            continue
        exp_text = ' '.join(a['word'] for a in spoken_atoms)
        heard_text = ' '.join(w['word'] for w in heard)
        sim = key_similarity(''.join(a['pkey'] for a in spoken_atoms), ''.join(w['pkey'] for w in heard))
        sk = key_similarity(skeleton(exp_text), skeleton(heard_text))
        # Recognizer slips: same sounds heard as other words, a small word lost
        if sim >= 0.72 or sk >= 0.75 or (sk >= 0.5 and sim >= 0.4):
            continue
        if all(A.strip_accents_lower(a['word']) in FUNCTION_WORDS for a in spoken_atoms) and len(spoken_atoms) <= 2:
            continue
        if mean_conf < 0.8:
            continue
        severity = 'error' if (mean_conf >= 0.95 and sk < 0.3 and len(spoken_atoms) >= 3) else 'review'
        issues.append(build_issue('changed', severity, tokens, tok_lo, tok_hi, heard, start, end,
                                  {'reason': 'words', 'similarity': round(max(sim, sk), 2)}))

    matched_count = sum(1 for k in range(n_atoms) if ok[k] and atoms[k]['word'])
    spoken_total = sum(1 for a in atoms if a['word'])
    return {
        'issues': issues,
        'readings': readings,
        'tokens': [t['text'] for t in tokens],
        'matchRate': round(matched_count / max(1, spoken_total), 4),
        'scriptWords': spoken_total,
        'heardWords': len(stt_words),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description='Huellas Master voice-vs-script check (Vosk)')
    parser.add_argument('--audio', required=True)
    parser.add_argument('--script-file', required=True)
    parser.add_argument('--model-dir', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--language', default='es', choices=['es', 'en'])
    parser.add_argument('--stt-cache', default='')
    args = parser.parse_args()
    A.ALIGN_LANG = args.language
    t0 = time.time()
    try:
        with open(args.script_file, 'r', encoding='utf-8') as f:
            raw_script = f.read()
        st = os.stat(args.audio)
        audio_key = f'{st.st_size}:{int(st.st_mtime)}:{args.language}'
        stt_words = None
        audio_dur = 0.0
        if args.stt_cache and os.path.exists(args.stt_cache):
            try:
                with open(args.stt_cache, 'r', encoding='utf-8') as f:
                    cached = json.load(f)
                if cached.get('audioKey') == audio_key and isinstance(cached.get('words'), list):
                    stt_words = cached['words']
                    audio_dur = float(cached.get('audioDurationSec') or 0)
            except Exception:
                stt_words = None
        if stt_words is None:
            pcm = A.decode_audio_pcm16(args.audio)
            audio_dur = round((len(pcm) / 2) / A.SAMPLE_RATE, 3)
            stt_words = A.run_vosk_asr(pcm, args.model_dir)
            if args.stt_cache:
                tmp = f'{args.stt_cache}.tmp.{os.getpid()}'
                with open(tmp, 'w', encoding='utf-8') as f:
                    json.dump({'audioKey': audio_key, 'audioDurationSec': audio_dur, 'words': stt_words}, f)
                os.replace(tmp, args.stt_cache)
        for w in stt_words:
            w['pkey'] = A.phonetic_key(w['word'])
        result = compare_voice_with_script(raw_script, stt_words, audio_dur)
        result['audioDurationSec'] = audio_dur
        result['elapsedSec'] = round(time.time() - t0, 2)
        tmp_out = f'{args.output}.tmp.{os.getpid()}'
        with open(tmp_out, 'w', encoding='utf-8') as f:
            json.dump(result, f, ensure_ascii=False)
        os.replace(tmp_out, args.output)
        print(json.dumps({'ok': True, 'issues': len(result['issues']), 'matchRate': result['matchRate'],
                          'elapsedSec': result['elapsedSec']}))
        return 0
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
