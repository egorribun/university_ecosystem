import assert from "node:assert/strict"
import test from "node:test"

import { Instrumenter } from "@stryker-mutator/instrumenter"

import {
  MOTION_CONSTANT_IGNORE_REASON,
  MOTION_IGNORE_REASON,
  PRESENTATION_IGNORE_KINDS,
  PRESENTATION_IGNORE_REASON,
  PRESENTATION_IGNORER,
  STYLE_OBJECT_IGNORE_REASON,
  canonicalInstrumenterConfig,
  isGovernedIgnoredMutant,
  presentationIgnorer,
  resolveInstrumenterOptions,
  strykerPlugins,
} from "./stryker-presentation-ignorer.mjs"

const quietLogger = {
  debug() {},
  info() {},
  isDebugEnabled() {
    return false
  },
}

async function instrument(content, fileName = "src/sample.tsx") {
  const result = await new Instrumenter(quietLogger).instrument(
    [{ name: fileName, content, mutate: true }],
    resolveInstrumenterOptions()
  )
  // Instrumenter locations are zero-based lines and columns.
  const lines = content.split("\n")
  return result.mutants.map((mutant) => ({
    text: lines[mutant.location.start.line].slice(
      mutant.location.start.column,
      mutant.location.start.line === mutant.location.end.line
        ? mutant.location.end.column
        : undefined
    ),
    mutator: mutant.mutatorName,
    ignored: mutant.status === "Ignored",
    reason: mutant.statusReason,
  }))
}

const ignoredTexts = (mutants) => mutants.filter((m) => m.ignored).map((m) => m.text)
const activeTexts = (mutants) => mutants.filter((m) => !m.ignored).map((m) => m.text)

test("ignores class lists in className attributes and class helpers", async () => {
  const mutants = await instrument(`
import { cn } from "@/utils/cn"
export const A = ({ active }: { active: boolean }) => (
  <div className="flex gap-2" panelClassName={"p-4"}>
    <span className={cn("base", active ? "on" : "off", active && "ring")} />
  </div>
)
`)
  // Stryker never mutates a bare JSX string attribute such as className="flex".
  assert.deepEqual(ignoredTexts(mutants).sort(), ['"base"', '"off"', '"on"', '"p-4"', '"ring"'])
  assert.ok(mutants.filter((m) => m.ignored).every((m) => m.reason === PRESENTATION_IGNORE_REASON))
  // The styling decision itself stays under mutation.
  assert.deepEqual(
    mutants.filter((m) => !m.ignored && m.text === 'active && "ring"').map((m) => m.mutator),
    ["ConditionalExpression", "ConditionalExpression", "LogicalOperator"]
  )
})

test("ignores cva variant maps and class-named bindings, not other strings", async () => {
  const mutants = await instrument(
    `
import { cva } from "class-variance-authority"
export const button = cva("rounded", { variants: { size: { sm: "px-2" } } })
export const sizeClasses = { sm: "text-sm", lg: \`text-lg\` }
export const label = "Visible label"
export const kind = { sm: "text-sm" }
`,
    "src/sample.ts"
  )
  assert.deepEqual(ignoredTexts(mutants).sort(), ['"px-2"', '"rounded"', '"text-sm"', "`text-lg`"])
  // Object shapes stay mutated even inside class maps; only their leaves are ignored.
  assert.deepEqual(
    activeTexts(mutants).sort(),
    [
      '"Visible label"',
      '"text-sm"',
      '{ size: { sm: "px-2" } }',
      '{ sm: "px-2" }',
      '{ sm: "text-sm", lg: `text-lg` }',
      '{ sm: "text-sm" }',
      '{ variants: { size: { sm: "px-2" } } }',
    ].sort()
  )
})

test("ignores literal inline style values but keeps state-driven styles mutated", async () => {
  const mutants = await instrument(`
export const A = ({ reduced, height }: { reduced: boolean; height?: number }) => (
  <div
    style={{ fontSize: "0.45em", transition: reduced ? "none" : "opacity 200ms", minHeight: height }}
    title={"Hint"}
  />
)
`)
  assert.deepEqual(ignoredTexts(mutants).sort(), ['"0.45em"', '"none"', '"opacity 200ms"'])
  const active = activeTexts(mutants)
  assert.ok(active.includes('"Hint"'), "non-presentation attributes stay mutated")
  assert.ok(
    active.some((text) => text.startsWith("{ fontSize")),
    "the style object stays mutated"
  )
})

