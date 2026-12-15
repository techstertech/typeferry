"""Google OAuth provider — port of
``typeferry-ts/src/auth/server/oauth/google.ts``.

Exchanges an authorization code for a verified user profile via the
Google Identity Platform using non-blocking ``httpx.AsyncClient`` calls,
redirect blocking, bounded response reads, ``Cache-Control``-aware JWKS
caching, and ``cryptography`` RS256 signature verification.
"""

from __future__ import annotations

import asyncio
import base64
import json
import math
import time
from dataclasses import dataclass, field
from typing import Any

from typeferry.auth.oauth.types import OAuthUserProfile

_GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"  # noqa: S105 — public Google OAuth endpoint URL.
_GOOGLE_JWKS_ENDPOINT = "https://www.googleapis.com/oauth2/v3/certs"
_MAX_OAUTH_RESPONSE_BYTES = 1024 * 1024
_MAX_RSA_KEY_BITS = 8192
_CLOCK_SKEW_SECONDS = 60
_DEFAULT_JWKS_CACHE_TTL_SECONDS = 300.0
_JWKS_FORCED_REFRESH_COOLDOWN_SECONDS = 30.0
_GOOGLE_ISSUERS = frozenset({"accounts.google.com", "https://accounts.google.com"})


class _SigningKeyNotFoundError(ValueError):
    """Raised when no matching JWK is found in the current key set."""


@dataclass(slots=True)
class GoogleOAuthConfig:
    client_id: str
    client_secret: str
    redirect_uri: str = "postmessage"
    token_endpoint: str = _GOOGLE_TOKEN_ENDPOINT
    jwks_endpoint: str = _GOOGLE_JWKS_ENDPOINT


@dataclass(slots=True)
class GoogleUser(OAuthUserProfile):
    """Typed Google-specific profile returned by :meth:`GoogleOAuthProvider.exchange_code`."""

    sub: str = ""
    hd: str | None = None
    """Hosted-domain claim; present only for Google Workspace accounts."""

    raw: dict[str, Any] = field(default_factory=dict)


