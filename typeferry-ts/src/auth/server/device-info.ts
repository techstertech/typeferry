import type { DeviceInfo } from '../types'

/**
 * Request-like object for extracting device information.
 */
interface RequestLike {
  headers?: {
    'user-agent'?: string | string[]
    'User-Agent'?: string | string[]
    'x-forwarded-for'?: string | string[]
    [header: string]: string | string[] | undefined
  }
  socket?: { remoteAddress?: string }
  ip?: string
}

type DeviceType = NonNullable<DeviceInfo['deviceType']>

interface ParsedUserAgent {
  readonly browser?: string
  readonly os?: string
  readonly deviceType: DeviceType
}

const MAX_USER_AGENT_LENGTH = 512

const SMART_DEVICE_PATTERN =
  /\b(?:SMART-TV|SmartTV|Tizen|Web0S|PlayStation|Xbox|Nintendo)\b/i
const TIZEN_PATTERN = /\bTizen (\d[\d.]*)/
const IOS_PHONE_DEVICE_PATTERN = /\b(?:iPhone|iPod)\b/
const IOS_TABLET_DEVICE_PATTERN = /\biPad\b/
const IOS_OS_VERSION_PATTERN = /\bOS (\d[\d_]*)/
const WINDOWS_PHONE_PATTERN = /\bWindows Phone(?: (\d[\d.]*))?/
const ANDROID_PATTERN = /\bAndroid (\d[\d.]*)/
const WINDOWS_NT_PATTERN = /\bWindows NT (\d[\d.]*)/
const WINDOWS_PATTERN = /\bWindows\b/
const MACOS_PATTERN = /\bMac OS X (\d[\d_]*)/
const LINUX_PATTERN = /\bLinux\b/

const EDGE_PATTERN = /\bEdg(?:A|iOS)?\/(\d[\d.]*)/
const OPERA_PATTERN = /\bOPR\/(\d[\d.]*)/
const CHROME_PATTERN = /\b(?:Chrome|CriOS)\/(\d[\d.]*)/
const FIREFOX_PATTERN = /\b(?:Firefox|FxiOS)\/(\d[\d.]*)/
const SAFARI_VERSION_PATTERN = /\bVersion\/(\d[\d.]*)/
const SAFARI_TOKEN_PATTERN = /\bSafari\/\d/

const DESKTOP_BROWSERS: readonly {
  readonly name: string
  readonly pattern: RegExp
}[] = [
  { name: 'Edge', pattern: EDGE_PATTERN },
  { name: 'Opera', pattern: OPERA_PATTERN },
  { name: 'Chrome', pattern: CHROME_PATTERN },
  { name: 'Firefox', pattern: FIREFOX_PATTERN },
]

/**
 * Parse device information from an HTTP request.
 * Extracts IP address, user agent, browser, OS, and device type.
 *
 * @param req - Request object with headers and socket info
 * @returns Parsed device information
 */
export function parseDeviceInfo(req: RequestLike): DeviceInfo {
  if (!req) {
    return {}
  }

  const rawUa = getHeader(req.headers, 'user-agent')
  const uaString = rawUa ? rawUa.slice(0, MAX_USER_AGENT_LENGTH) : undefined
  const ip = getIpFromRequest(req)

  if (!uaString) {
    return ip === undefined ? {} : { ip }
  }

  const parsed = parseUserAgent(uaString)

  return {
    ...(ip === undefined ? {} : { ip }),
    userAgent: uaString,
    ...(parsed.browser === undefined ? {} : { browser: parsed.browser }),
    ...(parsed.os === undefined ? {} : { os: parsed.os }),
    deviceType: parsed.deviceType,
  }
}

/**
 * Extract client IP address from request.
 * Uses the socket address or adapter-provided IP. Forwarding headers are
 * untrusted; proxy identity must be resolved by the host before this boundary.
 */
function getHeader(
  headers: RequestLike['headers'],
  targetName: string,
): string | undefined {
  if (!headers) {
    return undefined
  }

  const directValue = normalizeHeaderValue(headers[targetName])
  if (directValue !== undefined) {
    return directValue
  }

  const normalizedTarget = targetName.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === normalizedTarget) {
      return normalizeHeaderValue(value)
    }
  }

  return undefined
}

function normalizeHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    return value
  }
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0] : undefined
  }
  return undefined
}

function getIpFromRequest(req: RequestLike): string | undefined {
  return req.socket?.remoteAddress ?? req.ip
}

