"""HTTP security response headers middleware and defaults for HttpTransport."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import Final

from starlette.types import ASGIApp, Message, Receive, Scope, Send

DEFAULT_X_CONTENT_TYPE_OPTIONS: Final[str] = "nosniff"
DEFAULT_X_FRAME_OPTIONS: Final[str] = "DENY"
DEFAULT_REFERRER_POLICY: Final[str] = "strict-origin-when-cross-origin"
DEFAULT_PERMISSIONS_POLICY: Final[str] = (
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), "
    "magnetometer=(), microphone=(), payment=(), usb=()"
)
DEFAULT_HSTS_MAX_AGE_SECONDS: Final[int] = 31_536_000
DEFAULT_STRICT_TRANSPORT_SECURITY: Final[str] = f"max-age={DEFAULT_HSTS_MAX_AGE_SECONDS}"
DEFAULT_API_CONTENT_SECURITY_POLICY: Final[str] = "default-src 'none'; frame-ancestors 'none'"

_HSTS_PRELOAD_MIN_MAX_AGE: Final[int] = 31_536_000


@dataclass(frozen=True, slots=True)
class SecurityHeadersOptions:
    """Configurable HTTP security header policy for :class:`HttpTransport`.

    Baseline defensive headers are enabled by default in all environments.
    ``strict_transport_security`` and ``content_security_policy`` default to
    enabled only when :func:`is_production_env` is ``True`` unless overridden.
    """

    x_content_type_options: str | bool | None = None
    x_frame_options: str | bool | None = None
    referrer_policy: str | bool | None = None
    permissions_policy: str | bool | None = None
    strict_transport_security: str | bool | None = None
    hsts_max_age: int | None = None
    hsts_include_subdomains: bool = False
    hsts_preload: bool = False
    content_security_policy: str | bool | None = None


def _validate_header_value(header_name: str, value: str) -> str:
    if any(ord(ch) < 0x20 or ord(ch) > 0x7E for ch in value):
        raise ValueError(
            f"Invalid {header_name} header value: only printable ASCII characters are allowed"
        )
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"Invalid {header_name} header value: must not be empty")
    return stripped


def _resolve_simple_header(
    header_name: str,
    option: str | bool | None,
    default_value: str,
    *,
    enabled_by_default: bool,
) -> tuple[str, str] | None:
    if option is False:
        return None
    if option is None:
        return (header_name, default_value) if enabled_by_default else None
    if option is True:
        return (header_name, default_value)
    return (header_name, _validate_header_value(header_name, option))


def _resolve_hsts_header(
    options: SecurityHeadersOptions,
    *,
    is_production: bool,
) -> tuple[str, str] | None:
    max_age = (
        DEFAULT_HSTS_MAX_AGE_SECONDS if options.hsts_max_age is None else options.hsts_max_age
    )
    if isinstance(max_age, bool) or max_age < 0:
        raise ValueError("Invalid hsts_max_age: must be a non-negative integer")
    if options.hsts_preload and (
        not options.hsts_include_subdomains or max_age < _HSTS_PRELOAD_MIN_MAX_AGE
    ):
        raise ValueError(
            "Invalid hsts_preload configuration: requires hsts_include_subdomains=True "
            "and hsts_max_age >= 31536000"
        )

    setting = options.strict_transport_security
    if setting is False:
        return None
    if isinstance(setting, str):
        return ("Strict-Transport-Security", _validate_header_value("Strict-Transport-Security", setting))
    if setting is None and not is_production:
        return None

    segments = [f"max-age={max_age}"]
    if options.hsts_include_subdomains:
        segments.append("includeSubDomains")
    if options.hsts_preload:
        segments.append("preload")
    return ("Strict-Transport-Security", "; ".join(segments))


def resolve_security_headers(
    option: SecurityHeadersOptions | bool | None,
    *,
    is_production: bool,
) -> tuple[tuple[str, str], ...]:
    """Validate and resolve security headers into ``(name, value)`` pairs."""

    if option is False:
        return ()

    opts = SecurityHeadersOptions() if option is None or option is True else option

    candidates = (
        _resolve_simple_header(
            "X-Content-Type-Options",
            opts.x_content_type_options,
            DEFAULT_X_CONTENT_TYPE_OPTIONS,
            enabled_by_default=True,
        ),
        _resolve_simple_header(
            "X-Frame-Options",
            opts.x_frame_options,
            DEFAULT_X_FRAME_OPTIONS,
            enabled_by_default=True,
        ),
        _resolve_simple_header(
            "Referrer-Policy",
            opts.referrer_policy,
            DEFAULT_REFERRER_POLICY,
            enabled_by_default=True,
        ),
        _resolve_simple_header(
            "Permissions-Policy",
            opts.permissions_policy,
            DEFAULT_PERMISSIONS_POLICY,
            enabled_by_default=True,
        ),
        _resolve_hsts_header(opts, is_production=is_production),
        _resolve_simple_header(
            "Content-Security-Policy",
            opts.content_security_policy,
            DEFAULT_API_CONTENT_SECURITY_POLICY,
            enabled_by_default=is_production,
        ),
    )

    return tuple(entry for entry in candidates if entry is not None)


class SecurityHeadersMiddleware:
    """ASGI middleware appending missing security headers to HTTP responses."""

    def __init__(
        self,
        app: ASGIApp,
        headers: Iterable[tuple[str, str]],
    ) -> None:
        self.app = app
        # ASGI 3.0 requires lowercase header name bytes in http.response.start.
        self._encoded_headers: tuple[tuple[bytes, bytes], ...] = tuple(
            (name.lower().encode("ascii"), value.encode("ascii"))
            for name, value in headers
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not self._encoded_headers:
            await self.app(scope, receive, send)
            return

        async def send_with_security_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                raw_headers = list(message.get("headers", ()))
                present = {key.lower() for key, _ in raw_headers}
                for lower_name, encoded_value in self._encoded_headers:
                    if lower_name not in present:
                        raw_headers.append((lower_name, encoded_value))
                message["headers"] = raw_headers
            await send(message)

        await self.app(scope, receive, send_with_security_headers)
