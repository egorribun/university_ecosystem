import { expect, type Locator } from "@playwright/test"

/** Shared bounding-box poll extracted from the live Activity period check. */
export async function expectIndicatorToMatchControl(
  indicator: Locator,
  selectedControl: Locator,
  geometry: "bounds" | "centre",
  message: string
) {
  await expect
    .poll(
      async () => {
        const [indicatorBox, controlBox] = await Promise.all([
          indicator.boundingBox(),
          selectedControl.boundingBox(),
        ])
        if (!indicatorBox || !controlBox) return false

        if (geometry === "bounds") {
          return (
            Math.abs(indicatorBox.x - controlBox.x) <= 1 &&
            Math.abs(indicatorBox.y - controlBox.y) <= 1 &&
            Math.abs(indicatorBox.width - controlBox.width) <= 1 &&
            Math.abs(indicatorBox.height - controlBox.height) <= 1
          )
        }
        return (
          Math.hypot(
            indicatorBox.x + indicatorBox.width / 2 - (controlBox.x + controlBox.width / 2),
            indicatorBox.y + indicatorBox.height / 2 - (controlBox.y + controlBox.height / 2)
          ) <= 1
        )
      },
      { message }
    )
    .toBe(true)
}
