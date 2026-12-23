"""Transcribes a dictation at its pauses while it is still being recorded.

The tray sends the recording as it grows. Once stopped it sends the whole
recording as before, and whatever was finished by then is not done again.
Anything unexpected makes finish() return None, and the daemon transcribes the
whole recording the usual way.
"""

from __future__ import annotations

import re
import threading

RATE = 16000
SAMPLE_BYTES = 2
WINDOW = 512  # 32 ms, the only size the speech detector takes
CONTEXT = 64

MIN_CHUNK_S = 15.0  # no cut before this much audio...
PAUSE_S = 0.7  # ...and then at a pause this long
LONG_PAUSE_MIN_CHUNK_S = 6.0  # a clearly long pause cuts earlier
LONG_PAUSE_S = 1.2
LATE_CHUNK_S = 24.0  # Whisper reads 30 s at a time: close to that,
LATE_PAUSE_S = 0.4  # a shorter pause will do

SPEECH_ON = 0.5
SPEECH_OFF = 0.35
# The end of a recording is only left out when nothing in it comes near speech:
# a quiet last word counts for less than a guess at silence.
SILENCE_PEAK = 0.2
# Too short to tell the language from; it keeps the previous chunk's.
SHORT_REST_S = 10.0


class SpeechDetector:
    """Silero, one window at a time, keeping its state between calls.

    A session of its own rather than faster-whisper's cached one, which the
    daemon clears because it degrades after many runs on Windows.
    """

    def __init__(self):
        import numpy as np
        from faster_whisper.vad import get_vad_model

        self.np = np
        self.session = get_vad_model.__wrapped__().session
        self.h = np.zeros((1, 1, 128), dtype="float32")
        self.c = np.zeros((1, 1, 128), dtype="float32")
        self.context = np.zeros(CONTEXT, dtype="float32")

    def __call__(self, window: bytes) -> float:
        np = self.np
        samples = np.frombuffer(window, dtype="<i2").astype("float32") / 32768.0
        data = np.concatenate([self.context, samples])[None, :]
        output, self.h, self.c = self.session.run(None, {"input": data, "h": self.h, "c": self.c})
        self.context = samples[-CONTEXT:]
        return float(np.ravel(output)[0])


class PauseCutter:
    """Decides where to cut from the speech probability of each window."""

    def __init__(self):
        self.seen = 0  # samples read
        self.start = 0  # where the current chunk starts
        self.speaking = False
        self.has_speech = False
        self.silent_from = 0
        self.peak = 0.0  # highest probability in the current chunk

    def step(self, probability: float) -> int | None:
        """Takes the next window; returns the end of a chunk completed by it."""
        self.peak = max(self.peak, probability)
        if probability >= SPEECH_ON:
            self.speaking = self.has_speech = True
        elif self.speaking and probability < SPEECH_OFF:
            self.speaking = False
            self.silent_from = self.seen
        self.seen += WINDOW
        if self.speaking or not self.has_speech:
            return None

        length = (self.silent_from - self.start) / RATE
        silence = (self.seen - self.silent_from) / RATE
        if not (
            (length >= MIN_CHUNK_S and silence >= PAUSE_S)
            or (length >= LONG_PAUSE_MIN_CHUNK_S and silence >= LONG_PAUSE_S)
            or (length >= LATE_CHUNK_S and silence >= LATE_PAUSE_S)
        ):
            return None
        # In the middle of the silence, so no word loses its edge.
        self.start = (self.silent_from + self.seen) // 2
        self.has_speech = False
        self.peak = 0.0
        return self.start


def join_chunks(texts: list[str]) -> str:
    """The model ends every chunk with a full stop, also in mid-sentence. When
    the next one goes on in lower case, that full stop was not one."""
    joined = ""
    for text in (text.strip() for text in texts):
        if not text:
            continue
        if text[0].islower():
            joined = re.sub(r"(?:\.+|…)$", "", joined)
        joined = f"{joined} {text}".strip()
    return joined


