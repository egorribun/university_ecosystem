export interface PromptRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface PromptViewport {
  width: number
  height: number
}

export interface PromptGeometryVerdict {
  insideViewport: boolean
  clearsNavigation: boolean
}

export declare const BOTTOM_NAVIGATION_HIDDEN_FROM_WIDTH: number
export declare const TABLET_VIEWPORT: Readonly<PromptViewport>
export declare const MINIMUM_REGISTRATION_WINDOW_MS: number
export declare function bottomNavigationExpected(viewportWidth: number): boolean
export declare function promptGeometryVerdict(
  panel: PromptRect | null,
  viewport: PromptViewport | null,
  navigationTop: number | null
): PromptGeometryVerdict
export declare function selectRegistrableEvent(
  items: unknown,
  nowMs: number,
  minimumWindowMs?: number
): string | null
