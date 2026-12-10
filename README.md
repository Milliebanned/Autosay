# Autosay

Automatic captions for **Adobe After Effects**, generated from a layer's audio. Transcription runs completely **offline** with [faster-whisper](https://github.com/SYSTRAN/faster-whisper), so no API keys and no per-minute costs.

Select an audio or video layer, click **Generate Captions**, and Autosay creates styled text layers timed to the speech.

## Features

- Offline speech-to-text with word-level timestamps (Whisper models from `tiny` to `large-v3`)
- Automatic language detection, or force a language (`en`, `es`, `fr`, `hi`, …)
- Smart caption splitting on punctuation, pauses, max characters and max words
- One-word-at-a-time mode (set **Max words** to `1`) for Reels/TikTok-style captions
- Two output modes:
  - **One layer per caption**: each caption is its own text layer, easy to retime and edit
  - **Single layer (keyframed)**: one text layer whose Source Text changes over time
- Styling: font size, vertical position, font, UPPERCASE, black outline
- Respects the layer's trim, start time and time stretch
- **Rebuild** restyles from the last transcript without transcribing again
- Also writes an `.srt` subtitle file
- Runs in the background with live progress and a Cancel button — AE never freezes
- Everything is a single undo step

## Requirements

- macOS (Apple Silicon or Intel)
- After Effects 2021 or later
- Python 3.9+ ([python.org](https://www.python.org/downloads/))

## Install

```bash
git clone https://github.com/Milliebanned/Autosay.git
cd Autosay
./install.sh
```

The installer:
1. Creates a Python virtual environment in `~/Library/Application Support/AutoCaptions` and installs faster-whisper
2. Copies `AutoCaptions.jsx` into each After Effects version's user `Scripts/ScriptUI Panels` folder

Then, in After Effects:
1. Enable **Settings → Scripting & Expressions → Allow Scripts to Write Files and Access Network**
2. Restart AE and open **Window → AutoCaptions.jsx**

The model dropdown marks each model **(ready)** if it's already downloaded, or shows the size it
needs to download on first use. Downloading happens before transcription starts and needs an
internet connection — the panel shows "Downloading..." the whole time and stays usable.

## Usage

1. Select **one** audio or video layer in your composition
2. Pick a model and language, adjust caption length and style
3. Click **Generate Captions**

Transcription runs as a **background process**, so After Effects stays responsive. The panel shows
live progress ("Transcribing... 40%") and a **Cancel** button. A short clip on `small` takes a few
seconds on Apple Silicon; long clips and bigger models take proportionally longer.

If a run fails, **Show last run's log** prints the transcriber's full output. Run files are kept in
`~/Library/Application Support/AutoCaptions/runs/`.

| Model | Speed | Accuracy |
|---|---|---|
| tiny / base | fastest | good for clear speech |
| small | balanced (default) | very good |
| medium / large-v3 | slowest | best |

## Command-line use

The transcriber also works on its own:

```bash
~/Library/Application\ Support/AutoCaptions/venv/bin/python transcribe.py input.mp4 out.json --model small --max-chars 32
```

This writes `out.json` (captions with word timings) and `out.srt`.

## Troubleshooting

**The panel sits on "Downloading..." for a long time.** The model you picked isn't cached yet and
is being fetched from Hugging Face. Pick a model marked **(ready)** to start instantly, or wait —
on a slow connection even the 75 MB `tiny` model can take several minutes. Downloading only
happens once per model.

**"The transcriber didn't start."** The panel gives up after 20 seconds and shows the log. The
usual cause is that **Settings → Scripting & Expressions → Allow Scripts to Write Files and Access
Network** is off.

**Nothing happens when I click Generate.** Click once in the comp's timeline so exactly one
audio/video layer is selected; the panel needs a footage layer with a real source file on disk.

## Limitations

- Time remapping on the source layer isn't taken into account
- macOS only for now (the panel uses macOS paths for the Python environment)