class GoogleOAuthProvider:
    """Google OAuth provider — PROTOCOL.md §8.4."""

    name: str = "google"

    def __init__(
        self,
        config: GoogleOAuthConfig,
        *,
        http_transport: Any = None,
    ) -> None:
        if not isinstance(config.client_id, str) or not config.client_id.strip():
            raise ValueError("Google client_id must be a non-empty string")
        if not isinstance(config.client_secret, str) or not config.client_secret.strip():
            raise ValueError("Google client_secret must be a non-empty string")
        self._config = config
        self._http_transport = http_transport
        self._jwks_lock = asyncio.Lock()
        self._cached_keys: list[dict[str, Any]] = []
        self._jwks_expires_at: float = 0.0
        self._jwks_fetched_at: float = 0.0

    async def exchange_code(self, code: str) -> GoogleUser:
        """Exchange ``code`` for an ID token and return a verified profile."""

        if not isinstance(code, str) or not code.strip():
            raise ValueError("Google authorization code must be a non-empty string")

        tokens = await self._exchange(code)
        id_token = tokens.get("id_token")
        if not isinstance(id_token, str) or not id_token:
            raise ValueError("Google OAuth response missing id_token")

        keys = await self._get_jwks(force_refresh=False)
        try:
            payload = self._verify_id_token_with_keys(id_token, keys)
        except _SigningKeyNotFoundError:
            refreshed = await self._get_jwks(force_refresh=True)
            payload = self._verify_id_token_with_keys(id_token, refreshed)

        sub = payload.get("sub")
        if not isinstance(sub, str) or not sub:
            raise ValueError("Google ID token has no subject")

        return GoogleUser(
            provider="google",
            provider_id=sub,
            email=payload.get("email") if isinstance(payload.get("email"), str) else None,
            email_verified=payload.get("email_verified") is True,
            name=payload.get("name") if isinstance(payload.get("name"), str) else None,
            picture=payload.get("picture") if isinstance(payload.get("picture"), str) else None,
            sub=sub,
            hd=payload.get("hd") if isinstance(payload.get("hd"), str) else None,
            raw=payload,
        )

    # ------------------------------------------------------------------

    def _new_client(self) -> Any:
        try:
            import httpx
        except ImportError as exc:  # pragma: no cover
            raise RuntimeError(
                "GoogleOAuthProvider requires 'httpx' (installed via the "
                "'dev' or 'auth' extras)"
            ) from exc

        kwargs: dict[str, Any] = {"timeout": 10.0, "follow_redirects": False}
        if self._http_transport is not None:
            kwargs["transport"] = self._http_transport
        return httpx.AsyncClient(**kwargs)

    async def _read_bounded_json(self, response: Any) -> dict[str, Any]:
        if response.status_code < 200 or response.status_code >= 300:
            raise ValueError(f"Google OAuth HTTP {response.status_code}")

        chunks: list[bytes] = []
        total = 0
        async for chunk in response.aiter_bytes():
            total += len(chunk)
            if total > _MAX_OAUTH_RESPONSE_BYTES:
                raise ValueError("Google OAuth response is oversized")
            chunks.append(chunk)

        data = json.loads(b"".join(chunks))
        if not isinstance(data, dict):
            raise ValueError("Google OAuth returned a non-object response")
        return data

    async def _exchange(self, code: str) -> dict[str, Any]:
        async with (
            self._new_client() as client,
            client.stream(
                "POST",
                self._config.token_endpoint,
                data={
                    "code": code,
                    "client_id": self._config.client_id,
                    "client_secret": self._config.client_secret,
                    "redirect_uri": self._config.redirect_uri,
                    "grant_type": "authorization_code",
                },
            ) as response,
        ):
            return await self._read_bounded_json(response)

    async def _get_jwks(self, *, force_refresh: bool) -> list[dict[str, Any]]:
        async with self._jwks_lock:
            now = time.monotonic()
            if not force_refresh and self._cached_keys and now < self._jwks_expires_at:
                return self._cached_keys
            if (
                force_refresh
                and self._jwks_fetched_at > 0
                and (now - self._jwks_fetched_at) < _JWKS_FORCED_REFRESH_COOLDOWN_SECONDS
                and self._cached_keys
            ):
                return self._cached_keys

            async with (
                self._new_client() as client,
                client.stream("GET", self._config.jwks_endpoint) as response,
            ):
                data = await self._read_bounded_json(response)
                ttl = _parse_jwks_max_age(response.headers.get("cache-control"))

            raw_keys = data.get("keys")
            if not isinstance(raw_keys, list):
                raise ValueError("Google JWKS response missing keys array")
            self._cached_keys = [k for k in raw_keys if isinstance(k, dict)]
            self._jwks_fetched_at = now
            self._jwks_expires_at = now + ttl
            return self._cached_keys

    def _verify_id_token_with_keys(
        self, id_token: str, keys: list[dict[str, Any]]
    ) -> dict[str, Any]:
        return verify_google_id_token(
            id_token, self._config.client_id, keys, now=time.time()
        )


def _parse_jwks_max_age(cache_control: str | None) -> float:
    if not cache_control:
        return _DEFAULT_JWKS_CACHE_TTL_SECONDS
    for part in cache_control.split(","):
        trimmed = part.strip().lower()
        if trimmed in ("no-store", "no-cache"):
            return 0.0
        if trimmed.startswith("max-age="):
            raw_seconds = trimmed.removeprefix("max-age=").strip()
            if raw_seconds.isdigit():
                return float(int(raw_seconds))
    return _DEFAULT_JWKS_CACHE_TTL_SECONDS


