// PointerEvent capture stubs. Synthetic events never register an active pointer, so
// jsdom's own setPointerCapture / releasePointerCapture reject every pointer id except
// the mouse's (1) with NotFoundError. StoryList drag-to-scroll, StoryViewer swipe, the
// map sheet and various Radix UI triggers call them with test pointer ids.
export const installPointerCaptureStubs = (): void => {
  if (typeof Element !== "undefined") {
    Element.prototype.hasPointerCapture = () => false
    Element.prototype.setPointerCapture = () => {}
    Element.prototype.releasePointerCapture = () => {}
  }
}
