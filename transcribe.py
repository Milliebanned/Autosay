#!/usr/bin/env python3
"""Transcribe an audio/video file with faster-whisper and split it into caption chunks.

Run by AutoCaptions.jsx inside After Effects, in the background. Progress is written
continuously to <output>.status so the panel can poll it and stay responsive; the
captions land in <output> (JSON) plus an .srt alongside it.
"""
import argparse
import json
import os
import re
import sys
import traceback

SENTENCE_END = re.compile(r"[.!?…]$")
CLAUSE_END = re.compile(r"[,;:]$")

STATUS_PATH = None


def status(stage, message, percent=None, **extra):
    """Write the current stage atomically, so a polling reader never sees half a file."""
    if not STATUS_PATH:
        return
    payload = {"stage": stage, "message": message, "percent": percent, "pid": os.getpid()}
    payload.update(extra)
    tmp = STATUS_PATH + ".part"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        os.replace(tmp, STATUS_PATH)
    except Exception:
        pass  # progress reporting must never break the run


def chunk_words(words, max_chars, max_words, max_duration, max_gap):
    """Group word timings into readable caption chunks."""
    chunks, cur = [], []

    def flush():
        if cur:
            text = "".join(w["word"] for w in cur).strip()
            chunks.append({"start": cur[0]["start"], "end": cur[-1]["end"], "text": text,
                           "words": [dict(w, word=w["word"].strip()) for w in cur]})
            cur.clear()

    for w in words:
        if cur:
            candidate = ("".join(x["word"] for x in cur) + w["word"]).strip()
            too_long = len(candidate) > max_chars or len(cur) >= max_words
            too_slow = w["end"] - cur[0]["start"] > max_duration
            gap = w["start"] - cur[-1]["end"] > max_gap
            if too_long or too_slow or gap:
                flush()
        cur.append(w)
        word = w["word"].strip()
        if SENTENCE_END.search(word):
            flush()
        elif CLAUSE_END.search(word) and len("".join(x["word"] for x in cur).strip()) >= max_chars * 0.6:
            flush()
    flush()
    return chunks


def srt_time(t):
    ms = int(round(t * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02}:{m:02}:{s:02},{ms:03}"


def write_srt(chunks, path):
    with open(path, "w", encoding="utf-8") as f:
        for i, c in enumerate(chunks, 1):
            f.write(f"{i}\n{srt_time(c['start'])} --> {srt_time(c['end'])}\n{c['text']}\n\n")


def model_is_cached(name):
    """True if this model is already downloaded, so we can warn when one is not.

    A plain size name like "small" resolves to the repo Systran/faster-whisper-small,
    which the HF cache stores as models--Systran--faster-whisper-small.
    """
    if os.path.isdir(name):
        return True
    hub = os.path.join(os.environ.get("HF_HOME", os.path.expanduser("~/.cache/huggingface")), "hub")
    repo = name if "/" in name else "Systran/faster-whisper-" + name
    wanted = "models--" + repo.replace("/", "--")
    try:
        return wanted in os.listdir(hub)
    except OSError:
        return False


def friendly_error(exc, model):
    """Turn the errors people actually hit into something actionable."""
    name, text = type(exc).__name__, str(exc)
    low = text.lower()
    if "localentrynotfound" in name.lower() or "connecterror" in low or "connection" in low:
        return ("The '%s' model isn't downloaded yet and it couldn't be fetched - no internet "
                "connection.\n\nEither connect to the internet, or pick a model you already have "
                "downloaded." % model)
    if "proxy" in low or "ssl" in low:
        return "Couldn't reach the model download server (network/SSL error):\n\n" + text
    if "no space" in low:
        return "Ran out of disk space while downloading the '%s' model." % model
    return "%s: %s" % (name, text)


def main():
    global STATUS_PATH
    p = argparse.ArgumentParser()
    p.add_argument("input")
    p.add_argument("output", help="JSON output path")
    p.add_argument("--model", default="small")
    p.add_argument("--language", default="auto")
    p.add_argument("--max-chars", type=int, default=32)
    p.add_argument("--max-words", type=int, default=8)
    p.add_argument("--max-duration", type=float, default=4.0)
    p.add_argument("--max-gap", type=float, default=0.8)
    p.add_argument("--start", type=float, default=0.0, help="only transcribe from this source time")
    p.add_argument("--end", type=float, default=0.0, help="only transcribe up to this source time (0 = end)")
    a = p.parse_args()

    STATUS_PATH = a.output + ".status"
    try:
        if not os.path.exists(a.input):
            raise IOError("Source file not found: " + a.input)

        if model_is_cached(a.model):
            status("loading", "Loading the %s model..." % a.model)
        else:
            status("downloading",
                   "Downloading the %s model (one time only, this can take several minutes)..." % a.model)
        from faster_whisper import WhisperModel

        model = WhisperModel(a.model, device="cpu", compute_type="int8")

        status("starting", "Reading the audio...")
        clip = [a.start, a.end] if a.end > a.start else ([a.start] if a.start > 0 else None)
        kwargs = dict(word_timestamps=True, vad_filter=True, beam_size=5)
        if clip:
            kwargs["clip_timestamps"] = clip
        if a.language != "auto":
            kwargs["language"] = a.language
        segments, info = model.transcribe(a.input, **kwargs)

        span_start = a.start
        span_end = a.end if a.end > a.start else (info.duration or 0)
        span = max(0.001, span_end - span_start)

        words = []
        for seg in segments:
            for w in seg.words or []:
                words.append({"word": w.word, "start": round(w.start, 3), "end": round(w.end, 3)})
            pct = int(max(0, min(99, (seg.end - span_start) / span * 100)))
            status("transcribing", "Transcribing... %d%%" % pct, percent=pct, words=len(words))

        if not words:
            raise ValueError("No speech was found in that part of the layer.")

        status("building", "Splitting into captions...", percent=100)
        chunks = chunk_words(words, a.max_chars, a.max_words, a.max_duration, a.max_gap)
        result = {"ok": True, "language": info.language, "duration": info.duration, "captions": chunks}
        write_srt(chunks, os.path.splitext(a.output)[0] + ".srt")
    except Exception as e:
        result = {"ok": False, "error": friendly_error(e, a.model), "trace": traceback.format_exc()}

    with open(a.output, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False)

    if result["ok"]:
        status("done", "Transcribed %d captions." % len(result["captions"]), percent=100)
    else:
        status("error", result["error"])
    sys.exit(0 if result["ok"] else 1)


if __name__ == "__main__":
    main()
