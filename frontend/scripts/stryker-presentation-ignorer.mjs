// Governed Stryker ignore policy (ADR-040).
//
// Only presentation values are ignored: the Tailwind class lists, the literal
// inline style values and the framer-motion animation settings that decide how
// an element looks or moves, never whether it behaves. Conditions, operators
// that choose between two values, calls, callbacks, event handlers and every
// value outside the closed list of positions below stay mutated, so a styling
// *decision* (an active tab, a reduced-motion switch, an error state) still
// needs a killing test.
//
// Stryker applies an ignore reason to a node and to everything below it. The
// policy therefore ignores a node only when its position is proven AND its
// whole subtree is a closed list of inert value nodes (isInertValue). When a
// subtree holds anything else, only its inert children are ignored one by one.

export const PRESENTATION_IGNORER = "presentation-class-names"
export const PRESENTATION_IGNORE_REASON =
  "Presentation-only class or literal style value; governed by ADR-040"
export const MOTION_IGNORE_REASON =
  "Presentation-only motion setting on a framer-motion element; governed by ADR-040"
export const MOTION_CONSTANT_IGNORE_REASON =
  "Presentation-only motion constant used only by framer-motion props; governed by ADR-040"
export const STYLE_OBJECT_IGNORE_REASON =
  "Presentation-only value inside a JSX style object; governed by ADR-040"

/** The closed list of kinds the policy may ignore, keyed by the reason each reports. */
export const PRESENTATION_IGNORE_KINDS = Object.freeze({
  "class-literal": PRESENTATION_IGNORE_REASON,
  "motion-prop": MOTION_IGNORE_REASON,
  "motion-constant": MOTION_CONSTANT_IGNORE_REASON,
  "style-object": STYLE_OBJECT_IGNORE_REASON,
})
const GOVERNED_REASONS = new Set(Object.values(PRESENTATION_IGNORE_KINDS))

const CLASS_HELPERS = new Set(["cn", "clsx", "cva", "twMerge", "twJoin"])
const CLASS_ATTRIBUTE = /^(?:className|[a-z][A-Za-z0-9]*ClassName)$/u
const CLASS_BINDING = /(?:^c|C)lass(?:es|Name|Names)$/u

// Props of a framer-motion element whose value is an animation setting. Layout
// transition settings live in the `layout` key of `transition`; the `layout`
// and `layoutId` props identify elements and stay mutated.
const MOTION_PROPS = new Set([
  "initial",
  "animate",
  "exit",
  "transition",
  "variants",
  "whileHover",
  "whileTap",
  "whileInView",
])
// `m.div` / `motion.div`: the tag object must be bound by an import from one of
// these modules, named `m` or `motion`, or the namespace of a lite `m` module.
const MOTION_MODULES = new Set([
  "framer-motion",
  "framer-motion/m",
  "motion/react",
  "motion/react-m",
])
const MOTION_NAMESPACE_MODULES = new Set(["framer-motion/m", "motion/react-m"])
const MOTION_EXPORTS = new Set(["m", "motion"])
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"
// The repository hook: `import useMediaQuery from "@/hooks/useMediaQuery"` or a relative path to it.
const isMediaQueryHookSource = (source) =>
  source === "@/hooks/useMediaQuery" ||
  ((source.startsWith("./") || source.startsWith("../")) && source.endsWith("/useMediaQuery"))

const TS_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"])
const SIGN_OPERATORS = new Set(["-", "+"])
const ARITHMETIC_OPERATORS = new Set(["+", "-", "*", "/", "%", "**"])

const isLiteralLeaf = (node) =>
  node.type === "StringLiteral" ||
  (node.type === "TemplateLiteral" && node.expressions.length === 0)

const attributeName = (node) =>
  node.type === "JSXAttribute" && node.name.type === "JSXIdentifier" ? node.name.name : undefined

const isInertKey = (property) =>
  !property.computed &&
  (property.key.type === "Identifier" ||
    property.key.type === "StringLiteral" ||
    property.key.type === "NumericLiteral")

