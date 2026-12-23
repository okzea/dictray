"""Checks for live_transcript.py with a fake detector and model. Run by scripts/check.mjs."""

import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import live_transcript as live  # noqa: E402

SPEECH, SILENCE = b"\x01\x00", b"\x00\x00"
checks = 0


def check(what, actual, expected):
    global checks
    checks += 1
    if actual != expected:
        raise SystemExit(f"{what}: expected {expected!r}, got {actual!r}")


def audio(*parts):
    """(seconds of speech, seconds of silence) pairs as samples."""
    windows = b""
    for speech, silence in parts:
        windows += SPEECH * (live.WINDOW * round(speech * live.RATE / live.WINDOW))
        windows += SILENCE * (live.WINDOW * round(silence * live.RATE / live.WINDOW))
    return windows


def detector(window):
    return 0.9 if window[:2] == SPEECH else 0.01


def session(transcribe=None, detect=detector):
    calls = []

    def fake(pcm, language):
        calls.append((round(len(pcm) / 2 / live.RATE), language))
        return f"Part {len(calls)}.", "en"

    return live.LiveSession("id", (), detect, transcribe or fake, threading.Lock()), calls


def feed(target, pcm, block=16000):
    for at in range(0, len(pcm), block):
        target.feed(at, pcm[at : at + block])


def settle(target, chunks):
    deadline = time.monotonic() + 5
    while len(target.done) < chunks and not target.failed and time.monotonic() < deadline:
        time.sleep(0.005)


def cuts(pcm):
    cutter, found = live.PauseCutter(), []
    for at in range(0, len(pcm), live.WINDOW * 2):
        cut = cutter.step(detector(pcm[at : at + live.WINDOW * 2]))
        if cut is not None:
            found.append(round(cut / live.RATE, 1))
    return found


check("a pause before 15 s is not a cut", cuts(audio((10, 0.9), (4, 0))), [])
check("a 0.7 s pause after 15 s is, in its middle", cuts(audio((16, 1), (4, 0))), [16.4])
check("a long pause cuts from 6 s", cuts(audio((7, 1.5), (4, 0))), [7.6])
check("but not before", cuts(audio((4, 3), (4, 0))), [])
check("short pauses do close to 30 s", cuts(audio((20, 0.5), (5, 0.5), (3, 0))), [25.7])
check("speech without a pause is never cut", cuts(audio((60, 0))), [])
check("silence alone is never cut", cuts(audio((0, 30))), [])

check("a false full stop goes", live.join_chunks(["It is due today.", "not tomorrow."]), "It is due today not tomorrow.")
check("a real one stays", live.join_chunks(["It is due today.", "", "Not tomorrow."]), "It is due today. Not tomorrow.")
check("dots go too", live.join_chunks(["I'm waiting for...", "some time."]), "I'm waiting for some time.")

whole = audio((16, 1), (16, 1), (5, 0.2))
target, calls = session()
feed(target, whole)
settle(target, 2)
result = target.finish(whole)
check("only the rest is left at the end", calls, [(16, ""), (17, ""), (6, "en")])
check("joined", (result["transcript"], result["chunks"]), ("Part 1. Part 2. Part 3.", 2))

whole = audio((16, 3))
target, calls = session()
feed(target, whole)
settle(target, 1)
check("a silent end is not transcribed", target.finish(whole)["transcript"], "Part 1.")
check("one call", len(calls), 1)

target, calls = session(detect=lambda window: 0.9 if window[:2] == SPEECH else 0.3 if window[:2] == b"\x02\x00" else 0.01)
whole = audio((16, 1)) + b"\x02\x00" * live.WINDOW * 20
feed(target, whole)
settle(target, 1)
target.finish(whole)
check("a quiet end is", len(calls), 2)

whole = audio((16, 1), (3, 0))
target, calls = session()
feed(target, whole[: len(whole) - 40000])
settle(target, 1)
check("the end may never have been sent", target.finish(whole)["transcript"], "Part 1. Part 2.")

target, _calls = session()
feed(target, whole)
settle(target, 1)
check("another recording is refused", target.finish(b"\x05\x00" + whole[2:]), None)

target, _calls = session()
feed(target, audio((5, 0)))
check("a short dictation is done the usual way", target.finish(audio((5, 0))), None)


def broken(_pcm, _language):
    raise RuntimeError("out of memory")


target, _calls = session(transcribe=broken)
feed(target, whole)
settle(target, 1)
check("so is one whose chunk failed", target.finish(whole), None)

target, _calls = session()
target.feed(0, SPEECH * 512)
try:
    target.feed(9000, SPEECH * 512)
    check("a gap is refused", True, False)
except ValueError:
    check("and ends it", target.closed, True)

# Slower than speech: stops while the first chunk is being transcribed.
started, release = threading.Event(), threading.Event()
sizes = []


def slow(pcm, _language):
    sizes.append(round(len(pcm) / 2 / live.RATE))
    if len(sizes) == 1:
        started.set()
        release.wait(5)
    return f"Slow {len(sizes)}.", "en"


whole = audio((16, 1), (16, 1), (5, 0))
target, _calls = session(transcribe=slow)
feed(target, whole)
started.wait(5)
threading.Timer(0.05, release.set).start()
check("the chunk in progress is used, the rest is done in one go", target.finish(whole)["transcript"], "Slow 1. Slow 2.")
check("in two calls", sizes, [16, 23])

print(f"[check] live_transcript: {checks} checks passed.")
