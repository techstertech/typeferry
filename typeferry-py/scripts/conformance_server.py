"""Conformance server for cross-language and TFTest IR v1 wire-driver tests.

Boots a Python TypeFerry server on an OS-assigned loopback port with default
cross-language methods/events, prints ``TYPEFERRY_PORT=<port>`` to stderr, and
exposes the loopback-only ``/__test/*`` control plane so the shared TypeScript
wire driver can atomically reset and reconfigure the server per scenario.

Usage::

    python3 -m scripts.conformance_server
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import sys
from dataclasses import dataclass, field
from typing import Any

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import Receive, Scope, Send

from typeferry.server.client_node import ClientNode
from typeferry.server.event import EventOptions
from typeferry.server.method import MethodOptions
from typeferry.server.room_name import get_room_name
from typeferry.server.schema import ValidationIssue, ValidationResult
from typeferry.server.server import AuthSetup, Server, ServerOptions
from typeferry.server.transports.http import DEFAULT_MAX_BODY_BYTES, HttpTransport
from typeferry.server.transports.rate_limit import RateLimit
from typeferry.server.transports.redis import RedisTransport
from typeferry.server.transports.websocket import (
    DEFAULT_MAX_WS_MESSAGE_BYTES,
    WebSocketTransport,
)
from typeferry.utils.errors import PublicError

SCHEMA_VERSION = 1

PY_CONFORMANCE_CAPABILITIES: list[str] = [
    "ejson",
    "http",
    "ws",
    "multi_client",
    "frame_size_limit",
    "origin_admission",
    "body_limit",
    "rate_limit",
    "response_headers",
    "auth",
    "cache",
    "rooms",
    "room_caps",
    "redis_codec",
    "room_name",
    "auth_primitives",
    "concurrency_latch",
]


class _FixtureSchema:
    def __init__(self, issues: list[dict[str, Any]]) -> None:
        self._issues = [
            ValidationIssue(path=list(item["path"]), message=str(item["message"]))
            for item in issues
        ]

    def safe_parse(self, _value: Any) -> ValidationResult:
        return ValidationResult(success=False, issues=list(self._issues))


class _LatchRegistry:
    def __init__(self) -> None:
        self._events: dict[str, asyncio.Event] = {}

    async def wait(self, key: str) -> str:
        if key in self._events:
            raise PublicError("wait key already active")
        gate = asyncio.Event()
        self._events[key] = gate
        try:
            await gate.wait()
            return "released"
        finally:
            self._events.pop(key, None)

    def release(self, key: str) -> bool:
        gate = self._events.pop(key, None)
        if gate is None:
            return False
        gate.set()
        return True

    def release_all(self) -> None:
        for gate in list(self._events.values()):
            gate.set()
        self._events.clear()


@dataclass
class _ActiveRuntime:
    server: Server
    ws_transport: WebSocketTransport
    inner_app: Starlette
    redis_transport: RedisTransport | None = None
    latches: _LatchRegistry = field(default_factory=_LatchRegistry)


def _resolve_redis_url() -> str | None:
    return os.environ.get("REDIS_URL") or os.environ.get("TYPEFERRY_TEST_REDIS_URL") or None


def _build_ir_handler(spec: dict[str, Any], latches: _LatchRegistry) -> Any:
    kind = spec["kind"]

    if kind == "const":
        const_value = spec.get("value")

        async def _const(_node: ClientNode, _params: Any) -> Any:
            return const_value

        return _const

    if kind == "echo":

        async def _echo(_node: ClientNode, params: Any) -> Any:
            return params

        return _echo

    if kind == "add_two_integers":

        async def _add(_node: ClientNode, params: Any) -> int:
            return int(params["a"]) + int(params["b"])

        return _add

    if kind == "increment_counter":
        calls = 0

        async def _inc(_node: ClientNode, _params: Any) -> int:
            nonlocal calls
            calls += 1
            return calls

        return _inc

    if kind == "return_user_id":

        async def _uid(node: ClientNode, _params: Any) -> str | None:
            return node.user_id

        return _uid

    if kind == "inspect_client":

        async def _inspect(node: ClientNode, _params: Any) -> dict[str, Any]:
            return {
                "uuid": node.uuid,
                "remoteAddress": node.remote_address,
                "userId": node.user_id,
            }

        return _inspect

    if kind == "public_error":
        message = str(spec["message"])

        async def _pub_err(_node: ClientNode, _params: Any) -> None:
            raise PublicError(message)

        return _pub_err

    if kind == "internal_error":
        detail = str(spec["detail"])

        async def _int_err(_node: ClientNode, _params: Any) -> None:
            raise RuntimeError(detail)

        return _int_err

    if kind == "set_response_headers":
        headers = [(str(k), str(v)) for k, v in spec["headers"]]
        ret_value = spec.get("value")

        async def _set_headers(node: ClientNode, _params: Any) -> Any:
            pending = getattr(node, "_pending_response_headers", None)
            if isinstance(pending, list):
                pending.extend(headers)
            return ret_value

        return _set_headers

    if kind == "latch_wait":

        async def _wait(_node: ClientNode, params: Any) -> str:
            key = str((params or {}).get("key", ""))
            return await latches.wait(key)

        return _wait

    if kind == "latch_release":

        async def _release(_node: ClientNode, params: Any) -> bool:
            key = str((params or {}).get("key", ""))
            return latches.release(key)

        return _release

    raise ValueError(f"Unknown IR handler kind: {kind!r}")


def _build_default_runtime() -> _ActiveRuntime:
    """Default pre-configure server preserving cross-lang.integration.spec.ts."""

    async def _echo(_node: ClientNode, params: Any) -> Any:
        return params

    async def _add(_node: ClientNode, params: dict[str, int]) -> int:
        return int(params["a"]) + int(params["b"])

    async def _whoami(node: ClientNode, _params: Any) -> str:
        return node.user_id or "anon"

    async def _auth(_node: ClientNode, context: dict[str, Any]) -> Any:
        if context.get("token") == "good-token":
            return {"user": {"_id": "u1"}}
        return False

    async def _log_in(_node: ClientNode, _params: Any) -> bool:
        return True

    server = Server(ServerOptions(host="127.0.0.1", port=0))
    server.set_auth(AuthSetup(auth=_auth, log_in=_log_in))
    server.add_method("echo", _echo)
    server.add_method("add", _add)
    server.add_method("whoami", _whoami, MethodOptions(protected=True))
    server.add_event("ping.tick")

    ws = WebSocketTransport(server)
    http = HttpTransport(server, rate_limit=False)
    server.websocket_transport = ws
    server.http_transport = http
    app = Starlette(routes=[*http.app.routes, *ws.routes()])
    return _ActiveRuntime(server=server, ws_transport=ws, inner_app=app)


async def _build_configured_runtime(setup: dict[str, Any]) -> _ActiveRuntime:
    latches = _LatchRegistry()
    opts = setup.get("serverOptions") or {}
    origins = opts.get("origins")
    allow_originless = bool(opts.get("allowOriginless", False))
    max_body = int(opts.get("maxBodyBytes", DEFAULT_MAX_BODY_BYTES))
    max_ws = int(opts.get("maxWsMessageBytes", DEFAULT_MAX_WS_MESSAGE_BYTES))

    if opts.get("disableRateLimit") is True:
        rate_limit: RateLimit | bool = False
    elif "rateLimitMax" in opts:
        rate_limit = RateLimit(
            max=int(opts["rateLimitMax"]),
            interval_ms=int(opts.get("rateLimitWindowMs", 60_000)),
        )
    else:
        rate_limit = False

    server = Server(ServerOptions(host="127.0.0.1", port=0))

    for method_spec in setup.get("methods", []):
        schema_spec = method_spec.get("schema")
        schema = (
            _FixtureSchema(schema_spec["issues"])
            if schema_spec and schema_spec.get("rejectAll")
            else None
        )
        server.add_method(
            method_spec["name"],
            _build_ir_handler(method_spec["handler"], latches),
            MethodOptions(
                protected=bool(method_spec.get("protected", False)),
                cache=bool(method_spec.get("cache", False)),
                schema=schema,
            ),
        )

    for event_spec in setup.get("events", []):
        server.add_event(
            event_spec["name"],
            EventOptions(
                protected=bool(event_spec.get("protected", False)),
                user=bool(event_spec.get("user", False)),
                exclude_originator=bool(event_spec.get("excludeOriginator", False)),
                cluster=bool(event_spec.get("cluster", False)),
            ),
        )

    auth_spec = setup.get("auth")
    if auth_spec is not None:
        accept_token = str(auth_spec["acceptToken"])
        user = auth_spec["user"]

        async def _auth(_node: ClientNode, context: dict[str, Any]) -> Any:
            if context.get("token") == accept_token:
                return {"user": user}
            return False

        async def _log_in(_node: ClientNode, _params: Any) -> bool:
            return True

        server.set_auth(AuthSetup(auth=_auth, log_in=_log_in))

    ws = WebSocketTransport(
        server,
        origins=origins,
        allow_originless=allow_originless,
        max_message_bytes=max_ws,
    )
    http = HttpTransport(
        server,
        origins=origins,
        rate_limit=rate_limit,
        allow_originless=allow_originless,
        max_body_bytes=max_body,
    )
    server.websocket_transport = ws
    server.http_transport = http
    redis_transport: RedisTransport | None = None
    if opts.get("redisEnabled"):
        redis_url = _resolve_redis_url()
        if not redis_url:
            raise RuntimeError("redisEnabled requested without REDIS_URL or TYPEFERRY_TEST_REDIS_URL")
        redis_transport = RedisTransport(
            server,
            url=redis_url,
            signing_secret=opts.get("redisSigningSecret"),
        )
        server.redis_transport = redis_transport
        await redis_transport.connect()
    app = Starlette(routes=[*http.app.routes, *ws.routes()])
    return _ActiveRuntime(
        server=server,
        ws_transport=ws,
        inner_app=app,
        redis_transport=redis_transport,
        latches=latches,
    )


def build_control_app() -> Any:
    """Build an outer ASGI app routing ``/__test/*`` and delegating wire traffic."""

    state: dict[str, _ActiveRuntime] = {"active": _build_default_runtime()}

    async def _close_active(prev: _ActiveRuntime) -> None:
        prev.latches.release_all()
        if prev.redis_transport is not None:
            with contextlib.suppress(Exception):
                await prev.redis_transport.close()
        for client in list(prev.server.all_clients.values()):
            with contextlib.suppress(Exception):
                await client.close()
        with contextlib.suppress(Exception):
            await prev.server.close()

    async def asgi_app(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope.get("path", "").startswith("/__test/"):
            request = Request(scope, receive)
            path = scope["path"]
            method = scope["method"]
            try:
                if method == "GET" and path == "/__test/capabilities":
                    caps = list(PY_CONFORMANCE_CAPABILITIES)
                    if _resolve_redis_url():
                        caps.append("redis")
                    resp = JSONResponse(
                        {
                            "target": "py",
                            "schemaVersion": SCHEMA_VERSION,
                            "capabilities": caps,
                        }
                    )
                    await resp(scope, receive, send)
                    return

                if method == "POST" and path == "/__test/configure":
                    raw = await request.body()
                    setup = json.loads(raw.decode("utf-8")) if raw.strip() else {}
                    prev = state["active"]
                    state["active"] = await _build_configured_runtime(setup)
                    await _close_active(prev)
                    resp = JSONResponse({"ok": True})
                    await resp(scope, receive, send)
                    return

                if method == "POST" and path == "/__test/emit":
                    payload = json.loads((await request.body()).decode("utf-8"))
                    params = payload.get("params")
                    exclude_uuid = payload.get("excludeUuid")
                    if exclude_uuid is not None and isinstance(params, dict):
                        params = {**params, "uuid": exclude_uuid}
                    await state["active"].server.channel(payload["channel"]).emit(
                        payload["event"], params
                    )
                    resp = JSONResponse({"ok": True})
                    await resp(scope, receive, send)
                    return

                if method == "POST" and path == "/__test/inspect":
                    query = json.loads((await request.body()).decode("utf-8"))
                    active = state["active"]
                    kind = query.get("kind")
                    if kind == "roomSize":
                        room = get_room_name(query["channel"], query["event"])
                        size = active.ws_transport.rooms.get_room_size(room)
                        resp = JSONResponse({"roomSize": size})
                    elif kind == "clientCount":
                        resp = JSONResponse({"clientCount": len(active.server.all_clients)})
                    elif kind == "clientAuthenticated":
                        node = active.server.all_clients.get(query["uuid"])
                        resp = JSONResponse(
                            {"authenticated": bool(node.authenticated) if node else False}
                        )
                    else:
                        resp = JSONResponse({"error": "Unknown inspect query"}, status_code=400)
                    await resp(scope, receive, send)
                    return

                resp = JSONResponse({"error": "Not found"}, status_code=404)
                await resp(scope, receive, send)
                return
            except Exception as exc:
                resp = JSONResponse({"ok": False, "error": str(exc)}, status_code=500)
                await resp(scope, receive, send)
                return

        await state["active"].inner_app(scope, receive, send)

    return asgi_app


async def main() -> None:
    app = build_control_app()
    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=0,
        log_level="warning",
        lifespan="off",
        proxy_headers=False,
    )
    uvi = uvicorn.Server(config)

    async def _emit_port() -> None:
        while not uvi.started:
            await asyncio.sleep(0.01)
        sockets = getattr(uvi, "servers", [])
        port: int | None = None
        for srv in sockets:
            for sock in srv.sockets:
                port = sock.getsockname()[1]
                break
            if port is not None:
                break
        if port is None:
            print("TYPEFERRY_PORT=?", file=sys.stderr, flush=True)
            return
        print(f"TYPEFERRY_PORT={port}", file=sys.stderr, flush=True)

    await asyncio.gather(uvi.serve(), _emit_port())


if __name__ == "__main__":
    asyncio.run(main())
