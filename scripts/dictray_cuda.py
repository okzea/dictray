"""Find, register and probe the NVIDIA CUDA 12 libraries CTranslate2 needs.

CTranslate2 4.x links against cuBLAS 12 and cuDNN 9 but does not ship them.
DicTray installs them from the `nvidia-cublas-cu12` / `nvidia-cudnn-cu12`
wheels into one of these roots, each holding `nvidia/<package>/bin` (Windows)
or `nvidia/<package>/lib` (Linux):

- every directory in DICTRAY_CUDA_LIBRARY_ROOT (os.pathsep separated),
- the per-user root the tray's "Enable GPU Acceleration" action installs into,
  so the download survives replacing the app folder with a newer release,
- the Python runtime's own site-packages (`pnpm gpu:setup` in an older dev
  build, or a package built with --with-cuda).

A system-wide CUDA Toolkit and cuDNN on PATH work too: the probe searches PATH
the same way CTranslate2's loader does.

Keep the default root in sync with src/gpu-acceleration.mjs.
"""

from __future__ import annotations

import os
import re
import sys

CUDA_PACKAGES = ("nvidia-cublas-cu12", "nvidia-cudnn-cu12")
LIBRARY_ROOT_ENV = "DICTRAY_CUDA_LIBRARY_ROOT"

# What the daemon reports as gpuUnavailableKind. Only MISSING_LIBRARIES can be
# fixed by installing the libraries, so only it offers the download.
MISSING_LIBRARIES = "missing-libraries"

# Loaded up front on Windows so a missing library is known before the first
# transcription, instead of surfacing as a failed (or hung) CUDA inference.
_WINDOWS_REQUIRED_LIBRARIES = ("cublas64_12.dll", "cublasLt64_12.dll", "cudnn64_9.dll")

# A library that could not be loaded, as CTranslate2 words it ("Library
# cublas64_12.dll is not found or cannot be loaded") and as the loader does.
# Errors from a loaded library, such as CUBLAS_STATUS_ALLOC_FAILED when another
# program holds the VRAM, are runtime faults and do not match.
_LOAD_FAILURE = re.compile(
    r"(cublas|cudnn|cudart|nvrtc|libcu\w*)\S*\s.*?(is not found|not found|cannot be loaded|could not be loaded|load failed|failed to load|cannot open shared object)"
    r"|(could not load|cannot load|unable to load|failed to load)[^\n]*?(cublas|cudnn|cudart|nvrtc)",
    re.IGNORECASE,
)

_DLL_DIRECTORY_HANDLES = []


def default_library_root() -> str:
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
        return os.path.join(base, "DicTray", "cuda12")
    if sys.platform == "darwin":
        return ""
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
    return os.path.join(base, "dictray", "cuda12")


def library_roots() -> list[str]:
    roots = [part for part in os.environ.get(LIBRARY_ROOT_ENV, "").split(os.pathsep) if part.strip()]
    roots.append(default_library_root())
    try:
        import sysconfig

        roots.append(sysconfig.get_paths().get("purelib") or "")
    except Exception:
        pass

    seen = set()
    result = []
    for root in roots:
        if not root:
            continue
        absolute = os.path.abspath(root)
        key = os.path.normcase(absolute)
        if key in seen:
            continue
        seen.add(key)
        result.append(absolute)
    return result


def discover_library_dirs() -> list[str]:
    lib_subdir = "bin" if os.name == "nt" else "lib"
    discovered = []
    for root in library_roots():
        nvidia_root = os.path.join(root, "nvidia")
        try:
            entries = sorted(os.listdir(nvidia_root))
        except OSError:
            continue
        for entry in entries:
            lib_dir = os.path.join(nvidia_root, entry, lib_subdir)
            if os.path.isdir(lib_dir):
                discovered.append(lib_dir)
    return discovered


def register_library_dirs() -> list[str]:
    """Make the discovered libraries loadable; call before importing ctranslate2.

    Windows: CTranslate2 loads cuBLAS/cuDNN with a plain LoadLibrary, which
    searches PATH, so PATH is extended; os.add_dll_directory covers the DLLs
    those libraries load in turn.

    Linux: the loader reads LD_LIBRARY_PATH once at process start, so setting it
    here is too late. The tray puts the same directories in the daemon's
    environment before starting it (buildSpeechChildEnv in speech-tools.mjs).
    """
    discovered = discover_library_dirs()
    if not discovered:
        return []

    if os.name == "nt":
        for lib_dir in discovered:
            try:
                _DLL_DIRECTORY_HANDLES.append(os.add_dll_directory(lib_dir))
            except Exception:
                pass

    path_var = "PATH" if os.name == "nt" else "LD_LIBRARY_PATH"
    os.environ[path_var] = os.pathsep.join(discovered + [os.environ.get(path_var, "")])
    return discovered


def probe_runtime_libraries() -> str:
    """Return why the CUDA runtime libraries cannot load, or "" if they can.

    Only Windows is probed: on Linux an in-process probe would not see what the
    loader saw at process start. On Windows winmode=0 makes ctypes use the
    standard LoadLibrary search, PATH included, which is what CTranslate2 does;
    Python's default (LOAD_LIBRARY_SEARCH_DEFAULT_DIRS) skips PATH and would
    report a CUDA Toolkit install on PATH as missing.
    """
    if os.name != "nt":
        return ""
    import ctypes

    for name in _WINDOWS_REQUIRED_LIBRARIES:
        try:
            ctypes.WinDLL(name, winmode=0)
        except OSError:
            return f"CUDA libraries not installed ({name} not found)"
    return ""


def is_library_load_failure(message: str) -> bool:
    """True when a CUDA library could not be loaded at all (fixable by installing it)."""
    return bool(_LOAD_FAILURE.search(str(message or "")))


def describe_load_failure(message: str) -> str:
    text = " ".join(str(message or "").split())
    return f"CUDA libraries not loadable: {text[:160]}" if text else "CUDA libraries not loadable"
