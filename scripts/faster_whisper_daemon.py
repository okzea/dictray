#!/usr/bin/env python3

from __future__ import annotations

import argparse
import base64
import gc
import io
import json
import math
import os
import subprocess
import tempfile
import threading
import time
import wave
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse


import dictray_cuda
import live_transcript

CUDA_LIBRARY_DIRS = dictray_cuda.register_library_dirs()

try:
    import ctranslate2
except Exception:  # pragma: no cover - optional import surface
    ctranslate2 = None

try:
    import numpy as np
    from faster_whisper import WhisperModel
    from faster_whisper.audio import decode_audio
except ModuleNotFoundError as error:  # pragma: no cover - optional import surface
    missing = getattr(error, "name", "") or "faster_whisper"
    WhisperModel = None
    decode_audio = None
    IMPORT_ERROR = f"Missing Python dependency '{missing}'. Install faster-whisper in the Python environment used by DicTray."
except Exception as error:  # pragma: no cover - optional import surface
    WhisperModel = None
    decode_audio = None
    IMPORT_ERROR = str(error)
else:
    IMPORT_ERROR = ""

MODEL_CACHE = {}
ACTIVE_RUNTIME = None
# Set once CUDA libraries cannot be loaded in this process, by the startup probe
# or a load failure during model load or inference. Reported to the tray.
CUDA_UNAVAILABLE_REASON = ""
STATE_LOCK = threading.Lock()
TRANSCRIBE_LOCK = threading.Lock()
# The recording being transcribed while it is made; a new one replaces it.
LIVE_SESSION = None
FFMPEG_BIN = os.getenv("STT_FFMPEG_BIN", "ffmpeg")
AUTO_GAIN_TARGET_PEAK_DB = float(os.getenv("STT_AUTO_GAIN_TARGET_PEAK_DB", "-3"))
AUTO_GAIN_TARGET_RMS_DB = float(os.getenv("STT_AUTO_GAIN_TARGET_RMS_DB", "-24"))
AUTO_GAIN_THRESHOLD_PEAK_DB = float(os.getenv("STT_AUTO_GAIN_THRESHOLD_PEAK_DB", "-18"))
AUTO_GAIN_THRESHOLD_RMS_DB = float(os.getenv("STT_AUTO_GAIN_THRESHOLD_RMS_DB", "-30"))
MAX_AUTO_GAIN_DB = float(os.getenv("STT_MAX_AUTO_GAIN_DB", "40"))


def json_bytes(payload: dict) -> bytes:
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


def read_json_bytes(raw: bytes) -> dict:
    if not raw:
        return {}
    parsed = json.loads(raw.decode("utf-8"))
    return parsed if isinstance(parsed, dict) else {}


def decode_header_base64(value: str) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    try:
        return base64.b64decode(text, validate=True).decode("utf-8").strip()
    except Exception:
        return ""


def error_text(error: Exception) -> str:
    return str(error or "").strip()


def cuda_device_count() -> int:
    if ctranslate2 is None:
        return 0
    try:
        return max(0, int(ctranslate2.get_cuda_device_count()))
    except Exception:
        return 0


def mark_cuda_runtime_unavailable(reason: str) -> None:
    # A CUDA device can be present while its runtime libraries (cuBLAS, cuDNN)
    # are not. Once that has failed, "auto" must stay on the CPU: retrying CUDA
    # in the same process hangs inside model.transcribe() instead of raising,
    # which wedges TRANSCRIBE_LOCK and every request after it.
    global CUDA_UNAVAILABLE_REASON
    if not CUDA_UNAVAILABLE_REASON:
        CUDA_UNAVAILABLE_REASON = reason or "CUDA runtime failed"


def gpu_unavailable_reason() -> str:
    """Why a visible CUDA device cannot be used, or "" when it can (or there is none)."""
    return CUDA_UNAVAILABLE_REASON if cuda_device_count() > 0 else ""


