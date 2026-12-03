// Payloads and decisions the live chat XSS acceptance applies to real rendering. The spec and
// its contract import the same functions, so neither can drift apart.

const MARKER_PATTERN = /^xss[0-9a-f]{12}$/u

/** A short lowercase marker that the user search can find and no app copy contains. */
export function markerFromUuid(uuid) {
  if (typeof uuid !== "string" || !/^[0-9a-f-]{36}$/iu.test(uuid)) {
    throw new TypeError("marker needs a UUID")
  }
  return `xss${uuid.replaceAll("-", "").slice(0, 12).toLowerCase()}`
}

/**
 * HTML that would run script if any surface rendered it as markup: an image error handler and
 * an inline script element, each tagged with the marker so the DOM probe can tell them apart.
 */
export function htmlInjectionPayloads(marker) {
  if (typeof marker !== "string" || !MARKER_PATTERN.test(marker)) {
    throw new TypeError("payload marker must come from markerFromUuid")
  }
  const nameHandler = `${marker}-name`
  const nameScript = `alert('${marker}-name-script')`
  const messageHandler = `${marker}-message`
  const messageScript = `alert('${marker}-message-script')`
  return {
    displayName: `Live XSS ${marker} <img src=x onerror=alert('${nameHandler}')> <script>${nameScript}</script>`,
    message: `Live XSS message ${marker} <img src=x onerror=alert('${messageHandler}')> <script>${messageScript}</script>`,
    handlerFragments: [nameHandler, messageHandler],
    scriptBodies: [nameScript, messageScript],
  }
}

/**
 * Rendering is literal only when no dialog opened and the DOM holds no element that the
 * payload markup would have created.
 */
export function literalRenderVerdict(observation) {
  const dialogs = Array.isArray(observation?.dialogs) ? observation.dialogs.length : Number.NaN
  const injectedElements = observation?.injectedElements
  return {
    noDialog: dialogs === 0,
    noInjectedElement: Number.isSafeInteger(injectedElements) && injectedElements === 0,
  }
}
