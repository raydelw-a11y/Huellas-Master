#!/usr/bin/env python3
"""Words of a recording with their times, in any language Vosk has a model for (12/07/2026).

Used by server/langVersions.ts to cut a take of a translated voice back into its paragraphs: the server knows the
text, and the words heard (with when they end) tell where each sentence ends. Prints JSON:
{"words": [{"w": "...", "s": 1.23, "e": 1.56}, ...]}

Usage: python vosk_words.py --audio take.wav --model-dir ~/.huellas-runtime/models/vosk-model-small-pt-0.3 --ffmpeg /path/ffmpeg
"""
import argparse
import json
import subprocess
import sys

SAMPLE_RATE = 16000


def decode(audio: str, ffmpeg: str) -> bytes:
    return subprocess.run(
        [ffmpeg, '-loglevel', 'error', '-i', audio, '-ac', '1', '-ar', str(SAMPLE_RATE), '-f', 's16le', '-'],
        check=True,
        stdout=subprocess.PIPE,
    ).stdout


def words(pcm: bytes, model_dir: str) -> list:
    import vosk

    vosk.SetLogLevel(-1)
    rec = vosk.KaldiRecognizer(vosk.Model(model_dir), SAMPLE_RATE)
    rec.SetWords(True)
    out = []

    def take(res: str) -> None:
        for w in json.loads(res).get('result', []) or []:
            txt = str(w.get('word', '')).strip()
            if txt and txt != '[unk]':
                out.append({'w': txt, 's': round(float(w['start']), 3), 'e': round(float(w['end']), 3)})

    step = 16000  # half a second
    for i in range(0, len(pcm), step):
        if rec.AcceptWaveform(pcm[i : i + step]):
            take(rec.Result())
    take(rec.FinalResult())
    out.sort(key=lambda x: (x['s'], x['e']))
    return out


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument('--audio', required=True)
    p.add_argument('--model-dir', required=True)
    p.add_argument('--ffmpeg', default='ffmpeg')
    a = p.parse_args()
    try:
        print(json.dumps({'words': words(decode(a.audio, a.ffmpeg), a.model_dir)}, ensure_ascii=False))
        return 0
    except Exception as e:  # the server falls back to the silences
        print(json.dumps({'error': str(e)}), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
