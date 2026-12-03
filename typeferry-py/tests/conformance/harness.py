"""Shared EJSON tagged-value rehydration helpers for ``TFTest IR v1`` unit tables."""

from __future__ import annotations

from typing import Any

from typeferry.ejson import EJSONRegExp, add_type, from_json_value
from typeferry.ejson.base64 import decode_base64
from typeferry.ejson.custom_types import _clear_registry_for_tests


class FixtureCustom:
    """Minimal CustomType for IR-defined ``custom`` EJSON values."""

    def __init__(self, name: str, inner: Any) -> None:
        self._name = name
        self._inner = inner

    def type_name(self) -> str:
        return self._name

    def to_json_value(self) -> Any:
        return self._inner


def rehydrate(node: Any) -> Any:
    """Convert a language-neutral tagged EJSON node into a native Python value."""

    kind = node["__kind"]
    if kind == "null":
        return None
    if kind == "bool":
        return node["value"]
    if kind == "int":
        return int(node["value"])
    if kind == "float":
        return float(node["value"])
    if kind == "string":
        return node["value"]
    if kind == "array":
        return [rehydrate(item) for item in node["items"]]
    if kind == "object":
        out: dict[str, Any] = {}
        for key, value in node["entries"]:
            out[key] = rehydrate(value)
        return out
    if kind == "date":
        return from_json_value({"$date": node["millis"]})
    if kind == "binary":
        return decode_base64(node["base64"])
    if kind == "regex":
        return EJSONRegExp(source=node["source"], flags=node["flags"])
    if kind == "inf_nan":
        sign = node["sign"]
        if sign == 0:
            return float("nan")
        if sign == 1:
            return float("inf")
        return float("-inf")
    if kind == "custom":
        return FixtureCustom(node["type"], rehydrate(node["inner"]))
    raise ValueError(f"unknown __kind: {kind}")


def register_custom_types(names: list[str]) -> None:
    """Register each custom type with a factory that rebuilds the inner value."""

    for name in names:

        def factory(payload: Any, _n: str = name) -> FixtureCustom:
            return FixtureCustom(_n, payload)

        add_type(name, factory)


def reset_custom_types() -> None:
    """Clear the global custom-type registry between unit-table cases."""

    _clear_registry_for_tests()
