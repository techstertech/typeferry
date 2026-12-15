"""``@sensitive`` — redact method parameters and results from logs/telemetry."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from typeferry.decorators.metadata import get_method_metadata


def sensitive(fn: Callable[..., Any]) -> Callable[..., Any]:
    """Mark a method as sensitive so params, results, and errors are redacted."""

    meta = get_method_metadata(fn)
    meta.sensitive = True
    return fn
