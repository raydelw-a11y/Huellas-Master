#!/usr/bin/env python3
"""Says whether each WAV (16 kHz mono) has intelligible speech: words heard and their mean confidence.

Used for the own sound of a documentary's scenes: a generated clip sometimes carries a voice reading the
narration, which in a viral clip is heard behind the real narrator. Prints one JSON list on stdout:
[{"file": ..., "words": n, "conf": 0..1, "text": "first words"}]
"""
import argparse
import json
import sys
import wave

from vosk import KaldiRecognizer, Model, SetLogLevel


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("wavs", nargs="+")
    args = ap.parse_args()
    SetLogLevel(-1)
    model = Model(args.model_dir)
    out = []
    for path in args.wavs:
        words = []
        try:
            wf = wave.open(path, "rb")
            rec = KaldiRecognizer(model, wf.getframerate())
            rec.SetWords(True)
            while True:
                data = wf.readframes(4000)
                if not data:
                    break
                if rec.AcceptWaveform(data):
                    words += json.loads(rec.Result()).get("result", [])
            words += json.loads(rec.FinalResult()).get("result", [])
            wf.close()
        except Exception as e:  # an unreadable file is reported, the rest go on
            out.append({"file": path, "error": str(e)})
            continue
        conf = sum(float(w.get("conf", 0)) for w in words) / len(words) if words else 0.0
        out.append(
            {
                "file": path,
                "words": len(words),
                "conf": round(conf, 3),
                "text": " ".join(str(w.get("word", "")) for w in words[:14]),
            }
        )
    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
