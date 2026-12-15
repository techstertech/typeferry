"""Base64 encoder/decoder — port of ``typeferry-ts/src/ejson/base64.ts``.

The encoding alphabet MUST be the standard MIME alphabet
(``A-Za-z0-9+/``). The decoder additionally accepts URL-safe input
(``-`` and ``_``) as described in PROTOCOL.md §3.2.

We intentionally avoid the stdlib ``base64`` module so that behavior
stays byte-identical to the TS port — stdlib is stricter about
padding, URL-safe handling, and whitespace than the TS implementation.
"""

from __future__ import annotations

import base64
import binascii

BASE64_ALPHABET = (
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
)

_INVALID_CHAR = 0xFF
_URLSAFE_TRANSLATE = str.maketrans("-_", "+/")

_LOOKUP = bytearray([_INVALID_CHAR] * 256)
for _i, _c in enumerate(BASE64_ALPHABET):
    _LOOKUP[ord(_c)] = _i
_LOOKUP[ord("-")] = 62
_LOOKUP[ord("_")] = 63


def _read_char(value: str, index: int) -> int:
    code = ord(value[index])
    if code >= 256:
        raise ValueError("Invalid base64 character")
    decoded = _LOOKUP[code]
    if decoded == _INVALID_CHAR:
        raise ValueError("Invalid base64 character")
    return decoded


def encode_base64(data: bytes) -> str:
    """Encode ``bytes`` as base64 (standard alphabet, ``=`` padded)."""

    out: list[str] = []
    length = len(data)

    for index in range(0, length, 3):
        byte0 = data[index] if index < length else 0
        byte1 = data[index + 1] if index + 1 < length else 0
        byte2 = data[index + 2] if index + 2 < length else 0
        chunk = (byte0 << 16) | (byte1 << 8) | byte2
        remaining = length - index

        out.append(BASE64_ALPHABET[(chunk >> 18) & 63])
        out.append(BASE64_ALPHABET[(chunk >> 12) & 63])
        out.append(BASE64_ALPHABET[(chunk >> 6) & 63] if remaining > 1 else "=")
        out.append(BASE64_ALPHABET[chunk & 63] if remaining > 2 else "=")

    return "".join(out)


def decode_base64(value: str) -> bytes:
    """Decode a base64 string. Accepts both standard and URL-safe alphabets."""

    if len(value) % 4 != 0:
        raise ValueError("Invalid base64 string length")
    if not value:
        return b""

    pad_index = value.find("=")
    if pad_index != -1:
        pad_count = len(value) - pad_index
        if pad_count not in (1, 2) or value[pad_index:] != "=" * pad_count:
            raise ValueError("Invalid base64 padding")
        last_code = _read_char(value, pad_index - 1)
        if (pad_count == 2 and (last_code & 0x0F) != 0) or (
            pad_count == 1 and (last_code & 0x03) != 0
        ):
            raise ValueError("Invalid base64 padding bits")

    normalized = value.translate(_URLSAFE_TRANSLATE) if ("-" in value or "_" in value) else value
    try:
        return base64.b64decode(normalized, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Invalid base64 character") from exc