test("keeps template literals with interpolations and non-value positions mutated", async () => {
  const mutants = await instrument(`
export const A = ({ tone }: { tone: string }) => (
  <div className={\`chip \${tone}\`} data-state={tone === "ok" ? "a" : "b"} />
)
`)
  assert.deepEqual(ignoredTexts(mutants), [])
  assert.ok(activeTexts(mutants).includes("`chip ${tone}`"))
})

test("exposes one serializable policy and fails closed on any other configuration", () => {
  assert.equal(PRESENTATION_IGNORER, "presentation-class-names")
  assert.deepEqual(strykerPlugins, [
    { kind: "Ignore", name: PRESENTATION_IGNORER, value: presentationIgnorer },
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(canonicalInstrumenterConfig)), {
    plugins: null,
    excludedMutations: [],
    ignorers: [PRESENTATION_IGNORER],
  })
  assert.deepEqual(resolveInstrumenterOptions(), {
    plugins: null,
    excludedMutations: [],
    ignorers: [presentationIgnorer],
  })
  assert.throws(
    () => resolveInstrumenterOptions({ plugins: null, excludedMutations: [], ignorers: [] }),
    /governed ignore policy/u
  )
  assert.equal(presentationIgnorer.shouldIgnore({ node: { type: "Identifier" } }), undefined)
})

test("accepts only mutants ignored by this policy", () => {
  assert.equal(
    isGovernedIgnoredMutant({ status: "Ignored", statusReason: PRESENTATION_IGNORE_REASON }),
    true
  )
  assert.equal(
    isGovernedIgnoredMutant({ status: "Ignored", statusReason: "disable comment" }),
    false
  )
  assert.equal(
    isGovernedIgnoredMutant({ status: "Survived", statusReason: PRESENTATION_IGNORE_REASON }),
    false
  )
  assert.equal(isGovernedIgnoredMutant(undefined), false)
})

// ---------------------------------------------------------------------------
// ADR-040 amendment (2026-12-17): framer-motion settings and JSX style objects.
// Every kind below is ignored only where the position is proven and the whole
// subtree is inert; the negative tests pin everything that must stay mutated.
// ---------------------------------------------------------------------------

const motionHeader = `import { m } from "framer-motion"\n`
const reducedHeader = `${motionHeader}import useMediaQuery from "@/hooks/useMediaQuery"\nconst reduced = useMediaQuery("(prefers-reduced-motion: reduce)")\n`
const REDUCED_QUERY_MUTANT = '"(prefers-reduced-motion: reduce)"'

const reasonOf = (kind) => PRESENTATION_IGNORE_KINDS[kind]
const ignoredWith = (mutants, kind) =>
  mutants
    .filter((m) => m.ignored && m.reason === reasonOf(kind))
    .map((m) => m.text)
    .sort()

test("pins the closed list of ignore kinds and their reasons", () => {
  assert.deepEqual(Object.keys(PRESENTATION_IGNORE_KINDS), [
    "class-literal",
    "motion-prop",
    "motion-constant",
    "style-object",
  ])
  assert.equal(PRESENTATION_IGNORE_KINDS["class-literal"], PRESENTATION_IGNORE_REASON)
  assert.equal(PRESENTATION_IGNORE_KINDS["motion-prop"], MOTION_IGNORE_REASON)
  assert.equal(PRESENTATION_IGNORE_KINDS["motion-constant"], MOTION_CONSTANT_IGNORE_REASON)
  assert.equal(PRESENTATION_IGNORE_KINDS["style-object"], STYLE_OBJECT_IGNORE_REASON)
  assert.ok(Object.isFrozen(PRESENTATION_IGNORE_KINDS))
  assert.equal(new Set(Object.values(PRESENTATION_IGNORE_KINDS)).size, 4)
  for (const reason of Object.values(PRESENTATION_IGNORE_KINDS)) {
    assert.match(reason, /governed by ADR-040$/u)
    assert.equal(isGovernedIgnoredMutant({ status: "Ignored", statusReason: reason }), true)
    assert.equal(isGovernedIgnoredMutant({ status: "Survived", statusReason: reason }), false)
  }
  assert.equal(
    isGovernedIgnoredMutant({ status: "Ignored", statusReason: `${MOTION_IGNORE_REASON} extra` }),
    false
  )
})

