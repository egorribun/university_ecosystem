import type { MotionProps } from "framer-motion"

/**
 * The one place that turns the user's reduced-motion preference into
 * framer-motion settings (WCAG 2.3.3, `frontend/AGENTS.md` section 7.4).
 *
 * A component reads the preference with
 * `useMediaQuery("(prefers-reduced-motion: reduce)")` and hands the flag to one
 * of these helpers together with its full-motion setting. The reduced value is
 * fixed here and covered by `src/utils/__tests__/reducedMotion.test.ts`, so the
 * decision is mutation-tested once; the full-motion setting is presentation and
 * stays ignorable under ADR-040. Use `reducedMotionChoice` only when the
 * reduced value is not one of the standard shapes below.
 */

/** `initial` that skips the entrance animation: `false` renders the `animate` values at once. */
export function reducedMotionInitial(
  reduced: boolean,
  full: MotionProps["initial"]
): MotionProps["initial"] {
  return reduced ? false : full
}

/** `exit` that only fades, with no movement or scale. */
export function reducedMotionExit(
  reduced: boolean,
  full: MotionProps["exit"]
): MotionProps["exit"] {
  return reduced ? { opacity: 0 } : full
}

/** `transition` that completes at once. */
export function reducedMotionTransition(
  reduced: boolean,
  full: MotionProps["transition"]
): MotionProps["transition"] {
  return reduced ? { duration: 0 } : full
}

/** A setting (`whileHover`, `whileTap`, an `exit` or `initial` animation) that is dropped. */
export function omitWhenReducedMotion<Setting>(
  reduced: boolean,
  full: Setting
): Setting | undefined {
  return reduced ? undefined : full
}

/** A reduced value that none of the standard helpers expresses. */
export function reducedMotionChoice<Reduced, Full>(
  reduced: boolean,
  whenReduced: Reduced,
  full: Full
): Reduced | Full {
  return reduced ? whenReduced : full
}
