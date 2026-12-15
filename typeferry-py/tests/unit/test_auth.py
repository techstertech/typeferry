"""Auth layer: JWT sign/verify, cookie serialization, device parsing,
and the in-memory session manager with rotation + grace-period +
theft detection."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import sys
import time
from typing import Any

import pytest

from typeferry.auth import (
    AccessTokenPayload,
    AuthConfig,
    CookieOptions,
    InMemorySessionManager,
    clear_refresh_token_cookie,
    decode_token,
    get_refresh_token_from_cookie_header,
    parse_device_info,
    set_refresh_token_cookie,
    sign_access_token,
    verify_access_token,
)


def _config() -> AuthConfig:
    return AuthConfig(secret="unit-test-secret")


# ---------------------------------------------------------------------------
# JWT
# ---------------------------------------------------------------------------


def test_sign_and_verify_round_trip() -> None:
    config = _config()
    now = int(time.time())
    payload = AccessTokenPayload(
        user_id="u1", session_id="s1", iat=now, exp=now + 900
    )

    token = sign_access_token(payload, config)
    decoded = verify_access_token(token, config)
    assert decoded is not None
    assert decoded.user_id == "u1"
    assert decoded.session_id == "s1"
    assert decoded.iat == now
    assert decoded.exp == now + 900


def test_verify_rejects_bad_signature() -> None:
    payload = AccessTokenPayload(
        user_id="u1", session_id="s1", iat=int(time.time()), exp=int(time.time()) + 900
    )
    token = sign_access_token(payload, _config())

    tampered = AuthConfig(secret="different-secret")
    assert verify_access_token(token, tampered) is None


def test_verify_strips_bearer_prefix() -> None:
    payload = AccessTokenPayload(
        user_id="u1", session_id="s1", iat=int(time.time()), exp=int(time.time()) + 900
    )
    token = sign_access_token(payload, _config())
    assert verify_access_token(f"Bearer {token}", _config()) is not None


def test_verify_expired_token_returns_none() -> None:
    now = int(time.time())
    expired = AccessTokenPayload(
        user_id="u1", session_id="s1", iat=now - 3600, exp=now - 1800
    )
    token = sign_access_token(expired, _config())
    assert verify_access_token(token, _config()) is None


def test_decode_token_without_verification() -> None:
    payload = AccessTokenPayload(
        user_id="u1", session_id="s1", iat=int(time.time()), exp=int(time.time()) + 900
    )
    token = sign_access_token(payload, _config())
    decoded = decode_token(token)
    assert decoded is not None
    assert decoded.user_id == "u1"


def test_jwt_algorithms_and_hardening() -> None:
    now = int(time.time())
    payload = AccessTokenPayload(
        user_id="u-alg", session_id="s-alg", iat=now, exp=now + 900, claims={"role": "admin"}
    )

    for alg in ("HS256", "HS384", "HS512"):
        cfg = AuthConfig(secret="super-secret-value-for-all-hmac-sizes-64-bytes-long-0000000000", algorithm=alg)
        tok = sign_access_token(payload, cfg)
        verified = verify_access_token(tok, cfg)
        assert verified is not None
        assert verified.user_id == "u-alg"
        assert verified.claims == {"role": "admin"}

    # Algorithm mismatch rejected.
    hs256_cfg = AuthConfig(secret="secret", algorithm="HS256")
    hs384_cfg = AuthConfig(secret="secret", algorithm="HS384")
    assert verify_access_token(sign_access_token(payload, hs256_cfg), hs384_cfg) is None

    # alg=none rejected.
    h_none = base64.urlsafe_b64encode(b'{"alg":"none","typ":"JWT"}').rstrip(b"=").decode("ascii")
    p_seg = base64.urlsafe_b64encode(
        json.dumps({"userId": "u", "sessionId": "s", "iat": now, "exp": now + 900}).encode("utf-8")
    ).rstrip(b"=").decode("ascii")
    assert verify_access_token(f"{h_none}.{p_seg}.sig", hs256_cfg) is None

    # Tampered signature and non-canonical base64url rejected.
    valid_tok = sign_access_token(payload, hs256_cfg)
    h, p, s = valid_tok.split(".")
    flipped_sig = ("b" if s[0] == "a" else "a") + s[1:]
    assert verify_access_token(f"{h}.{p}.{flipped_sig}", hs256_cfg) is None
    assert verify_access_token(f"{h}.{p}.{s}=", hs256_cfg) is None
    assert verify_access_token(f"{valid_tok}\n", hs256_cfg) is None
    assert decode_token(f"{valid_tok}\n") is None

    # nbf enforcement & max_age enforcement with future exp.
    def _sign_raw(claims: dict[str, Any]) -> str:
        hs = base64.urlsafe_b64encode(b'{"alg":"HS256","typ":"JWT"}').rstrip(b"=").decode("ascii")
        ps = base64.urlsafe_b64encode(json.dumps(claims).encode("utf-8")).rstrip(b"=").decode("ascii")
        sig = hmac.new(b"secret", f"{hs}.{ps}".encode("ascii"), hashlib.sha256).digest()
        ss = base64.urlsafe_b64encode(sig).rstrip(b"=").decode("ascii")
        return f"{hs}.{ps}.{ss}"

    assert verify_access_token(
        _sign_raw({"userId": "u", "sessionId": "s", "iat": now, "nbf": now + 60, "exp": now + 900}),
        hs256_cfg,
    ) is None
    assert verify_access_token(
        _sign_raw({"userId": "u", "sessionId": "s", "iat": now - 120, "exp": now + 900}),
        AuthConfig(secret="secret", access_token_expiry_minutes=1),
    ) is None
    assert verify_access_token(
        _sign_raw({"userId": "u", "sessionId": "s", "iat": now + 5, "exp": now + 900}),
        hs256_cfg,
    ) is not None
    assert verify_access_token(
        _sign_raw({"userId": "u", "sessionId": "s", "iat": now + 6, "exp": now + 900}),
        hs256_cfg,
    ) is None
    assert "jwt" not in sys.modules


# ---------------------------------------------------------------------------
# Cookies
# ---------------------------------------------------------------------------


def test_set_cookie_default_flags(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NODE_ENV", "development")
    header = set_refresh_token_cookie(
        "tok-xyz", CookieOptions(name="bf_refresh", max_age_days=7)
    )
    assert header.startswith("bf_refresh=tok-xyz")
    assert "HttpOnly" in header
    assert "Path=/" in header
    assert "Max-Age=" + str(7 * 86400) in header
    assert "SameSite=Lax" in header
    assert "Secure" not in header  # default unless NODE_ENV=production


def test_set_cookie_secure_in_production(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NODE_ENV", "production")
    header = set_refresh_token_cookie(
        "abc", CookieOptions(name="bf_refresh", max_age_days=1)
    )
    assert "Secure" in header


def test_set_cookie_url_encodes_value() -> None:
    header = set_refresh_token_cookie(
        "a=b;c", CookieOptions(name="bf_refresh", max_age_days=1)
    )
    assert header.startswith("bf_refresh=a%3Db%3Bc")


def test_clear_cookie_sets_max_age_zero() -> None:
    header = clear_refresh_token_cookie("bf_refresh")
    assert "Max-Age=0" in header


def test_extract_cookie_from_header() -> None:
    header = "foo=1; bf_refresh=abc%20def; bar=2"
    assert get_refresh_token_from_cookie_header(header, "bf_refresh") == "abc def"


def test_extract_cookie_missing() -> None:
    assert get_refresh_token_from_cookie_header(None, "bf_refresh") is None
    assert get_refresh_token_from_cookie_header("foo=bar", "bf_refresh") is None


# ---------------------------------------------------------------------------
# Device info
# ---------------------------------------------------------------------------


def test_device_info_ip_and_ua() -> None:
    info = parse_device_info(
        {
            "user-agent": (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/605.1.15 (KHTML, like Gecko) "
                "Version/17.0 Safari/605.1.15"
            ),
            "x-forwarded-for": "10.0.0.1",
        },
        remote_address="198.51.100.5",
    )
    assert info.ip == "198.51.100.5"
    assert info.user_agent is not None
    assert info.browser == "Safari 17.0"
    assert info.os == "macOS 10.15.7"
    assert info.device_type == "desktop"
    assert "ua_parser" not in sys.modules


def test_device_info_classification_matrix() -> None:
    cases = [
        (
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1",
            "Mobile Safari 17.4",
            "iOS 17.4",
            "mobile",
        ),
        (
            "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1",
            "Mobile Safari 17.4",
            "iOS 17.4",
            "tablet",
        ),
        (
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36",
            "Chrome 124.0.0.0",
            "Android 14",
            "mobile",
        ),
        (
            "Mozilla/5.0 (Linux; Android 13; Tablet) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
            "Chrome 120.0.0.0",
            "Android 13",
            "tablet",
        ),
        (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0",
            "Edge 124.0.0.0",
            "Windows 10.0",
            "desktop",
        ),
        (
            "Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0",
            "Firefox 125.0",
            "Linux",
            "desktop",
        ),
        (
            "Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1) Edge/13.10586",
            None,
            "Windows Phone 10.0",
            "mobile",
        ),
        (
            "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 Chrome/85.0.4183.93",
            "Chrome 85.0.4183.93",
            "Tizen 6.5",
            "unknown",
        ),
    ]
    for ua, expected_browser, expected_os, expected_device in cases:
        info = parse_device_info({"User-Agent": [ua]})
        assert info.browser == expected_browser
        assert info.os == expected_os
        assert info.device_type == expected_device


def test_device_info_without_ua_returns_only_ip() -> None:
    info = parse_device_info({"x-forwarded-for": "1.2.3.4"}, remote_address="198.51.100.6")
    assert info.ip == "198.51.100.6"
    assert info.user_agent is None


def test_device_info_empty_headers() -> None:
    info = parse_device_info(None)
    assert info.ip is None
    assert info.user_agent is None


# ---------------------------------------------------------------------------
# Session manager
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_session_create_and_refresh() -> None:
    manager = InMemorySessionManager(_config())
    pair = await manager.create_session("user-1")
    assert pair.access_token
    assert pair.refresh_token
    refreshed = await manager.refresh_session(pair.refresh_token)
    assert refreshed is not None
    assert refreshed.refresh_token != pair.refresh_token


@pytest.mark.asyncio
async def test_session_refresh_out_of_grace_revokes_family() -> None:
    config = AuthConfig(secret="x", rotation_grace_period_seconds=0)
    manager = InMemorySessionManager(config)
    pair = await manager.create_session("user-1")

    # First refresh succeeds.
    _ = await manager.refresh_session(pair.refresh_token)

    # Reusing the original token outside grace triggers theft detection.
    refreshed = await manager.refresh_session(pair.refresh_token)
    assert refreshed is None

    # Every session in the family is revoked.
    sessions = await manager.get_user_sessions("user-1")
    assert sessions == []


@pytest.mark.asyncio
async def test_session_refresh_within_grace_returns_replacement() -> None:
    config = AuthConfig(secret="x", rotation_grace_period_seconds=60)
    manager = InMemorySessionManager(config)
    pair = await manager.create_session("user-1")

    first_refresh = await manager.refresh_session(pair.refresh_token)
    assert first_refresh is not None

    # Immediately retrying with the original refresh token yields the
    # same replacement pair — not a brand-new rotation.
    grace_retry = await manager.refresh_session(pair.refresh_token)
    assert grace_retry is not None
    assert grace_retry.refresh_token == first_refresh.refresh_token


@pytest.mark.asyncio
async def test_revoke_session_and_all_user_sessions() -> None:
    manager = InMemorySessionManager(_config())
    pair_a = await manager.create_session("user-1")
    pair_b = await manager.create_session("user-1")

    assert len(await manager.get_user_sessions("user-1")) == 2

    removed = await manager.revoke_all_user_sessions("user-1")
    assert removed == 2
    assert await manager.refresh_session(pair_a.refresh_token) is None
    assert await manager.refresh_session(pair_b.refresh_token) is None


@pytest.mark.asyncio
async def test_refresh_expired_session_returns_none(monkeypatch: pytest.MonkeyPatch) -> None:
    config = AuthConfig(secret="x", refresh_token_expiry_days=1)
    manager = InMemorySessionManager(config)
    pair = await manager.create_session("user-1")

    # Advance the clock past the refresh-token expiry.
    real_time = time.time
    monkeypatch.setattr(time, "time", lambda: real_time() + 2 * 86400)
    assert await manager.refresh_session(pair.refresh_token) is None


def test_cookie_env_detection_and_attribute_validation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("NODE_ENV", raising=False)
    monkeypatch.delenv("TYPEFERRY_ENV", raising=False)
    monkeypatch.setenv("PYTHON_ENV", "production")
    prod_cookie = set_refresh_token_cookie(
        "tok", CookieOptions(name="rt", max_age_days=7)
    )
    assert "Secure" in prod_cookie

    monkeypatch.delenv("PYTHON_ENV", raising=False)
    monkeypatch.setenv("TYPEFERRY_ENV", "production")
    assert "Secure" in clear_refresh_token_cookie("rt", same_site="None", secure=True)

    with pytest.raises(ValueError):
        set_refresh_token_cookie("tok", CookieOptions(name="bad;name", max_age_days=1))
    with pytest.raises(ValueError):
        set_refresh_token_cookie(
            "tok", CookieOptions(name="rt", max_age_days=1, same_site="None", secure=False)
        )
    assert get_refresh_token_from_cookie_header("=val", "") is None


@pytest.mark.asyncio
async def test_session_revoke_rotated_family_and_google_oauth_hardening() -> None:
    import base64 as b64
    import json as json_mod

    import httpx
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    from typeferry.auth.oauth.google import GoogleOAuthConfig, GoogleOAuthProvider

    manager = InMemorySessionManager(_config())
    pair1 = await manager.create_session("u-rot")
    pair2 = await manager.refresh_session(pair1.refresh_token)
    assert pair2 is not None
    s1 = manager._sessions[pair1.refresh_token]
    assert await manager.revoke_session(s1.id) is True
    assert await manager.refresh_session(pair2.refresh_token) is None

    # Google OAuth hardening: strict client_id, email_verified bool, redirect blocking, JWKS caching, nbf
    with pytest.raises(ValueError):
        GoogleOAuthProvider(GoogleOAuthConfig(client_id="", client_secret="sec"))

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pub_nums = private_key.public_key().public_numbers()

    def _b64u(raw: bytes) -> str:
        return b64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

    n_bytes = pub_nums.n.to_bytes((pub_nums.n.bit_length() + 7) // 8, "big")
    e_bytes = pub_nums.e.to_bytes((pub_nums.e.bit_length() + 7) // 8, "big")

    def _sign_id_token(claims: dict[str, Any]) -> str:
        hdr = _b64u(json_mod.dumps({"alg": "RS256", "kid": "k1"}).encode())
        bdy = _b64u(json_mod.dumps(claims).encode())
        signing_input = f"{hdr}.{bdy}".encode("ascii")
        sig = private_key.sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
        return f"{hdr}.{bdy}.{_b64u(sig)}"

    jwks_fetches = 0
    current_claims: dict[str, Any] = {
        "iss": "https://accounts.google.com",
        "aud": "cid-1",
        "sub": "g-sub-1",
        "email": "u@example.test",
        "email_verified": "false",
        "iat": int(time.time()),
        "exp": int(time.time()) + 300,
    }

    def _handler(request: httpx.Request) -> httpx.Response:
        nonlocal jwks_fetches
        if request.url.path == "/redirect":
            return httpx.Response(302, headers={"Location": "https://evil.example/token"})
        if request.url.path == "/token":
            return httpx.Response(200, json={"id_token": _sign_id_token(current_claims)})
        if request.url.path == "/keys":
            jwks_fetches += 1
            return httpx.Response(
                200,
                headers={"Cache-Control": "public, max-age=300"},
                json={
                    "keys": [
                        {
                            "kid": "k1",
                            "kty": "RSA",
                            "alg": "RS256",
                            "use": "sig",
                            "n": _b64u(n_bytes),
                            "e": _b64u(e_bytes),
                        }
                    ]
                },
            )
        return httpx.Response(404)

    redirect_provider = GoogleOAuthProvider(
        GoogleOAuthConfig(
            client_id="cid-1",
            client_secret="sec-1",
            token_endpoint="https://google.test/redirect",
            jwks_endpoint="https://google.test/keys",
        ),
        http_transport=httpx.MockTransport(_handler),
    )
    with pytest.raises(ValueError, match="HTTP 302"):
        await redirect_provider.exchange_code("code-1")

    provider = GoogleOAuthProvider(
        GoogleOAuthConfig(
            client_id="cid-1",
            client_secret="sec-1",
            token_endpoint="https://google.test/token",
            jwks_endpoint="https://google.test/keys",
        ),
        http_transport=httpx.MockTransport(_handler),
    )
    # String "false" for email_verified must evaluate to False, not True!
    user = await provider.exchange_code("code-1")
    assert user.email_verified is False
    # Second call reuses cached JWKS.
    current_claims["email_verified"] = True
    user2 = await provider.exchange_code("code-2")
    assert user2.email_verified is True
    assert jwks_fetches == 1

    # Future nbf outside skew fails.
    current_claims["nbf"] = int(time.time()) + 600
    with pytest.raises(ValueError, match="not yet valid"):
        await provider.exchange_code("code-3")
