import type { DeviceInfo } from '../types'

/**
 * Request-like object for extracting device information.
 */
interface RequestLike {
  headers?: {
    'user-agent'?: string
    'x-forwarded-for'?: string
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
const IOS_PHONE_PATTERN = /\b(?:iPhone|iPod)\b[^)]*\bOS (\d[\d_]*)/
const IOS_TABLET_PATTERN = /\biPad\b[^)]*\bOS (\d[\d_]*)/
const ANDROID_PATTERN = /\bAndroid (\d[\d.]*)/
const WINDOWS_PATTERN = /\bWindows NT (\d[\d.]*)/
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

  const rawUa = req.headers?.['user-agent']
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

  const iosPhoneVersion = capture(IOS_PHONE_PATTERN, userAgent)
  if (iosPhoneVersion !== undefined) {
    return {
      deviceType: 'mobile',
      os: `iOS ${iosPhoneVersion.replaceAll('_', '.')}`,
      browser: parseIosBrowser(userAgent),
    }
  }

  const iosTabletVersion = capture(IOS_TABLET_PATTERN, userAgent)
  if (iosTabletVersion !== undefined) {
    return {
      deviceType: 'tablet',
      os: `iOS ${iosTabletVersion.replaceAll('_', '.')}`,
      browser: parseIosBrowser(userAgent),
    }
  }

  if (userAgent.includes('Android')) {
    const androidVersion = capture(ANDROID_PATTERN, userAgent)
    const browser = parseDesktopBrowser(userAgent)

    return {
      deviceType: userAgent.includes('Mobile') ? 'mobile' : 'tablet',
      ...(androidVersion === undefined ? {} : { os: `Android ${androidVersion}` }),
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
  const windowsVersion = capture(WINDOWS_PATTERN, userAgent)
  if (windowsVersion !== undefined) return `Windows ${windowsVersion}`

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
