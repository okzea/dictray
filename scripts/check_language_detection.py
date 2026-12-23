"""Checks for the daemon's language detection with a fake model. Run by scripts/check.mjs.

Needs neither faster-whisper nor numpy.
"""

import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

import faster_whisper_daemon as daemon  # noqa: E402

daemon.np = SimpleNamespace(array_equal=lambda a, b: a == b)
checks = 0


def check(what, actual, expected):
    global checks
    checks += 1
    if actual != expected:
        raise SystemExit(f"{what}: expected {expected!r}, got {actual!r}")


class Features(tuple):
    def __getitem__(self, key):
        return Features(tuple(self)[key[-1]])


def extract(audio):
    return Features((*audio, "extra frame"))


extract.n_samples = 4


class Model:
    """Encodes and transcribes like faster-whisper: first 4 samples, then the rest."""

    feature_extractor = staticmethod(extract)

    def __init__(self, probabilities, multilingual=True):
        self.model = SimpleNamespace(is_multilingual=multilingual)
        self.probabilities = probabilities
        self.encoded = []
        self.languages = []

    def encode(self, features):
        self.encoded.append(tuple(features))
        return f"encoded {len(self.encoded)}"

    def detect_language(self, features):
        self.encode(features)
        return "xx", 1.0, list(self.probabilities.items())

    def transcribe(self, audio, language=None, **_options):
        self.languages.append(language)

        def segments():
            for start in range(0, len(audio), 4):
                yield SimpleNamespace(text=self.encode(Features(audio[start : start + 4])))

        return segments(), SimpleNamespace(language=language)


def run(model, language, hint="", audio=("a", "b")):
    return daemon.run_transcribe(model, audio, False, "", language, hint)


model = Model({"en": 0.1, "fr": 0.6, "de": 0.3})
check("the likeliest allowed language", run(model, "en,fr"), ("encoded 1", "fr"))
check("a detected clip is encoded once", model.encoded, [("a", "b")])
check("encode is restored", "encode" in vars(model), False)

model = Model({"en": 0.1, "fr": 0.9})
check("only the first 30 s are reused", run(model, "en,fr", audio=("a", "b", "c", "d", "e"))[0], "encoded 1 encoded 2")
check("the rest is encoded", model.encoded, [("a", "b", "c", "d"), ("e",)])

model = Model({"en": 0.1, "fr": 0.9})
check("identical later audio is not mistaken for the first", run(model, "en,fr", audio=("a",) * 8)[0], "encoded 1 encoded 2")

unclear = {"en": 0.3, "fr": 0.2, "de": 0.5}
check("an unclear clip keeps the language spoken before", run(Model(unclear), "en,fr", "fr")[1], "fr")
check("without one, the likeliest wins", run(Model(unclear), "en,fr")[1], "en")
check("a hint outside the allowed languages is ignored", run(Model(unclear), "en,fr", "de")[1], "en")
check("a clear switch is followed", run(Model({"en": 0.9, "fr": 0.1}), "en,fr", "fr")[1], "en")

model = Model(unclear)
check("a single language is forced", run(model, "fr", "en")[1], "fr")
check("and needs no detection", len(model.encoded), 1)

model = Model(unclear, multilingual=False)
run(model, "en,fr", "fr")
check("English-only models skip detection", (len(model.encoded), model.languages), (1, [None]))

print(f"[check] language detection: {checks} checks passed.")
