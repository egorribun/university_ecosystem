import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { Instrumenter } from "@stryker-mutator/instrumenter"

import {
  MOTION_CONSTANT_IGNORE_REASON,
  MOTION_IGNORE_REASON,
  PRESENTATION_IGNORE_KINDS,
  PRESENTATION_IGNORE_REASON,
  PRESENTATION_IGNORER,
  REDUCED_MOTION_HELPERS,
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

test("ignores constant class lists in className attributes and class helpers", async () => {
  const mutants = await instrument(`
import { cn } from "@/utils/cn"
export const A = ({ active }: { active: boolean }) => (
  <div className="flex gap-2" panelClassName={"p-4"}>
    <span className={cn("base", active ? "on" : "off", active && "ring")} />
  </div>
)
`)
  // Stryker never mutates a bare JSX string attribute such as className="flex".
  assert.deepEqual(ignoredTexts(mutants).sort(), ['"base"', '"p-4"'])
  assert.ok(mutants.filter((m) => m.ignored).every((m) => m.reason === PRESENTATION_IGNORE_REASON))
  // The styling decision and the classes it chooses between stay under mutation.
  const active = activeTexts(mutants)
  for (const text of ['"on"', '"off"', '"ring"']) {
    assert.ok(active.includes(text), `${text} depends on a condition and must stay mutated`)
  }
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

test("ignores the class lists of a cva call but keeps its selectors mutated", async () => {
  const mutants = await instrument(
    `
import { cva } from "class-variance-authority"
export const button = cva(["base", "rounded"], {
  variants: { tone: { solid: "bg-brand", soft: "bg-brand/10" }, wide: { true: "w-full", false: "" } },
  compoundVariants: [{ tone: "solid", wide: true, class: "shadow-md", className: "ring-1" }],
  defaultVariants: { tone: "solid", wide: false },
})
`,
    "src/sample.ts"
  )
  assert.deepEqual(
    ignoredTexts(mutants).sort(),
    [
      '"base"',
      '""',
      '"bg-brand"',
      '"bg-brand/10"',
      '"ring-1"',
      '"rounded"',
      '"shadow-md"',
      '"w-full"',
    ].sort()
  )
  const active = activeTexts(mutants)
  // A selector chooses which class list applies, so its value carries state.
  assert.equal(active.filter((text) => text === '"solid"').length, 2, "compound and default tone")
  assert.ok(active.includes("true") && active.includes("false"), "the boolean selectors")
})

test("ignores a constant class list at every class owner and keeps a conditional one mutated", async () => {
  // One row per owner of the class-literal kind: where the constant list sits.
  const owners = {
    "className attribute": (value) => `export const A = () => <div className={${value}} />\n`,
    "*ClassName attribute": (value) =>
      `export const A = () => <Card panelClassName={${value}} />\n`,
    cn: (value) => `export const A = () => cn(${value})\n`,
    clsx: (value) => `export const A = () => clsx(${value})\n`,
    cva: (value) => `export const A = () => cva(${value})\n`,
    twMerge: (value) => `export const A = () => twMerge(${value})\n`,
    twJoin: (value) => `export const A = () => twJoin(${value})\n`,
    "*Classes binding": (value) => `export const rowClasses = ${value}\n`,
    "*ClassName binding": (value) => `export const rowClassName = ${value}\n`,
    "*ClassNames binding": (value) => `export const rowClassNames = ${value}\n`,
    "classes binding": (value) => `export const classes = ${value}\n`,
    "style literal": (value) =>
      `export const A = () => <div style={{ width: ${value}, height: measure(box) }} />\n`,
  }
  for (const [owner, source] of Object.entries(owners)) {
    const constant = await instrument(source('"flex gap-2"'), "src/sample.tsx")
    assert.deepEqual(ignoredWith(constant, "class-literal"), ['"flex gap-2"'], `${owner}: constant`)
    const array = await instrument(source('["flex", `gap-2`]'), "src/sample.tsx")
    // An array in a style object is an inert value of its own kind; its leaves are ignored with it.
    for (const leaf of ['"flex"', "`gap-2`"]) {
      assert.ok(ignoredTexts(array).includes(leaf), `${owner}: array leaf ${leaf}`)
    }
    for (const [shape, value] of [
      ["ternary branch", 'open ? "block" : "none"'],
      ["logical and", 'open && "ring"'],
      ["logical or", 'tone || "plain"'],
      ["nullish", 'tone ?? "plain"'],
      ["nested", 'cn("base", open ? "a" : "b")'],
    ]) {
      const conditional = await instrument(source(value), "src/sample.tsx")
      const leaked = ignoredTexts(conditional).filter((leaf) => leaf !== '"base"')
      assert.deepEqual(leaked, [], `${owner}: ${shape} depends on state`)
    }
  }
  // Names that only look like a class owner own nothing.
  for (const source of [
    `export const label = "flex"\n`,
    `export const classify = "flex"\n`,
    `export const A = () => <div classNames="flex" data-class={"flex"} title={"flex"} />\n`,
    `export const A = () => notCn("flex")\n`,
    `export const A = () => helpers.cn("flex")\n`,
  ]) {
    assert.deepEqual(ignoredTexts(await instrument(source)), [], source)
  }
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
  assert.deepEqual(ignoredTexts(mutants), ['"0.45em"'])
  const active = activeTexts(mutants)
  for (const text of ['"none"', '"opacity 200ms"', '"Hint"']) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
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

test("keeps a reduced-motion switch and its branches mutated, in motion props and style objects", async () => {
  // Reduced motion is accessibility behaviour (ADR-040 amendment 2026-12-19): both
  // values a reduced-motion switch chooses between need a killing test, so nothing
  // in the switch is ignored (Stryker mutates the values, not the ternary test).
  // The shared helper owns the choice.
  const mutants = await instrument(
    `${reducedHeader}export const view = (
  <m.div
    initial={reduced ? false : { opacity: 0, y: -8 }}
    transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 300 }}
    whileHover={reduced ? undefined : { scale: 1.02 }}
    exit={{ opacity: reduced ? 0 : 1, transition: { delay: reduced ? 0 : 0.1 } }}
    animate={visible ? { opacity: 1 } : { opacity: 0 }}
    data-motion={reduced ? "off" : "on"}
    style={{ filter: reduced ? { blur: false } : { blur: true } }}
  />
)\n`
  )
  assert.deepEqual(ignoredTexts(mutants), [])
  const active = activeTexts(mutants)
  for (const text of [
    REDUCED_QUERY_MUTANT,
    "false",
    "-8",
    "{ opacity: 0, y: -8 }",
    "{ duration: 0 }",
    '"spring"',
    '{ type: "spring", stiffness: 300 }',
    "{ scale: 1.02 }",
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

test("does not ignore a reduced-motion switch whatever binds its flag", async () => {
  const variants = [
    // the repository hook with the exact query, a relative path to it, framer's own hook
    `import useMediaQuery from "@/hooks/useMediaQuery"\nconst reduced = useMediaQuery("(prefers-reduced-motion: reduce)")`,
    `import useMediaQuery from "../useMediaQuery"\nconst reduced = useMediaQuery("(prefers-reduced-motion: reduce)")`,
    `import { useReducedMotion } from "framer-motion"\nconst reduced = useReducedMotion()`,
    // anything else
    `import useMediaQuery from "@/hooks/useMediaQuery"\nconst reduced = useMediaQuery("(min-width: 640px)")`,
    `import { useReducedMotion } from "react"\nconst reduced = useReducedMotion()`,
    `import useMediaQuery from "@/hooks/useMediaQuery"\nlet reduced = useMediaQuery("(prefers-reduced-motion: reduce)")`,
    `const reduced = Boolean(window.matchMedia)`,
  ]
  for (const header of variants) {
    const mutants = await instrument(
      `${motionHeader}${header}\nexport const view = <m.div initial={reduced ? false : { opacity: 0 }} exit={!reduced ? { opacity: 0 } : false} />\n`
    )
    assert.deepEqual(ignoredTexts(mutants), [], header)
    const active = activeTexts(mutants)
    assert.ok(active.includes("false") && active.includes("{ opacity: 0 }"), header)
  }
})

test("keeps a module constant read through a reduced-motion switch mutated", async () => {
  const mutants = await instrument(
    `${reducedHeader}const SPRING = { type: "spring" }\nexport const view = <m.div transition={reduced ? { duration: 0 } : SPRING} />\n`
  )
  assert.deepEqual(ignoredTexts(mutants), [])
  assert.ok(activeTexts(mutants).includes('{ type: "spring" }'))
})

// ---------------------------------------------------------------------------
// ADR-040 amendment (2026-12-19): the shared reduced-motion helpers own the
// choice between a reduced and a full setting; only the full-motion argument is
// presentation, so only it is a setting position.
// ---------------------------------------------------------------------------

const helperImport = (names) => `${motionHeader}import { ${names} } from "@/utils/reducedMotion"\n`

test("ignores the full-motion argument of each shared reduced-motion helper in a motion prop", async () => {
  const cases = [
    ["reducedMotionInitial", "initial", "{ opacity: 0, y: -8 }"],
    ["reducedMotionExit", "exit", "{ opacity: 0, y: -8 }"],
    ["reducedMotionTransition", "transition", '{ type: "spring", delay: i * 0.1 }'],
    ["omitWhenReducedMotion", "whileHover", "{ scale: 1.1, x: -2 }"],
    ["omitWhenReducedMotion", "whileTap", "{ scale: 0.9 }"],
    ["omitWhenReducedMotion", "exit", "{ opacity: 0 }"],
    ["omitWhenReducedMotion", "initial", "{ pathLength: 0 }"],
  ]
  for (const [helper, prop, full] of cases) {
    const mutants = await instrument(
      `${helperImport(helper)}export const view = <m.div ${prop}={${helper}(reduced, ${full})} />\n`
    )
    assert.deepEqual(activeTexts(mutants), [], `${helper} in ${prop}`)
    assert.ok(ignoredTexts(mutants).includes(full), `${helper} in ${prop}`)
    assert.ok(mutants.filter((m) => m.ignored).every((m) => m.reason === reasonOf("motion-prop")))
  }
})

test("ignores only the full-motion argument of reducedMotionChoice", async () => {
  const mutants = await instrument(
    `${helperImport("reducedMotionChoice")}export const view = (
  <m.div
    whileHover={reducedMotionChoice(reduced, { y: 0 }, { y: -1, scale: 1.002 })}
    exit={reducedMotionChoice(reduced, { opacity: 0, transition: { duration: 0 } }, { scale: 0.5 })}
    transition={{ delay: reducedMotionChoice(reduced, false, i * 0.08) }}
  />
)\n`
  )
  assert.deepEqual(
    ignoredWith(mutants, "motion-prop"),
    ["{ y: -1, scale: 1.002 }", "{ scale: 0.5 }", "i * 0.08", "-1"].sort()
  )
  // The reduced value is a call-site value that no helper test can reach.
  const active = activeTexts(mutants)
  for (const text of [
    "{ y: 0 }",
    "{ opacity: 0, transition: { duration: 0 } }",
    "{ duration: 0 }",
    "false",
  ]) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
})

test("follows the helper through its import binding, nesting and constants", async () => {
  const renamed = await instrument(
    `${motionHeader}import { reducedMotionExit as fadeOut } from "@/utils/reducedMotion"\nexport const view = <m.div exit={fadeOut(reduced, { opacity: 0, y: 4 })} />\n`
  )
  assert.deepEqual(activeTexts(renamed), [])
  const nested = await instrument(
    `${helperImport("reducedMotionInitial, omitWhenReducedMotion")}export const view = <m.div initial={reducedMotionInitial(reduced, omitWhenReducedMotion(other, { opacity: 0 }))} />\n`
  )
  assert.deepEqual(activeTexts(nested), [])
  const withConstant = await instrument(
    `${helperImport("reducedMotionTransition")}const SPRING = { type: "spring", stiffness: 300 }
export const view = <m.div transition={reducedMotionTransition(reduced, SPRING)} />\n`
  )
  assert.deepEqual(activeTexts(withConstant), [])
  assert.deepEqual(
    ignoredWith(withConstant, "motion-constant"),
    ['"spring"', '{ type: "spring", stiffness: 300 }'].sort()
  )
  const spread = await instrument(
    `${helperImport("reducedMotionTransition")}const FADE = { hidden: { opacity: 0 }, visible: { opacity: 1 } }
export const view = <m.div initial={reducedMotionInitial(reduced, FADE.hidden)} animate={FADE.visible} />\n`
  )
  assert.equal(
    ignoredWith(spread, "motion-constant").length > 0,
    false,
    "the helper is not imported"
  )
})

test("keeps everything else around a helper call mutated", async () => {
  const mutants = await instrument(
    `${helperImport("reducedMotionInitial, reducedMotionTransition")}export const view = (
  <m.div
    initial={reducedMotionInitial(reduced, { opacity: 0 })}
    transition={visible ? reducedMotionTransition(reduced, { duration: 1 }) : { duration: 2 }}
    custom={reducedMotionInitial(reduced, { opacity: 3 })}
    style={{ transform: reducedMotionInitial(reduced, { a: 1 }) }}
    data-state={reducedMotionInitial(reduced, "closed")}
  />
)\n`
  )
  assert.deepEqual(ignoredWith(mutants, "motion-prop"), ["{ opacity: 0 }"])
  const active = activeTexts(mutants)
  for (const text of [
    "{ duration: 1 }",
    "{ duration: 2 }",
    "{ opacity: 3 }",
    "{ a: 1 }",
    '"closed"',
  ]) {
    assert.ok(active.includes(text), `${text} must stay mutated`)
  }
  // Only the full-motion argument counts: the flag, a first argument that is not inert
  // and a call with a missing argument give nothing to ignore.
  const argumentPositions = await instrument(
    `${helperImport("reducedMotionInitial")}export const view = <m.div initial={reducedMotionInitial({ opacity: 0 }, undefined)} />\n`
  )
  assert.deepEqual(ignoredWith(argumentPositions, "motion-prop"), [])
  assert.ok(activeTexts(argumentPositions).includes("{ opacity: 0 }"))
})

test("lists exactly the exports of the shared module, each with its full-motion argument last", () => {
  const source = readFileSync(new URL("../src/utils/reducedMotion.ts", import.meta.url), "utf8")
  const exported = new Map(
    [...source.matchAll(/^export function (\w+)(?:<[^>]*>)?\(([^)]*)\)/gmu)].map(
      ([, name, parameters]) => [
        name,
        parameters.split(",").filter((p) => p.trim() !== "").length - 1,
      ]
    )
  )
  assert.ok(exported.size > 0, "the helper module declares exported functions")
  assert.deepEqual([...REDUCED_MOTION_HELPERS].sort(), [...exported].sort())
  assert.equal(
    (source.match(/^export /gmu) ?? []).length,
    exported.size,
    "every export of the module is a helper"
  )
})

test("trusts the helper only when it is the exported value of the shared module", async () => {
  const refused = [
    // another module, a relative path, a longer path, a type-only import, a namespace import and a default import
    `import { reducedMotionInitial } from "@/utils/motion"`,
    `import { reducedMotionInitial } from "./reducedMotion"`,
    `import { reducedMotionInitial } from "@/utils/reducedMotion/extra"`,
    `import type { reducedMotionInitial } from "@/utils/reducedMotion"`,
    `import { type reducedMotionInitial } from "@/utils/reducedMotion"`,
    `import * as reducedMotionInitial from "@/utils/reducedMotion"`,
    `import reducedMotionInitial from "@/utils/reducedMotion"`,
    // a different export under the helper's name and a local function
    `import { reducedMotionBogus as reducedMotionInitial } from "@/utils/reducedMotion"`,
    `const reducedMotionInitial = (flag: boolean, value: unknown) => value`,
  ]
  for (const header of refused) {
    const mutants = await instrument(
      `${motionHeader}${header}\nexport const view = <m.div initial={reducedMotionInitial(reduced, { opacity: 0 })} />\n`
    )
    assert.deepEqual(ignoredWith(mutants, "motion-prop"), [], header)
    assert.ok(activeTexts(mutants).includes("{ opacity: 0 }"), header)
  }
  const shadowed = await instrument(
    `${helperImport("reducedMotionInitial")}export const view = ((reducedMotionInitial) => <m.div initial={reducedMotionInitial(reduced, { opacity: 0 })} />)(other)\n`
  )
  assert.deepEqual(ignoredWith(shadowed, "motion-prop"), [])
  const member = await instrument(
    `${motionHeader}import * as rm from "@/utils/reducedMotion"\nexport const view = <m.div initial={rm.reducedMotionInitial(reduced, { opacity: 0 })} />\n`
  )
  assert.deepEqual(ignoredWith(member, "motion-prop"), [])
  const notMotion = await instrument(
    `${helperImport("reducedMotionInitial")}export const view = <Card initial={reducedMotionInitial(reduced, { opacity: 0 })} />\n`
  )
  assert.deepEqual(ignoredWith(notMotion, "motion-prop"), [])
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
  const pure = await instrument(
    `export const A = () => <div style={{ width: "2px", fontSize: 12 }} />\n`
  )
  assert.deepEqual(ignoredWith(pure, "style-object"), ['"2px"', '{ width: "2px", fontSize: 12 }'])
  assert.deepEqual(ignoredWith(pure, "class-literal"), [])
  // Beside a value that is not inert, the literal leaf is a class literal on its own.
  const beside = await instrument(
    `export const A = () => <div style={{ width: "2px", height: measure(box) }} />\n`
  )
  assert.deepEqual(ignoredWith(beside, "class-literal"), ['"2px"'])
  const mixed = await instrument(`
export const A = () => (
  <div style={{ width: \`\${pct}%\`, color: open ? "red" : "blue", height: measure(box) }} />
)
`)
  assert.deepEqual(ignoredWith(mixed, "style-object"), ["`${pct}%`"])
  // A literal behind a condition depends on state: it is no longer a class literal.
  assert.deepEqual(ignoredWith(mixed, "class-literal"), [])
  const active = activeTexts(mixed)
  assert.ok(active.includes('"red"') && active.includes('"blue"'))
  assert.ok(
    active.some((text) => text.startsWith("{ width")),
    "object stays mutated"
  )
})

test("keeps the values of display, visibility and pointer-events mutated, constant or not", async () => {
  const mutants = await instrument(`
export const A = ({ open }: { open: boolean }) => (
  <div
    style={{
      display: "contents",
      visibility: "hidden",
      pointerEvents: "none",
      "pointer-events": "auto",
      contentVisibility: "auto",
      "content-visibility": "hidden",
      width: "1px",
    }}
  />
)
export const B = ({ open }: { open: boolean }) => (
  <div style={{ display: open ? "block" : "none", color: "red" }} />
)
`)
  assert.deepEqual(ignoredTexts(mutants).sort(), ['"1px"', '"red"'])
  const active = activeTexts(mutants)
  for (const text of ['"contents"', '"hidden"', '"none"', '"auto"', '"block"', '"none"']) {
    assert.ok(active.includes(text), `${text} carries state and must stay mutated`)
  }
  // The object that holds such a property is not an inert whole either.
  assert.equal(ignoredWith(mutants, "style-object").length, 0)
  const motion = await instrument(
    `${motionHeader}export const view = <m.div animate={{ opacity: 1, display: "none", y: 4 }} />\n`
  )
  assert.deepEqual(ignoredWith(motion, "motion-prop"), [])
  assert.deepEqual(
    activeTexts(motion).sort(),
    ['"none"', '{ opacity: 1, display: "none", y: 4 }'].sort()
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
    '{ display: "none" }',
    "{ visibility: hidden }",
    '{ "pointer-events": "none" }',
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
