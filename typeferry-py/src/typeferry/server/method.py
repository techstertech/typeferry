"""RPC method primitive — port of ``typeferry-ts/src/server/method.ts``.

Python handler signature differs from TS: instead of binding
``this = ClientNode`` the handler receives ``(node, params)``
explicitly. Everything else — schema validation, middleware chain,
cache-key computation via ``EJSON.stringify``, ambient context via
``TypeFerryContext.run`` — matches the TS runtime behavior.
"""

from __future__ import annotations

import copy
import inspect
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from typeferry.ejson.parse_stringify import stringify
from typeferry.ejson.presentation import Presentation
from typeferry.protocol.constants import ServerEvents
from typeferry.server.context import TypeFerryContext
from typeferry.server.schema import SchemaValidator
from typeferry.utils.errors import Errors, SchemaValidationError

if TYPE_CHECKING:
    from typeferry.server.client_node import ClientNode
    from typeferry.server.server import Server


MethodFunction = Callable[..., Any]
Middleware = Callable[..., Any]


DEFAULT_MAX_AGE_MS = 60_000
DEFAULT_MAX_CACHE_ENTRIES = 1000
MAX_METHOD_CACHE_KEY_BYTES = 16 * 1024
MAX_METHOD_CACHE_TOTAL_BYTES = 16 * 1024 * 1024
REDACTED_METHOD_TELEMETRY = "[REDACTED]"


@dataclass(slots=True)
class MethodOptions:
    cache: bool = False
    max_age: int = DEFAULT_MAX_AGE_MS
    protected: bool = False
    middleware: list[Middleware] = field(default_factory=list)
    schema: SchemaValidator | None = None
    sensitive: bool = False


def redact_method_telemetry(method: Method, value: Any) -> Any:
    """Return ``[REDACTED]`` when telemetry sensitivity is enabled on ``method``."""

    return REDACTED_METHOD_TELEMETRY if method.is_sensitive else value


async def _call_possibly_async(fn: Callable[..., Any], *args: Any) -> Any:
    result = fn(*args)
    if inspect.isawaitable(result):
        return await result
    return result


class Method:
    """Registered RPC method with validation, middleware, cache, and timing.

    Execution flow matches PROTOCOL.md sections 6.3 to 6.7:

    1. If a schema is attached, ``safe_parse`` the params and throw
       :class:`SchemaValidationError` on failure. Params normalize to
       ``{}`` when None.
    2. Enter :func:`TypeFerryContext.run` so handlers see the ambient
       execution context.
    3. Run the middleware chain, each step receiving ``(node, params)``
       and returning transformed params.
    4. Invoke the handler with ``(node, final_params)``.
    5. Emit :class:`ServerEvents.METHOD_EXECUTION` with timing.
    """

    uuid: str
    name: str
    server: Server
    fn: MethodFunction
    is_protected: bool
    is_sensitive: bool
    middleware: list[Middleware]
    schema: SchemaValidator | None

    def __init__(
        self,
        server: Server,
        name: str,
        fn: MethodFunction,
        opts: MethodOptions | None = None,
    ) -> None:
        opts = opts or MethodOptions()
        self.uuid = Presentation.uuid()
        self.name = name
        self.server = server
        self.is_protected = bool(opts.protected)
        self.is_sensitive = bool(opts.sensitive)
        self.middleware = list(opts.middleware)
        self.schema = opts.schema

        self.fn = (
            _memoize(fn, max_age_ms=opts.max_age) if opts.cache else fn
        )

    async def run_middleware(
        self, params: Any, node: ClientNode | None
    ) -> Any:
        """Pipe params through middleware; each callable receives ``(node, params)``."""

        if not self.middleware:
            return params
        buffer = params
        for step in self.middleware:
            buffer = await _call_possibly_async(step, node, buffer)
        return buffer

    async def exec(self, params: Any, node: ClientNode | None = None) -> Any:
        """Execute the method. See class docstring for the flow."""

        start = time.perf_counter()

        clean_params = params

        if self.schema is not None:
            to_validate = params if params is not None else {}
            result = self.schema.safe_parse(to_validate)
            if not result.success:
                error_messages = [issue.format() for issue in result.issues]
                raise SchemaValidationError(
                    f"{Errors.INVALID_PARAMS.value}: {', '.join(error_messages)}",
                    error_messages,
                )
            clean_params = result.data

        caller_context = node.context if node is not None else None
        with TypeFerryContext.run(Presentation.uuid(), caller_context):
            final_params = await self.run_middleware(clean_params, node)
            returned = await _call_possibly_async(self.fn, node, final_params)

        elapsed_ms = (time.perf_counter() - start) * 1000

        self.server.emit_server_event(
            ServerEvents.METHOD_EXECUTION,
            {
                "method": self.name,
                "time": elapsed_ms,
                "params": redact_method_telemetry(self, clean_params),
                "result": redact_method_telemetry(self, returned),
            },
        )

        return returned


