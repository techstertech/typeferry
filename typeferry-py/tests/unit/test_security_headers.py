"""Unit tests for HTTP security response headers on HttpTransport."""

from __future__ import annotations

from typing import Any

import httpx
import pytest
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route
from starlette.types import Message, Receive, Scope, Send

from typeferry.ejson.presentation import Presentation
from typeferry.protocol.constants import HTTP_ENDPOINT_PATH
from typeferry.server.server import Server, ServerOptions
from typeferry.server.transports.http import HttpTransport
from typeferry.server.transports.rate_limit import RateLimit
from typeferry.server.transports.security_headers import (
    DEFAULT_API_CONTENT_SECURITY_POLICY,
    DEFAULT_PERMISSIONS_POLICY,
    DEFAULT_REFERRER_POLICY,
    DEFAULT_STRICT_TRANSPORT_SECURITY,
    DEFAULT_X_CONTENT_TYPE_OPTIONS,
    DEFAULT_X_FRAME_OPTIONS,
    SecurityHeadersMiddleware,
    SecurityHeadersOptions,
    resolve_security_headers,
)


def _rpc_body(method: str = "ping") -> str:
    return Presentation.encode({"context": {}, "payload": {"method": method, "uuid": "1"}})


def _assert_baseline(headers: httpx.Headers) -> None:
    assert headers.get("x-content-type-options") == DEFAULT_X_CONTENT_TYPE_OPTIONS
    assert headers.get("x-frame-options") == DEFAULT_X_FRAME_OPTIONS
    assert headers.get("referrer-policy") == DEFAULT_REFERRER_POLICY
    assert headers.get("permissions-policy") == DEFAULT_PERMISSIONS_POLICY
    assert headers.get("cross-origin-resource-policy") is None
    assert headers.get("cross-origin-embedder-policy") is None


@pytest.mark.asyncio
async def test_non_production_emits_baseline_headers_across_status_codes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for key in ("TYPEFERRY_ENV", "NODE_ENV", "PYTHON_ENV"):
        monkeypatch.delenv(key, raising=False)

    server = Server(ServerOptions(host="localhost", port=0))

    async def ping(_node: Any, _params: Any) -> str:
        return "pong"

    server.add_method("ping", ping)
    transport = HttpTransport(
        server,
        origins=["https://app.example.com"],
        rate_limit=RateLimit(max=1, interval_ms=60_000),
        max_body_bytes=256,
    )
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(transport.app),
        base_url="http://test",
    )

    ok_res = await client.post(
        HTTP_ENDPOINT_PATH,
        content=_rpc_body(),
        headers={"origin": "https://app.example.com"},
    )
    assert ok_res.status_code == 200
    _assert_baseline(ok_res.headers)
    assert ok_res.headers.get("strict-transport-security") is None
    assert ok_res.headers.get("content-security-policy") is None

    limited_res = await client.post(
        HTTP_ENDPOINT_PATH,
        content=_rpc_body(),
        headers={"origin": "https://app.example.com"},
    )
    assert limited_res.status_code == 429
    _assert_baseline(limited_res.headers)

    forbidden_res = await client.post(
        HTTP_ENDPOINT_PATH,
        content=_rpc_body(),
        headers={"origin": "https://evil.example.com"},
    )
    assert forbidden_res.status_code == 403
    _assert_baseline(forbidden_res.headers)

    not_found_res = await client.get("/missing")
    assert not_found_res.status_code == 404
    _assert_baseline(not_found_res.headers)


@pytest.mark.asyncio
async def test_production_env_enables_hsts_and_api_csp(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TYPEFERRY_ENV", "production")
    server = Server(ServerOptions(host="localhost", port=0))
    transport = HttpTransport(server, origins=["https://app.example.com"], rate_limit=False)
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(transport.app),
        base_url="http://test",
    )

    res = await client.post(
        HTTP_ENDPOINT_PATH,
        content=_rpc_body(),
        headers={"origin": "https://app.example.com"},
    )
    assert res.status_code == 200
    _assert_baseline(res.headers)
    assert res.headers.get("strict-transport-security") == DEFAULT_STRICT_TRANSPORT_SECURITY
    assert "includeSubDomains" not in (res.headers.get("strict-transport-security") or "")
    assert "preload" not in (res.headers.get("strict-transport-security") or "")
    assert res.headers.get("content-security-policy") == DEFAULT_API_CONTENT_SECURITY_POLICY


