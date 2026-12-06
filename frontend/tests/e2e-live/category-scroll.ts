import { expect, type Locator, type Page } from "@playwright/test"

type ProbeResult = { minScrollY: number; frames: number; scrollEvents: number }
type ProbeWindow = Window & { __liveCategoryScrollProbe?: { stop: () => ProbeResult } }

// Use stable layout observations, rather than a fixed delay, before measuring.
async function waitForStableDocument(page: Page) {
  let previous = ""
  let stable = 0
  await expect
    .poll(async () => {
      const current = await page.evaluate(
        () => `${document.documentElement.scrollHeight}|${Math.round(window.scrollY)}`
      )
      stable = current === previous ? stable + 1 : 1
      previous = current
      return stable >= 3
    })
    .toBe(true)
}

async function startScrollProbe(page: Page) {
  await page.evaluate(() => {
    const probeWindow = window as ProbeWindow
    let minScrollY = Math.round(window.scrollY)
    let frames = 0
    let scrollEvents = 0
    let frameId = 0
    const sample = () => {
      minScrollY = Math.min(minScrollY, Math.round(window.scrollY))
    }
    const onScroll = () => {
      scrollEvents += 1
      sample()
    }
    const frame = () => {
      frames += 1
      sample()
      frameId = requestAnimationFrame(frame)
    }
    window.addEventListener("scroll", onScroll, { passive: true })
    frameId = requestAnimationFrame(frame)
    probeWindow.__liveCategoryScrollProbe = {
      stop: () => {
        cancelAnimationFrame(frameId)
        window.removeEventListener("scroll", onScroll)
        sample()
        return { minScrollY, frames, scrollEvents }
      },
    }
  })
}

async function stopScrollProbe(page: Page): Promise<ProbeResult> {
  return page.evaluate(() => {
    const probeWindow = window as ProbeWindow
    if (!probeWindow.__liveCategoryScrollProbe) throw new Error("Category scroll probe is missing")
    const result = probeWindow.__liveCategoryScrollProbe.stop()
    delete probeWindow.__liveCategoryScrollProbe
    return result
  })
}

type CategorySwitch = {
  all: Locator
  category: Locator
  categoryKey: string
  filteredItem: Locator
  language: string
}

export async function expectCategorySwitchPreservesScroll(
  page: Page,
  { all, category, categoryKey, filteredItem, language }: CategorySwitch
): Promise<number> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
  await expect(all).toHaveAttribute("aria-current", "page")
  await expect(filteredItem).toBeVisible()
  await waitForStableDocument(page)
  const initialMax = await page.evaluate(() =>
    Math.max(0, Math.floor(document.documentElement.scrollHeight - window.innerHeight))
  )
  const target = Math.min(40, initialMax)
  expect(target, `${language} ${categoryKey} needs a nonzero initial scroll range`).toBeGreaterThan(
    0
  )
  await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), target)
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(target)

  // Bring the pill into the horizontal toolbar viewport only. Avoid the
  // driver's vertical scroll-into-view, which would move the page under test.
  await category.evaluate((button) => {
    const toolbar = button.closest<HTMLElement>('[role="toolbar"]')
    if (!toolbar) throw new Error("Category toolbar is missing")
    const buttonRect = button.getBoundingClientRect()
    const toolbarRect = toolbar.getBoundingClientRect()
    toolbar.scrollLeft +=
      buttonRect.left - toolbarRect.left - (toolbarRect.width - buttonRect.width) / 2
  })
  await expect
    .poll(() =>
      category.evaluate((button) => {
        const rect = button.getBoundingClientRect()
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2
        )
        return hit !== null && button.contains(hit)
      })
    )
    .toBe(true)
  await waitForStableDocument(page)
  const before = await page.evaluate(() => Math.round(window.scrollY))
  expect(before, `${language} ${categoryKey} baseline must be nonzero`).toBeGreaterThan(0)
  const targetBox = await category.boundingBox()
  expect(targetBox).not.toBeNull()

  await startScrollProbe(page)
  let probe: ProbeResult
  try {
    const x = targetBox!.x + targetBox!.width / 2
    const y = targetBox!.y + targetBox!.height / 2
    if ((page.viewportSize()?.width ?? 1024) < 640) await page.touchscreen.tap(x, y)
    else await page.mouse.click(x, y)
    await expect.poll(() => new URL(page.url()).searchParams.get("cat")).toBe(categoryKey)
    await expect(category).toHaveAttribute("aria-current", "page")
    await expect(filteredItem).toBeVisible()
    await waitForStableDocument(page)
    const filteredMax = await page.evaluate(() =>
      Math.max(0, Math.floor(document.documentElement.scrollHeight - window.innerHeight))
    )
    expect(
      filteredMax,
      `${language} ${categoryKey} filtered feed cannot sustain baseline ${before}; maximum ${filteredMax}`
    ).toBeGreaterThanOrEqual(before)
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
    )
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(before)
  } finally {
    probe = await stopScrollProbe(page)
  }
  expect(probe.frames, `${language} ${categoryKey} needs a rendered frame sample`).toBeGreaterThan(
    0
  )
  expect(
    probe.minScrollY,
    `${language} ${categoryKey} reset during the switch: ${JSON.stringify(probe)}`
  ).toBeGreaterThan(0)
  return before
}
