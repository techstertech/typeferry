/** Coordinates in pixels relative to the containing viewport or page. */
export interface BrowserPagePoint {
  readonly x: number
  readonly y: number
}

/**
 * Projects a point in an iframe viewport into the top-level CDP page.
 * Test frames may be scaled and nested, so adding only frame offsets can
 * send trusted input to the wrong element.
 */
export function toBrowserPagePoint(
  point: BrowserPagePoint,
  sourceWindow: Window = window,
): BrowserPagePoint {
  let { x, y } = point
  let currentWindow = sourceWindow

  while (currentWindow.frameElement) {
    const bounds = currentWindow.frameElement.getBoundingClientRect()

    x = bounds.left + (x * bounds.width) / currentWindow.innerWidth
    y = bounds.top + (y * bounds.height) / currentWindow.innerHeight
    currentWindow = currentWindow.parent
  }

  return { x, y }
}

/**
 * Waits one animation frame so Chromium processes a trusted input event
 * before the next gesture step runs.
 */
export function waitForBrowserInputFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

/**
 * Scrolls an interactive element into view before projecting its coordinates.
 */
export async function revealBrowserInputSurface(
  surface: HTMLElement,
): Promise<void> {
  surface.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  await waitForBrowserInputFrame()
}
