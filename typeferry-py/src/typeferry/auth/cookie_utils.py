"""Cookie helpers — port of ``typeferry-ts/src/auth/server/cookie-utils.ts``.

The Set-Cookie serialization MUST match the TS output byte-for-byte so
the JS client's refresh flow works transparently with a Python server
(PROTOCOL.md §8.3).
"""

from __future__ import annotations

import re
from urllib.parse import quote, unquote

from typeferry.auth.types import CookieOptions
from typeferry.server.transports._origins import is_production_env

_VALID_COOKIE_NAME = re.compile(r"\A[!#$%&'*+\-.^_`|~0-9A-Za-z]+\Z")
_VALID_SAME_SITE = frozenset({"Strict", "Lax", "None"})


def _default_secure() -> bool:
    return is_production_env()


def _validate_cookie_name(name: str) -> None:
    if not isinstance(name, str) or not _VALID_COOKIE_NAME.match(name):
        raise ValueError("Cookie name must be a non-empty RFC 6265 token")


def _validate_cookie_path(path: str) -> None:
    if (
        not isinstance(path, str)
        or not path.startswith("/")
        or ";" in path
        or any(ord(ch) < 0x20 or ord(ch) > 0x7E for ch in path)
    ):
        raise ValueError(
            "Cookie path must start with '/' and contain only printable ASCII without ';'"
        )


def _validate_same_site(same_site: str, secure: bool) -> None:
    if same_site not in _VALID_SAME_SITE:
        raise ValueError("Cookie SameSite must be 'Strict', 'Lax', or 'None'")
    if same_site == "None" and not secure:
        raise ValueError("Cookie SameSite=None requires Secure=True")


def set_refresh_token_cookie(token: str, options: CookieOptions) -> str:
    """Return the ``Set-Cookie`` header value encoding ``token``.

    Transport adapters call this helper and attach the returned string
    as a ``Set-Cookie`` response header.
    """

    _validate_cookie_name(options.name)
    if isinstance(options.max_age_days, bool) or options.max_age_days < 0:
        raise ValueError("Cookie max_age_days must be a non-negative integer")
    max_age = options.max_age_days * 24 * 60 * 60
    secure = options.secure if options.secure is not None else _default_secure()
    same_site = options.same_site
    path = options.path
    _validate_cookie_path(path)
    _validate_same_site(same_site, secure)

    encoded = quote(token, safe="")
    parts = [
        f"{options.name}={encoded}",
        "HttpOnly",
        f"Path={path}",
        f"Max-Age={max_age}",
        f"SameSite={same_site}",
    ]
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def clear_refresh_token_cookie(
    name: str,
    *,
    secure: bool | None = None,
    path: str = "/",
    same_site: str = "Lax",
) -> str:
    """Return a ``Set-Cookie`` header that clears the named cookie."""

    _validate_cookie_name(name)
    _validate_cookie_path(path)
    resolved_secure = secure if secure is not None else _default_secure()
    _validate_same_site(same_site, resolved_secure)
    parts = [
        f"{name}=",
        "HttpOnly",
        f"Path={path}",
        "Max-Age=0",
        f"SameSite={same_site}",
    ]
    if resolved_secure:
        parts.append("Secure")
    return "; ".join(parts)


def get_refresh_token_from_cookie_header(
    cookie_header: str | None, cookie_name: str
) -> str | None:
    """Extract a cookie value from a raw ``Cookie:`` header.

    Returns None when the cookie is absent. URL-decodes the value to
    mirror :func:`set_refresh_token_cookie` encoding.
    """

    if not cookie_header or not cookie_name:
        return None
    escaped = re.escape(cookie_name)
    match = re.search(rf"(?:^|;\s*){escaped}=([^;]*)", cookie_header)
    if match is None:
        return None
    value = match.group(1).strip()
    try:
        return unquote(value)
    except Exception:
        return value
