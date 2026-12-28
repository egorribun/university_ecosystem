import { describe, expect, it } from "vitest"
import * as animations from "@/utils/animations"
import { easePremium, fadeVariants, springSoft } from "@/utils/animations"
import { motion as motionTokens } from "@/theme/tokens"

describe("animation tokens and variants", () => {
  it("exports the shared easing and spring presets", () => {
    expect(easePremium).toEqual([0.22, 1, 0.36, 1])
    expect(springSoft).toMatchObject({ type: "spring", stiffness: 260, damping: 25, mass: 1 })
  })

  it("defines complete enter and exit states for the fade variants", () => {
    expect(fadeVariants).toStrictEqual({
      hidden: { opacity: 0 },
      visible: {
        opacity: 1,
        transition: { duration: motionTokens.durationSlower, ease: easePremium },
      },
      exit: { opacity: 0, transition: { duration: motionTokens.durationMedium } },
    })
  })

  it("animates only opacity and transforms, never a blur filter", () => {
    expect(animations).not.toHaveProperty("scaleInVariants")
    expect(animations).not.toHaveProperty("revealVariants")
    for (const state of Object.values(fadeVariants)) {
      expect(state).not.toHaveProperty("filter")
    }
  })
})
