"""One local recognition model behind a line-delimited JSON stdin/stdout API."""

import argparse
import base64
import json
from pathlib import Path
import sys

import numpy as np

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
    __package__ = "stagecue.rehearsal.asr"

from .engine import create_engine


class RecognitionService:
    def __init__(self, engine):
        self.engine = engine
        self.sessions = {}

    def handle(self, request):
        session_id = request.get("sessionId")
        if not isinstance(session_id, str) or not 1 <= len(session_id) <= 100:
            raise ValueError(
                "sessionId must be a nonempty string of at most 100 characters"
            )
        kind = request.get("type")
        if kind == "start":
            if session_id in self.sessions:
                raise ValueError("Session already exists")
            if len(self.sessions) >= 4:
                raise ValueError("At most four rehearsal sessions can be open")
            self.sessions[session_id] = self.engine.create_session(
                session_id, request.get("audioOrigin", 0)
            )
            events = []
        elif kind == "cancel":
            session = self.sessions.pop(session_id, None)
            if session:
                session.close()
            events = []
        else:
            session = self.sessions.get(session_id)
            if session is None:
                raise ValueError("Unknown or closed rehearsal session")
            if kind == "audio":
                encoded = request.get("audio", "")
                if not isinstance(encoded, str) or len(encoded) > 85400:
                    raise ValueError("Audio payload exceeds one second")
                raw = base64.b64decode(encoded, validate=True)
                if len(raw) % 4:
                    raise ValueError("Audio payload must be float32 little endian")
                audio = np.frombuffer(raw, dtype="<f4").copy()
                try:
                    events = session.accept(audio, request.get("startSample"))
                except Exception:
                    # Audio cannot be replayed against a partly advanced model.
                    # Make the gap/failure explicit and require a new session.
                    session.close()
                    del self.sessions[session_id]
                    raise
                finally:
                    audio.fill(0)
            elif kind == "finish":
                try:
                    events = session.finish()
                finally:
                    session.close()
                    del self.sessions[session_id]
            else:
                raise ValueError(f"Unknown request type: {kind}")
        return {"id": request.get("id"), "sessionId": session_id, "events": events}

    def close(self):
        for session in self.sessions.values():
            session.close()
        self.sessions.clear()


def emit(value):
    print(json.dumps(value, ensure_ascii=False, allow_nan=False), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--engine", choices=["zipformer", "small.en"], default="zipformer"
    )
    parser.add_argument("--model-dir")
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--device", choices=["cuda", "cpu"], default="cuda")
    args = parser.parse_args()
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        engine = create_engine(args.engine, args.model_dir, args.threads, args.device)
        engine.warmup()
    except Exception as error:
        emit({"type": "error", "error": str(error)})
        return 1
    service = RecognitionService(engine)
    emit({"type": "ready", **engine.info})
    try:
        for line in sys.stdin:
            request = None
            try:
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise ValueError("Request must be a JSON object")
                emit(service.handle(request))
            except Exception as error:
                emit(
                    {
                        "id": request.get("id") if isinstance(request, dict) else None,
                        "error": str(error),
                    }
                )
    finally:
        service.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
