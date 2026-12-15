"""HTTP transport for the TypeFerry server — port of
``typeferry-ts/src/server/transports/http-transport.ts`` and
``bun-hono-transport.ts``.

Implements PROTOCOL.md §2.1:

* ``POST /__h`` accepting ``text/plain`` EJSON bodies
* request envelope ``{context, payload?}``
* response envelope ``{type: "result", uuid?, method, result}`` or
  ``{type: "error", message, uuid?, errors?, method?}``
* ``x-client-id`` / ``x-api-key`` (Bearer-prefix stripped) header semantics
* void calls suppress error bodies and retain successful result bodies
* CORS with allow-credentials when origins are provided
* sliding-window rate limiter, 120 req / 60 s by default
* streamed request-body limits, 4 MiB by default

The ASGI app is built with Starlette so consumers can mount it at any
path or combine it with other Starlette routes via
``app.router.routes``.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import re
from typing import TYPE_CHECKING, Any

from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route

from typeferry.ejson.presentation import Presentation
from typeferry.protocol.constants import (
    CLIENT_ID_HEADER_KEY,
    HTTP_ENDPOINT_PATH,
    TOKEN_HEADER_KEY,
    ServerEvents,
)
from typeferry.protocol.messages import PayloadType
from typeferry.server._authentication import authentication_succeeded
from typeferry.server.client_node import ClientNode
from typeferry.server.method import redact_method_telemetry
from typeferry.server.transports._origins import (
    is_production_env,
    origin_allowed,
    warn_if_origins_omitted_in_production,
)
from typeferry.server.transports.rate_limit import RateLimit, SlidingWindowLimiter
from typeferry.server.transports.security_headers import (
    SecurityHeadersMiddleware,
    SecurityHeadersOptions,
    resolve_security_headers,
)
from typeferry.server.transports.ws_shared import AUTH_TIMEOUT_MS
from typeferry.utils.errors import Errors, PublicError, SchemaValidationError

if TYPE_CHECKING:
    from typeferry.server.server import Server


DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024
_VALID_CLIENT_ID = re.compile(r"\A[a-zA-Z0-9-]{1,64}\Z")
_log = logging.getLogger(__name__)


def _discard_auth_error(task: asyncio.Task[Any]) -> None:
    if not task.cancelled():
        task.exception()


class _DuplicateOriginGuardMiddleware:
    """Reject duplicate Origin headers before CORSMiddleware processes OPTIONS."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") == "http":
            origin_count = sum(
                1 for name, _ in scope.get("headers", ()) if name.lower() == b"origin"
            )
            if origin_count > 1:
                response = Response("", status_code=403)
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