for (const prop of [
  "initial",
  "animate",
  "exit",
  "transition",
  "variants",
  "whileHover",
  "whileTap",
  "whileInView",
]) {
  test(`ignores the whole value of the ${prop} motion prop on a framer-motion element`, async () => {
    const mutants = await instrument(
      `${motionHeader}export const view = <m.div ${prop}={{ opacity: 0, x: -10, ease: [0.2, 1], type: "spring", delay: index * 0.05, on: true }} />\n`
    )
    assert.deepEqual(activeTexts(mutants), [])
    assert.deepEqual(
      ignoredWith(mutants, "motion-prop"),
      [
        '"spring"',
        "-10",
        "[0.2, 1]",
        "index * 0.05",
        "true",
        '{ opacity: 0, x: -10, ease: [0.2, 1], type: "spring", delay: index * 0.05, on: true }',
      ].sort()
    )
  })
}

test("ignores layout transition settings, variant maps and a nested transition", async () => {
  const mutants = await instrument(
    `${motionHeader}export const view = (
  <m.div
    layout
    transition={{ layout: { type: "spring", duration: 0.2 } }}
    variants={{ hidden: { opacity: 0 }, visible: { opacity: 1, transition: { staggerChildren: 0.1 } } }}
    initial={false}
  />
)\n`
  )
  assert.deepEqual(activeTexts(mutants), [])
  assert.ok(ignoredTexts(mutants).includes('"spring"'))
  assert.ok(ignoredTexts(mutants).includes("false"))
  assert.ok(mutants.filter((m) => m.ignored).every((m) => m.reason === reasonOf("motion-prop")))
})

test("recognises framer-motion elements only through a proven import", async () => {
  const imports = [
    `import { m } from "framer-motion"`,
    `import { motion } from "framer-motion"`,
    `import { m as lite } from "framer-motion"`,
    `import { m } from "motion/react"`,
    `import * as m from "framer-motion/m"`,
  ]
  for (const header of imports) {
    const tag = header.includes("as lite") ? "lite" : header.includes("motion }") ? "motion" : "m"
    const mutants = await instrument(
      `${header}\nexport const view = <${tag}.div animate={{ opacity: 1 }} />\n`
    )
    assert.deepEqual(ignoredWith(mutants, "motion-prop"), ["{ opacity: 1 }"], header)
  }
  const refused = [
    // local object, a different module, a type-only import, a shadowing binding,
    // a non-motion export, a component and an unknown tag object
    `const m = { div: Box }\nexport const view = <m.div animate={{ opacity: 1 }} />\n`,
    `import { m } from "./local-motion"\nexport const view = <m.div animate={{ opacity: 1 }} />\n`,
    `import type { m } from "framer-motion"\nexport const view = <m.div animate={{ opacity: 1 }} />\n`,
    `import { AnimatePresence as m } from "framer-motion"\nexport const view = <m.div animate={{ opacity: 1 }} />\n`,
    `import * as m from "framer-motion"\nexport const view = <m.div animate={{ opacity: 1 }} />\n`,
    `${motionHeader}export const view = <Card animate={{ opacity: 1 }} />\n`,
    `${motionHeader}export const view = <div animate={{ opacity: 1 }} />\n`,
    `${motionHeader}export const view = ((m) => <m.div animate={{ opacity: 1 }} />)(other)\n`,
    `${motionHeader}export const view = <m.div.inner animate={{ opacity: 1 }} />\n`,
    `${motionHeader}export const view = <ns:div animate={{ opacity: 1 }} />\n`,
  ]
  for (const source of refused) {
    const mutants = await instrument(source)
    assert.deepEqual(ignoredWith(mutants, "motion-prop"), [], source)
    assert.ok(activeTexts(mutants).includes("{ opacity: 1 }"), source)
  }
})

