import assert from 'node:assert/strict'
import test from 'node:test'

import {
  computeContextMenuPosition,
  contextMenuPosition,
  isOutsidePicker,
  visibleViewport,
} from '../src/client/context-menu.js'
import { getSkillContextMenuItemCount } from '../src/client/skill-scope-client.js'

/**
 * Reconciliation of dsh-skill-picker PR #21 (d3b911e) with this fork's dynamic
 * row count: the menu renders in a document.body portal, so containment tests
 * must include the menu node, and clamping must follow the visual viewport.
 */

const layoutViewport = { left: 0, top: 0, width: 1280, height: 800 }

test('visibleViewport prefers visualViewport offsets/dimensions', () => {
  assert.deepEqual(
    visibleViewport({ innerWidth: 1280, innerHeight: 800, visualViewport: { offsetLeft: 120, offsetTop: 240, width: 320, height: 300 } }),
    { left: 120, top: 240, width: 320, height: 300 },
  )
})

test('visibleViewport falls back to the layout viewport', () => {
  assert.deepEqual(visibleViewport({ innerWidth: 1280, innerHeight: 800 }), layoutViewport)
  // A visualViewport that reports nothing usable must not poison the maths.
  assert.deepEqual(
    visibleViewport({ innerWidth: 800, innerHeight: 600, visualViewport: {} }),
    { left: 0, top: 0, width: 800, height: 600 },
  )
})

test('contextMenuPosition clamps enabled and disabled menus inside the viewport margins', () => {
  assert.deepEqual(contextMenuPosition(1200, 800, layoutViewport, 4, false), { x: 1064, y: 598, width: 208, height: 194 })
  assert.deepEqual(contextMenuPosition(1200, 800, layoutViewport, 2, false), { x: 1064, y: 670, width: 208, height: 122 })
  assert.deepEqual(contextMenuPosition(-20, 0, layoutViewport, 4, false), { x: 8, y: 8, width: 208, height: 194 })
})

test('a visual viewport offset moves both the clamp origin and the far edge', () => {
  const viewport = visibleViewport({ innerWidth: 1280, innerHeight: 800, visualViewport: { offsetLeft: 120, offsetTop: 240, width: 320, height: 300 } })
  assert.deepEqual(contextMenuPosition(1000, 1000, viewport, 4, false), { x: 224, y: 338, width: 208, height: 194 })
  assert.deepEqual(contextMenuPosition(0, 0, viewport, 2, false), { x: 128, y: 248, width: 208, height: 122 })
  // Viewport narrower than the menu: never emit a coordinate left of the origin.
  assert.deepEqual(contextMenuPosition(300, 300, { left: 120, top: 240, width: 100, height: 90 }, 4, false), { x: 128, y: 248, width: 208, height: 194 })
})

test('the 7-row active menu and 2-row disabled menu both stay on screen', () => {
  const activeCount = getSkillContextMenuItemCount(false)
  const disabledCount = getSkillContextMenuItemCount(true)
  assert.equal(activeCount, 7)
  assert.equal(disabledCount, 2)

  const viewport = { left: 0, top: 0, width: 1024, height: 768 }
  const active = contextMenuPosition(900, 700, viewport, activeCount, true)
  const disabled = contextMenuPosition(900, 700, viewport, disabledCount, false)
  assert.equal(active.height, 50 + 7 * 36 + 9)
  assert.equal(disabled.height, 50 + 2 * 36)
  assert.ok(active.height > disabled.height)
  assert.ok(active.y + active.height <= 768 - 8)
  assert.ok(active.x + active.width <= 1024 - 8)

  // A viewport shorter than the menu still clamps at the top margin.
  assert.equal(contextMenuPosition(10, 300, { left: 0, top: 8, width: 320, height: 240 }, activeCount, true).y, 16)
})

test('computeContextMenuPosition keeps the legacy object signature', () => {
  assert.deepEqual(
    computeContextMenuPosition({ clientX: 1200, clientY: 800, viewportWidth: 1280, viewportHeight: 800 }),
    { x: 1064, y: 598, width: 208, height: 194 },
  )
  assert.deepEqual(
    computeContextMenuPosition({ clientX: 0, clientY: 0, itemCount: 2, viewportLeft: 120, viewportTop: 240, viewportWidth: 320, viewportHeight: 300 }),
    { x: 128, y: 248, width: 208, height: 122 },
  )
  // Non-finite inputs fall back instead of producing NaN.
  const fallback = computeContextMenuPosition({ clientX: Number.NaN, clientY: Number.NaN, viewportWidth: Number.NaN, viewportHeight: Number.NaN })
  assert.deepEqual(fallback, { x: 8, y: 8, width: 208, height: 194 })
})

test('portal containment: a menu mousedown is inside the picker, an outside mousedown is not', () => {
  const boxChild = {}
  const menuChild = {}
  const outside = {}
  const box = { contains: (node) => node === boxChild }
  const menu = { contains: (node) => node === menuChild }

  assert.equal(isOutsidePicker(menuChild, box, menu), false, 'menu portal counts as inside')
  assert.equal(isOutsidePicker(boxChild, box, menu), false, 'panel counts as inside')
  assert.equal(isOutsidePicker(outside, box, menu), true, 'anything else dismisses')
  assert.equal(isOutsidePicker(outside, box, null), true, 'no menu open: box decides alone')
  assert.equal(isOutsidePicker(outside, null, null), false, 'unmounted panel never dismisses')
})

test('mousedown on a portalled menu row keeps the panel open through mouseup and click', () => {
  const document = new EventTarget()
  const boxChild = {}
  const menuChild = {}
  const outside = {}
  const box = { contains: (node) => node === boxChild }
  const menu = { contains: (node) => node === menuChild }
  let open = true
  let clicked = 0
  document.addEventListener('mousedown', (event) => {
    if (isOutsidePicker(event.targetNode, box, menu)) open = false
  })
  const dispatch = (type, target) => {
    const event = new Event(type)
    event.targetNode = target
    document.dispatchEvent(event)
    if (type === 'click' && target === menuChild && open) clicked++
  }
  for (const type of ['mousedown', 'mouseup', 'click']) dispatch(type, menuChild)
  assert.equal(open, true)
  assert.equal(clicked, 1)
  dispatch('mousedown', boxChild)
  assert.equal(open, true)
  dispatch('mousedown', outside)
  assert.equal(open, false)
})
