"""Case-only display projection; recognition text and character offsets stay raw."""

from pathlib import Path
import re
import string

CASING_NAME = "sherpa-onnx-online-punct-en-2024-08-06"
WINDOW_WORDS = 128
CONTEXT_WORDS = 16
ASCII_LOWER = str.maketrans(string.ascii_uppercase, string.ascii_lowercase)
LETTERS = re.compile(r"[A-Za-z]")


def load_casing_model(model_root):
    import sherpa_onnx

    directory = Path(model_root) / CASING_NAME
    files = {"cnn_bilstm": "model.int8.onnx", "bpe_vocab": "bpe.vocab"}
    missing = [name for name in files.values() if not (directory / name).is_file()]
    if missing:
        raise FileNotFoundError(
            f"Missing English casing files: {', '.join(missing)}. "
            "Run python stagecue/rehearsal/asr/setup_models.py --engine zipformer"
        )
    return sherpa_onnx.OnlinePunctuation(
        sherpa_onnx.OnlinePunctuationConfig(
            sherpa_onnx.OnlinePunctuationModelConfig(
                **{key: str(directory / name) for key, name in files.items()},
                num_threads=1,
                provider="cpu",
            )
        )
    )


def project_case(text, prediction):
    """Copy ASCII case only, discarding predicted punctuation and spacing.

    Comparing the letter sequence prevents accidental rewrites. Non-ASCII code
    points never change, so Python and UTF-16 offsets both remain identical.
    """
    source = list(LETTERS.finditer(text))
    predicted = LETTERS.findall(prediction)
    if "".join(item.group() for item in source).lower() != "".join(predicted).lower():
        raise ValueError("Casing model changed the recognized letters")
    display = list(text)
    for match, letter in zip(source, predicted):
        display[match.start()] = letter
    return "".join(display)


class DisplayCasing:
    def __init__(self, model):
        self.model = model
        self.reset()

    def reset(self):
        self.raw = ""
        self.display = ""

    def render(self, text):
        if text == self.raw:
            return self.display
        words = list(re.finditer(r"\S+", text))
        if not words:
            self.raw = self.display = text
            return text
        # Normal appends only revisit the last 128 words. If ASR revises an older
        # prefix, invalidate from that word (with context), including its suffix.
        # Each inference is bounded even when the first snapshot is very long.
        common = 0
        for old, new in zip(self.raw, text):
            if old != new:
                break
            common += 1
        changed = next(
            (i for i, word in enumerate(words) if word.end() > common), len(words)
        )
        start = max(
            0, min(len(words) - (WINDOW_WORDS - CONTEXT_WORDS), changed - CONTEXT_WORDS)
        )
        prefix_end = words[start].start()
        pieces = [self.display[:prefix_end] if start else text[:prefix_end]]
        while start < len(words):
            context = max(0, start - CONTEXT_WORDS)
            end = min(context + WINDOW_WORDS, len(words))
            left = words[context].start()
            right = words[end].start() if end < len(words) else len(text)
            chunk = text[left:right]
            if LETTERS.search(chunk):
                prediction = self.model.add_punctuation_with_case(
                    chunk.translate(ASCII_LOWER)
                )
                cased = project_case(chunk, prediction)
            else:
                cased = chunk
            # Left context is inference-only: avoid treating an arbitrary tail
            # window boundary as the beginning of a new displayed sentence.
            pieces.append(cased[words[start].start() - left :])
            start = end
        self.raw, self.display = text, "".join(pieces)
        return self.display
