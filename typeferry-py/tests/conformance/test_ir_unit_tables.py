"""Thin native in-process runner for ``TFTest IR v1`` ``unit-table`` specs."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import pytest

from tests.conformance.harness import register_custom_types, rehydrate, reset_custom_types
from typeferry.auth.cookie_utils import (
    get_refresh_token_from_cookie_header,
    set_refresh_token_cookie,
)
from typeferry.auth.device_info import parse_device_info
from typeferry.auth.jwt_utils import sign_access_token, verify_access_token
from typeferry.auth.types import AccessTokenPayload, AuthConfig, CookieOptions
from typeferry.ejson import parse as ejson_parse
from typeferry.ejson import stringify as ejson_stringify
from typeferry.ejson.presentation import Presentation
from typeferry.protocol.constants import RedisListeners
from typeferry.server.room_name import get_room_name
from typeferry.server.transports.redis import (
    build_redis_envelope,
    format_redis_signing_input,
    normalize_redis_url,
    parse_redis_envelope,
    sign_redis_envelope,
)

UNIT_SPECS_ROOT = (
    Path(__file__).resolve().parents[3] / "docs" / "conformance" / "specs" / "unit"
)


def _load_cases() -> list[tuple[str, str, dict[str, Any]]]:
    entries: list[tuple[str, str, dict[str, Any]]] = []
    for path in sorted(UNIT_SPECS_ROOT.rglob("*.ir.json")):
        doc = json.loads(path.read_text(encoding="utf-8"))
        assert doc["kind"] == "unit-table"
        op = str(doc["operation"])
        for case in doc["cases"]:
            case_id = f"{doc['id']}::{case['name']}"
            entries.append((case_id, op, case))
    return entries


CASES = _load_cases()


def test_unit_tables_discovered() -> None:
    assert len(CASES) > 0


@pytest.mark.parametrize(
    ("case_id", "operation", "case"),
    CASES,
    ids=[entry[0] for entry in CASES],
)
def test_ir_unit_table_case(
    case_id: str, operation: str, case: dict[str, Any]
) -> None:
    _ = case_id

    if operation == "ejson.roundtrip":
        reset_custom_types()
        try:
            register_custom_types(case.get("customTypes", []))
            canonical = bool(case.get("canonical", False))
            native = rehydrate(case["value"])
            assert ejson_stringify(native, canonical=canonical) == case["encoded"]
            decoded = ejson_parse(case["encoded"])
            assert ejson_stringify(decoded, canonical=canonical) == case["encoded"]
        finally:
            reset_custom_types()
        return

    if operation == "ejson.parse_error":
        with pytest.raises((ValueError, TypeError, RecursionError)):
            ejson_parse(case["encoded"])
        return

    if operation == "redis.publish":
        encoded = build_redis_envelope(
            case["event"],
            case["channel"],
            case["message"],
            case.get("excludeUuid"),
            signing_secret=case.get("signingSecret"),
        )
        assert case["expectedRedisChannel"] == RedisListeners.EVENTS
        assert Presentation.decode(encoded) == case["expectedPayloadDecoded"]
        return

    if operation == "redis.parse":
        parsed = parse_redis_envelope(
            case["raw"],
            signing_secret=case.get("signingSecret"),
        )
        if not case["expectValid"]:
            assert parsed is None
            return
        assert parsed is not None
        event, channel, message, exclude_uuid = parsed
        assert {
            "channel": channel,
            "event": event,
            "message": message,
            "excludeUuid": exclude_uuid,
        } == case["expected"]
        return

    if operation == "redis.signing_input":
        signing_input = format_redis_signing_input(
            case["event"],
            case["channel"],
            case["message"],
            case.get("excludeUuid"),
        )
        assert signing_input == case["expectedInput"]
        if "signingSecret" in case and "expectedSig" in case:
            sig = sign_redis_envelope(
                case["event"],
                case["channel"],
                case["message"],
                case.get("excludeUuid"),
                case["signingSecret"],
            )
            assert sig == case["expectedSig"]
        return

    if operation == "redis.normalize_url":
        assert normalize_redis_url(case["input"]) == case["expected"]
        return

    if operation == "room_name.format":
        assert get_room_name(case["channel"], case["event"]) == case["expected"]
        return

    if operation == "auth.cookie_extract":
        assert (
            get_refresh_token_from_cookie_header(case["header"], case["cookieName"])
            == case["expected"]
        )
        return

    if operation == "auth.cookie_format":
        formatted = set_refresh_token_cookie(
            case["token"],
            CookieOptions(
                name=case["cookieName"],
                max_age_days=int(case["maxAgeDays"]),
                secure=bool(case["secure"]),
                same_site=case["sameSite"],
                path=case["path"],
            ),
        )
        assert formatted == case["expected"]
        return

    if operation == "auth.device_info":
        info = parse_device_info({"user-agent": case["userAgent"]})
        assert info.device_type == case["expectedDeviceType"]
        if "expectedBrowserContains" in case:
            assert case["expectedBrowserContains"] in (info.browser or "")
        if "expectedOsContains" in case:
            assert case["expectedOsContains"] in (info.os or "")
        return

    if operation == "auth.jwt_roundtrip":
        now_sec = int(time.time())
        token = sign_access_token(
            AccessTokenPayload(
                user_id=case["userId"],
                session_id=case["sessionId"],
                iat=now_sec + int(case["iatOffsetSec"]),
                exp=now_sec + int(case["expOffsetSec"]),
            ),
            AuthConfig(
                secret=case["signSecret"],
                algorithm=case["signAlg"],
                access_token_expiry_minutes=int(case.get("accessTokenExpiryMinutes", 15)),
            ),
        )
        if case.get("tamperPayload"):
            header_part, payload_part, sig_part = token.split(".")
            flipped = ("b" if payload_part[0] == "a" else "a") + payload_part[1:]
            token = f"{header_part}.{flipped}.{sig_part}"
        if case.get("prefixBearer"):
            token = f"Bearer {token}"
        verified = verify_access_token(
            token,
            AuthConfig(
                secret=case["verifySecret"],
                algorithm=case["verifyAlg"],
                access_token_expiry_minutes=int(case.get("accessTokenExpiryMinutes", 15)),
            ),
        )
        if not case["expectValid"]:
            assert verified is None
            return
        assert verified is not None
        assert verified.user_id == case["userId"]
        assert verified.session_id == case["sessionId"]
        return

    raise AssertionError(f"Unsupported unit-table operation: {operation}")