def _estimate_value_bytes(value: Any, seen: set[int] | None = None) -> int:
    if value is None or isinstance(value, (bool, int, float)):
        return 16
    if isinstance(value, str):
        return len(value.encode("utf-8", errors="replace")) + 2
    if isinstance(value, (bytes, bytearray)):
        return len(value) * 4 // 3 + 16
    obj_id = id(value)
    visited = seen if seen is not None else set()
    if obj_id in visited:
        return 16
    visited.add(obj_id)
    try:
        if isinstance(value, dict):
            return 2 + sum(
                len(str(k).encode("utf-8", errors="replace"))
                + 4
                + _estimate_value_bytes(v, visited)
                for k, v in value.items()
            )
        if isinstance(value, (list, tuple)):
            return 2 + sum(_estimate_value_bytes(item, visited) + 1 for item in value)
        return sys.getsizeof(value)
    finally:
        visited.discard(obj_id)


def _memoize(
    fn: MethodFunction, *, max_age_ms: int, max_entries: int = DEFAULT_MAX_CACHE_ENTRIES
) -> MethodFunction:
    """Cache-key algorithm MUST match TS: ``EJSON.stringify(first_arg)``
    with non-canonical output (PROTOCOL.md §6.3).

    Authenticated and server-origin calls bypass both lookup and storage so
    handler-owned permission checks run on every invocation. Failed or
    canceled executions never enter the cache.
    """

    cache: dict[str, tuple[Any, float, int]] = {}
    total_bytes = 0

    def _evict_key(k: str) -> None:
        nonlocal total_bytes
        removed = cache.pop(k, None)
        if removed is not None:
            total_bytes = max(0, total_bytes - removed[2])

    async def memoized(node: ClientNode | None, params: Any) -> Any:
        nonlocal total_bytes
        if node is not None and (node.authenticated or node.is_server):
            return await _call_possibly_async(fn, node, params)

        key = stringify(params)
        key_bytes = len(key.encode("utf-8"))
        if key_bytes <= MAX_METHOD_CACHE_KEY_BYTES:
            now_ms = time.monotonic() * 1000
            hit = cache.get(key)
            if hit is not None and (now_ms - hit[1]) < max_age_ms:
                return copy.deepcopy(hit[0])
            if hit is not None:
                _evict_key(key)

        result = await _call_possibly_async(fn, node, params)
        if node is not None and (node.authenticated or node.is_server):
            return result
        if key_bytes > MAX_METHOD_CACHE_KEY_BYTES:
            return result

        stored_result = copy.deepcopy(result)
        entry_bytes = key_bytes + _estimate_value_bytes(stored_result)
        if entry_bytes > MAX_METHOD_CACHE_TOTAL_BYTES:
            return result

        settled_ms = time.monotonic() * 1000
        _evict_key(key)
        if len(cache) >= max_entries or total_bytes + entry_bytes > MAX_METHOD_CACHE_TOTAL_BYTES:
            expired = [
                k for k, (_, ts, _) in cache.items() if (settled_ms - ts) >= max_age_ms
            ]
            for k in expired:
                _evict_key(k)
            while (
                len(cache) >= max_entries
                or total_bytes + entry_bytes > MAX_METHOD_CACHE_TOTAL_BYTES
            ) and cache:
                oldest = next(iter(cache))
                _evict_key(oldest)

        cache[key] = (stored_result, settled_ms, entry_bytes)
        total_bytes += entry_bytes
        return result

    return memoized