function parseUserAgent(userAgent: string): ParsedUserAgent {
  if (SMART_DEVICE_PATTERN.test(userAgent)) {
    const tizenVersion = capture(TIZEN_PATTERN, userAgent)
    const os =
      tizenVersion !== undefined
        ? `Tizen ${tizenVersion}`
        : LINUX_PATTERN.test(userAgent)
          ? 'Linux'
          : undefined
    const browser = parseDesktopBrowser(userAgent)

    return {
      deviceType: 'unknown',
      ...(os === undefined ? {} : { os }),
      ...(browser === undefined ? {} : { browser }),
    }
  }

  if (IOS_PHONE_DEVICE_PATTERN.test(userAgent)) {
    const iosVersion = capture(IOS_OS_VERSION_PATTERN, userAgent)
    return {
      deviceType: 'mobile',
      os:
        iosVersion === undefined
          ? 'iOS'
          : `iOS ${iosVersion.replaceAll('_', '.')}`,
      browser: parseIosBrowser(userAgent),
    }
  }

  if (IOS_TABLET_DEVICE_PATTERN.test(userAgent)) {
    const iosVersion = capture(IOS_OS_VERSION_PATTERN, userAgent)
    return {
      deviceType: 'tablet',
      os:
        iosVersion === undefined
          ? 'iOS'
          : `iOS ${iosVersion.replaceAll('_', '.')}`,
      browser: parseIosBrowser(userAgent),
    }
  }

  const windowsPhoneMatch = WINDOWS_PHONE_PATTERN.exec(userAgent)
  if (windowsPhoneMatch) {
    const windowsPhoneVersion = windowsPhoneMatch[1]
    const browser = parseDesktopBrowser(userAgent)
    return {
      deviceType: 'mobile',
      os:
        windowsPhoneVersion === undefined
          ? 'Windows Phone'
          : `Windows Phone ${windowsPhoneVersion}`,
      ...(browser === undefined ? {} : { browser }),
    }
  }

  if (userAgent.includes('Android')) {
    const androidVersion = capture(ANDROID_PATTERN, userAgent)
    const browser = parseDesktopBrowser(userAgent)

    return {
      deviceType: userAgent.includes('Mobile') ? 'mobile' : 'tablet',
      os: androidVersion === undefined ? 'Android' : `Android ${androidVersion}`,
      ...(browser === undefined ? {} : { browser }),
    }
  }

  const os = parseDesktopOs(userAgent)
  const browser = parseDesktopBrowser(userAgent)

  return {
    deviceType: 'desktop',
    ...(os === undefined ? {} : { os }),
    ...(browser === undefined ? {} : { browser }),
  }
}

function parseDesktopOs(userAgent: string): string | undefined {
  const windowsNtVersion = capture(WINDOWS_NT_PATTERN, userAgent)
  if (windowsNtVersion !== undefined) return `Windows ${windowsNtVersion}`

  if (WINDOWS_PATTERN.test(userAgent)) return 'Windows'

  const macosVersion = capture(MACOS_PATTERN, userAgent)
  if (macosVersion !== undefined) {
    return `macOS ${macosVersion.replaceAll('_', '.')}`
  }

  if (LINUX_PATTERN.test(userAgent)) return 'Linux'
  return undefined
}

function parseIosBrowser(userAgent: string): string {
  const desktopMatch = parseMatchedBrowser(userAgent)
  if (desktopMatch !== undefined) return desktopMatch

  if (SAFARI_TOKEN_PATTERN.test(userAgent)) {
    const version = capture(SAFARI_VERSION_PATTERN, userAgent)
    return version === undefined ? 'Mobile Safari' : `Mobile Safari ${version}`
  }

  return 'Mobile Safari'
}

function parseDesktopBrowser(userAgent: string): string | undefined {
  const matched = parseMatchedBrowser(userAgent)
  if (matched !== undefined) return matched

  if (SAFARI_TOKEN_PATTERN.test(userAgent)) {
    const version = capture(SAFARI_VERSION_PATTERN, userAgent)
    return version === undefined ? 'Safari' : `Safari ${version}`
  }

  return undefined
}

function parseMatchedBrowser(userAgent: string): string | undefined {
  for (const entry of DESKTOP_BROWSERS) {
    const version = capture(entry.pattern, userAgent)
    if (version !== undefined) return `${entry.name} ${version}`
  }
  return undefined
}

function capture(pattern: RegExp, value: string): string | undefined {
  const match = pattern.exec(value)
  return match?.[1]
}
