export interface HtmlInjectionPayloads {
  displayName: string
  message: string
  handlerFragments: string[]
  scriptBodies: string[]
}

export interface LiteralRenderObservation {
  dialogs: string[]
  injectedElements: number
}

export interface LiteralRenderVerdict {
  noDialog: boolean
  noInjectedElement: boolean
}

export declare function markerFromUuid(uuid: string): string
export declare function htmlInjectionPayloads(marker: string): HtmlInjectionPayloads
export declare function literalRenderVerdict(
  observation: LiteralRenderObservation
): LiteralRenderVerdict
