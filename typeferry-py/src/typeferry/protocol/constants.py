"""Protocol constants — verbatim port of ``typeferry-ts/src/utils/constants.ts``.

String values MUST match the TS enum values exactly. See PROTOCOL.md §12.
"""

from __future__ import annotations

from enum import StrEnum

HTTP_ENDPOINT_PATH = "/__h"
TYPEFERRY_WS_PATH = "/typeferry-ws"

NO_CHANNEL = "NO_CHANNEL"

CLIENT_ID_HEADER_KEY = "x-client-id"
TOKEN_HEADER_KEY = "x-api-key"  # noqa: S105 — HTTP header name, not a credential.


class TypeFerryEvents(StrEnum):
    METHOD_REFRESH = "typeferry:method:refresh"
    SERVER_SENT_EVENTS_CONNECTED = "server:sent:events:connected"
    COMMIT_PENDING_SUBSCRIPTIONS = "commit:pending:subscriptions"
    COMMIT_PENDING_UNSUBSCRIPTIONS = "commit:pending:unsubscriptions"


class WebSocketEvents(StrEnum):
    OPEN = "open"
    MESSAGE = "message"
    CONNECTION = "connection"
    CLOSE = "close"
    ERROR = "error"
    CONNECT = "connect"
    DISCONNECT = "disconnect"


class ServerEvents(StrEnum):
    AUTHENTICATION = "authentication"
    LOGOUT = "logout"
    UPGRADE = "upgrade"
    REQUEST = "request"
    HTTP_LISTENING = "http:listening"
    WEBSOCKET_LISTENING = "websocket:listening"
    CONNECTION = "connection"
    DISCONNECTION = "disconnection"
    DISCONNECT = "disconnect"
    SOCKET_ERROR = "socket:error"
    ERROR = "error"
    REDIS_CONNECT = "redis:connect"
    READY = "ready"
    METHOD_EXECUTION = "method:execution"
    METHOD_ERROR = "method:error"
    CLOSED = "closed"
    USER_DISCONNECTED = "user:disconnected"


class ClientEvents(StrEnum):
    LOGOUT = "auth:logout"
    ERROR = "error"
    INITIALIZING = "initializing"
    INITIALIZED = "initialized"
    INITIALIZATION_FAILED = "initialization:failed"
    INITIALIZATION_RETRY = "initialization:retry"
    CONTEXT_CHANGED = "context:changed"
    OUTBOUND_MESSAGE = "outbound:message"
    INBOUND_MESSAGE = "inbound:message"
    CONNECTING = "connecting"
    WEBSOCKET_CONNECTED = "websocket:connected"
    WEBSOCKET_CLOSED = "websocket:closed"
    WEBSOCKET_RECONNECTING = "websocket:reconnecting"
    CLOSE = "client:close"


class RedisListeners(StrEnum):
    CONNECT = "connect"
    EVENTS = "events"
    MESSAGE = "message"


class Methods(StrEnum):
    RPC_LOGIN = "rpc:login"
    RPC_LOGOUT = "rpc:logout"
    RPC_ON = "rpc:on"
    RPC_OFF = "rpc:off"
    LIST_METHODS = "list:methods"


class WebSocketState:
    """Mirrors the TS ``WebSocketState`` object (not an Enum in TS)."""

    CONNECTING = 0
    OPEN = 1
    CLOSING = 2
    CLOSED = 3