test("keeps the other props of a motion element mutated", async () => {
  const mutants = await instrument(
    `${motionHeader}export const view = (
  <m.div
    layoutId={\`card-\${id}\`}
    viewport={{ once: true }}
    whileFocus={{ scale: 1.1 }}
    custom={{ delay: 1 }}
    onAnimationComplete={() => setDone(true)}
    onClick={() => select("card")}
    aria-hidden={hidden ? "true" : "false"}
    data-state={open ? "a" : "b"}
    title={"Card"}
  >
    {"Visible label"}
  </m.div>
)\n`
  )
  assert.deepEqual(ignoredTexts(mutants), [])
  const active = activeTexts(mutants)
  for (const text of [
    "`card-${id}`",
    "{ once: true }",
    "true",
    "{ scale: 1.1 }",
    "{ delay: 1 }",
    "() => setDone(true)",
    '() => select("card")',
    '"card"',
    '"true"',
    '"false"',
    '"a"',
    '"b"',
    '"Card"',
    '"Visible label"',
  ]) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
})

test("keeps conditions that choose between two perceivable values mutated", async () => {
  const mutants = await instrument(
    `${motionHeader}export const view = (
  <m.div
    initial={visible ? "visible" : "hidden"}
    animate={{ opacity: visible ? 1 : 0, height: open ? "auto" : 0 }}
    exit={disabled ? { opacity: 0.5 } : { opacity: 1 }}
    whileTap={enabled && { scale: 0.9 }}
    transition={error ? { duration: 0 } : fallback ?? { type: "spring" }}
  />
)\n`
  )
  const active = activeTexts(mutants)
  for (const text of [
    '"visible"',
    '"hidden"',
    '{ opacity: visible ? 1 : 0, height: open ? "auto" : 0 }',
    '"auto"',
    "{ opacity: 0.5 }",
    "{ opacity: 1 }",
    "{ scale: 0.9 }",
    "{ duration: 0 }",
    '{ type: "spring" }',
    '"spring"',
  ]) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
  assert.deepEqual(ignoredTexts(mutants), [])
})

test("ignores the branches of a reduced-motion switch on a motion prop only", async () => {
  const mutants = await instrument(
    `${reducedHeader}export const view = (
  <m.div
    initial={reduced ? false : { opacity: 0, y: -8 }}
    transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 300 }}
    whileHover={reduced ? undefined : { scale: 1.02 }}
    animate={visible ? { opacity: 1 } : { opacity: 0 }}
    data-motion={reduced ? "off" : "on"}
    style={{ filter: reduced ? { blur: false } : { blur: true } }}
  />
)\n`
  )
  assert.deepEqual(
    ignoredWith(mutants, "motion-prop"),
    [
      "-8",
      "false",
      '"spring"',
      "{ duration: 0 }",
      "{ opacity: 0, y: -8 }",
      "{ scale: 1.02 }",
      '{ type: "spring", stiffness: 300 }',
    ].sort()
  )
  const active = activeTexts(mutants)
  for (const text of [
    REDUCED_QUERY_MUTANT,
    "{ opacity: 1 }",
    "{ opacity: 0 }",
    '"off"',
    '"on"',
    "{ blur: false }",
    "{ blur: true }",
  ]) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
})

test("treats a reduced-motion switch as proven only for the exact hook and query", async () => {
  const variants = [
    // the query is not the reduced-motion query
    `import useMediaQuery from "@/hooks/useMediaQuery"\nconst reduced = useMediaQuery("(min-width: 640px)")`,
    // a different hook, a dynamic query, a hook from another module
    `import useMediaQuery from "./other"\nconst reduced = useMediaQuery("(prefers-reduced-motion: reduce)")`,
    `import useMediaQuery from "@/hooks/useMediaQuery"\nconst reduced = useMediaQuery(query)`,
    `import { useReducedMotion } from "react"\nconst reduced = useReducedMotion()`,
    `import { useReducedMotion } from "framer-motion"\nconst reduced = useReducedMotion(true)`,
    // not a const binding, not a plain identifier test, a parameter
    `import useMediaQuery from "@/hooks/useMediaQuery"\nlet reduced = useMediaQuery("(prefers-reduced-motion: reduce)")`,
    `const reduced = Boolean(window.matchMedia)`,
  ]
  for (const header of variants) {
    const mutants = await instrument(
      `${motionHeader}${header}\nexport const view = <m.div initial={reduced ? false : { opacity: 0 }} />\n`
    )
    assert.deepEqual(ignoredWith(mutants, "motion-prop"), [], header)
    assert.ok(activeTexts(mutants).includes("{ opacity: 0 }"), header)
  }
  const negated = await instrument(
    `${reducedHeader}export const view = <m.div initial={!reduced ? { opacity: 0 } : false} />\n`
  )
  assert.deepEqual(ignoredWith(negated, "motion-prop"), [])
  const viaFramer = await instrument(
    `${motionHeader}import { useReducedMotion } from "framer-motion"\nconst reduced = useReducedMotion()\nexport const view = <m.div initial={reduced ? false : { opacity: 0 }} />\n`
  )
  assert.deepEqual(ignoredWith(viaFramer, "motion-prop"), ["false", "{ opacity: 0 }"])
  const viaRelative = await instrument(
    `${motionHeader}import useMediaQuery from "../useMediaQuery"\nconst reduced = useMediaQuery("(prefers-reduced-motion: reduce)")\nexport const view = <m.div initial={reduced ? false : { opacity: 0 }} />\n`
  )
  assert.deepEqual(ignoredWith(viaRelative, "motion-prop"), ["false", "{ opacity: 0 }"])
})

