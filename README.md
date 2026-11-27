# HumanAI · StageCue

StageCue is an AI speech coach built for AIAA 3800 Human-Centered AI. It helps speakers rehearse a talk and revise a recorded take. The interface supports English and Simplified Chinese, with English selected by default.

## Features

- **Live Rehearsal** streams English captions, flags possible slips, and gives cues for pace, vocal variation, posture, and facial expression. Import a TXT or DOCX script for comparison and optional delivery suggestions. You can pause, snooze, or give feedback on cues and review them after the session.
- **One-Take Studio** records or imports a video, analyzes it locally, and lets you preview edits before exporting. Available edits include confirmed cuts, pace and pause adjustments, audio leveling, noise reduction, and light posture smoothing.
- **Optional sentence repair** previews a replacement line with ElevenLabs and synchronizes its mouth movements with Sync. Studio can also import a corrected clip from an external editor. Motion editing in the app is limited to small posture adjustments.

## Quick start

Use Node.js 20.12 or later, Python 3.11 or 3.12, and Chrome or Edge. For Studio, install FFmpeg and FFprobe on `PATH`. Use an FFmpeg build with `libx264`, `aac`, `rubberband`, `afftdn`, and `arnndn`.

The example below uses PowerShell and conda. If you already have a Python environment, activate it and start at the `pip install` step.

```powershell
git clone --branch grp https://github.com/gr-peng/HumanAI.git
cd HumanAI
conda create -n stagecue python=3.11 -y
conda activate stagecue
python -m pip install -r requirements.txt
python stagecue/setup_models.py
python stagecue/rehearsal/asr/setup_models.py --engine zipformer
$env:STAGECUE_PYTHON = (Get-Command python).Source
npm start
```

The setup scripts download the models. Open [Live Rehearsal](http://127.0.0.1:8793/), [One-Take Studio](http://127.0.0.1:8793/repair.html), or [Model Diagnostics](http://127.0.0.1:8793/diagnostics.html). Set `STAGECUE_PORT` before starting the server if port `8793` is in use.

## Try the demo

Place the prepared 45.5-second Bad Speech Example clip at `stagecue/fixtures/bad-speech-example-45s.mp4` in your local checkout. The reference script ships with the repository. To prepare the clip from the source, see the [fixture guide](stagecue/fixtures/README.md).

- In Live Rehearsal, select **Load and play demo with script** to enter a practice round using the sample video and audio.
- In One-Take Studio, select **Load demo video and script** to load the same clip and review it. **Load public sample** also offers the bundled MIT OpenCourseWare clip when the full local Bad Speech Example is absent.

## Models and processing

| Area                    | Tools                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| App and local server    | HTML, CSS, JavaScript modules, and Node.js                                                                                             |
| Rehearsal               | sherpa-onnx streaming Zipformer for captions and MediaPipe Pose and Face Landmarkers for visual cues                                   |
| Studio                  | Whisper tiny in the browser, with optional faster-whisper small and Silero VAD. FFmpeg, OpenCV, and Rubber Band process media locally. |
| Optional cloud features | DeepSeek for script suggestions. ElevenLabs `eleven_multilingual_v2` and Sync `lipsync-2` for short sentence repair.                   |

Local practice and editing work without API keys. To enable DeepSeek script suggestions, copy [`.env.example`](.env.example) to `.env` and set `DEEPSEEK_API_KEY`. Configure optional sentence repair in Studio using an authorized voice. For enhanced Studio transcription, run `python stagecue/setup_local_speech.py` and restart the server.

## Development

Rehearsal code lives in `stagecue/rehearsal/`, Studio code in `stagecue/recording/`, and shared code in `stagecue/shared/`.

```powershell
npm ci
npm test
npx playwright install chromium
npm run test:browser
```

See the [recording and data guide](docs/recording.md) and [interface contracts](docs/contracts.md) for implementation details.
