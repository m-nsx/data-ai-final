// Thin, typed-ish wrapper over the preload bridge (window.rv). Falls back to an in-browser mock so the UI can be previewed
// and tested without Electron (open index.html in any Chromium after `npm install`).
let rv = window.rv
export async function ensureBridge() {
  if (!rv) { rv = (await import('./mock.js')).createMock(); window.__mock = true }
  return rv
}
const call = (ch, args) => rv.invoke(ch, args)

export const api = {
  get isMock() { return !!window.__mock },
  platform: () => rv.platform,
  on: (cb) => rv.on(cb),
  pathFor: (f) => rv.pathFor?.(f) ?? null,
  info: () => call('app:info'),
  getSettings: () => call('settings:get'),
  setSettings: (patch) => call('settings:set', patch),
  listRooms: () => call('rooms:list'),
  createRoom: (p) => call('rooms:create', p),
  joinRoom: (p) => call('rooms:join', p),
  enterRoom: (roomId) => call('rooms:enter', { roomId }),
  unlockRoom: (roomId, passcode) => call('rooms:unlock', { roomId, passcode }),
  leaveRoom: (roomId) => call('rooms:leave', { roomId }),
  forgetRoom: (roomId) => call('rooms:forget', { roomId }),
  favorite: (roomId) => call('rooms:favorite', { roomId }),
  summary: (roomId) => call('rooms:summary', { roomId }),
  metrics: () => call('metrics:get'),
  copy: (text) => call('clipboard:write', { text }),
  openExternal: (url) => call('shell:open', { url }),
  pickFiles: (filter) => call('asset:pick', { filter }),
  importKey: (passphrase) => call('security:import', { passphrase }),
  /** Everything scoped to one room. */
  forRoom(roomId) {
    return {
      edit: (ops) => call('scene:edit', { roomId, ops }),
      save: () => call('scene:save', { roomId }),
      importPath: (p) => call('asset:import-path', { roomId, ...p }),
      importBytes: (p) => call('asset:import-bytes', { roomId, ...p }),
      removeAsset: (assetId) => call('asset:remove', { roomId, assetId }),
      readAsset: (assetId, tag, priority) => call('asset:read', { roomId, assetId, tag, priority }),
      presence: (state) => call('presence:set', { roomId, state }),
      changePasscode: (passcode) => call('security:passcode', { roomId, passcode }),
      rotateKey: (passcode) => call('security:rotate', { roomId, passcode }),
      exportKey: (passphrase) => call('security:export', { roomId, passphrase }),
    }
  },
}

export const ERRORS = {
  WRONG_PASSCODE: 'That passcode is not right.',
  ROOM_NOT_FOUND: "Couldn't find this room on the network. The owner may be offline and nobody has it cached yet. Try again in a bit.",
  ROOM_OFFLINE: 'The owner and every cached copy are offline right now. Try again later.',
  BAD_ROOM_LINK: "That doesn't look like a Roomverse link. It should start with roomverse://rv1-…",
  WEAK_PASSCODE: 'Choose a longer passcode: 8+ characters, or a few random words.',
  NEEDS_PASSCODE: 'This room needs a passcode.',
  NOT_OWNER: 'Only the room owner can do that.',
  LOADING: 'The room is still loading. Try again in a moment.',
  BAD_TITLE: 'Give your room a name.',
}
export const friendly = (e) => ERRORS[e?.code] ?? e?.message ?? 'Something went wrong'
