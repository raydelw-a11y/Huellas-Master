// English ordinals 1-31 (especially 13-19 and 21-31) and EN_HOMOPHONES alignment in scripts/voice_check_vosk.py.
// Run: npx tsx --test tests/voiceCheckOrdinals.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { spellOutCaptionTextNumbers } from '../src/utils/viralClipCuts';

const ROOT = process.cwd();
const SCRIPTS_DIR = path.join(ROOT, 'scripts');

function runPy(code: string): any {
  const out = execFileSync('python3', ['-c', code], {
    cwd: ROOT,
    env: { ...process.env, PYTHONPATH: SCRIPTS_DIR },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('EN_ORDINALS covers every day 1..31 and every ordinal word is recognised by is_number_word', () => {
  const res = runPy(`
import json
import align_voiceover_vosk as A
import voice_check_vosk as V

A.ALIGN_LANG = 'en'
expected_21_31 = {
    21: ['twenty', 'first'],
    22: ['twenty', 'second'],
    23: ['twenty', 'third'],
    24: ['twenty', 'fourth'],
    25: ['twenty', 'fifth'],
    26: ['twenty', 'sixth'],
    27: ['twenty', 'seventh'],
    28: ['twenty', 'eighth'],
    29: ['twenty', 'ninth'],
    30: ['thirtieth'],
    31: ['thirty', 'first'],
}
missing_days = [d for d in range(1, 32) if d not in V.EN_ORDINALS]
wrong_21_31 = {d: V.EN_ORDINALS.get(d) for d, exp in expected_21_31.items() if V.EN_ORDINALS.get(d) != exp}
unrecognised = [
    (d, w)
    for d in range(1, 32)
    for w in V.EN_ORDINALS[d]
    if not V.is_number_word(w)
]
print(json.dumps({'missing_days': missing_days, 'wrong_21_31': wrong_21_31, 'unrecognised': unrecognised}))
`);
  assert.deepEqual(res.missing_days, []);
  assert.deepEqual(res.wrong_21_31, {});
  assert.deepEqual(res.unrecognised, []);
});

test('number_alternatives & figures_match accept English date ordinals 1..31, explicit suffixes, and reject wrong numbers or >31 bare ordinals', () => {
  const res = runPy(`
import json
import align_voiceover_vosk as A
import voice_check_vosk as V

A.ALIGN_LANG = 'en'
# Every day 1..31 as a bare date figure ("28,") must match its spoken ordinal
day_failures = []
for d in range(1, 32):
    alts = V.number_alternatives(f'{d},')
    if V.figures_match(alts, V.EN_ORDINALS[d]) != 'exact':
        day_failures.append((d, alts, V.EN_ORDINALS[d]))

# Explicit ordinal suffixes put the ordinal first (index 0) and support >31 too
ord_checks = {
    '21st': V.number_alternatives('21st')[0],
    '22nd': V.number_alternatives('22nd')[0],
    '23rd': V.number_alternatives('23rd')[0],
    '31st': V.number_alternatives('31st')[0],
    '42nd': V.number_alternatives('42nd')[0],
    '100th': V.number_alternatives('100th')[0],
    '21st-century': V.number_alternatives('21st-century')[0],
}

# Negative guards: 32 is NOT a calendar day, so bare "32" must NOT match "thirty second"
bare_32_match = V.figures_match(V.number_alternatives('32'), ['thirty', 'second'])
wrong_day_match = V.figures_match(V.number_alternatives('28,'), ['twenty', 'seventh'])
wrong_year_match = V.figures_match(V.number_alternatives('1973'), ['nineteen', 'sixty', 'nine'])

# Spanish mode regression: 1 accepts "primero", 28 only accepts cardinal "veintiocho"
A.ALIGN_LANG = 'es'
es_1_primero = V.figures_match(V.number_alternatives('1'), ['primero'])
es_28_ok = V.figures_match(V.number_alternatives('28'), ['veintiocho'])
es_28_wrong = V.figures_match(V.number_alternatives('28'), ['veintisiete'])

print(json.dumps({
    'day_failures': day_failures,
    'ord_checks': ord_checks,
    'bare_32_match': bare_32_match,
    'wrong_day_match': wrong_day_match,
    'wrong_year_match': wrong_year_match,
    'es_1_primero': es_1_primero,
    'es_28_ok': es_28_ok,
    'es_28_wrong': es_28_wrong,
}))
`);
  assert.deepEqual(res.day_failures, []);
  assert.deepEqual(res.ord_checks, {
    '21st': ['twenty', 'first'],
    '22nd': ['twenty', 'second'],
    '23rd': ['twenty', 'third'],
    '31st': ['thirty', 'first'],
    '42nd': ['forty', 'second'],
    '100th': ['one', 'hundredth'],
    '21st-century': ['twenty', 'first'],
  });
  assert.equal(res.bare_32_match, '');
  assert.equal(res.wrong_day_match, '');
  assert.equal(res.wrong_year_match, '');
  assert.equal(res.es_1_primero, 'exact');
  assert.equal(res.es_28_ok, 'exact');
  assert.equal(res.es_28_wrong, '');
});

test('compare_voice_with_script clears Video 36 ordinal/date false positives while still flagging real date/year errors', () => {
  const res = runPy(`
import json
import align_voiceover_vosk as A
import voice_check_vosk as V

A.ALIGN_LANG = 'en'

def mk_stt(words_list):
    out = []
    t = 0.0
    for w in words_list:
        out.append({'word': w, 'pkey': A.phonetic_key(w), 'start': round(t, 2), 'end': round(t + 0.3, 2), 'conf': 1.0})
        t += 0.35
    return out, t

# Clean passage containing days 13, 21, 22, 24..26, 28, 29, 31 spoken as ordinals + "to" range
script_ok = (
    'On November 28, 1720, the trial opened in Spanish Town. '
    'From July 24 to 26, 1718, ships sailed past Nassau. '
    'Between October 22 to October 31, 1720, records note October 13 and December 21, 1721, '
    'plus December 29, 1733.'
)
heard_ok = (
    'on november twenty eighth seventeen twenty the trial opened in spanish town '
    'from july twenty fourth to twenty sixth seventeen eighteen ships sailed past nassau '
    'between october twenty second too october thirty first seventeen twenty records note october thirteenth and december twenty first seventeen twenty one '
    'plus december twenty ninth seventeen thirty three'
).split()
stt_ok, dur_ok = mk_stt(heard_ok)
rep_ok = V.compare_voice_with_script(script_ok, stt_ok, dur_ok)

# Real error passage: narrator says 27th instead of 28th, and 1969 instead of 1973
script_bad = 'On November 28, 1720, the judge spoke, and in 1973 the archive opened.'
heard_bad = 'on november twenty seventh seventeen twenty the judge spoke and in nineteen sixty nine the archive opened'.split()
stt_bad, dur_bad = mk_stt(heard_bad)
rep_bad = V.compare_voice_with_script(script_bad, stt_bad, dur_bad)

print(json.dumps({
    'ok_issues': rep_ok['issues'],
    'bad_errors': [(i['severity'], i['reason'], i['expected'], i['heard']) for i in rep_bad['issues']],
}))
`);
  assert.deepEqual(res.ok_issues, []);
  assert.equal(res.bad_errors.length, 2);
  assert.equal(res.bad_errors[0][0], 'error');
  assert.equal(res.bad_errors[0][1], 'figure');
  assert.match(res.bad_errors[0][2], /28/);
  assert.equal(res.bad_errors[1][0], 'error');
  assert.equal(res.bad_errors[1][1], 'figure');
  assert.match(res.bad_errors[1][2], /1973/);
});

test('number_alternatives & TEEN_TY handle multi-group suffixes, hundredth/millionth, hyphenated ranges, single-digit errors, and Vosk word splits', () => {
  const res = runPy(`
import json
import align_voiceover_vosk as A
import voice_check_vosk as V

A.ALIGN_LANG = 'en'

def mk_stt(words_list):
    out = []
    t = 0.0
    for w in words_list:
        out.append({'word': w, 'pkey': A.phonetic_key(w), 'start': round(t, 2), 'end': round(t + 0.3, 2), 'conf': 1.0})
        t += 0.35
    return out, t

# Multi-group ordinal suffix must only promote the suffixed group, not earlier bare numbers
alts_21_21st = V.number_alternatives('21-21st')[0]

# Bare hundredth / thousandth / millionth variants + millionth/billionth in EN_NUMBER_WORDS
scale_ords = {
    '100th_bare': V.figures_match(V.number_alternatives('100th'), ['hundredth']),
    '100th_one': V.figures_match(V.number_alternatives('100th'), ['one', 'hundredth']),
    '1000th_bare': V.figures_match(V.number_alternatives('1,000th'), ['thousandth']),
    '1m_one': V.figures_match(V.number_alternatives('1,000,000th'), ['one', 'millionth']),
    '1m_bare': V.figures_match(V.number_alternatives('1,000,000th'), ['millionth']),
    'billionth_word': V.is_number_word('billionth'),
}

# Hyphenated ranges with homophone connectors preserve order
hyphen_ranges = {
    '24-to-26': V.figures_match(V.number_alternatives('24-to-26'), ['twenty', 'fourth', 'to', 'twenty', 'sixth']),
    '21st-to-25th': V.figures_match(V.number_alternatives('21st-to-25th'), ['twenty', 'first', 'to', 'twenty', 'fifth']),
    '10-to-1': V.figures_match(V.number_alternatives('10-to-1'), ['ten', 'to', 'one']),
    '0th': V.figures_match(V.number_alternatives('0th'), ['zero']),
    '193_spoken': V.figures_match(V.number_alternatives('193.'), ['one', 'ninety', 'three']),
}

# TEEN_TY still softens 17/70 while NO LONGER swallowing real errors like 14->4, 16->6, 17->7, 19->9, 1730->730
teen_ty = {
    '17_70_soft': V.figures_match(V.number_alternatives('17'), ['seventy']),
    '14_4_reject': V.figures_match(V.number_alternatives('14'), ['four']),
    '16_6_reject': V.figures_match(V.number_alternatives('16'), ['six']),
    '17_7_reject': V.figures_match(V.number_alternatives('17'), ['seven']),
    '19_9_reject': V.figures_match(V.number_alternatives('19'), ['nine']),
    '1730_730_reject': V.figures_match(V.number_alternatives('1730'), ['seven', 'thirty']),
    '1930_930_reject': V.figures_match(V.number_alternatives('1930'), ['nine', 'thirty']),
}

# Vosk split-word ("seventeen" -> "seven dean") downgrades to review (not silent pass, not false error),
# whereas a real narrator error ("1730" -> "seven thirty") remains a hard error.
stt_split, dur_split = mk_stt('the era ran from sixteen eighty to seven dean thirty in port'.split())
rep_split = V.compare_voice_with_script('The era ran from 1680 to 1730 in port.', stt_split, dur_split)

stt_err, dur_err = mk_stt('the era ran from sixteen eighty to seven thirty in port'.split())
rep_err = V.compare_voice_with_script('The era ran from 1680 to 1730 in port.', stt_err, dur_err)

print(json.dumps({
    'alts_21_21st': alts_21_21st,
    'scale_ords': scale_ords,
    'hyphen_ranges': hyphen_ranges,
    'teen_ty': teen_ty,
    'split_issues': [(i['severity'], i['reason']) for i in rep_split['issues']],
    'err_issues': [(i['severity'], i['reason']) for i in rep_err['issues']],
}))
`);
  assert.deepEqual(res.alts_21_21st, ['twenty', 'one', 'twenty', 'first']);
  assert.deepEqual(res.scale_ords, {
    '100th_bare': 'exact',
    '100th_one': 'exact',
    '1000th_bare': 'exact',
    '1m_one': 'exact',
    '1m_bare': 'exact',
    billionth_word: true,
  });
  assert.deepEqual(res.hyphen_ranges, {
    '24-to-26': 'exact',
    '21st-to-25th': 'exact',
    '10-to-1': 'exact',
    '0th': 'exact',
    '193_spoken': 'exact',
  });
  assert.deepEqual(res.teen_ty, {
    '17_70_soft': 'soft',
    '14_4_reject': '',
    '16_6_reject': '',
    '17_7_reject': '',
    '19_9_reject': '',
    '1730_730_reject': '',
    '1930_930_reject': '',
  });
  assert.deepEqual(res.split_issues, [['review', 'figure']]);
  assert.deepEqual(res.err_issues, [['error', 'figure']]);
});

test('viralClipCuts caption spelling hyphenates compound heard ordinals and keeps date-range days in digits', () => {
  // Video 36 sentence: "July 24 to 26, 1718" keeps BOTH days in digits
  const rangeOut = spellOutCaptionTextNumbers('Rogers arrived July 24 to 26, 1718 in Nassau.', 'en', {
    heard: [
      { text: '24', heard: 'twenty fourth' },
      { text: '26,', heard: 'twenty sixth' },
      { text: '1718', heard: 'seventeen eighteen' },
    ],
    heardKnown: true,
  });
  assert.equal(rangeOut, 'Rogers arrived July 24 to 26, 1718 in Nassau.');

  // Non-date bare number read as compound ordinal must be hyphenated ("twenty-eighth", not "twenty eighth")
  const bareOrdOut = spellOutCaptionTextNumbers('They sailed on the 28, before dawn.', 'en', {
    heard: [{ text: '28,', heard: 'twenty eighth' }],
    heardKnown: true,
  });
  assert.equal(bareOrdOut, 'They sailed on the twenty-eighth, before dawn.');
});
