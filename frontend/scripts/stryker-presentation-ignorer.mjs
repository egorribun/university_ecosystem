// Governed Stryker ignore policy (ADR-040).
//
// Only presentation values are ignored: the constant Tailwind class lists, the
// constant inline style values and the framer-motion animation settings that
// decide how an element looks or moves, never whether it behaves. Conditions,
// operators that choose between two values (and the values they choose
// between), calls, callbacks, event handlers, selectors and every value outside
// the closed list of positions below stay mutated, so a styling *decision* (an
// active tab, a reduced-motion switch, an error state) still needs a killing
// test. A reduced-motion switch is accessibility behaviour: it lives in the
// shared helper `@/utils/reducedMotion`, which stays under mutation.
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
// The shared reduced-motion helpers (`frontend/src/utils/reducedMotion.ts`). Each
// maps the user's motion preference to a motion setting: the reduced value is
// fixed inside the helper, which stays under mutation, and the argument at the
// listed index is the full-motion setting, which is presentation like the value
// of any other motion prop. The reduced value of `reducedMotionChoice`
// (argument 1) is a call-site value and stays mutated.
const REDUCED_MOTION_MODULE = "@/utils/reducedMotion"
export const REDUCED_MOTION_HELPERS = new Map([
  ["reducedMotionInitial", 1],
  ["reducedMotionExit", 1],
  ["reducedMotionTransition", 1],
  ["omitWhenReducedMotion", 1],
  ["reducedMotionChoice", 2],
])

// A property with one of these names selects what the user perceives or can
// operate (shown or hidden, reachable or not), so its value is never a
// decorative value, whatever the kind.
const STATE_STYLE_KEYS = new Set([
  "display",
  "visibility",
  "pointerEvents",
  "pointer-events",
  "contentVisibility",
  "content-visibility",
])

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

const propertyName = (property) =>
  property.computed
    ? undefined
    : property.key.type === "Identifier"
      ? property.key.name
      : property.key.type === "StringLiteral"
        ? property.key.value
        : undefined

const isStateProperty = (property) => STATE_STYLE_KEYS.has(propertyName(property))

/**
 * Is `node` made only of inert value nodes: literals, identifiers, template
 * literals, signs, arithmetic, plain member reads, and arrays and objects of
 * those, with TypeScript wrappers? Anything that can carry a decision or run
 * code is not inert: conditions, logical operators, negation, comparisons,
 * calls, optional chains, computed reads, functions, assignments and updates.
 * An object with a display, visibility or pointer-events property is not inert
 * either: that property decides what the user perceives.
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
            !isStateProperty(property) &&
            isInertValue(property.value)
      )
    default:
      return TS_WRAPPERS.has(node.type) && isInertValue(node.expression)
  }
}

/**
 * Is the call at `callPath` one of the shared reduced-motion helpers, bound by a
 * value import from `@/utils/reducedMotion`? Returns the index of the argument
 * that carries the full-motion setting, or undefined.
 */
function reducedMotionSettingIndex(callPath) {
  const call = callPath.node
  if (call.type !== "CallExpression" || call.callee.type !== "Identifier") return undefined
  const binding = callPath.scope.getBinding(call.callee.name)
  const specifier = binding?.path.node
  const declaration = binding?.path.parentPath?.node
  if (binding?.kind !== "module" || declaration?.type !== "ImportDeclaration") return undefined
  if (declaration.importKind === "type" || declaration.source.value !== REDUCED_MOTION_MODULE) {
    return undefined
  }
  if (
    specifier.type !== "ImportSpecifier" ||
    specifier.importKind === "type" ||
    specifier.imported.type !== "Identifier"
  ) {
    return undefined
  }
  return REDUCED_MOTION_HELPERS.get(specifier.imported.name)
}

/**
 * Positions that carry a motion setting or a style value without choosing
 * between two of them: a condition or a logical operand is never one, nor is
 * the value of a display, visibility or pointer-events property. The full-motion
 * argument of a shared reduced-motion helper is one: the helper owns the choice.
 */
