import type { Variants, Transition } from "framer-motion"
import { motion as motionTokens } from "@/theme/tokens"

// Kinetic & Organic Easing
export const easePremium = [0.22, 1, 0.36, 1] as const

export const springSoft: Transition = {
  type: "spring",
  stiffness: 260,
  damping: 25,
  mass: 1,
}

// Reusable Variants

export const fadeVariants: Variants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { duration: motionTokens.durationSlower, ease: easePremium },
  },
  exit: { opacity: 0, transition: { duration: motionTokens.durationMedium } },
}