class HttpTransport:
    """Starlette-backed HTTP transport bound to a :class:`Server`.

    ``origins=None`` permits any origin; an empty list denies named origins.
    With an allowlist, ``allow_originless=True`` admits requests whose Origin
    header is absent. This option never permits a mismatching named origin.
    WebSocket originless admission is configured independently.

    ``max_body_bytes`` must be a positive integer. Both declared lengths and
    streamed bytes are checked after rate admission and before EJSON decoding
    or authentication. Oversized bodies receive HTTP 413 with rate headers.
    """

    server: Server
    app: Starlette
    origins: list[str] | None
    rate_limit: RateLimit | None
    limiter: SlidingWindowLimiter | None
    max_body_bytes: int
    auth_timeout_ms: int

    def __init__(
        self,
        server: Server,
        origins: list[str] | None = None,
        rate_limit: RateLimit | bool | None = True,
        *,
        allow_originless: bool = False,
        max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
        auth_timeout_ms: int = AUTH_TIMEOUT_MS,
        security_headers: SecurityHeadersOptions | bool | None = None,
    ) -> None:
        if (
            isinstance(max_body_bytes, bool)
            or not isinstance(max_body_bytes, int)
            or max_body_bytes <= 0
        ):
            raise ValueError("max_body_bytes must be a positive integer")
        if (
            isinstance(auth_timeout_ms, bool)
            or not isinstance(auth_timeout_ms, int)
            or auth_timeout_ms <= 0
        ):
            raise ValueError("auth_timeout_ms must be a positive integer")

        if origins is not None and "*" in origins:
            raise ValueError("Wildcard '*' is not allowed in HttpTransport origins")

        warn_if_origins_omitted_in_production("HTTP", origins)

        self.server = server
        self.origins = None if origins is None else list(origins)
        self.allow_originless = allow_originless
        self.max_body_bytes = max_body_bytes
        self.auth_timeout_ms = auth_timeout_ms

        if rate_limit is True:
            self.rate_limit = RateLimit()
        elif isinstance(rate_limit, RateLimit):
            self.rate_limit = rate_limit
        else:
            self.rate_limit = None

        self.limiter = (
            SlidingWindowLimiter(self.rate_limit) if self.rate_limit is not None else None
        )

        resolved_security_headers = resolve_security_headers(
            security_headers,
            is_production=is_production_env(),
        )

        middleware: list[Middleware] = []
        if resolved_security_headers:
            middleware.append(
                Middleware(SecurityHeadersMiddleware, headers=resolved_security_headers)
            )
        middleware.append(Middleware(_DuplicateOriginGuardMiddleware))
        if self.origins is not None:
            middleware.append(
                Middleware(
                    CORSMiddleware,
                    allow_origins=self.origins,
                    allow_credentials=True,
                    allow_methods=["POST", "OPTIONS"],
                    allow_headers=[
                        CLIENT_ID_HEADER_KEY,
                        TOKEN_HEADER_KEY,
                        "content-type",
                        "cookie",
                    ],
                )
            )

        self.app = Starlette(
            routes=[Route(HTTP_ENDPOINT_PATH, self._handle, methods=["POST"])],
            middleware=middleware,
        )

    # ------------------------------------------------------------------
    # Request dispatch
    # ------------------------------------------------------------------

    async def _handle(self, request: Request) -> Response:
        origin_values = request.headers.getlist("origin")
        if len(origin_values) > 1:
            return Response("", status_code=403)
        if not origin_allowed(
            origin_values[0] if origin_values else None, self.origins,
            allow_originless=self.allow_originless,
        ):
            return Response("", status_code=403)

        rate_headers: dict[str, str] = {}
        client_address = _client_ip(request)

        # Rate limit first — clients that flood with malformed bodies
        # still cost parsing work, which the limiter protects against.
        if self.limiter is not None:
            allowed, remaining, reset_ms = self.limiter.try_consume(client_address)
            rate_headers = _rate_limit_headers(self, remaining, reset_ms)
            if not allowed:
                return Response("", status_code=429, headers=rate_headers)

        response = await self._dispatch(request, client_address)
        response.headers.update(rate_headers)
        return response

    async def _dispatch(self, request: Request, client_address: str) -> Response:
        request_body = await _read_limited_body(request, self.max_body_bytes)
        if request_body is None:
            return Response("", status_code=413)

        transport = _parse_transport(request_body.decode("utf-8", errors="replace"))

        raw_payload = transport.get("payload") if transport is not None else None
        if transport is None or not isinstance(raw_payload, dict):
            return self._error(Errors.INVALID_REQUEST.value, None, None, None)

        payload: dict[str, Any] = raw_payload
        uuid = payload.get("uuid") if isinstance(payload.get("uuid"), str) else None
        is_void = bool(payload.get("void"))

        method_name = payload.get("method")
        if not isinstance(method_name, str) or not method_name:
            # METHOD_NOT_FOUND: TS envelope carries method when string, never unvalidated types.
            return self._error(Errors.METHOD_NOT_FOUND.value, None, None, is_void)

        method = self.server.get_method(method_name)
        if method is None:
            return self._error(Errors.METHOD_NOT_FOUND.value, None, method_name, is_void)

        node: ClientNode | None = None
        try:
            node, raw_headers = self._create_client_node(request, client_address)
            await self._authenticate_client_node(node, raw_headers, transport.get("context"))

            if method.is_protected and not node.authenticated:
                # METHOD_FORBIDDEN: TS envelope carries method, no uuid.
                return self._error(
                    Errors.METHOD_FORBIDDEN.value,
                    None,
                    method_name,
                    is_void,
                    headers=self._drain_response_headers(node),
                )

            result = await method.exec(payload.get("params"), node)
            # Encode inside try so non-EJSON or over-deep results return INTERNAL_ERROR.
            response_body: dict[str, Any] = {
                "type": PayloadType.RESULT.value,
                "method": method_name,
                "result": result,
            }
            if uuid is not None:
                response_body["uuid"] = uuid
            return _ejson_response(
                response_body,
                headers=self._drain_response_headers(node),
            )
        except PublicError as err:
            # PublicError: TS envelope carries uuid, no method.
            return self._error(
                err.message,
                uuid,
                None,
                is_void,
                headers=self._drain_response_headers(node) if node is not None else None,
            )
        except SchemaValidationError as err:
            self.server.emit_server_event(
                ServerEvents.METHOD_ERROR,
                {
                    "error": redact_method_telemetry(method, err),
                    "method": method_name,
                    "params": redact_method_telemetry(method, payload.get("params")),
                    "user_id": node.user_id if node is not None else None,
                },
            )
            drained = self._drain_response_headers(node) if node is not None else None
            if is_void:
                return _empty_200(headers=drained)
            # SchemaValidationError: TS envelope carries uuid + errors, no method.
            return self._error(
                err.message,
                uuid,
                None,
                is_void,
                errors=err.errors,
                headers=drained,
            )
        except Exception as err:
            # Unknown errors MUST NOT leak server internals; log and emit
            # INTERNAL_ERROR per PROTOCOL.md §9. TS envelope carries uuid only.
            if method.is_sensitive:
                _log.error("TypeFerry sensitive method %s failed", method_name)
            else:
                _log.exception("TypeFerry method %s raised", method_name)
            self.server.emit_server_event(
                ServerEvents.METHOD_ERROR,
                {
                    "error": redact_method_telemetry(method, err),
                    "method": method_name,
                    "params": redact_method_telemetry(method, payload.get("params")),
                    "user_id": node.user_id if node is not None else None,
                },
            )
            return self._error(
                Errors.INTERNAL_ERROR.value,
                uuid,
                None,
                is_void,
                headers=self._drain_safe_response_headers(node) if node is not None else None,
            )
        finally:
            if node is not None:
                self.server._remove_client_from_user_index(node)

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _create_client_node(
        self, request: Request, client_address: str
    ) -> tuple[ClientNode, dict[str, str]]:
        raw_headers: dict[str, str] = {}
        for k, v in request.headers.items():
            lower = k.lower()
            raw_headers[lower] = (
                f"{raw_headers[lower]}; {v}" if lower == "cookie" and lower in raw_headers else v
            )
        node = ClientNode(self.server, headers=raw_headers)
        node.remote_address = client_address

        client_uuid = raw_headers.get(CLIENT_ID_HEADER_KEY)
        if isinstance(client_uuid, str) and _VALID_CLIENT_ID.match(client_uuid):
            node.set_id(client_uuid)

        # Pending response headers (e.g. Set-Cookie) are queued on a
        # transport-scoped attribute drained after method execution.
        setattr(node, "_pending_response_headers", [])  # noqa: B010
        return node, raw_headers

    async def _authenticate_client_node(
        self, node: ClientNode, raw_headers: dict[str, str], context: Any
    ) -> None:
        ctx_payload: dict[str, Any] = {}
        if isinstance(context, dict) and self.server.allowed_context_keys:
            for key in self.server.allowed_context_keys:
                if key in context:
                    ctx_payload[key] = context[key]
        token = raw_headers.get(TOKEN_HEADER_KEY)
        if isinstance(token, str) and token and token != "undefined":  # noqa: S105 — literal sentinel from JS headers.
            cleaned = token.removeprefix("Bearer ")
            ctx_payload["token"] = cleaned

        if self.server.auth is None:
            return

        auth_fn = self.server.auth

        async def _run_auth() -> Any:
            if inspect.iscoroutinefunction(auth_fn):
                outcome = auth_fn(node, ctx_payload)
            else:
                outcome = await asyncio.to_thread(auth_fn, node, ctx_payload)
            if inspect.isawaitable(outcome):
                return await outcome
            return outcome

        task = asyncio.create_task(_run_auth())
        task.add_done_callback(_discard_auth_error)

        try:
            completed, _ = await asyncio.wait(
                {task}, timeout=self.auth_timeout_ms / 1000
            )
            if not completed:
                task.cancel()
                result = None
            else:
                result = task.result()
        except asyncio.CancelledError:
            task.cancel()
            raise
        except Exception:
            _log.exception("TypeFerry HTTP auth hook raised; failing closed")
            node.authenticated = False
            node.set_context(None)
            return

        node.authenticated = authentication_succeeded(result)
        node.set_context(result if node.authenticated and isinstance(result, dict) else None)

    def _drain_response_headers(self, node: ClientNode) -> list[tuple[str, str]]:
        pending: list[tuple[str, str]] = getattr(
            node, "_pending_response_headers", []
        )
        return list(pending)

    def _drain_safe_response_headers(self, node: ClientNode) -> list[tuple[str, str]]:
        return [
            (name, value)
            for name, value in self._drain_response_headers(node)
            if _is_safe_header_pair(name, value)
        ]

    def _error(
        self,
        message: str,
        uuid: str | None,
        method: str | None,
        is_void: bool | None,
        *,
        errors: Any = None,
        headers: list[tuple[str, str]] | None = None,
    ) -> Response:
        if is_void:
            return _empty_200(headers=headers)
        body: dict[str, Any] = {"type": PayloadType.ERROR.value, "message": message}
        if uuid is not None:
            body["uuid"] = uuid
        if method:
            body["method"] = method
        if errors is not None:
            body["errors"] = errors
        return _ejson_response(body, headers=headers)

    async def close(self) -> None:
        # Starlette apps do not own their own lifecycle; the ASGI server
        # (uvicorn) manages sockets. Nothing to close here — hook exists
        # for parity with the TS transports.
        return None


