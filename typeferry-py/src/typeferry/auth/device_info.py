"""Device info extraction — stdlib port of ``typeferry-ts/src/auth/server/device-info.ts``."""

from __future__ import annotations

import re
from typing import Any

from typeferry.auth.types import DeviceInfo, DeviceType

_MAX_USER_AGENT_LENGTH = 512

_SMART_DEVICE_PATTERN = re.compile(
    r"\b(?:SMART-TV|SmartTV|Tizen|Web0S|PlayStation|Xbox|Nintendo)\b",
    re.IGNORECASE | re.ASCII,
)
_TIZEN_PATTERN = re.compile(r"\bTizen (\d[\d.]*)", re.ASCII)
_IOS_PHONE_DEVICE_PATTERN = re.compile(r"\b(?:iPhone|iPod)\b", re.ASCII)
_IOS_TABLET_DEVICE_PATTERN = re.compile(r"\biPad\b", re.ASCII)
_IOS_OS_VERSION_PATTERN = re.compile(r"\bOS (\d[\d_]*)", re.ASCII)
_WINDOWS_PHONE_PATTERN = re.compile(r"\bWindows Phone(?: (\d[\d.]*))?", re.ASCII)
_ANDROID_PATTERN = re.compile(r"\bAndroid (\d[\d.]*)", re.ASCII)
_WINDOWS_NT_PATTERN = re.compile(r"\bWindows NT (\d[\d.]*)", re.ASCII)
_WINDOWS_PATTERN = re.compile(r"\bWindows\b", re.ASCII)
_MACOS_PATTERN = re.compile(r"\bMac OS X (\d[\d_]*)", re.ASCII)
_LINUX_PATTERN = re.compile(r"\bLinux\b", re.ASCII)

_EDGE_PATTERN = re.compile(r"\bEdg(?:A|iOS)?/(\d[\d.]*)", re.ASCII)
_OPERA_PATTERN = re.compile(r"\bOPR/(\d[\d.]*)", re.ASCII)
_CHROME_PATTERN = re.compile(r"\b(?:Chrome|CriOS)/(\d[\d.]*)", re.ASCII)
_FIREFOX_PATTERN = re.compile(r"\b(?:Firefox|FxiOS)/(\d[\d.]*)", re.ASCII)
_SAFARI_VERSION_PATTERN = re.compile(r"\bVersion/(\d[\d.]*)", re.ASCII)
_SAFARI_TOKEN_PATTERN = re.compile(r"\bSafari/\d", re.ASCII)

_DESKTOP_BROWSERS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Edge", _EDGE_PATTERN),
    ("Opera", _OPERA_PATTERN),
    ("Chrome", _CHROME_PATTERN),
    ("Firefox", _FIREFOX_PATTERN),
)


def parse_device_info(
    headers: dict[str, Any] | None,
    *,
    remote_address: str | None = None,
) -> DeviceInfo:
    """Parse a request's headers and address into a :class:`DeviceInfo`."""

    if headers is None:
        return DeviceInfo(ip=remote_address)

    raw_ua = _header(headers, "user-agent")
    ua_string = raw_ua[:_MAX_USER_AGENT_LENGTH] if raw_ua else None

    if not ua_string:
        return DeviceInfo(ip=remote_address)

    browser, os_name, device_type = _parse_user_agent(ua_string)
    return DeviceInfo(
        ip=remote_address,
        user_agent=ua_string,
        browser=browser,
        os=os_name,
        device_type=device_type,
    )


def _normalize_header_value(value: Any) -> str | None:
    if isinstance(value, str):
        return value or None
    if isinstance(value, (list, tuple)) and value and isinstance(value[0], str):
        return value[0] or None
    return None


def _header(headers: dict[str, Any], key: str) -> str | None:
    direct = _normalize_header_value(headers.get(key))
    if direct is not None:
        return direct

    target = key.lower()
    for candidate_key, candidate_value in headers.items():
        if isinstance(candidate_key, str) and candidate_key.lower() == target:
            normalized = _normalize_header_value(candidate_value)
            if normalized is not None:
                return normalized
    return None


def _capture(pattern: re.Pattern[str], value: str) -> str | None:
    match = pattern.search(value)
    return match.group(1) if match else None


def _parse_matched_browser(user_agent: str) -> str | None:
    for name, pattern in _DESKTOP_BROWSERS:
        version = _capture(pattern, user_agent)
        if version is not None:
            return f"{name} {version}"
    return None


def _parse_desktop_browser(user_agent: str) -> str | None:
    matched = _parse_matched_browser(user_agent)
    if matched is not None:
        return matched

    if _SAFARI_TOKEN_PATTERN.search(user_agent):
        version = _capture(_SAFARI_VERSION_PATTERN, user_agent)
        return "Safari" if version is None else f"Safari {version}"

    return None


def _parse_ios_browser(user_agent: str) -> str:
    matched = _parse_matched_browser(user_agent)
    if matched is not None:
        return matched

    if _SAFARI_TOKEN_PATTERN.search(user_agent):
        version = _capture(_SAFARI_VERSION_PATTERN, user_agent)
        return "Mobile Safari" if version is None else f"Mobile Safari {version}"

    return "Mobile Safari"


def _parse_desktop_os(user_agent: str) -> str | None:
    windows_nt_version = _capture(_WINDOWS_NT_PATTERN, user_agent)
    if windows_nt_version is not None:
        return f"Windows {windows_nt_version}"

    if _WINDOWS_PATTERN.search(user_agent):
        return "Windows"

    macos_version = _capture(_MACOS_PATTERN, user_agent)
    if macos_version is not None:
        return f"macOS {macos_version.replace('_', '.')}"

    if _LINUX_PATTERN.search(user_agent):
        return "Linux"

    return None


def _parse_user_agent(user_agent: str) -> tuple[str | None, str | None, DeviceType]:
    if _SMART_DEVICE_PATTERN.search(user_agent):
        tizen_version = _capture(_TIZEN_PATTERN, user_agent)
        os_name = (
            f"Tizen {tizen_version}"
            if tizen_version is not None
            else ("Linux" if _LINUX_PATTERN.search(user_agent) else None)
        )
        return _parse_desktop_browser(user_agent), os_name, "unknown"

    if _IOS_PHONE_DEVICE_PATTERN.search(user_agent):
        ios_version = _capture(_IOS_OS_VERSION_PATTERN, user_agent)
        os_name = "iOS" if ios_version is None else f"iOS {ios_version.replace('_', '.')}"
        return _parse_ios_browser(user_agent), os_name, "mobile"

    if _IOS_TABLET_DEVICE_PATTERN.search(user_agent):
        ios_version = _capture(_IOS_OS_VERSION_PATTERN, user_agent)
        os_name = "iOS" if ios_version is None else f"iOS {ios_version.replace('_', '.')}"
        return _parse_ios_browser(user_agent), os_name, "tablet"

    windows_phone_match = _WINDOWS_PHONE_PATTERN.search(user_agent)
    if windows_phone_match is not None:
        wp_version = windows_phone_match.group(1)
        os_name = "Windows Phone" if wp_version is None else f"Windows Phone {wp_version}"
        return _parse_desktop_browser(user_agent), os_name, "mobile"

    if "Android" in user_agent:
        android_version = _capture(_ANDROID_PATTERN, user_agent)
        os_name = "Android" if android_version is None else f"Android {android_version}"
        device_type: DeviceType = "mobile" if "Mobile" in user_agent else "tablet"
        return _parse_desktop_browser(user_agent), os_name, device_type

    return _parse_desktop_browser(user_agent), _parse_desktop_os(user_agent), "desktop"