def _decode_base64url(segment: str) -> bytes:
    if not segment or not segment.isascii():
        raise ValueError("Invalid JWT segment")
    padded = segment + "=" * ((4 - len(segment) % 4) % 4)
    decoded = base64.urlsafe_b64decode(padded.encode("ascii"))
    if base64.urlsafe_b64encode(decoded).rstrip(b"=").decode("ascii") != segment:
        raise ValueError("Non-canonical JWT segment")
    return decoded


def _number_claim(claims: dict[str, Any], name: str) -> float | None:
    value = claims.get(name)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    numeric = float(value)
    return numeric if math.isfinite(numeric) else None


def _matches_audience(claims: dict[str, Any], expected_audience: str) -> bool:
    aud = claims.get("aud")
    if isinstance(aud, str):
        if aud != expected_audience:
            return False
    elif isinstance(aud, list):
        if not any(isinstance(item, str) and item == expected_audience for item in aud):
            return False
        if claims.get("azp") != expected_audience:
            return False
    else:
        return False

    return not ("azp" in claims and claims.get("azp") != expected_audience)


def verify_google_id_token(
    id_token: str,
    expected_audience: str,
    keys: list[dict[str, Any]],
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Verify an RS256 Google ID token against a JWKS key list."""

    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding, rsa
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError(
            "GoogleOAuthProvider requires 'cryptography' (install the 'auth' extra)"
        ) from exc

    parts = id_token.split(".")
    if len(parts) != 3:
        raise ValueError("Invalid Google ID token")

    header_raw = json.loads(_decode_base64url(parts[0]))
    if (
        not isinstance(header_raw, dict)
        or header_raw.get("alg") != "RS256"
        or not isinstance(header_raw.get("kid"), str)
        or not header_raw["kid"]
    ):
        raise ValueError("Unsupported Google ID token header")

    kid = header_raw["kid"]
    selected_key: Any = None
    for jwk in keys:
        if (
            jwk.get("kid") != kid
            or jwk.get("kty") != "RSA"
            or jwk.get("alg") not in ("RS256", None, "")
            or jwk.get("use") not in ("sig", None, "")
        ):
            continue
        mod_b64 = jwk.get("n")
        exp_b64 = jwk.get("e")
        if not isinstance(mod_b64, str) or not isinstance(exp_b64, str):
            continue
        n = int.from_bytes(_decode_base64url(mod_b64), "big")
        e = int.from_bytes(_decode_base64url(exp_b64), "big")
        if n.bit_length() < 2048 or n.bit_length() > _MAX_RSA_KEY_BITS or e < 3 or e % 2 == 0:
            raise ValueError("Invalid Google signing key")
        selected_key = rsa.RSAPublicNumbers(e, n).public_key()
        break

    if selected_key is None:
        raise _SigningKeyNotFoundError("Google signing key was not found")

    signature = _decode_base64url(parts[2])
    signing_input = f"{parts[0]}.{parts[1]}".encode("ascii")
    try:
        selected_key.verify(
            signature,
            signing_input,
            padding.PKCS1v15(),
            hashes.SHA256(),
        )
    except InvalidSignature as exc:
        raise ValueError("Invalid Google ID token signature") from exc

    payload = json.loads(_decode_base64url(parts[1]))
    if not isinstance(payload, dict):
        raise ValueError("Invalid Google ID token claims")

    if payload.get("iss") not in _GOOGLE_ISSUERS:
        raise ValueError("Invalid Google issuer")
    if not _matches_audience(payload, expected_audience):
        raise ValueError("Invalid Google audience")

    current_time = time.time() if now is None else now
    exp = _number_claim(payload, "exp")
    if exp is None or current_time >= exp:
        raise ValueError("Expired Google ID token")
    if "nbf" in payload:
        nbf = _number_claim(payload, "nbf")
        if nbf is None or nbf > current_time + _CLOCK_SKEW_SECONDS:
            raise ValueError("Google ID token not yet valid")
    iat = _number_claim(payload, "iat")
    if iat is None or iat > current_time + _CLOCK_SKEW_SECONDS:
        raise ValueError("Invalid Google issuance time")
    return payload