test("keeps calls, callbacks and variant functions with logic in motion props mutated", async () => {
  const mutants = await instrument(
    `${motionHeader}export const view = (
  <m.div
    transition={{ ease: cubicBezier(0.1, 0.2, 0.3, 0.4), type: "spring", onComplete: () => finish() }}
    variants={{
      show: (i: number) => {
        if (i > 1) return { opacity: 1 }
        return { opacity: i * 0.5 }
      },
      hide: (i: number) => ({ opacity: 0, transition: { delay: i * 0.05 } }),
    }}
  />
)\n`
  )
  // Only the inert literal beside the call is ignored; the object that holds a
  // call or a callback keeps its own mutants.
  assert.deepEqual(ignoredWith(mutants, "motion-prop"), ['"spring"'])
  const active = activeTexts(mutants)
  for (const text of [
    '{ ease: cubicBezier(0.1, 0.2, 0.3, 0.4), type: "spring", onComplete: () => finish() }',
    "() => finish()",
    "i > 1",
    "{ opacity: 1 }",
    "{ opacity: i * 0.5 }",
    "i * 0.5",
    "i * 0.05",
    "{ delay: i * 0.05 }",
    "(i: number) => ({ opacity: 0, transition: { delay: i * 0.05 } })",
  ]) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
  // A multi-line mutant reports its first line only: the `variants` object and the
  // block body of `show` both read "{".
  assert.equal(active.filter((text) => text === "{").length, 2)
})

test("ignores module constants read only by motion props, in either order", async () => {
  for (const source of [
    `${motionHeader}const SPRING = { type: "spring", stiffness: 300 }
const FADE = { hidden: { opacity: 0 }, visible: { opacity: 1, transition: SPRING } } satisfies Variants
export const view = (
  <m.div variants={FADE} initial={FADE.hidden} animate={{ ...FADE.visible, y: 0 }} transition={SPRING} />
)\n`,
    // the reader is declared before the constants: the policy resolves them before mutants are placed
    `${motionHeader}export const view = <m.div variants={FADE} transition={SPRING} />
const FADE = { hidden: { opacity: 0 }, visible: { opacity: 1, transition: SPRING } }
const SPRING = { type: "spring", stiffness: 300 }\n`,
  ]) {
    const mutants = await instrument(source)
    assert.deepEqual(activeTexts(mutants), [], source)
    assert.ok(ignoredWith(mutants, "motion-constant").includes('"spring"'), source)
  }
  const constants = await instrument(
    `${motionHeader}const SPRING = { type: "spring" }\nexport const view = <m.div transition={SPRING} />\n`
  )
  assert.deepEqual(ignoredWith(constants, "motion-constant"), ['"spring"', '{ type: "spring" }'])
  const reduced = await instrument(
    `${reducedHeader}const SPRING = { type: "spring" }\nexport const view = <m.div transition={reduced ? { duration: 0 } : SPRING} />\n`
  )
  assert.deepEqual(ignoredWith(reduced, "motion-constant"), ['"spring"', '{ type: "spring" }'])
})

