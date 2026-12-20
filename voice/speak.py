"""Reads the morning briefing aloud with Kokoro, offline, into one mono 16-bit WAV at 24 kHz.

The crew runs it inside scripts/sandbox.sh (no network, an empty environment) with the voice venv's python and -I:

    python -I speak.py BRIEFING.json OUT.wav MODELS_DIR

BRIEFING.json and OUT.wav are bare file names (no "/", no "..", no leading ".") in the current folder, which in
the sandbox is the work folder; a name that leads anywhere else is refused. MODELS_DIR must be a folder that exists.
BRIEFING.json is {"lines": [{"voice": "af_heart", "speed": 1.0, "text": "..."}], "pause_ms": 350}. Both model files
in MODELS_DIR are checked against the SHA256SUMS beside this script before they are loaded.

Exit codes: 0 written, 2 bad input, 3 model check failed, 4 synthesis failed.
"""

import hashlib
import json
import sys
import wave
from pathlib import Path

WRITTEN, BAD_INPUT, MODEL_CHECK_FAILED, SYNTHESIS_FAILED = 0, 2, 3, 4

# One fixed voice per agent of the crew; any other voice is refused.
VOICES = frozenset(
    {
        "af_heart",
        "am_michael",
        "am_eric",
        "bm_george",
        "bf_emma",
        "am_adam",
        "am_puck",
        "af_bella",
        "bm_lewis",
        "bf_isabella",
    }
)
MAX_LINES = 40
MAX_LINE_CHARS = 600
MAX_PAUSE_MS = 2000
MIN_SPEED, MAX_SPEED = 0.5, 2.0
SAMPLE_RATE = 24000
# kokoro_onnx.config.MAX_PHONEME_LENGTH in 0.5.0: the model takes at most this many tokens a call.
MAX_PHONEME_LENGTH = 510
MODEL_FILES = ("kokoro-v1.0.int8.onnx", "voices-v1.0.bin")
SUMS = Path(__file__).resolve().parent / "SHA256SUMS"


class Refused(Exception):
    """A reason to stop, with the exit code it gives."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def bad(message):
    return Refused(BAD_INPUT, message)


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def work_file(name, suffix):
    """The resolved path of a bare file name in the current folder, or Refused with exit code 2."""
    if not name.endswith(suffix) or name == suffix:
        raise bad(f"{name[:80]!r} must be a file name ending in {suffix}")
    if "/" in name or "\\" in name or ".." in name or name.startswith(".") or "\0" in name:
        raise bad(f"{name[:80]!r} must be a bare file name: no '/', no '..', not starting with '.'")
    try:
        work = Path.cwd().resolve()
        path = (work / name).resolve()
    except (OSError, RuntimeError, ValueError) as error:
        raise bad(f"{name[:80]!r} cannot be resolved: {error}") from None
    if not path.is_relative_to(work) or path == work:
        raise bad(f"{name[:80]!r} leads outside the work folder")
    return path


def read_briefing(path):
    """The lines as (voice, speed, text) and the pause in ms, or Refused with exit code 2."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as error:
        raise bad(f"the briefing cannot be read: {error}") from None
    if not isinstance(data, dict) or not set(data) <= {"lines", "pause_ms"}:
        raise bad('the briefing must be an object with "lines" and "pause_ms" only')
    lines = data.get("lines")
    pause_ms = data.get("pause_ms", 350)
    if not isinstance(lines, list) or not lines:
        raise bad('"lines" must be a list of at least 1 line')
    if len(lines) > MAX_LINES:
        raise bad(f"the briefing has {len(lines)} lines; at most {MAX_LINES} are read")
    if not isinstance(pause_ms, int) or isinstance(pause_ms, bool) or not 0 <= pause_ms <= MAX_PAUSE_MS:
        raise bad(f'"pause_ms" must be a whole number from 0 to {MAX_PAUSE_MS}')
    read = []
    for number, line in enumerate(lines, start=1):
        if not isinstance(line, dict) or set(line) != {"voice", "speed", "text"}:
            raise bad(f'line {number} must have "voice", "speed" and "text" only')
        voice, speed, text = line["voice"], line["speed"], line["text"]
        if voice not in VOICES:
            raise bad(f"line {number} asks for a voice that is not allowed: {str(voice)[:40]!r}")
        if not is_number(speed) or not MIN_SPEED <= speed <= MAX_SPEED:
            raise bad(f"line {number} has a speed outside {MIN_SPEED} to {MAX_SPEED}")
        if not isinstance(text, str) or not text.strip():
            raise bad(f"line {number} has no text")
        if len(text) > MAX_LINE_CHARS:
            raise bad(f"line {number} has {len(text)} characters; at most {MAX_LINE_CHARS} are read")
        read.append((voice, float(speed), text.strip()))
    return read, pause_ms


