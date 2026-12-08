"""JWT sign/verify/decode — stdlib port of ``typeferry-ts/src/auth/server/jwt-utils.ts``.

Uses Python standard library ``hmac``, ``hashlib``, ``base64``, and ``json``.
Wire claims use camelCase (``userId``, ``sessionId``) to match tokens issued by
the TypeScript server; the Python payload type uses snake_case field names and
this module translates at the boundary.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import re
import time
from collections.abc import Callable
from typing import Any, NoReturn

from typeferry.auth.types import AccessTokenPayload, AuthConfig

JWT_CLOCK_SKEW_SECONDS = 5

_BEARER_RE = re.compile(r"\ABearer\s+", re.IGNORECASE | re.ASCII)
_BASE64URL_SEGMENT_RE = re.compile(r"\A[A-Za-z0-9_-]+\Z", re.ASCII)

_HMAC_DIGESTS: dict[str, Callable[[], Any]] = {
    "HS256": hashlib.sha256,
    "HS384": hashlib.sha384,
    "HS512": hashlib.sha512,
}


def _reject_json_constant(token: str) -> NoReturn:
    raise ValueError(f"Non-finite JSON constant in JWT: {token}")


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    if not _BASE64URL_SEGMENT_RE.match(segment):
        raise ValueError("Malformed base64url segment")
    padded = segment + "=" * (-len(segment) % 4)
    decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
    if _b64url_encode(decoded) != segment:
        raise ValueError("Non-canonical base64url segment")
    return decoded


def _encode_json_segment(value: dict[str, Any]) -> str:
    raw = json.dumps(value, separators=(",", ":"), allow_nan=False).encode("utf-8")
    return _b64url_encode(raw)


def _decode_json_segment(segment: str) -> dict[str, Any]:
    raw_bytes = _b64url_decode(segment)
    parsed = json.loads(
        raw_bytes.decode("utf-8"),
        parse_constant=_reject_json_constant,
    )
    if not isinstance(parsed, dict):
        raise ValueError("JWT segment must decode to a JSON object")
    return parsed


def _split_jwt_segments(token: str) -> tuple[str, str, str]:
    clean_token = _BEARER_RE.sub("", token)
    segments = clean_token.split(".")
    if len(segments) != 3:
        raise ValueError("JWT must have three dot-separated segments")
    header_seg, payload_seg, sig_seg = segments
    if (
        not _BASE64URL_SEGMENT_RE.match(header_seg)
        or not _BASE64URL_SEGMENT_RE.match(payload_seg)
        or not _BASE64URL_SEGMENT_RE.match(sig_seg)
    ):
        raise ValueError("Malformed JWT segment")
    return header_seg, payload_seg, sig_seg


def _validate_config(config: AuthConfig) -> Callable[[], Any]:
    if not isinstance(config.secret, str) or not config.secret:
        raise ValueError("JWT secret must be a non-empty string")
    digest = _HMAC_DIGESTS.get(config.algorithm)
    if digest is None:
        raise ValueError(f"Unsupported JWT algorithm: {config.algorithm}")
    return digest


def _payload_to_wire(payload: AccessTokenPayload) -> dict[str, Any]:
    wire: dict[str, Any] = {
        "userId": payload.user_id,
        "sessionId": payload.session_id,
        "iat": payload.iat,
        "exp": payload.exp,
    }
    if payload.claims is not None:
        wire["claims"] = payload.claims
    return wire


def _payload_from_wire(decoded: dict[str, Any]) -> AccessTokenPayload:
    user_id = decoded["userId"]
    session_id = decoded["sessionId"]
    iat = decoded["iat"]
    exp = decoded["exp"]
    if not isinstance(user_id, str) or not user_id:
        raise ValueError("Invalid userId claim")
    if not isinstance(session_id, str) or not session_id:
        raise ValueError("Invalid sessionId claim")
    if isinstance(iat, bool) or not isinstance(iat, (int, float)) or not math.isfinite(iat):
        raise ValueError("Invalid iat claim")
    if isinstance(exp, bool) or not isinstance(exp, (int, float)) or not math.isfinite(exp):
        raise ValueError("Invalid exp claim")
    return AccessTokenPayload(
        user_id=user_id,
        session_id=session_id,
        iat=int(iat),
        exp=int(exp),
        claims=decoded.get("claims") if isinstance(decoded.get("claims"), dict) else None,
    )


def sign_access_token(payload: AccessTokenPayload, config: AuthConfig) -> str:
    """Sign an access token with the configured HMAC algorithm.

    Always passes an explicit ``alg`` header matching ``config.algorithm`` to
    prevent algorithm-confusion attacks (PROTOCOL.md §8.2).
    """

    digest = _validate_config(config)
    header_seg = _encode_json_segment({"alg": config.algorithm, "typ": "JWT"})
    payload_seg = _encode_json_segment(_payload_to_wire(payload))
    signing_input = f"{header_seg}.{payload_seg}"
    signature = hmac.new(
        config.secret.encode("utf-8"),
        signing_input.encode("ascii"),
        digest,
    ).digest()
    return f"{signing_input}.{_b64url_encode(signature)}"


def verify_access_token(
    token: str, config: AuthConfig
) -> AccessTokenPayload | None:
    """Verify and decode an HMAC access token; returns None on any failure."""

    try:
        if not isinstance(token, str):
            return None
        digest = _validate_config(config)
        header_seg, payload_seg, sig_seg = _split_jwt_segments(token)
        header = _decode_json_segment(header_seg)
        if header.get("alg") != config.algorithm:
            return None

        provided_sig = _b64url_decode(sig_seg)
        expected_sig = hmac.new(
            config.secret.encode("utf-8"),
            f"{header_seg}.{payload_seg}".encode("ascii"),
            digest,
        ).digest()
        if not hmac.compare_digest(provided_sig, expected_sig):
            return None

        decoded = _decode_json_segment(payload_seg)
        now = time.time()

        exp = decoded.get("exp")
        if isinstance(exp, bool) or not isinstance(exp, (int, float)) or not math.isfinite(exp):
            return None
        if now >= exp:
            return None

        nbf = decoded.get("nbf")
        if nbf is not None:
            if isinstance(nbf, bool) or not isinstance(nbf, (int, float)) or not math.isfinite(nbf):
                return None
            if now < nbf:
                return None

        iat = decoded.get("iat")
        if isinstance(iat, bool) or not isinstance(iat, (int, float)) or not math.isfinite(iat):
            return None

        max_age = config.access_token_expiry_minutes * 60
        if max_age <= 0 or (now - iat) >= max_age or iat > (now + JWT_CLOCK_SKEW_SECONDS):
            return None

        return _payload_from_wire(decoded)
    except Exception:
        return None


def decode_token(token: str) -> AccessTokenPayload | None:
    """Decode a token WITHOUT verifying the signature.

    Intended for inspection only (e.g. reading claims on an expired
    token). Callers MUST NOT trust the contents.
    """

    try:
        if not isinstance(token, str):
            return None
        header_seg, payload_seg, _ = _split_jwt_segments(token)
        _ = _decode_json_segment(header_seg)
        decoded = _decode_json_segment(payload_seg)
        return _payload_from_wire(decoded)
    except Exception:
        return None
