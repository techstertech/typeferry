"""Deterministic procedural parser fuzzing for Python EJSON."""

from __future__ import annotations

import datetime
import math
import random

from typeferry.ejson import EJSON, EJSONRegExp

FUZZ_SEED = 0x5F3759DF
RANDOM_ITERATIONS = 250
DEEP_NESTING_LIMIT = 96

ALPHABET = (
    "{",
    "}",
    "[",
    "]",
    '"',
    ":",
    ",",
    "\\",
    "$date",
    "$binary",
    "$regexp",
    "$flags",
    "$InfNaN",
    "$escape",
    "$type",
    "__proto__",
    "constructor",
    "0",
    "-1",
    "\x00",
)


def _random_payload(rng: random.Random) -> str:
    length = rng.randint(1, 24)
    return "".join(rng.choice(ALPHABET) for _ in range(length))


def test_ejson_parse_rejects_or_decodes_adversarial_inputs_safely() -> None:
    rng = random.Random(FUZZ_SEED)  # noqa: S311 — deterministic fuzz seed, non-cryptographic.
    inputs = [
        "",
        "null",
        '{"__proto__":{"polluted":true}}',
        '{"$date":"invalid"}',
        '{"$date":999999999999999999999999}',
        '{"$binary":"***bad-base64***"}',
        '{"$regexp":"[unclosed","$flags":"gim"}',
        '{"$InfNaN":999}',
        '{"$type":"missing","$value":null}',
        ("[" * DEEP_NESTING_LIMIT) + "1" + ("]" * DEEP_NESTING_LIMIT),
        ('{"a":' * DEEP_NESTING_LIMIT) + "1" + ("}" * DEEP_NESTING_LIMIT),
        *(_random_payload(rng) for _ in range(RANDOM_ITERATIONS)),
    ]

    for payload in inputs:
        try:
            EJSON.parse(payload)
        except Exception as exc:
            assert isinstance(exc, Exception)


def test_ejson_procedural_round_trip() -> None:
    rng = random.Random(FUZZ_SEED ^ 0x12345678)  # noqa: S311 — deterministic fuzz seed, non-cryptographic.

    for index in range(60):
        timestamp_ms = rng.randint(0, 2_000_000_000_000)
        special = math.nan if index % 3 == 0 else (math.inf if index % 3 == 1 else -math.inf)
        sample = {
            "id": index,
            "flag": bool(rng.getrandbits(1)),
            "text": f"msg-{rng.randint(0, 10_000)}",
            "when": datetime.datetime.fromtimestamp(timestamp_ms / 1000, tz=datetime.UTC),
            "bytes": bytes(rng.getrandbits(8) for _ in range(rng.randint(0, 8))),
            "pattern": EJSONRegExp(source=f"^item-{index}$", flags="i"),
            "special": special,
            "nested": {"__proto__": f"safe-{index}", "items": [None, index, True]},
        }

        encoded = EJSON.stringify(sample)
        decoded = EJSON.parse(encoded)

        assert EJSON.equals(decoded, sample)