def available_devices() -> list[str]:
    # cuda stays listed while unavailable so a user who chose it still sees it
    # selected; gpuUnavailableReason says why it does not run.
    return ["cpu", "cuda"] if cuda_device_count() > 0 else ["cpu"]


def normalize_device(value: str) -> str:
    requested = (value or "auto").strip().lower()
    if requested == "gpu":
        requested = "cuda"
    if requested == "auto":
        return "cuda" if cuda_device_count() > 0 and not CUDA_UNAVAILABLE_REASON else "cpu"
    if requested not in {"cpu", "cuda"}:
        raise ValueError("device must be one of: auto, cpu, cuda")
    if requested == "cuda" and cuda_device_count() <= 0:
        raise ValueError("cuda was requested but no CUDA-capable device is available")
    if requested == "cuda" and CUDA_UNAVAILABLE_REASON:
        raise ValueError(f"cuda was requested but the GPU is unavailable: {CUDA_UNAVAILABLE_REASON}")
    return requested


def normalize_compute_type(requested: str, device: str) -> str:
    value = (requested or "auto").strip().lower()
    if value in {"", "auto"}:
        return "float16" if device == "cuda" else "int8"
    return value


def allow_cpu_fallback(requested_device: str) -> bool:
    return (requested_device or "auto").strip().lower() in {"", "auto"}


def cuda_runtime_unavailable(message: str) -> bool:
    # Only a library that failed to load. A runtime fault from a loaded library
    # (CUBLAS_STATUS_ALLOC_FAILED while a game holds the VRAM) propagates: the
    # tray restarts the daemon and retries, and the GPU stays in use afterwards.
    return dictray_cuda.is_library_load_failure(message)


def ensure_whisper_imported() -> None:
    if WhisperModel is None:
        raise RuntimeError(IMPORT_ERROR or "faster-whisper is unavailable")


def input_extension(content_type: str) -> str:
    content_type = (content_type or "").split(";", 1)[0].strip().lower()
    if content_type == "audio/webm":
        return ".webm"
    if content_type == "audio/ogg":
        return ".ogg"
    if content_type in {"audio/wav", "audio/x-wav"}:
        return ".wav"
    if content_type in {"audio/mp4", "audio/m4a"}:
        return ".m4a"
    if content_type == "audio/mpeg":
        return ".mp3"
    return ".bin"


def amplitude_dbfs(amplitude: float) -> float:
    if amplitude <= 0:
        return -120.0
    return 20.0 * math.log10(min(amplitude, 1.0))


def decode_samples(audio_bytes: bytes, content_type: str):
    """16-bit mono 16 kHz samples, decoded in memory; ffmpeg only as a fallback."""
    try:
        audio = decode_audio(io.BytesIO(audio_bytes), sampling_rate=16000)
        return np.clip(np.rint(np.asarray(audio, dtype=np.float64) * 32767.0), -32768, 32767).astype(np.int16)
    except Exception:
        pass

    with tempfile.TemporaryDirectory(prefix="dictray-stt-") as temp_dir:
        raw_path = Path(temp_dir) / f"input{input_extension(content_type)}"
        wav_path = Path(temp_dir) / "decoded.wav"
        raw_path.write_bytes(audio_bytes)
        convert_with_ffmpeg(raw_path, wav_path)
        with wave.open(str(wav_path), "rb") as handle:
            return np.frombuffer(handle.readframes(handle.getnframes()), dtype="<i2")