function isSettingPosition(parentPath, child) {
  const parent = parentPath.node
  switch (parent.type) {
    case "ArrayExpression":
    case "TemplateLiteral":
    case "JSXExpressionContainer":
    case "ObjectExpression":
      return true
    case "ObjectProperty":
      return parent.value === child && !isStateProperty(parent)
    case "CallExpression":
      return parent.arguments.indexOf(child) === reducedMotionSettingIndex(parentPath)
    default:
      return TS_WRAPPERS.has(parent.type) && parent.expression === child
  }
}

/**
 * Is `child` a constant value position of `parent`? A conditional (test or
 * branch) and a logical operand are not: what they yield depends on state.
 */
function isValuePosition(parent, child) {
  switch (parent.type) {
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

/**
 * Does the string at `child`, reached from a class helper call through the
 * property names `keys` (innermost first), carry classes? Every argument of
 * `cn`, `clsx`, `twMerge` and `twJoin` does, and the base of `cva`. In the
 * configuration of `cva` only the class lists under `variants` and the `class`
 * of a compound variant do: `defaultVariants` and the selectors of a compound
 * variant choose which list applies.
 */
function carriesClasses(call, child, keys) {
  if (call.callee.name !== "cva" || call.arguments.indexOf(child) === 0) return true
  const outermost = keys[keys.length - 1]
  if (outermost === "variants") return true
  return outermost === "compoundVariants" && (keys[0] === "class" || keys[0] === "className")
}

/** Walk from a constant literal leaf to the class or style construct that owns it. */
function presentationContext(path) {
  let child = path.node
  let parentPath = path.parentPath
  let insideStyleObject = false
  let underStateProperty = false
  const keys = []
  while (parentPath) {
    const parent = parentPath.node
    const name = attributeName(parent)
    if (name !== undefined) {
      if (CLASS_ATTRIBUTE.test(name)) return "class-attribute"
      if (name === "style" && insideStyleObject && !underStateProperty) return "style-attribute"
      return undefined
    }
    if (
      parent.type === "CallExpression" &&
      parent.callee.type === "Identifier" &&
      CLASS_HELPERS.has(parent.callee.name) &&
      parent.arguments.includes(child)
    ) {
      return carriesClasses(parent, child, keys) ? "class-helper" : undefined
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
    if (parent.type === "ObjectProperty") {
      keys.push(propertyName(parent))
      if (isStateProperty(parent)) underStateProperty = true
    }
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
 * Does a reference to a module constant sit only where a motion setting
 * belongs: a motion prop of a framer-motion element, or the initializer of
 * another accepted motion constant, through the full-motion argument of a shared
 * reduced-motion helper, members and spreads?
 */
function isMotionOnlyReference(referencePath, accepted) {
  let child = referencePath.node
  let parentPath = referencePath.parentPath
  while (parentPath) {
    const parent = parentPath.node
    if (parent.type === "JSXAttribute") return isMotionPropAttribute(parentPath)
    if (parent.type === "VariableDeclarator" && parent.init === child) return accepted.has(parent)
    const passesThrough =
      isSettingPosition(parentPath, child) ||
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
function findMotionConstants(programPath) {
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
        references.every((reference) => isMotionOnlyReference(reference, accepted))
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
const constantsByProgram = new WeakMap()

function motionConstantsOf(path) {
  const program = path.scope.getProgramParent()
  let constants = constantsByProgram.get(program.block)
  if (!constants) {
    constants = findMotionConstants(program.path)
    constantsByProgram.set(program.block, constants)
  }
  return constants
}

/** Walk from a node to the motion prop, motion constant or style object that owns it. */
function settingContext(path) {
  let child = path.node
  let parentPath = path.parentPath
  let insideObject = child.type === "ObjectExpression"
  let viaHelper = false
  while (parentPath) {
    const parent = parentPath.node
    if (parent.type === "JSXAttribute") {
      // A reduced-motion helper chooses an animation setting, never a style value.
      if (attributeName(parent) === "style") {
        return insideObject && !viaHelper ? "style-object" : undefined
      }
      return isMotionPropAttribute(parentPath) ? "motion-prop" : undefined
    }
    if (parent.type === "VariableDeclarator" && parent.init === child) {
      return motionConstantsOf(path).has(parent) ? "motion-constant" : undefined
    }
    if (!isSettingPosition(parentPath, child)) return undefined
    if (parent.type === "CallExpression") viaHelper = true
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
      motionConstantsOf(path)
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
