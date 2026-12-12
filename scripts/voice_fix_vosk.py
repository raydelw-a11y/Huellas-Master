#!/usr/bin/env python3
"""
Re-recorded phrase splice for Huellas Master (12/11/2026): what was done by hand on Video 34 (clip 37, the voice
said 1969 instead of 1973), as a tool the page runs behind the "Corregir frase" button.

Given the master voice, the script, the heard words of the master (stt cache written by voice_check_vosk.py),
one issue of the voice check, and a new TTS take of the surrounding text, it:
  1. finds the clause of the master that holds the issue (between two pauses of the voice),
  2. finds that same clause in the new take (Vosk again on the take) and checks the take says it as written,
  3. stretches the new clause to the exact length of the old one and matches its loudness,
  4. writes the whole voice with the clause replaced (same length to the sample: nothing after it moves)
     and two short previews (before / after) to listen to.
Nothing is replaced in the documentary here: the server does that only after the producer approves.

Usage: voice_fix_vosk.py --master M.wav --script-file S.txt --stt-cache C.json --issue-json I.json
       --take T.wav --take-text-file TT.txt --model-dir MD --language en --out-dir OUT
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import wave
from typing import List, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import align_voiceover_vosk as A  # noqa: E402
import voice_check_vosk as V  # noqa: E402

PREVIEW_PAD_SEC = 3.5


def clause_bounds(tokens: List[dict], tok_from: int, tok_to: int) -> Tuple[int, int]:
    """Token range of the clause (between commas / sentence ends) that holds tokens tok_from..tok_to."""
    lo = max(0, tok_from)
    while lo > 0 and V.brk(tokens[lo - 1]) < 1:
        lo -= 1
    hi = max(lo, tok_to)
    while hi < len(tokens) - 1 and V.brk(tokens[hi]) < 1:
        hi += 1
    return lo, hi


def token_times(tokens: List[dict], atoms: List[dict], matched: List[Optional[int]], stt: List[dict],
                t_lo: int, t_hi: int) -> Tuple[Optional[float], Optional[float]]:
    """Start of the first heard word and end of the last heard word of tokens t_lo..t_hi (None if unheard)."""
    starts = [stt[matched[i]]['start'] for i, a in enumerate(atoms)
              if matched[i] is not None and t_lo <= a['parentIdx'] <= t_hi]
    ends = [stt[matched[i]]['end'] for i, a in enumerate(atoms)
            if matched[i] is not None and t_lo <= a['parentIdx'] <= t_hi]
    return (min(starts) if starts else None, max(ends) if ends else None)


def neighbour_end(atoms, matched, stt, tok_before: int) -> Optional[float]:
    ends = [stt[matched[i]]['end'] for i, a in enumerate(atoms) if matched[i] is not None and a['parentIdx'] <= tok_before]
    return max(ends) if ends else None


def neighbour_start(atoms, matched, stt, tok_after: int) -> Optional[float]:
    starts = [stt[matched[i]]['start'] for i, a in enumerate(atoms) if matched[i] is not None and a['parentIdx'] >= tok_after]
    return min(starts) if starts else None


def snap_to_silence(t: float, silences: List[Tuple[float, float]], side: str, limit: float = 0.45) -> float:
    """Moves a cut to the pause next to it: a start goes to the end of the pause before, an end to the start of the pause after."""
    best = None
    for s, e in silences:
        # A soft first or last sound ("five", "has") reads as quiet: never cut inside the heard word itself
        if side == 'start':
            if s - 0.05 <= t <= e + limit or (e <= t and t - e <= limit):
                cand = min(e - 0.03, t - 0.04) if s <= t else e - 0.03
                cand = max(cand, s + 0.02)
                if best is None or abs(cand - t) < abs(best - t):
                    best = cand
        else:
            if s - limit <= t <= e + 0.05 or (s >= t and s - t <= limit):
                cand = max(s + 0.03, t + 0.04) if t <= e else s + 0.03
                cand = min(cand, e - 0.02)
                if best is None or abs(cand - t) < abs(best - t):
                    best = cand
    return best if best is not None else t


def read_wav_mono16(path: str) -> Tuple[bytes, int]:
    with wave.open(path, 'rb') as w:
        if w.getsampwidth() != 2 or w.getnchannels() != 1:
            raise RuntimeError('The master voice WAV must be 16-bit mono.')
        return w.readframes(w.getnframes()), w.getframerate()


def ffmpeg_to_wav(src: str, dst: str, rate: int, start: float = 0.0, dur: float = 0.0, af: str = '') -> None:
    cmd = [A.resolve_ffmpeg_bin(), '-v', 'error', '-nostdin', '-y']
    if start > 0:
        cmd += ['-ss', f'{start:.4f}']
    if dur > 0:
        cmd += ['-t', f'{dur:.4f}']
    cmd += ['-i', src]
    if af:
        cmd += ['-af', af]
    cmd += ['-ac', '1', '-ar', str(rate), '-c:a', 'pcm_s16le', dst]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.decode('utf-8', 'replace').strip() or 'ffmpeg failed')


def speech_rms_db(pcm16k: bytes, start: float, end: float) -> float:
    import math
    seg = pcm16k[int(start * A.SAMPLE_RATE) * 2: int(end * A.SAMPLE_RATE) * 2]
    rms, speech, _, _ = A.compute_rms_and_silences(seg) if seg else ([], [], [], 0)
    vals = [r for r, sp in zip(rms, speech) if sp]
    if not vals:
        return -60.0
    mean_sq = sum(v * v for v in vals) / len(vals)
    return 10 * math.log10(max(mean_sq, 1e-12))


def atempo_chain(ratio: float) -> str:
    parts = []
    r = ratio
    while r > 2.0:
        parts.append('atempo=2.0')
        r /= 2.0
    while r < 0.5:
        parts.append('atempo=0.5')
        r /= 0.5
    parts.append(f'atempo={r:.5f}')
    return ','.join(parts)


def plan_take(raw_script: str, issue: dict) -> dict:
    """Text to send to the voice for one issue: the sentence before (so the take starts in the same tone),
    then the sentence of the issue up to the end of its clause, then the next clause (so the clause does not
    end with a closing tone it did not have)."""
    tokens, _ = A.tokenize_voiceover_script(raw_script)
    tok_from = int(issue.get('tokenFrom', -1))
    tok_to = int(issue.get('tokenTo', -1))
    if tok_from < 0:
        tok_from = max(0, tok_to)
    if tok_to < tok_from:
        tok_to = tok_from
    c_lo, c_hi = clause_bounds(tokens, tok_from, tok_to)
    s_lo = c_lo
    while s_lo > 0 and V.brk(tokens[s_lo - 1]) < 2:
        s_lo -= 1
    p_lo = s_lo
    if p_lo > 0:
        p_lo -= 1
        while p_lo > 0 and V.brk(tokens[p_lo - 1]) < 2:
            p_lo -= 1
    n_hi = c_hi
    if V.brk(tokens[c_hi]) < 2 and c_hi < len(tokens) - 1:
        n_hi = c_hi + 1
        while n_hi < len(tokens) - 1 and V.brk(tokens[n_hi]) < 1:
            n_hi += 1
    take_text = ' '.join(t['text'] for t in tokens[p_lo:n_hi + 1])
    return {
        'ok': True,
        'takeText': take_text,
        'clauseText': ' '.join(t['text'] for t in tokens[c_lo:c_hi + 1]),
        'clauseTokenFrom': c_lo,
        'clauseTokenTo': c_hi,
    }


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] == 'plan':
        pp = argparse.ArgumentParser()
        pp.add_argument('cmd')
        pp.add_argument('--script-file', required=True)
        pp.add_argument('--issue-json', required=True)
        pp.add_argument('--language', default='es', choices=['es', 'en'])
        pa = pp.parse_args()
        A.ALIGN_LANG = pa.language
        try:
            with open(pa.script_file, 'r', encoding='utf-8') as f:
                raw = f.read()
            with open(pa.issue_json, 'r', encoding='utf-8') as f:
                iss = json.load(f)
            print(json.dumps(plan_take(raw, iss), ensure_ascii=False))
            return 0
        except Exception as exc:
            print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False), file=sys.stderr)
            return 1
    ap = argparse.ArgumentParser()
    ap.add_argument('--master', required=True)
    ap.add_argument('--script-file', required=True)
    ap.add_argument('--stt-cache', required=True)
    ap.add_argument('--issue-json', required=True)
    ap.add_argument('--take', required=True)
    ap.add_argument('--take-text-file', required=True)
    ap.add_argument('--model-dir', required=True)
    ap.add_argument('--language', default='es', choices=['es', 'en'])
    ap.add_argument('--out-dir', required=True)
    args = ap.parse_args()
    A.ALIGN_LANG = args.language
    try:
        os.makedirs(args.out_dir, exist_ok=True)
        with open(args.script_file, 'r', encoding='utf-8') as f:
            raw_script = f.read()
        with open(args.issue_json, 'r', encoding='utf-8') as f:
            issue = json.load(f)
        with open(args.stt_cache, 'r', encoding='utf-8') as f:
            master_stt = json.load(f)['words']
        for w in master_stt:
            w['pkey'] = A.phonetic_key(w['word'])
        with open(args.take_text_file, 'r', encoding='utf-8') as f:
            take_text = f.read()

        # 1) The clause in the master voice
        tokens, atoms = A.tokenize_voiceover_script(raw_script)
        matched = A.banded_phonetic_align(atoms, master_stt)
        tok_from = int(issue.get('tokenFrom', -1))
        tok_to = int(issue.get('tokenTo', -1))
        if tok_from < 0:
            tok_from = max(0, tok_to)
        if tok_to < tok_from:
            tok_to = tok_from
        c_lo, c_hi = clause_bounds(tokens, tok_from, tok_to)
        clause_text = ' '.join(t['text'] for t in tokens[c_lo:c_hi + 1])
        m_pcm = A.decode_audio_pcm16(args.master)
        _, _, m_sil, _ = A.compute_rms_and_silences(m_pcm)
        prev_end = neighbour_end(atoms, matched, master_stt, c_lo - 1)
        next_start = neighbour_start(atoms, matched, master_stt, c_hi + 1)
        c_start, c_end = token_times(tokens, atoms, matched, master_stt, c_lo, c_hi)
        if c_start is None:
            c_start = prev_end if prev_end is not None else 0.0
        if c_end is None:
            c_end = next_start if next_start is not None else c_start + 1.0
        if prev_end is not None:
            c_start = max(min(c_start, c_start), prev_end)
        m_start = snap_to_silence(c_start, m_sil, 'start')
        m_end = snap_to_silence(c_end, m_sil, 'end')
        if prev_end is not None:
            m_start = max(m_start, prev_end + 0.02)
        if next_start is not None:
            m_end = min(m_end, next_start - 0.02)
        if m_end - m_start < 0.3:
            raise RuntimeError('No se pudo aislar la frase en la voz grabada.')

        # 2) The same clause in the new take
        take_pcm = A.decode_audio_pcm16(args.take)
        take_dur = (len(take_pcm) / 2) / A.SAMPLE_RATE
        _, _, t_sil, _ = A.compute_rms_and_silences(take_pcm)
        take_stt = A.run_vosk_asr(take_pcm, args.model_dir)
        t_tokens, t_atoms = A.tokenize_voiceover_script(take_text)
        t_matched = A.banded_phonetic_align(t_atoms, take_stt)
        # The clause is the last occurrence of its words in the take text (the take starts with context)
        clause_words = [t['text'] for t in tokens[c_lo:c_hi + 1]]
        t_texts = [t['text'] for t in t_tokens]
        t_lo = -1
        for k in range(len(t_texts) - len(clause_words), -1, -1):
            if t_texts[k:k + len(clause_words)] == clause_words:
                t_lo = k
                break
        if t_lo < 0:
            raise RuntimeError('La frase no está en el texto de la toma nueva.')
        t_hi = t_lo + len(clause_words) - 1
        ts, te = token_times(t_tokens, t_atoms, t_matched, take_stt, t_lo, t_hi)
        t_prev_end = neighbour_end(t_atoms, t_matched, take_stt, t_lo - 1)
        t_next_start = neighbour_start(t_atoms, t_matched, take_stt, t_hi + 1)
        if ts is None or te is None:
            raise RuntimeError('No se oye la frase en la toma nueva.')
        n_start = snap_to_silence(ts, t_sil, 'start')
        n_end = snap_to_silence(te, t_sil, 'end') if t_next_start is not None else min(take_dur, te + 0.12)
        if t_prev_end is not None:
            n_start = max(n_start, t_prev_end + 0.02)
        if t_next_start is not None:
            n_end = min(n_end, t_next_start - 0.02)

        # Does the take say the clause as written?
        clause_check = V.compare_voice_with_script(
            clause_text,
            [w for w in take_stt if w['start'] >= n_start - 0.1 and w['end'] <= n_end + 0.1],
            n_end - n_start,
        )
        take_errors = [i for i in clause_check['issues'] if i['severity'] == 'error']
        heard_in_take = ' '.join(w['word'] for w in take_stt if w['start'] >= n_start - 0.1 and w['end'] <= n_end + 0.1)

        # 3) Stretch and loudness
        old_len = m_end - m_start
        new_len = n_end - n_start
        ratio = new_len / old_len
        if ratio < 0.72 or ratio > 1.38:
            raise RuntimeError(
                f'La frase nueva dura {new_len:.2f} s y la grabada {old_len:.2f} s: demasiado distinta para encajarla sin que se note.'
            )
        gain_db = speech_rms_db(m_pcm, m_start, m_end) - speech_rms_db(take_pcm, n_start, n_end)
        gain_db = max(-9.0, min(9.0, gain_db))

        master_bytes, rate = read_wav_mono16(args.master)
        piece_wav = os.path.join(args.out_dir, 'piece.wav')
        ffmpeg_to_wav(
            args.take, piece_wav, rate, start=n_start, dur=new_len,
            af=f'{atempo_chain(ratio)},volume={gain_db:.2f}dB,afade=t=in:d=0.012,areverse,afade=t=in:d=0.018,areverse',
        )
        piece_bytes, _ = read_wav_mono16(piece_wav)

        # 4) Splice, same length to the sample
        s = int(round(m_start * rate)) * 2
        e = int(round(m_end * rate)) * 2
        target = e - s
        piece_bytes = piece_bytes[:target] if len(piece_bytes) >= target else piece_bytes + b'\x00' * (target - len(piece_bytes))
        patched = master_bytes[:s] + piece_bytes + master_bytes[e:]
        out_wav = os.path.join(args.out_dir, 'patched.wav')
        with wave.open(out_wav, 'wb') as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(patched)

        pv_start = max(0.0, m_start - PREVIEW_PAD_SEC)
        pv_dur = (m_end + PREVIEW_PAD_SEC) - pv_start
        for name, src in (('before', args.master), ('after', out_wav)):
            cmd = [A.resolve_ffmpeg_bin(), '-v', 'error', '-nostdin', '-y', '-ss', f'{pv_start:.3f}', '-t', f'{pv_dur:.3f}',
                   '-i', src, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', os.path.join(args.out_dir, f'{name}.mp3')]
            subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

        result = {
            'ok': True,
            'clauseText': clause_text,
            'masterStartSec': round(m_start, 3),
            'masterEndSec': round(m_end, 3),
            'takeStartSec': round(n_start, 3),
            'takeEndSec': round(n_end, 3),
            'stretchRatio': round(ratio, 4),
            'gainDb': round(gain_db, 2),
            'heardInTake': heard_in_take,
            'takeSaysIt': len(take_errors) == 0,
            'takeIssues': take_errors,
            'previewStartSec': round(pv_start, 3),
        }
        with open(os.path.join(args.out_dir, 'result.json'), 'w', encoding='utf-8') as f:
            json.dump(result, f, ensure_ascii=False)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