test("keeps module constants mutated unless every use is a motion prop", async () => {
  const cases = {
    exported: `${motionHeader}export const SPRING = { type: "spring" }\nexport const view = <m.div transition={SPRING} />\n`,
    "exported later": `${motionHeader}const SPRING = { type: "spring" }\nexport { SPRING }\nexport const view = <m.div transition={SPRING} />\n`,
    "default export": `${motionHeader}const SPRING = { type: "spring" }\nexport default SPRING\nexport const view = <m.div transition={SPRING} />\n`,
    "also read by code": `${motionHeader}const SPRING = { type: "spring" }\nlog(SPRING)\nexport const view = <m.div transition={SPRING} />\n`,
    "also read as a class": `${motionHeader}const SPRING = { type: "spring" }\nexport const view = <m.div transition={SPRING} className={SPRING.type} />\n`,
    "read by a non-motion element": `${motionHeader}const SPRING = { type: "spring" }\nexport const view = <Card transition={SPRING} />\n`,
    "read by an other motion prop": `${motionHeader}const SPRING = { type: "spring" }\nexport const view = <m.div custom={SPRING} />\n`,
    "read through a call": `${motionHeader}const SPRING = { type: "spring" }\nexport const view = <m.div transition={pick(SPRING)} />\n`,
    "read through a computed key": `${motionHeader}const SPRING = { type: "spring" }\nexport const view = <m.div transition={SPRING[key]} />\n`,
    "read through a condition": `${motionHeader}const SPRING = { type: "spring" }\nexport const view = <m.div transition={open ? SPRING : undefined} />\n`,
    "never read": `${motionHeader}const SPRING = { type: "spring" }\nexport const view = <m.div />\n`,
    "declared with let": `${motionHeader}let SPRING = { type: "spring" }\nexport const view = <m.div transition={SPRING} />\n`,
    "declared with var": `${motionHeader}var SPRING = { type: "spring" }\nexport const view = <m.div transition={SPRING} />\n`,
    "declared in a function": `${motionHeader}export const View = () => {\n  const SPRING = { type: "spring" }\n  return <m.div transition={SPRING} />\n}\n`,
    "holds a call": `${motionHeader}const SPRING = { type: kind("spring") }\nexport const view = <m.div transition={SPRING} />\n`,
    "holds a callback": `${motionHeader}const SPRING = { type: "spring", onComplete: () => done() }\nexport const view = <m.div transition={SPRING} />\n`,
    "holds a condition": `${motionHeader}const SPRING = { type: open ? "spring" : "tween" }\nexport const view = <m.div transition={SPRING} />\n`,
    "only read by constants nobody reads": `${motionHeader}const A = { x: 1, next: B }\nconst B = { y: 2, next: A }\nexport const view = <m.div />\n`,
    "only read by a constant that is also read by code": `${motionHeader}const A = { x: 1 }\nconst B = { next: A }\nlog(B)\nexport const view = <m.div transition={B} />\n`,
  }
  for (const [name, source] of Object.entries(cases)) {
    const mutants = await instrument(source)
    assert.deepEqual(ignoredWith(mutants, "motion-constant"), [], name)
  }
})

test("ignores inert values inside the object literal of a JSX style prop", async () => {
  const mutants = await instrument(`
export const A = () => (
  <div
    style={{
      gridColumn: "1 / -1",
      width: \`\${percent}%\`,
      transform: \`translate3d(\${rect.left}px, \${rect.top * 2}px, 0)\`,
      paddingLeft: depth * 16 + 4,
      marginTop: -offset,
      zIndex: -1,
      inset: [1, 2],
      ...base,
      "--cell-count": count as number,
      nested: { a: 1 },
    }}
  />
)
`)
  // Everything inside the style prop is ignored; only the component's own arrow function remains.
  assert.deepEqual(activeTexts(mutants), ["() => ("])
  assert.ok(mutants.filter((m) => m.ignored).every((m) => m.reason === reasonOf("style-object")))
  const ignored = ignoredTexts(mutants)
  for (const text of [
    "`${percent}%`",
    "`translate3d(${rect.left}px, ${rect.top * 2}px, 0)`",
    "rect.top * 2",
    "depth * 16 + 4",
    "depth * 16",
    "-offset",
    "-1",
    "[1, 2]",
    "{ a: 1 }",
  ]) {
    assert.ok(ignored.includes(text), `${text} must be ignored`)
  }
  // The style object spans lines: Stryker reports its first line only.
  assert.ok(ignored.includes("{"), "the whole pure style object is ignored")
})