/**
 * Is `node` made only of inert value nodes: literals, identifiers, template
 * literals, signs, arithmetic, plain member reads, and arrays and objects of
 * those, with TypeScript wrappers? Anything that can carry a decision or run
 * code is not inert: conditions, logical operators, negation, comparisons,
 * calls, optional chains, computed reads, functions, assignments and updates.
 */
export function isInertValue(node) {
  switch (node.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "Identifier":
      return true
    case "TemplateLiteral":
      return node.expressions.every(isInertValue)
    case "UnaryExpression":
      return SIGN_OPERATORS.has(node.operator) && isInertValue(node.argument)
    case "BinaryExpression":
      return (
        ARITHMETIC_OPERATORS.has(node.operator) &&
        isInertValue(node.left) &&
        isInertValue(node.right)
      )
    case "MemberExpression":
      return !node.computed && isInertValue(node.object)
    case "SpreadElement":
      return isInertValue(node.argument)
    case "ArrayExpression":
      return node.elements.every((element) => element === null || isInertValue(element))
    case "ObjectExpression":
      return node.properties.every((property) =>
        property.type === "SpreadElement"
          ? isInertValue(property)
          : property.type === "ObjectProperty" &&
            isInertKey(property) &&
            isInertValue(property.value)
      )
    default:
      return TS_WRAPPERS.has(node.type) && isInertValue(node.expression)
  }
}

/**
 * Positions that carry a motion setting or a style value without choosing
 * between two of them: a condition or a logical operand is never one.
 */
function isSettingPosition(parent, child) {
  switch (parent.type) {
    case "ArrayExpression":
    case "TemplateLiteral":
    case "JSXExpressionContainer":
    case "ObjectExpression":
      return true
    case "ObjectProperty":
      return parent.value === child
    default:
      return TS_WRAPPERS.has(parent.type) && parent.expression === child
  }
}

/** Is `child` a value position (not a test, key or callee) of `parent`? */
function isValuePosition(parent, child) {
  switch (parent.type) {
    case "ConditionalExpression":
      return parent.consequent === child || parent.alternate === child
    case "LogicalExpression":
    case "ArrayExpression":
    case "TemplateLiteral":
    case "JSXExpressionContainer":
    case "ObjectExpression":
      return true
    case "ObjectProperty":
      return parent.value === child
    default:
      return false
  }
}

/** Walk from a literal leaf to the class or style construct that owns it. */
function presentationContext(path) {
  let child = path.node
  let parentPath = path.parentPath
  let insideStyleObject = false
  while (parentPath) {
    const parent = parentPath.node
    const name = attributeName(parent)
    if (name !== undefined) {
      if (CLASS_ATTRIBUTE.test(name)) return "class-attribute"
      if (name === "style" && insideStyleObject) return "style-attribute"
      return undefined
    }
    if (
      parent.type === "CallExpression" &&
      parent.callee.type === "Identifier" &&
      CLASS_HELPERS.has(parent.callee.name) &&
      parent.arguments.includes(child)
    ) {
      return "class-helper"
    }
    if (
      parent.type === "VariableDeclarator" &&
      parent.init === child &&
      parent.id.type === "Identifier" &&
      CLASS_BINDING.test(parent.id.name)
    ) {
      return "class-binding"
    }
    if (!isValuePosition(parent, child)) return undefined
    if (parent.type === "ObjectExpression") insideStyleObject = true
    child = parent
    parentPath = parentPath.parentPath
  }
  return undefined
}

/** Is the JSX opening element `m.<tag>` / `motion.<tag>` bound to a framer-motion import? */
function isMotionElement(elementPath) {
  const element = elementPath?.node
  if (element?.type !== "JSXOpeningElement") return false
  const { name } = element
  if (name.type !== "JSXMemberExpression" || name.object.type !== "JSXIdentifier") return false
  const binding = elementPath.scope.getBinding(name.object.name)
  if (binding?.kind !== "module") return false
  const specifier = binding.path.node
  const declaration = binding.path.parentPath?.node
  if (declaration?.type !== "ImportDeclaration" || declaration.importKind === "type") return false
  if (!MOTION_MODULES.has(declaration.source.value)) return false
  if (specifier.type === "ImportNamespaceSpecifier") {
    return MOTION_NAMESPACE_MODULES.has(declaration.source.value)
  }
  return (
    specifier.type === "ImportSpecifier" &&
    specifier.importKind !== "type" &&
    specifier.imported.type === "Identifier" &&
    MOTION_EXPORTS.has(specifier.imported.name)
  )
}

