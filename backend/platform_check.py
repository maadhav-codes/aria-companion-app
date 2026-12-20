"""Runtime platform validation for Apple Silicon arm64."""

import platform


def assert_arm64() -> None:
    """Fail fast if running under Rosetta or x86_64 Python."""
    machine = platform.machine()
    if machine != "arm64":
        raise RuntimeError(
            f"Unsupported architecture '{machine}'. "
            "Aria requires native Apple Silicon arm64 Python (not Rosetta/x86_64)."
        )