def expected_sums():
    sums = {}
    try:
        text = SUMS.read_text(encoding="utf-8")
    except OSError as error:
        raise Refused(MODEL_CHECK_FAILED, f"SHA256SUMS cannot be read: {error}") from None
    for row in text.splitlines():
        parts = row.split()
        if len(parts) == 2 and len(parts[0]) == 64:
            sums[parts[1].lstrip("*")] = parts[0].lower()
    return sums


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for piece in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(piece)
    return digest.hexdigest()


def check_models(folder):
    """Both model files exist and match SHA256SUMS, or Refused with exit code 3."""
    if not folder.is_dir():
        raise Refused(MODEL_CHECK_FAILED, f"the models folder is missing: {folder}")
    sums = expected_sums()
    for name in MODEL_FILES:
        path = folder / name
        if name not in sums:
            raise Refused(MODEL_CHECK_FAILED, f"SHA256SUMS names no hash for {name}")
        if not path.is_file():
            raise Refused(MODEL_CHECK_FAILED, f"{name} is missing from {folder}")
        if sha256(path) != sums[name]:
            raise Refused(MODEL_CHECK_FAILED, f"{name} does not match SHA256SUMS; it is not loaded")


def synthesize(lines, pause_ms, folder):
    """The whole briefing as float samples at 24 kHz. Imported here, so a refused input never loads the model."""
    import numpy as np
    from kokoro_onnx import Kokoro

    class FloatSpeedKokoro(Kokoro):
        def _create_audio(self, phonemes, voice, speed):
            # kokoro-onnx 0.5.0 sends speed as int32 to input_ids exports, which declare it float, so send float32.
            phonemes = phonemes[:MAX_PHONEME_LENGTH]
            tokens = np.array(self.tokenizer.tokenize(phonemes), dtype=np.int64)
            style = np.array(voice[len(tokens)], dtype=np.float32)
            ids = np.array([[0, *tokens, 0]], dtype=np.int64)
            names = {given.name for given in self.sess.get_inputs()}
            key = "input_ids" if "input_ids" in names else "tokens"
            inputs = {key: ids, "style": style, "speed": np.array([speed], dtype=np.float32)}
            return self.sess.run(None, inputs)[0], SAMPLE_RATE

    kokoro = FloatSpeedKokoro(str(folder / MODEL_FILES[0]), str(folder / MODEL_FILES[1]))
    pause = np.zeros(SAMPLE_RATE * pause_ms // 1000, dtype=np.float32)
    parts = []
    for voice, speed, text in lines:
        # The b voices are British English, the a voices American.
        samples, rate = kokoro.create(text, voice=voice, speed=speed, lang="en-gb" if voice.startswith("b") else "en-us")
        if rate != SAMPLE_RATE:
            raise RuntimeError(f"Kokoro gave {rate} Hz, not {SAMPLE_RATE}")
        if parts:
            parts.append(pause)
        parts.append(np.asarray(samples, dtype=np.float32).reshape(-1))
    audio = np.concatenate(parts)
    return (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()


def write_wav(path, frames):
    with wave.open(str(path), "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(SAMPLE_RATE)
        out.writeframes(frames)


def main(argv):
    if len(argv) != 4:
        print("usage: speak.py BRIEFING.json OUT.wav MODELS_DIR", file=sys.stderr)
        return BAD_INPUT
    try:
        briefing, out = work_file(argv[1], ".json"), work_file(argv[2], ".wav")
        try:
            models = Path(argv[3]).resolve()
        except (OSError, RuntimeError, ValueError) as error:
            raise bad(f"the models folder cannot be resolved: {error}") from None
        lines, pause_ms = read_briefing(briefing)
        check_models(models)
        try:
            write_wav(out, synthesize(lines, pause_ms, models))
        except Exception as error:  # Any failure of the engine is one exit code; the crew falls back to flite.
            raise Refused(SYNTHESIS_FAILED, f"synthesis failed: {type(error).__name__}: {error}") from None
    except Refused as refused:
        print(f"speak.py: {refused}", file=sys.stderr)
        return refused.code
    return WRITTEN


if __name__ == "__main__":
    sys.exit(main(sys.argv))
