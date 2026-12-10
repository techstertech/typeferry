import { afterEach, describe, expect, it } from './index'
import {
  revealBrowserInputSurface,
  toBrowserPagePoint,
  waitForBrowserInputFrame,
} from './browser'

describe('typeferry/test/browser geometry helpers', () => {
  const mountedElements: HTMLElement[] = []

  afterEach(() => {
    while (mountedElements.length > 0) {
      mountedElements.pop()?.remove()
    }
  })

  it('projects points inside an unscaled iframe into the top-level viewport', async () => {
    const iframe = document.createElement('iframe')
    iframe.style.position = 'fixed'
    iframe.style.left = '80px'
    iframe.style.top = '60px'
    iframe.style.width = '200px'
    iframe.style.height = '120px'
    iframe.style.border = '0'
    document.body.append(iframe)
    mountedElements.push(iframe)

    const innerWindow = iframe.contentWindow!
    const projected = toBrowserPagePoint({ x: 50, y: 25 }, innerWindow)
    const bounds = iframe.getBoundingClientRect()
    const expectedFromParent = toBrowserPagePoint(
      {
        x: bounds.left + (50 * bounds.width) / innerWindow.innerWidth,
        y: bounds.top + (25 * bounds.height) / innerWindow.innerHeight,
      },
      window,
    )

    expect(projected.x).toBeCloseTo(expectedFromParent.x, 4)
    expect(projected.y).toBeCloseTo(expectedFromParent.y, 4)
  })

  it('projects points inside a CSS-scaled iframe accurately', () => {
    const wrapper = document.createElement('div')
    wrapper.style.position = 'fixed'
    wrapper.style.left = '40px'
    wrapper.style.top = '50px'
    wrapper.style.transformOrigin = 'top left'
    wrapper.style.transform = 'scale(0.5)'

    const iframe = document.createElement('iframe')
    iframe.style.width = '200px'
    iframe.style.height = '100px'
    iframe.style.border = '0'
    wrapper.append(iframe)
    document.body.append(wrapper)
    mountedElements.push(wrapper)

    const innerWindow = iframe.contentWindow!
    const projected = toBrowserPagePoint({ x: 100, y: 40 }, innerWindow)
    const expectedFromParent = toBrowserPagePoint(
      {
        x: 40 + 100 * 0.5,
        y: 50 + 40 * 0.5,
      },
      window,
    )

    expect(projected.x).toBeCloseTo(expectedFromParent.x, 1)
    expect(projected.y).toBeCloseTo(expectedFromParent.y, 1)
  })

  it('reveals interactive surfaces and waits an animation frame', async () => {
    const button = document.createElement('button')
    button.textContent = 'Target'
    button.style.marginTop = '1200px'
    document.body.append(button)
    mountedElements.push(button)

    await revealBrowserInputSurface(button)
    await waitForBrowserInputFrame()

    const bounds = button.getBoundingClientRect()
    expect(bounds.top).toBeLessThan(window.innerHeight)
    expect(bounds.bottom).toBeGreaterThan(0)
  })
})