test("ignores a whole pure style object and keeps a mixed one partly mutated", async () => {
  const pure = await instrument(`export const A = () => <div style={{ display: "contents" }} />\n`)
  assert.deepEqual(ignoredWith(pure, "style-object"), ['"contents"', '{ display: "contents" }'])
  const mixed = await instrument(`
export const A = () => (
  <div style={{ width: \`\${pct}%\`, display: open ? "block" : "none", height: measure(box) }} />
)
`)
  assert.deepEqual(ignoredWith(mixed, "style-object"), ["`${pct}%`"])
  // Existing ADR-040 rule: literal leaves stay ignored through a branch.
  assert.deepEqual(ignoredWith(mixed, "class-literal"), ['"block"', '"none"'])
  assert.ok(
    activeTexts(mixed).some((text) => text.startsWith("{ width")),
    "object stays mutated"
  )
})

test("keeps style values mutated when they call, branch, read by key or run code", async () => {
  const mutants = await instrument(`
export const A = () => (
  <div
    style={{
      height: \`\${virtualizer.getTotalSize()}px\`,
      width: items.map((item) => item.size * 2).join(","),
      left: Math.max(floor, height),
      top: lookup[kind],
      right: a?.b,
      color: error ? "red" : fallback,
      opacity: disabled ? 0.5 : 1,
      display: !visible && "none",
      bottom: a === b ? 1 : 2,
    }}
  />
)
`)
  assert.deepEqual(ignoredWith(mutants, "style-object"), [])
  const active = activeTexts(mutants)
  for (const text of [
    "`${virtualizer.getTotalSize()}px`",
    "(item) => item.size * 2",
    "item.size * 2",
    '","',
    "a?.b",
    "!visible",
    "a === b",
  ]) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
  assert.ok(active.includes("{"), "the style object keeps its own mutant")
})

test("keeps style objects outside a JSX style prop and imperative style writes mutated", async () => {
  const mutants = await instrument(`
const box = { width: "1px", height: \`\${n}px\` }
export const A = () => <div style={box} data-style={{ width: "2px" }} />
export const B = () => <div style={["a", 1]} />
export const C = () => <div style={\`a\${b}\`} />
export function reset(el: HTMLElement) {
  el.style.height = "auto"
  window.addEventListener("scroll", onScroll, { passive: true })
}
`)
  assert.deepEqual(ignoredTexts(mutants), [])
  const active = activeTexts(mutants)
  for (const text of [
    '"1px"',
    "`${n}px`",
    '{ width: "2px" }',
    '"2px"',
    '"auto"',
    "{ passive: true }",
    "true",
    '["a", 1]',
    '"a"',
    "`a${b}`",
  ]) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
})

test("covers exactly the closed list of inert value nodes", async () => {
  const inert = [
    '"a"',
    "`a`",
    "`a${b}`",
    "1",
    "true",
    "null",
    "undefined",
    "value",
    "-value",
    "+value",
    "a + b",
    "a - b * 2 / c % d ** e",
    "a.b.c",
    "[1, 'x', ...rest]",
    "{ k: 1, 'q': 2, 3: c, ...rest }",
    "value as const",
    "value satisfies Shape",
    "value!",
    "(value as Shape)",
  ]
  for (const expression of inert) {
    const mutants = await instrument(
      `export const A = () => <div style={{ v: ${expression} }} />\n`
    )
    assert.ok(
      mutants.some((m) => m.text.startsWith("{ v:") && m.ignored),
      `${expression} must be inert`
    )
  }
  const notInert = [
    "a ? 1 : 2",
    "a && 1",
    "a || 1",
    "a ?? 1",
    "!a",
    "~a",
    "typeof a",
    "a === b",
    "a < b",
    "a in b",
    "a instanceof B",
    "f()",
    "new F()",
    "tag`a`",
    "a?.b",
    "a?.()",
    "a[b]",
    "a[0]",
    "this.a",
    "() => 1",
    "function () {}",
    "(a = 1)",
    "a++",
    "(a, b)",
    "void 0",
    "await a",
    "{ [k]: 1 }",
    "{ f() {} }",
    "{ get g() { return 1 } }",
    "[a ? 1 : 2]",
    "`a${f()}`",
    "<b />",
    "/re/u",
  ]
  for (const expression of notInert) {
    const mutants = await instrument(
      `export const A = async () => <div style={{ v: ${expression} }} />\n`
    )
    assert.ok(
      mutants.some((m) => m.text.startsWith("{ v:") && !m.ignored),
      `${expression} must not be inert`
    )
  }
})
