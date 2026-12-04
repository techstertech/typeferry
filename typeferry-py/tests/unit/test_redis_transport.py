"""Redis lifecycle and statistics beyond the shared wire fixtures."""

from __future__ import annotations

from typing import Any

import pytest
import redis.asyncio as aioredis

from tests.support.redis import FakeRedis
from typeferry.server.server import Server, ServerOptions
from typeferry.server.transports.redis import RedisTransport, normalize_redis_url


@pytest.mark.asyncio
async def test_get_stats_aggregates_across_servers() -> None:
    server = Server(ServerOptions())
    transport = RedisTransport(server)
    fake = FakeRedis()
    transport._pub = fake  # type: ignore[assignment]

    fake.sets["typeferry:servers"] = {"srv-a", "srv-b"}
    fake.sets["typeferry:clients:srv-a"] = {"c1", "c2"}
    fake.sets["typeferry:clients:srv-b"] = {"c3"}
    fake.sets["typeferry:users:srv-a"] = {"u1", "u2"}
    fake.sets["typeferry:users:srv-b"] = {"u2", "u3"}

    stats = await transport.get_stats()
    assert stats["clientCount"] == 3
    assert stats["userCount"] == 4
    assert stats["users"] == ["u1", "u2", "u3"]


@pytest.mark.asyncio
async def test_close_cleans_up_server_keys() -> None:
    server = Server(ServerOptions())
    transport = RedisTransport(server)
    fake = FakeRedis()
    transport._pub = fake  # type: ignore[assignment]
    transport._sub = FakeRedis()  # type: ignore[assignment]

    await transport.close()

    assert f"typeferry:clients:{server.uuid}" in fake.deleted_keys
    assert ("typeferry:servers", server.uuid) in fake.srem_calls
    assert transport._pub is None
    assert transport._sub is None


@pytest.mark.asyncio
async def test_connect_normalizes_valkey_urls_and_rejects_invalid_schemes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    server = Server(ServerOptions())
    seen_urls: list[str] = []

    class _StubPubSub:
        async def subscribe(self, _channel: str) -> None:
            return None

        async def get_message(
            self,
            *,
            ignore_subscribe_messages: bool = True,
            timeout: float = 0.0,
        ) -> dict[str, Any] | None:
            _ = (ignore_subscribe_messages, timeout)
            await pytest.importorskip("asyncio").sleep(60)
            return None

        async def close(self) -> None:
            return None

    class _StubRedis(FakeRedis):
        def pubsub(self) -> _StubPubSub:
            return _StubPubSub()

        async def ping(self) -> bool:
            return True

    def _fake_from_url(url: str, *, decode_responses: bool = False) -> _StubRedis:
        assert decode_responses is True
        seen_urls.append(url)
        return _StubRedis()

    transport = RedisTransport(
        server,
        "valkeys://alice:secret@cache.internal:6380/2?ssl_cert_reqs=required",
    )
    assert (
        transport.url
        == "rediss://alice:secret@cache.internal:6380/2?ssl_cert_reqs=required"
    )

    monkeypatch.setattr(aioredis, "from_url", _fake_from_url)
    await transport.connect()
    try:
        assert seen_urls == [
            "rediss://alice:secret@cache.internal:6380/2?ssl_cert_reqs=required",
            "rediss://alice:secret@cache.internal:6380/2?ssl_cert_reqs=required",
        ]
    finally:
        await transport.close()

    monkeypatch.undo()
    invalid_transport = RedisTransport(server, normalize_redis_url("http://localhost:6379"))
    with pytest.raises(ValueError, match="Redis URL must specify"):
        await invalid_transport.connect()
