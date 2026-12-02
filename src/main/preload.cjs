// Sandboxed preload: the ONLY bridge between the web UI and the app. No Node APIs are exposed,
// only an allowlist of named calls, so a compromised renderer cannot reach the filesystem or the network directly.
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const CALLS = new Set([
  'app:info', 'settings:get', 'settings:set',
  'rooms:list', 'rooms:create', 'rooms:join', 'rooms:enter', 'rooms:unlock', 'rooms:leave', 'rooms:forget', 'rooms:favorite', 'rooms:summary',
  'scene:edit', 'scene:save',
  'asset:pick', 'asset:import-path', 'asset:import-bytes', 'asset:remove', 'asset:read',
  'security:passcode', 'security:rotate', 'security:export', 'security:import',
  'presence:set', 'metrics:get', 'shell:open', 'clipboard:write',
])

async function invoke(channel, args) {
  if (!CALLS.has(channel)) throw new Error('blocked channel ' + channel)
  const res = await ipcRenderer.invoke('rv:' + channel, args)
  if (res && res.ok) return res.v
  const e = new Error(res?.message ?? 'Unknown error'); e.code = res?.code ?? 'ERROR'
  throw e
}

contextBridge.exposeInMainWorld('rv', {
  invoke,
  on(cb) {
    const fn = (_e, msg) => cb(msg.name, ...msg.args)
    ipcRenderer.on('rv:event', fn)
    return () => ipcRenderer.removeListener('rv:event', fn)
  },
  pathFor: (file) => { try { return webUtils.getPathForFile(file) } catch { return null } },
  platform: process.platform,
})