@pytest.mark.asyncio
async def test_custom_options_disable_and_preserve_route_headers() -> None:
    server = Server(ServerOptions(host="localhost", port=0))

    disabled = HttpTransport(server, rate_limit=False, security_headers=False)
    disabled_client = httpx.AsyncClient(
        transport=httpx.ASGITransport(disabled.app),
        base_url="http://test",
    )
    disabled_res = await disabled_client.post(HTTP_ENDPOINT_PATH, content=_rpc_body())
    assert disabled_res.headers.get("x-content-type-options") is None
    assert disabled_res.headers.get("x-frame-options") is None

    custom = HttpTransport(
        server,
        rate_limit=False,
        security_headers=SecurityHeadersOptions(
            x_frame_options="SAMEORIGIN",
            strict_transport_security=True,
            hsts_max_age=7200,
            hsts_include_subdomains=True,
            content_security_policy="default-src 'self'; frame-ancestors 'self'",
        ),
    )

    async def custom_route(_request: Request) -> JSONResponse:
        return JSONResponse(
            {"ok": True},
            headers={"X-Frame-Options": "ALLOW-FROM https://trusted.example"},
        )

    custom.app.router.routes.append(Route("/custom", custom_route, methods=["GET"]))
    custom_client = httpx.AsyncClient(
        transport=httpx.ASGITransport(custom.app),
        base_url="http://test",
    )

    custom_res = await custom_client.get("/custom")
    assert custom_res.status_code == 200
    assert custom_res.headers.get("x-frame-options") == "ALLOW-FROM https://trusted.example"
    assert custom_res.headers.get("x-content-type-options") == "nosniff"
    assert (
        custom_res.headers.get("strict-transport-security")
        == "max-age=7200; includeSubDomains"
    )
    assert (
        custom_res.headers.get("content-security-policy")
        == "default-src 'self'; frame-ancestors 'self'"
    )


def test_resolve_security_headers_rejects_invalid_values() -> None:
    for malicious in (
        "nosniff\r\nX-Injected: yes",
        "DENY\nX-Injected: short",
        "valid\x00null",
        "nosniff\u2014bad",
    ):
        with pytest.raises(ValueError, match="printable ASCII"):
            resolve_security_headers(
                SecurityHeadersOptions(x_content_type_options=malicious),
                is_production=False,
            )

    with pytest.raises(ValueError, match="hsts_max_age"):
        resolve_security_headers(
            SecurityHeadersOptions(hsts_max_age=-1),
            is_production=True,
        )

    with pytest.raises(ValueError, match="hsts_preload"):
        resolve_security_headers(
            SecurityHeadersOptions(hsts_preload=True, hsts_include_subdomains=False),
            is_production=True,
        )

    with pytest.raises(ValueError, match="hsts_preload"):
        resolve_security_headers(
            SecurityHeadersOptions(
                hsts_max_age=3600,
                hsts_include_subdomains=True,
                hsts_preload=True,
            ),
            is_production=True,
        )


@pytest.mark.asyncio
async def test_asgi_middleware_emits_lowercase_header_names() -> None:
    async def dummy_app(scope: Scope, receive: Receive, send: Send) -> None:
        del scope, receive
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/plain")],
            }
        )
        await send({"type": "http.response.body", "body": b"ok"})

    middleware = SecurityHeadersMiddleware(
        dummy_app,
        resolve_security_headers(None, is_production=True),
    )
    sent_messages: list[Message] = []

    async def capture_send(message: Message) -> None:
        sent_messages.append(message)

    async def empty_receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    await middleware({"type": "http", "method": "GET", "path": "/"}, empty_receive, capture_send)
    start_headers: list[tuple[bytes, bytes]] = sent_messages[0]["headers"]

    assert all(name == name.lower() for name, _ in start_headers)
    assert any(name == b"x-content-type-options" for name, _ in start_headers)
    assert any(name == b"strict-transport-security" for name, _ in start_headers)