const isMotionPropAttribute = (attributePath) =>
  MOTION_PROPS.has(attributeName(attributePath.node)) && isMotionElement(attributePath.parentPath)

/**
 * Is this declarator `const x = useReducedMotion()` (framer-motion) or
 * `const x = useMediaQuery("(prefers-reduced-motion: reduce)")` (the repository
 * hook)? Such a flag is the user's motion preference, not state the interface
 * shows, so choosing between two motion settings with it is itself an
 * animation setting.
 */
function isReducedMotionFlagDeclarator(declaratorPath) {
  const { id, init: call } = declaratorPath.node
  if (id.type !== "Identifier" || declaratorPath.parent.kind !== "const") return false
  if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return false
  const hook = declaratorPath.scope.getBinding(call.callee.name)
  const specifier = hook?.path.node
  const declaration = hook?.path.parentPath?.node
  if (hook?.kind !== "module" || declaration?.type !== "ImportDeclaration") return false
  if (declaration.importKind === "type" || specifier.importKind === "type") return false
  if (specifier.type === "ImportSpecifier") {
    return (
      specifier.imported.type === "Identifier" &&
      specifier.imported.name === "useReducedMotion" &&
      MOTION_MODULES.has(declaration.source.value) &&
      call.arguments.length === 0
    )
  }
  return (
    specifier.type === "ImportDefaultSpecifier" &&
    isMediaQueryHookSource(declaration.source.value) &&
    call.arguments.length === 1 &&
    call.arguments[0].type === "StringLiteral" &&
    call.arguments[0].value === REDUCED_MOTION_QUERY
  )
}

function findReducedMotionFlags(programPath) {
  const flags = new Set()
  programPath.traverse({
    VariableDeclarator(declaratorPath) {
      if (isReducedMotionFlagDeclarator(declaratorPath)) flags.add(declaratorPath.node)
    },
  })
  return flags
}

/** A branch of `flag ? a : b` where `flag` is a proven reduced-motion preference. */
function isReducedMotionBranch(parentPath, child, flags) {
  const { node } = parentPath
  if (node.type !== "ConditionalExpression" || node.test.type !== "Identifier") return false
  if (node.consequent !== child && node.alternate !== child) return false
  const binding = parentPath.scope.getBinding(node.test.name)
  return binding?.kind === "const" && flags.has(binding.path.node)
}

/**
 * Does a reference to a module constant sit only where a motion setting
 * belongs: a motion prop of a framer-motion element, or the initializer of
 * another accepted motion constant, through branches, members and spreads?
 */
function isMotionOnlyReference(referencePath, accepted, flags) {
  let child = referencePath.node
  let parentPath = referencePath.parentPath
  while (parentPath) {
    const parent = parentPath.node
    if (parent.type === "JSXAttribute") return isMotionPropAttribute(parentPath)
    if (parent.type === "VariableDeclarator" && parent.init === child) return accepted.has(parent)
    const passesThrough =
      isSettingPosition(parent, child) ||
      isReducedMotionBranch(parentPath, child, flags) ||
      (parent.type === "MemberExpression" && parent.object === child && !parent.computed) ||
      parent.type === "SpreadElement"
    if (!passesThrough) return false
    child = parent
    parentPath = parentPath.parentPath
  }
  return false
}

/**
 * Module-level, non-exported `const` bindings with an inert initializer whose
 * every reference is a motion setting position. The least fixed point rejects
 * cycles of constants that no motion prop reads.
 */
