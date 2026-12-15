"""Per-method metadata attached by decorators and read by ``register``.

Mirrors ``typeferry-ts/src/server/decorators/metadata.ts``. Metadata is
stored on the decorated function object via a reserved attribute so
the decorator order is irrelevant.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from typeferry.server.schema import SchemaValidator


_ATTR = "__typeferry_method_metadata__"


@dataclass(slots=True)
class MethodMetadata:
    """Metadata collected across decorators before ``register`` consumes it."""

    wire_name: str | None = None
    is_method: bool = False
    protected: bool | None = None
    public: bool = False
    sensitive: bool = False
    cache: bool = False
    cache_max_age_ms: int | None = None
    no_cache: bool = False
    schema: SchemaValidator | None = None
    middleware: list[Callable[..., Any]] = field(default_factory=list)


def get_method_metadata(fn: Callable[..., Any]) -> MethodMetadata:
    """Return (or create) the :class:`MethodMetadata` for a function."""

    metadata: MethodMetadata | None = getattr(fn, _ATTR, None)
    if metadata is None:
        metadata = MethodMetadata()
        try:
            setattr(fn, _ATTR, metadata)
        except (AttributeError, TypeError) as exc:
            raise TypeError(
                f"Cannot attach TypeFerry decorator metadata to {fn!r}"
            ) from exc
    return metadata


_CLASS_ATTR = "__typeferry_class_metadata__"


@dataclass(slots=True)
class ClassMetadata:
    namespace: str | None = None
    protected_default: bool = False
    cache_default: bool = False
    cache_max_age_default_ms: int | None = None


def get_class_metadata(cls: type) -> ClassMetadata:
    own: ClassMetadata | None = cls.__dict__.get(_CLASS_ATTR)
    if own is not None:
        return own

    inherited: ClassMetadata | None = getattr(cls, _CLASS_ATTR, None)
    if isinstance(inherited, ClassMetadata):
        metadata = ClassMetadata(
            namespace=inherited.namespace,
            protected_default=inherited.protected_default,
            cache_default=inherited.cache_default,
            cache_max_age_default_ms=inherited.cache_max_age_default_ms,
        )
    else:
        metadata = ClassMetadata()
    setattr(cls, _CLASS_ATTR, metadata)
    return metadata