# ---------------------------------------------------------------------------
# Module-level helpers
# ---------------------------------------------------------------------------


async def _read_limited_body(request: Request, max_body_bytes: int) -> bytearray | None:
    """Return bounded request bytes, or None as soon as a size check fails."""

    content_length = request.headers.get("content-length")
    if content_length is not None:
        try:
            declared_bytes = int(content_length)
        except ValueError:
            pass
        else:
            if declared_bytes > max_body_bytes:
                return None

    # A missing or understated Content-Length must not bypass the byte ceiling.
    body = bytearray()

    async for chunk in request.stream():
        if len(chunk) > max_body_bytes - len(body):
            return None
        body.extend(chunk)

    return body


def _parse_transport(body: str) -> dict[str, Any] | None:
    if not body:
        return None
    try:
        decoded = Presentation.decode(body)
    except Exception:
        return None
    if not isinstance(decoded, dict):
        return None
    return decoded


def _is_safe_header_pair(name: str, value: str) -> bool:
    if not name or any(ch in name for ch in ("\r", "\n", "\x00", ":")):
        return False
    return not any(ch in value for ch in ("\r", "\n", "\x00"))


def _append_validated_headers(
    response: Response, headers: list[tuple[str, str]] | None
) -> None:
    if not headers:
        return
    for name, value in headers:
        if not _is_safe_header_pair(name, value):
            raise ValueError(f"Invalid response header: {name!r}")
        response.headers.append(name, value)


def _ejson_response(
    body: dict[str, Any], *, headers: list[tuple[str, str]] | None = None
) -> Response:
    encoded = Presentation.encode(body)
    response = Response(
        encoded,
        status_code=200,
        media_type="text/plain; charset=utf-8",
    )
    _append_validated_headers(response, headers)
    return response


def _empty_200(*, headers: list[tuple[str, str]] | None = None) -> Response:
    response = Response("", status_code=200, media_type="text/plain; charset=utf-8")
    _append_validated_headers(response, headers)
    return response


def _client_ip(request: Request) -> str:
    # Trusted proxy rewriting belongs to the ASGI host. Header values must not
    # override the address that host supplied for quotas or request metadata.
    if request.client is not None:
        return request.client.host
    return "unknown"


def _rate_limit_headers(
    transport: HttpTransport, remaining: int, reset_ms: int
) -> dict[str, str]:
    if transport.rate_limit is None:
        return {}
    return {
        "RateLimit-Limit": str(transport.rate_limit.max),
        "RateLimit-Remaining": str(remaining),
        "RateLimit-Reset": str((max(0, reset_ms) + 999) // 1000),
    }