function findMotionConstants(programPath, flags) {
  const candidates = []
  for (const statement of programPath.get("body")) {
    if (!statement.isVariableDeclaration() || statement.node.kind !== "const") continue
    for (const declarator of statement.get("declarations")) {
      const { id, init } = declarator.node
      if (id.type !== "Identifier" || !init || !isInertValue(init)) continue
      const binding = programPath.scope.getOwnBinding(id.name)
      if (
        binding?.path.node !== declarator.node ||
        binding.constantViolations.length > 0 ||
        binding.referencePaths.length === 0
      ) {
        continue
      }
      candidates.push({ node: declarator.node, references: binding.referencePaths })
    }
  }
  const accepted = new Set()
  let changed = true
  while (changed) {
    changed = false
    for (const { node, references } of candidates) {
      if (
        !accepted.has(node) &&
        references.every((reference) => isMotionOnlyReference(reference, accepted, flags))
      ) {
        accepted.add(node)
        changed = true
      }
    }
  }
  return accepted
}

// Stryker places mutants into the syntax tree while it walks, so everything the
// policy needs to know about a file is resolved once, when the walk enters the
// Program and the tree is still unmutated.
const analysisByProgram = new WeakMap()

function analysisOf(path) {
  const program = path.scope.getProgramParent()
  let analysis = analysisByProgram.get(program.block)
  if (!analysis) {
    const flags = findReducedMotionFlags(program.path)
    analysis = { flags, constants: findMotionConstants(program.path, flags) }
    analysisByProgram.set(program.block, analysis)
  }
  return analysis
}

/** Walk from a node to the motion prop, motion constant or style object that owns it. */
function settingContext(path) {
  let child = path.node
  let parentPath = path.parentPath
  let insideObject = child.type === "ObjectExpression"
  let viaReducedMotion = false
  while (parentPath) {
    const parent = parentPath.node
    if (parent.type === "JSXAttribute") {
      // A reduced-motion switch is an animation setting, never a style value.
      if (attributeName(parent) === "style") {
        return insideObject && !viaReducedMotion ? "style-object" : undefined
      }
      return isMotionPropAttribute(parentPath) ? "motion-prop" : undefined
    }
    if (parent.type === "VariableDeclarator" && parent.init === child) {
      return analysisOf(path).constants.has(parent) ? "motion-constant" : undefined
    }
    if (!isSettingPosition(parent, child)) {
      if (!isReducedMotionBranch(parentPath, child, analysisOf(path).flags)) return undefined
      viaReducedMotion = true
    }
    if (parent.type === "ObjectExpression") insideObject = true
    child = parent
    parentPath = parentPath.parentPath
  }
  return undefined
}

export const presentationIgnorer = Object.freeze({
  shouldIgnore(path) {
    const { node } = path
    if (node.type === "Program") {
      analysisOf(path)
      return undefined
    }
    if (isLiteralLeaf(node) && presentationContext(path) !== undefined) {
      return PRESENTATION_IGNORE_KINDS["class-literal"]
    }
    const kind = settingContext(path)
    return kind !== undefined && isInertValue(node) ? PRESENTATION_IGNORE_KINDS[kind] : undefined
  },
})

// Same shape as @stryker-mutator/api's declareValuePlugin(PluginKind.Ignore, …).
export const strykerPlugins = [
  { kind: "Ignore", name: PRESENTATION_IGNORER, value: presentationIgnorer },
]

/** The serializable instrumenter configuration every evidence stage agrees on. */
export const canonicalInstrumenterConfig = Object.freeze({
  plugins: null,
  excludedMutations: Object.freeze([]),
  ignorers: Object.freeze([PRESENTATION_IGNORER]),
})

/** Resolve the serializable configuration into Instrumenter options. */
export function resolveInstrumenterOptions(config = canonicalInstrumenterConfig) {
  if (JSON.stringify(config) !== JSON.stringify(canonicalInstrumenterConfig)) {
    throw new Error("Instrumenter configuration differs from the governed ignore policy")
  }
  return { plugins: null, excludedMutations: [], ignorers: [presentationIgnorer] }
}

/** An Ignored mutant is acceptable only when this policy produced it. */
export const isGovernedIgnoredMutant = (mutant) =>
  mutant?.status === "Ignored" && GOVERNED_REASONS.has(mutant.statusReason)
