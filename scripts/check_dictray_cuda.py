"""Regression checks for dictray_cuda.py. Run by scripts/check.mjs."""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dictray_cuda  # noqa: E402

LOAD_FAILURES = [
    "Library cublas64_12.dll is not found or cannot be loaded",
    "Library cudnn_ops64_9.dll is not found or cannot be loaded",
    "Could not load library cudnn_ops_infer64_8.dll. Error code 126",
    "libcublasLt.so.12: cannot open shared object file: No such file or directory",
    "Unable to load any of {libcudnn_cnn.so.9.1.0, libcudnn_cnn.so.9.1, libcudnn_cnn.so.9, libcudnn_cnn.so}",
]

RUNTIME_FAULTS = [
    "cuBLAS failed with status CUBLAS_STATUS_ALLOC_FAILED",
    "CUDA failed with error out of memory",
    "cuDNN failed with status CUDNN_STATUS_EXECUTION_FAILED",
    "CUDA failed with error an illegal memory access was encountered",
    "",
]

failed = 0
for message in LOAD_FAILURES:
    if not dictray_cuda.is_library_load_failure(message):
        print(f"[check] FAIL load failure not recognised: {message}")
        failed += 1
for message in RUNTIME_FAULTS:
    if dictray_cuda.is_library_load_failure(message):
        print(f"[check] FAIL runtime fault taken for a missing library: {message}")
        failed += 1

if failed:
    sys.exit(1)
print(f"[check] dictray_cuda: {len(LOAD_FAILURES) + len(RUNTIME_FAULTS)} checks passed.")