class LiveSession:
    """One recording. `transcribe(pcm, language)` returns (text, language) and
    is only called while holding `model_lock`."""

    def __init__(self, session_id: str, signature: tuple, detector, transcribe, model_lock):
        self.id = session_id
        self.signature = signature
        self.detector = detector
        self.transcribe = transcribe
        self.model_lock = model_lock
        self.audio = bytearray()
        self.cutter = PauseCutter()
        self.done: list[tuple[int, str, str]] = []  # end sample, text, language
        self.cuts: list[int] = []
        self.failed = False
        self.closed = False
        self.audio_lock = threading.Lock()
        self.changed = threading.Condition()
        threading.Thread(target=self._work, daemon=True, name="live-transcript").start()

    def feed(self, offset: int, pcm: bytes) -> None:
        with self.audio_lock:
            if self.closed:
                raise ValueError("This recording has ended.")
            if offset != len(self.audio) or len(pcm) % SAMPLE_BYTES:
                self.close()
                raise ValueError(f"Expected audio from byte {len(self.audio)}, got {offset}.")
            self.audio += pcm
            cuts = self._detect()
        if cuts:
            with self.changed:
                self.cuts += cuts
                self.changed.notify_all()

    def close(self) -> None:
        with self.changed:
            self.closed = True
            self.changed.notify_all()

    def finish(self, pcm: bytes) -> dict | None:
        """The text of the whole recording `pcm`, or None to do it the usual way."""
        self.close()
        # Waits for the chunk being transcribed right now, and uses it.
        with self.model_lock:
            if self.failed or not self.done:
                return None
            end = self.done[-1][0]
            if len(pcm) < end * SAMPLE_BYTES or pcm[: end * SAMPLE_BYTES] != self.audio[: end * SAMPLE_BYTES]:
                return None

            texts = [text for _end, text, _language in self.done]
            language = self.done[-1][2]
            rest = pcm[end * SAMPLE_BYTES :]
            if self._has_speech_after(end, pcm):
                short = len(rest) < SHORT_REST_S * RATE * SAMPLE_BYTES
                text, language = self.transcribe(rest, language if short else "")
                texts.append(text)
            return {
                "transcript": join_chunks(texts),
                "language": language,
                "chunks": len(self.done),
                "seconds": round(end / RATE, 1),
            }

    def _detect(self) -> list[int]:
        cuts = []
        while (self.cutter.seen + WINDOW) * SAMPLE_BYTES <= len(self.audio):
            at = self.cutter.seen * SAMPLE_BYTES
            cut = self.cutter.step(self.detector(bytes(self.audio[at : at + WINDOW * SAMPLE_BYTES])))
            if cut is not None:
                cuts.append(cut)
        return cuts

    def _has_speech_after(self, end: int, pcm: bytes) -> bool:
        with self.audio_lock:
            if end < self.cutter.start:
                return True  # A chunk that was cut but not transcribed in time.
            if pcm[: len(self.audio)] != self.audio:
                return True
            self.audio += pcm[len(self.audio) :]
            self.audio += bytes(-len(self.audio) % (WINDOW * SAMPLE_BYTES))
            return bool(self._detect()) or self.cutter.peak >= SILENCE_PEAK

    def _work(self) -> None:
        start = 0
        while True:
            with self.changed:
                self.changed.wait_for(lambda: self.closed or self.cuts)
                if self.closed:
                    return
                end = self.cuts.pop(0)
            with self.model_lock:
                if self.closed:
                    return
                try:
                    with self.audio_lock:
                        pcm = bytes(self.audio[start * SAMPLE_BYTES : end * SAMPLE_BYTES])
                    text, language = self.transcribe(pcm, "")
                    self.done.append((end, text, language))
                    start = end
                except Exception:
                    self.failed = True
                    self.close()
                    return
