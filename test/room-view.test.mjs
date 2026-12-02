import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.window = { rv: {} }
const { RoomView } = await import('../src/renderer/js/room-view.js')
delete globalThis.window

function getHint({ isOwner, editing, locked }) {
  const view = Object.create(RoomView.prototype)
  view.isOwner = isOwner
  view.editor = { active: editing }
  view.world = { look: { isLocked: locked } }
  view.hint = { textContent: '' }
  view._updateHint()
  return view.hint.textContent
}

test('room command hint follows editor, base, and visitor interaction states', () => {
  assert.equal(getHint({ isOwner: true, editing: false, locked: false }), 'Click the room to look around · or press B to build · Tab network')
  assert.match(getHint({ isOwner: true, editing: true, locked: false }), /^Right-drag: orbit/)
  assert.equal(getHint({ isOwner: false, editing: false, locked: false }), 'Click the room to look around · Tab network')
  assert.match(getHint({ isOwner: false, editing: false, locked: true }), /^WASD move/)
})