def convert_with_ffmpeg(raw_path: Path, wav_path: Path) -> None:
    subprocess.run(
        [
            FFMPEG_BIN,
            "-v",
            "error",
            "-y",
            "-i",
            str(raw_path),
            "-ac",
            "1",
            "-ar",
            "16000",
            str(wav_path),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )


def analyze_and_gain(samples):
    """Returns the samples, boosted when too quiet, and their level stats."""
    sample_count = len(samples)
    if sample_count <= 0:
        return samples, {
            "sampleCount": 0,
            "inputPeakDb": -120.0,
            "inputRmsDb": -120.0,
            "appliedGainDb": 0.0,
        }

    # Widened first: abs(-32768) and the squares overflow 16 bits.
    wide = samples.astype(np.float64)
    peak_level = float(np.abs(wide).max())
    mean_square = float(np.dot(wide, wide)) / sample_count
    rms_level = math.sqrt(mean_square) if mean_square > 0 else 0.0
    peak_db = amplitude_dbfs(peak_level / 32767.0)
    rms_db = amplitude_dbfs(rms_level / 32767.0)

    gain_db = 0.0
    if peak_db < AUTO_GAIN_THRESHOLD_PEAK_DB or rms_db < AUTO_GAIN_THRESHOLD_RMS_DB:
        gain_db = min(
            MAX_AUTO_GAIN_DB,
            max(
                0.0,
                AUTO_GAIN_TARGET_PEAK_DB - peak_db,
                AUTO_GAIN_TARGET_RMS_DB - rms_db,
            ),
        )

    if gain_db > 0.1:
        gain = 10.0 ** (gain_db / 20.0)
        samples = np.clip(np.rint(wide * gain), -32768, 32767).astype(np.int16)

    return samples, {
        "sampleCount": sample_count,
        "inputPeakDb": round(peak_db, 2),
        "inputRmsDb": round(rms_db, 2),
        "appliedGainDb": round(gain_db, 2),
    }


def normalize_audio(audio_bytes: bytes, content_type: str):
    """Float samples ready for the model, and the level stats of the input."""
    samples, audio_stats = analyze_and_gain(decode_samples(audio_bytes, content_type))
    return samples.astype(np.float32) / 32768.0, audio_stats


def cache_key(model_name: str, model_dir: str, device: str, compute_type: str):
    return (model_name.strip(), model_dir.strip(), device.strip(), compute_type.strip())


def runtime_cache_key(runtime: dict):
    return cache_key(
        str(runtime.get("model") or "").strip(),
        str(runtime.get("modelDir") or "").strip(),
        str(runtime.get("device") or "").strip(),
        str(runtime.get("computeType") or "").strip(),
    )


def runtime_snapshot():
    with STATE_LOCK:
        return dict(ACTIVE_RUNTIME) if ACTIVE_RUNTIME else None


def set_active_runtime(runtime: dict | None) -> None:
    global ACTIVE_RUNTIME
    with STATE_LOCK:
        ACTIVE_RUNTIME = dict(runtime) if runtime else None


def discard_runtime(runtime: dict) -> None:
    MODEL_CACHE.pop(runtime_cache_key(runtime), None)
    snapshot = runtime_snapshot()
    if snapshot and runtime_cache_key(snapshot) == runtime_cache_key(runtime):
        set_active_runtime(None)


def clear_model_cache(retain_key=None) -> None:
    keys = list(MODEL_CACHE.keys())
    for key in keys:
        if retain_key is not None and key == retain_key:
            continue
        MODEL_CACHE.pop(key, None)
    gc.collect()


def resolve_runtime_command(command: dict) -> dict:
    snapshot = runtime_snapshot() or {}
    command = command if isinstance(command, dict) else {}

    requested_device = str(command.get("device") or "").strip()
    requested_compute_type = str(command.get("computeType") or "").strip()

    if not requested_compute_type and requested_device:
      requested_compute_type = "auto"
    elif not requested_compute_type:
      requested_compute_type = str(snapshot.get("computeType") or "auto").strip() or "auto"

    return {
        "model": str(command.get("model") or snapshot.get("model") or "base.en").strip() or "base.en",
        "modelDir": str(command.get("modelDir") or snapshot.get("modelDir") or "").strip(),
        "device": requested_device or str(snapshot.get("device") or "auto").strip() or "auto",
        "computeType": requested_compute_type,
        "initialPrompt": str(command.get("initialPrompt") or "").strip(),
        "language": str(command.get("language") or "").strip(),
    }


def resolved_runtime_cache_key(command: dict):
    resolved = resolve_runtime_command(command)
    selected_device = normalize_device(str(resolved.get("device") or "auto").strip() or "auto")
    selected_compute_type = normalize_compute_type(
        str(resolved.get("computeType") or "auto").strip() or "auto",
        selected_device,
    )
    return cache_key(
        str(resolved.get("model") or "base.en").strip() or "base.en",
        str(resolved.get("modelDir") or "").strip(),
        selected_device,
        selected_compute_type,
    )


def load_model(model_name: str, model_dir: str, requested_device: str, requested_compute_type: str):
    ensure_whisper_imported()

    selected_device = normalize_device(requested_device)
    selected_compute_type = normalize_compute_type(requested_compute_type, selected_device)
    attempts = [(selected_device, selected_compute_type)]
    fallback_allowed = allow_cpu_fallback(requested_device)
    if selected_device != "cpu" and fallback_allowed:
        attempts.append(("cpu", "int8"))

    last_error = None
    for attempt_device, attempt_compute_type in attempts:
        key = cache_key(model_name, model_dir, attempt_device, attempt_compute_type)
        if key in MODEL_CACHE:
            runtime = {
                "model": model_name,
                "modelDir": model_dir,
                "device": attempt_device,
                "computeType": attempt_compute_type,
                "cudaDeviceCount": cuda_device_count(),
                "warmed": True,
            }
            return MODEL_CACHE[key], runtime

        model_kwargs = {
            "device": attempt_device,
            "compute_type": attempt_compute_type,
        }
        if model_dir:
            model_kwargs["download_root"] = model_dir

        try:
            model = WhisperModel(model_name, **model_kwargs)
        except Exception as error:  # pragma: no cover - native runtime surface
            last_error = error
            if fallback_allowed and attempt_device != "cpu" and cuda_runtime_unavailable(error_text(error)):
                mark_cuda_runtime_unavailable(dictray_cuda.describe_load_failure(error_text(error)))
                continue
            raise

        MODEL_CACHE[key] = model
        runtime = {
            "model": model_name,
            "modelDir": model_dir,
            "device": attempt_device,
            "computeType": attempt_compute_type,
            "cudaDeviceCount": cuda_device_count(),
            "warmed": True,
        }
        return model, runtime

    raise RuntimeError(error_text(last_error) or "Failed to load the faster-whisper model")


def clear_vad_cache() -> None:
    """Clear the cached Silero VAD ONNX session.

    faster-whisper caches the VAD model via @functools.lru_cache on
    get_vad_model().  The underlying ONNX Runtime InferenceSession
    corrupts its internal thread-pool / arena state after repeated
    inferences on Windows, causing subsequent model.transcribe() calls
    to hang.  Clearing the cache forces a fresh session (~50-100 ms).
    """
    try:
        from faster_whisper.vad import get_vad_model
        get_vad_model.cache_clear()
    except Exception:
        pass


def parse_language_candidates(language: str) -> list[str]:
    return [code for code in (part.strip().lower() for part in str(language or "").split(",")) if code]


# Below this share of the allowed languages' total, a clip (a mumbled "ok") says
# too little about its language, and the one spoken just before it is kept.
CLEAR_LANGUAGE_SHARE = 0.9


@contextmanager
def first_encoding_reused(model):
    """Runs the encoder once for a clip that is detected, then transcribed.

    Encoding is most of the work on short clips, and faster-whisper does it
    again after detect_language(). Only the first encoding is kept, and only
    for the very same features. Used while holding TRANSCRIBE_LOCK.
    """
    encode = getattr(model, "encode", None)
    if encode is None:
        yield
        return
    kept = []

    def encode_once(features):
        if not kept:
            output = encode(features)
            kept.append((features, output))
            return output
        known, output = kept[0]
        if output is not None and np.array_equal(known, features):
            kept[0] = (known, None)
            return output
        return encode(features)

    model.encode = encode_once
    try:
        yield
    finally:
        # Uncovers the class's own method again.
        del model.encode


def detection_features(model, audio):
    # The first 30 s, without the extractor's extra last frame: exactly what
    # transcribe() encodes first.
    extractor = model.feature_extractor
    return extractor(audio[: extractor.n_samples])[..., :-1]


def pick_candidate_language(model, audio, candidates: list[str], hint: str = "") -> str:
    # Free detection weighs every Whisper language, so a short or accented
    # clip can come back as a language the speaker never uses. Score the audio
    # once and keep the likeliest of the allowed ones instead.
    detect_language = getattr(model, "detect_language", None)
    if detect_language is None:  # faster-whisper < 1.1
        return ""
    try:
        _language, _probability, all_probabilities = detect_language(features=detection_features(model, audio))
    except Exception:
        return ""
    probabilities = dict(all_probabilities or [])
    picked = max(candidates, key=lambda code: probabilities.get(code, 0.0))
    total = sum(probabilities.get(code, 0.0) for code in candidates)
    if hint in candidates and probabilities.get(picked, 0.0) < CLEAR_LANGUAGE_SHARE * total:
        return hint
    return picked


def run_transcribe(model, audio, vad_filter: bool, initial_prompt: str = "", language: str = "", language_hint: str = ""):
    with first_encoding_reused(model):
        return detect_and_transcribe(model, audio, vad_filter, initial_prompt, language, language_hint)


def detect_and_transcribe(model, audio, vad_filter: bool, initial_prompt: str, language: str, language_hint: str):
    transcribe_kwargs = {
        "beam_size": 1,
        "best_of": 1,
        "temperature": 0.0,
        "vad_filter": vad_filter,
        "condition_on_previous_text": False,
    }
    normalized_prompt = str(initial_prompt or "").strip()
    if normalized_prompt:
        transcribe_kwargs["initial_prompt"] = normalized_prompt
    # `language` is one code to force it, several ("en,fr") to detect among
    # them, or empty to detect freely from the first 30 s. English-only (.en)
    # models ignore it and always transcribe English. `language_hint` is the
    # language spoken just before, kept when this clip's own is unclear.
    # `audio` is a file path or 16 kHz float samples.
    candidates = parse_language_candidates(language)
    if len(candidates) == 1:
        transcribe_kwargs["language"] = candidates[0]
    elif len(candidates) > 1 and getattr(getattr(model, "model", None), "is_multilingual", True):
        if isinstance(audio, str):
            audio = decode_audio(audio, sampling_rate=model.feature_extractor.sampling_rate)
        picked = pick_candidate_language(model, audio, candidates, language_hint)
        if picked:
            transcribe_kwargs["language"] = picked
    segments, info = model.transcribe(
        audio,
        **transcribe_kwargs,
    )
    # Fully consume the generator to release internal ctranslate2 resources.
    # Lazy iteration can leave the model in a busy state, blocking subsequent calls.
    segment_list = list(segments)
    del segments
    transcript = " ".join(segment.text.strip() for segment in segment_list if segment.text.strip()).strip()
    language = (getattr(info, "language", None) or "en").strip() or "en"
    del segment_list
    return transcript, language


def perform_transcribe(model, audio, initial_prompt: str = "", language: str = "", language_hint: str = ""):
    # Press-to-talk dictation is sensitive to clipped starts and ends. Running
    # faster-whisper with VAD enabled as the primary pass can return a non-empty
    # transcript while still trimming quiet edge words, so prefer the full-audio
    # pass here. The VAD cache is still cleared to keep Windows runtime behavior
    # stable even when the model internals touch the VAD module.
    transcript, detected_language = run_transcribe(model, audio, False, initial_prompt, language, language_hint)
    clear_vad_cache()
    gc.collect()
    return transcript, detected_language


def transcribe_with_runtime(model_name: str, model_dir: str, requested_device: str, requested_compute_type: str, audio, initial_prompt: str = "", language: str = "", language_hint: str = ""):
    model, runtime = load_model(model_name, model_dir, requested_device, requested_compute_type)
    fallback_allowed = allow_cpu_fallback(requested_device)
    try:
        transcript, detected_language = perform_transcribe(model, audio, initial_prompt, language, language_hint)
        return runtime, transcript, detected_language
    except Exception as error:
        if fallback_allowed and runtime.get("device") != "cpu" and cuda_runtime_unavailable(error_text(error)):
            mark_cuda_runtime_unavailable(dictray_cuda.describe_load_failure(error_text(error)))
            discard_runtime(runtime)
            fallback_model, fallback_runtime = load_model(model_name, model_dir, "cpu", "int8")
            transcript, detected_language = perform_transcribe(fallback_model, audio, initial_prompt, language, language_hint)
            return fallback_runtime, transcript, detected_language
        raise


def write_silent_wav(file_path: str, duration_ms: int = 120) -> None:
    sample_rate = 16000
    sample_count = max(1, int(sample_rate * max(1, duration_ms) / 1000))
    with wave.open(file_path, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(b"\x00\x00" * sample_count)


def runtime_payload(*, ok: bool = True, error: str = "") -> dict[str, object]:
    snapshot = runtime_snapshot()
    payload: dict[str, object] = {
        "ok": ok,
        "ready": bool(snapshot),
        "busy": TRANSCRIBE_LOCK.locked(),
        "cudaDeviceCount": cuda_device_count(),
        "cudaLibraryDirs": len(CUDA_LIBRARY_DIRS),
    }
    reason = gpu_unavailable_reason()
    if reason:
        # Still ok: dictation works on the CPU. The tray shows the reason and
        # offers to install the CUDA libraries.
        payload["gpuUnavailableReason"] = reason
        # Only missing libraries are set here; the tray offers the install for this kind.
        payload["gpuUnavailableKind"] = dictray_cuda.MISSING_LIBRARIES
    if snapshot:
        payload.update(snapshot)
    if error:
        payload["error"] = error
    return payload


def warm_runtime(command: dict) -> dict:
    resolved = resolve_runtime_command(command)
    model_name = str(resolved.get("model") or "base.en").strip() or "base.en"
    model_dir = str(resolved.get("modelDir") or "").strip()
    temp_path = ""
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as handle:
            temp_path = handle.name
        write_silent_wav(temp_path)
        with TRANSCRIBE_LOCK:
            runtime, _transcript, _language = transcribe_with_runtime(
                model_name,
                model_dir,
                str(resolved.get("device") or "auto").strip() or "auto",
                str(resolved.get("computeType") or "auto").strip() or "auto",
                temp_path,
                str(resolved.get("initialPrompt") or "").strip(),
                str(resolved.get("language") or "").strip(),
            )
        set_active_runtime(runtime)
        return {
            **runtime_payload(),
            "cacheSize": len(MODEL_CACHE),
        }
    finally:
        if temp_path:
            try:
                os.unlink(temp_path)
            except FileNotFoundError:
                pass


def live_signature(command: dict) -> tuple:
    return tuple(
        str(command.get(key) or "").strip()
        for key in ("model", "modelDir", "device", "computeType", "initialPrompt", "language")
    )


def start_live_session(session_id: str, command: dict):
    def transcribe(pcm: bytes, language: str):
        samples, _stats = analyze_and_gain(np.frombuffer(pcm, dtype="<i2"))
        runtime, text, detected = transcribe_with_runtime(
            str(command.get("model") or "base.en").strip() or "base.en",
            str(command.get("modelDir") or "").strip(),
            str(command.get("device") or "auto").strip() or "auto",
            str(command.get("computeType") or "auto").strip() or "auto",
            samples.astype(np.float32) / 32768.0,
            str(command.get("initialPrompt") or "").strip(),
            language or str(command.get("language") or "").strip(),
        )
        set_active_runtime(runtime)
        return text, detected

    return live_transcript.LiveSession(
        session_id, live_signature(command), live_transcript.SpeechDetector(), transcribe, TRANSCRIBE_LOCK
    )


def feed_live_session(session_id: str, offset: int, command: dict, pcm: bytes) -> None:
    global LIVE_SESSION
    if not session_id:
        raise ValueError("A live recording needs an id.")
    session = LIVE_SESSION
    if offset == 0:
        if session:
            session.close()
        LIVE_SESSION = session = start_live_session(session_id, command)
    if session is None or session.id != session_id:
        raise ValueError("Unknown live recording.")
    session.feed(offset, pcm)


def close_live_session(session_id: str) -> None:
    global LIVE_SESSION
    session = LIVE_SESSION
    if session and session.id == session_id:
        session.close()
        LIVE_SESSION = None


def recorder_pcm(audio_bytes: bytes):
    """The samples of a 16-bit mono 16 kHz WAV exactly as recorded, or None."""
    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as handle:
            if (handle.getnchannels(), handle.getsampwidth(), handle.getframerate()) != (1, 2, 16000):
                return None
            return handle.readframes(handle.getnframes())
    except Exception:
        return None


def finish_live_session(session_id: str, command: dict, audio_bytes: bytes):
    """The result for a recording followed live, or None to transcribe it whole."""
    session = LIVE_SESSION
    if not session_id or session is None or session.id != session_id:
        return None
    try:
        pcm = recorder_pcm(audio_bytes) if session.signature == live_signature(command) else None
        return session.finish(pcm) if pcm else None
    except Exception:
        return None
    finally:
        close_live_session(session_id)


def transcribe_audio(command: dict, audio_bytes: bytes, content_type: str, live_id: str = "") -> dict:
    if not audio_bytes:
        raise ValueError("Audio body is empty.")

    started = time.perf_counter()
    live = finish_live_session(live_id, command, audio_bytes)
    if live and live["transcript"]:
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        return {
            "ok": True,
            **(runtime_snapshot() or {}),
            "transcript": live["transcript"],
            "language": live["language"],
            "timingsMs": {"normalize": 0, "transcribe": elapsed_ms, "total": elapsed_ms},
            "live": {"chunks": live["chunks"], "seconds": live["seconds"]},
        }

    normalize_started = time.perf_counter()
    audio, audio_stats = normalize_audio(audio_bytes, content_type)
    normalize_ms = round((time.perf_counter() - normalize_started) * 1000)

    with TRANSCRIBE_LOCK:
        transcribe_started = time.perf_counter()
        runtime, transcript, language = transcribe_with_runtime(
            str(command.get("model") or "base.en").strip() or "base.en",
            str(command.get("modelDir") or "").strip(),
            str(command.get("device") or "auto").strip() or "auto",
            str(command.get("computeType") or "auto").strip() or "auto",
            audio,
            str(command.get("initialPrompt") or "").strip(),
            str(command.get("language") or "").strip(),
            str(command.get("languageHint") or "").strip().lower(),
        )
        transcribe_ms = round((time.perf_counter() - transcribe_started) * 1000)

    set_active_runtime(runtime)
    return {
        "ok": True,
        **runtime,
        "transcript": transcript,
        "language": language,
        "audioStats": audio_stats,
        "timingsMs": {
            "normalize": normalize_ms,
            "transcribe": transcribe_ms,
            "total": round((time.perf_counter() - started) * 1000),
        },
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "DicTraySttDaemon/1.0"

    def log_message(self, format: str, *args) -> None:  # pragma: no cover - silence stdlib server logging
        return

    def send_json(self, status: int, payload: dict) -> None:
        body = json_bytes(payload)
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def stt_command(self) -> dict:
        initial_prompt = (
            decode_header_base64(self.headers.get("X-Stt-Initial-Prompt-B64", ""))
            or self.headers.get("X-Stt-Initial-Prompt", "")
        )
        return {
            "model": self.headers.get("X-Stt-Model", "base.en"),
            "modelDir": self.headers.get("X-Stt-Model-Dir", ""),
            "device": self.headers.get("X-Stt-Device", "auto"),
            "computeType": self.headers.get("X-Stt-Compute-Type", "auto"),
            "initialPrompt": initial_prompt,
            "language": self.headers.get("X-Stt-Language", ""),
            "languageHint": self.headers.get("X-Stt-Language-Hint", ""),
        }

    def do_GET(self) -> None:  # pragma: no cover - simple stdlib entrypoint
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            if IMPORT_ERROR:
                self.send_json(503, runtime_payload(ok=False, error=IMPORT_ERROR))
                return
            self.send_json(200, runtime_payload())
            return
        if parsed.path == "/runtime":
            if IMPORT_ERROR:
                self.send_json(503, runtime_payload(ok=False, error=IMPORT_ERROR))
                return
            payload = runtime_payload()
            payload["availableDevices"] = available_devices()
            self.send_json(200, payload)
            return
        self.send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:  # pragma: no cover - simple stdlib entrypoint
        parsed = urlparse(self.path)
        content_length = max(0, int(self.headers.get("Content-Length", "0") or 0))
        raw_body = self.rfile.read(content_length) if content_length > 0 else b""

        try:
            if IMPORT_ERROR:
                raise RuntimeError(IMPORT_ERROR)

            if parsed.path == "/warm":
                payload = warm_runtime(read_json_bytes(raw_body))
                self.send_json(200, payload)
                return

            if parsed.path == "/transcribe":
                result = transcribe_audio(
                    self.stt_command(),
                    raw_body,
                    self.headers.get("Content-Type", "application/octet-stream"),
                    self.headers.get("X-Stt-Live-Id", "").strip(),
                )
                self.send_json(200, result)
                return

            if parsed.path == "/live":
                feed_live_session(
                    self.headers.get("X-Stt-Live-Id", "").strip(),
                    int(self.headers.get("X-Stt-Live-Offset", "-1")),
                    self.stt_command(),
                    raw_body,
                )
                self.send_json(200, {"ok": True})
                return

            if parsed.path == "/live/cancel":
                close_live_session(self.headers.get("X-Stt-Live-Id", "").strip())
                self.send_json(200, {"ok": True})
                return

            if parsed.path == "/shutdown":
                self.send_json(200, {"ok": True, "shutdown": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return

            self.send_json(404, {"ok": False, "error": "Not found"})
        except Exception as error:
            self.send_json(503, runtime_payload(ok=False, error=error_text(error) or "Unknown daemon error"))

    def do_PUT(self) -> None:  # pragma: no cover - simple stdlib entrypoint
        parsed = urlparse(self.path)
        content_length = max(0, int(self.headers.get("Content-Length", "0") or 0))
        raw_body = self.rfile.read(content_length) if content_length > 0 else b""

        try:
            if IMPORT_ERROR:
                raise RuntimeError(IMPORT_ERROR)

            if parsed.path == "/runtime":
                command = read_json_bytes(raw_body)
                current = runtime_snapshot()
                next_key = resolved_runtime_cache_key(command)
                current_key = runtime_cache_key(current) if current else None
                if current_key != next_key:
                    # Under ThreadingHTTPServer this can now run while another
                    # thread is inside model.transcribe(). Dropping the last
                    # reference to a WhisperModel finalises the native
                    # CTranslate2 translator mid-inference, so evict only while
                    # holding the same lock the transcribe path takes.
                    with TRANSCRIBE_LOCK:
                        clear_model_cache()
                        set_active_runtime(None)
                # Apply the requested runtime settings by warming with the new config
                payload = warm_runtime(command)
                payload["availableDevices"] = available_devices()
                self.send_json(200, payload)
                return

            self.send_json(404, {"ok": False, "error": "Not found"})
        except Exception as error:
            self.send_json(503, runtime_payload(ok=False, error=error_text(error) or "Unknown daemon error"))


def probe_cuda_at_startup() -> None:
    if cuda_device_count() <= 0:
        return
    reason = dictray_cuda.probe_runtime_libraries()
    if reason:
        mark_cuda_runtime_unavailable(reason)


def main() -> int:
    probe_cuda_at_startup()
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", default="4591")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, int(args.port)), Handler)
    server.daemon_threads = True
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:  # pragma: no cover - manual shutdown path
        return 0
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
