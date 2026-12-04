"""The espeakng_loader wheel points at its build machine's data path; use Homebrew's espeak-ng instead."""
import subprocess

import misaki.espeak  # noqa: F401  (sets the broken paths first, so ours win)
from phonemizer.backend.espeak.wrapper import EspeakWrapper

_prefix = subprocess.run(["brew", "--prefix", "espeak-ng"], capture_output=True, text=True, check=True).stdout.strip()
EspeakWrapper.set_library(f"{_prefix}/lib/libespeak-ng.dylib")
EspeakWrapper.set_data_path(f"{_prefix}/share/espeak-ng-data")
