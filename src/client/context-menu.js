/**
 * Context-menu geometry and outside-click containment, shared by the picker
 * panel and its right-click / long-press actions menu.
 *
 * Ported from dsh-skill-picker PR #21 (d3b911e): the menu is rendered in a
 * `document.body` portal, so "is this click inside the picker?" can no longer
 * be answered by the panel box alone — the portal is not a DOM descendant of
 * it. Everything here is pure (a window/viewport-shaped object in, numbers
 * out), so it is unit-testable without React or a browser.
 *
 * @module dsh-skill-picker/client/context-menu
 */

/**
 * The rectangle the menu must stay inside.
 *
 * Phones zoom and pan: the *visual* viewport is what the user actually sees,
 * while `innerWidth`/`innerHeight` describe the (larger) layout viewport. A
 * `position: fixed` menu is clipped to the visual viewport, so clamping against
 * the layout viewport would let it slide off-screen as soon as the keyboard
 * opens or the page is pinch-zoomed.
 *
 * Falls back to the layout viewport when `visualViewport` is unavailable
 * (older Electron, jsdom in tests).
 *
 * @param win - the window-like object (`window` in the browser).
 * @returns `{ left, top, width, height }` in client coordinates.
 */
export function visibleViewport(win) {
  const viewport = win?.visualViewport
  const num = (value, fallback) => (Number.isFinite(value) ? value : fallback)
  if (viewport !== null && viewport !== undefined) {
    return {
      left: num(viewport.offsetLeft, 0),
      top: num(viewport.offsetTop, 0),
      width: num(viewport.width, num(win?.innerWidth, 1024)),
      height: num(viewport.height, num(win?.innerHeight, 768)),
    }
  }
  return { left: 0, top: 0, width: num(win?.innerWidth, 1024), height: num(win?.innerHeight, 768) }
}

/**
 * Clamp a menu anchored at a client point into `viewport`.
 *
 * The height comes from the real row count (the active menu carries more rows
 * than the disabled one, plus a divider), not from a hardcoded guess, so the
 * last row never ends up under the screen edge.
 *
 * @param clientX - pointer X in client coordinates.
 * @param clientY - pointer Y in client coordinates.
 * @param viewport - `{ left, top, width, height }` from `visibleViewport`.
 * @param itemCount - number of actionable rows (header excluded).
 * @param hasDivider - whether a separator row is rendered.
 * @param menuWidth - the menu's CSS min-width in pixels.
 * @returns `{ x, y, width, height }`.
 */
export function contextMenuPosition(clientX, clientY, viewport, itemCount = 4, hasDivider = false, menuWidth = 208) {
  const num = (value, fallback) => (Number.isFinite(value) ? value : fallback)
  const left = num(viewport?.left, 0)
  const top = num(viewport?.top, 0)
  const width = num(viewport?.width, 1024)
  const height = num(viewport?.height, 768)
  const safeWidth = num(menuWidth, 208)
  const safeCount = Math.max(1, Math.trunc(num(itemCount, 1)))
  const menuHeight = 50 + safeCount * 36 + (hasDivider === true ? 9 : 0)
  const minX = left + 8
  const maxX = Math.max(minX, left + width - safeWidth - 8)
  const minY = top + 8
  const maxY = Math.max(minY, top + height - menuHeight - 8)
  return {
    x: Math.max(minX, Math.min(num(clientX, minX), maxX)),
    y: Math.max(minY, Math.min(num(clientY, minY), maxY)),
    width: safeWidth,
    height: menuHeight,
  }
}

/**
 * Object-shaped wrapper kept for existing callers/tests: same maths as
 * `contextMenuPosition`, but described with explicit layout-viewport fields.
 *
 * `viewportLeft`/`viewportTop` default to 0 so behaviour is unchanged for
 * callers that only pass width/height.
 */
export function computeContextMenuPosition({
  clientX = 0,
  clientY = 0,
  itemCount = 4,
  hasDivider = false,
  viewportWidth = 1024,
  viewportHeight = 768,
  viewportLeft = 0,
  viewportTop = 0,
  menuWidth = 208,
} = {}) {
  return contextMenuPosition(
    clientX,
    clientY,
    { left: viewportLeft, top: viewportTop, width: viewportWidth, height: viewportHeight },
    itemCount,
    hasDivider,
    menuWidth,
  )
}

/**
 * Whether a pointer-down dismissed the picker.
 *
 * The menu lives in a body portal, so it is NOT inside `box`. Checking the box
 * alone makes every menu click look "outside": the panel unmounts before the
 * click lands and the action silently does nothing. Both nodes are therefore
 * part of the containment test, and a null box (panel not mounted) never
 * dismisses anything.
 *
 * @param target - `event.target` of the mousedown.
 * @param box - the panel's DOM node, or null.
 * @param menu - the portalled menu's DOM node, or null.
 */
export function isOutsidePicker(target, box, menu) {
  return box !== null && box !== undefined
    && !box.contains(target)
    && !(menu !== null && menu !== undefined && menu.contains(target))
}
