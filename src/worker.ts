import type { OrcaWorkerApi } from 'orca/worker'

const DAEMON_URL = 'http://127.0.0.1:47823'
const FAILURE_LOG_INTERVAL_MS = 60_000
const REQUEST_TIMEOUT_MS = 3000
const STATUS_BAR_ID = 'talkback'
const REPLAY_BUTTON_ID = 'talkback-replay'
// A pane moving from one of these into "working" means you just sent it a prompt.
const PROMPTED_FROM_STATES = new Set(['done', 'waiting'])
// Office mode lives in Orca's Settings, which sends no change event, so it is re-read this often.
const SETTINGS_POLL_MS = 2000
const OFFICE_MODE_SETTING = 'officeMode'

type Target = { ids: string[]; name: string }
type StatusPayload = { workspaceId: string | null; workspaceListId?: string; paneKey: string; state: string; title?: string }

let settingsTimer: ReturnType<typeof setInterval> | undefined

export function deactivate(): void {
  clearInterval(settingsTimer)
}

export default function activate(orca: OrcaWorkerApi) {
  let lastFailureLoggedAt = -Infinity
  let lastFocusPayload: unknown = undefined
  // All POSTs go through one chain so they reach the daemon strictly in event order.
  let deliveryChain: Promise<unknown> = Promise.resolve()
  // What "this workspace" means for the toggle: the workspace picked in the sidebar,
  // or the chat you just prompted, matching how the daemon decides what is on screen.
  let target: Target | null = null
  const paneStates = new Map<string, string>()
  // Normally everything speaks except `muted` sessions; in office mode nothing speaks except `allowed` ones.
  let muted = new Set<string>()
  let allowed = new Set<string>()
  let officeMode = false
  const settingsLoaded = loadSettings()

  function storedIds(value: unknown): Set<string> {
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
  }

  async function readOfficeMode(): Promise<boolean> {
    try {
      const { settings } = (await orca.host.call('settings.get', {})) as { settings: Record<string, unknown> }
      return settings[OFFICE_MODE_SETTING] === true
    } catch (error) {
      orca.log(`reading the office mode setting failed: ${String(error)}`)
      return officeMode
    }
  }

  async function applyOfficeMode(next: boolean): Promise<void> {
    if (next === officeMode) return
    officeMode = next
    if (officeMode) {
      void enqueue('/stop', {})
    } else {
      // Leaving the office: the sessions turned on there are forgotten, so office mode always starts silent.
      allowed.clear()
      await orca.storage.set('allowed', [])
    }
    void sendMutes()
    await refreshStatusBar()
  }

  async function syncOfficeMode(): Promise<void> {
    await applyOfficeMode(await readOfficeMode())
  }

  async function loadSettings(): Promise<void> {
    muted = storedIds(await orca.storage.get('muted'))
    allowed = storedIds(await orca.storage.get('allowed'))
    officeMode = await readOfficeMode()
    if ((await orca.storage.get('off')) === true) {
      // Versions before 0.5.0 kept "off everywhere" in storage; it is now the office mode setting.
      officeMode = true
      await orca.host.call('settings.set', { key: OFFICE_MODE_SETTING, value: true })
      await orca.storage.set('off', false)
    }
    void sendMutes()
    await refreshStatusBar()
    clearInterval(settingsTimer)
    settingsTimer = setInterval(() => void syncOfficeMode(), SETTINGS_POLL_MS)
    // The poll must never keep the worker's process alive on its own.
    ;(settingsTimer as { unref?: () => void }).unref?.()
    // Set the replay button too: Orca can leave a status bar item added by a plugin update hidden until it is set.
    try {
      await orca.host.call('statusBar.update', {
        id: REPLAY_BUTTON_ID, text: '🗣️', tooltip: 'Replay the last reply from the chat on screen.', visible: true,
      })
    } catch (error) {
      orca.log(`replay button update failed: ${String(error)}`)
    }
  }

  function logFailure(message: string): void {
    const now = Date.now()
    if (now - lastFailureLoggedAt >= FAILURE_LOG_INTERVAL_MS) {
      lastFailureLoggedAt = now
      orca.log(message)
    }
  }

  async function forward(path: string, payload: unknown): Promise<boolean> {
    try {
      const response = await fetch(`${DAEMON_URL}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (!response.ok) {
        logFailure(`orca-talkback daemon rejected ${path}: HTTP ${response.status}`)
        return false
      }
      return true
    } catch (error) {
      logFailure(`orca-talkback daemon unreachable: ${String(error)}`)
      return false
    }
  }

  function enqueue(path: string, payload: unknown): Promise<boolean> {
    const delivery = deliveryChain.then(() => forward(path, payload))
    deliveryChain = delivery.catch(() => undefined)
    return delivery
  }

  function sendMutes(): Promise<boolean> {
    // The daemon tells the Claude Code hook whether each session should write a hidden spoken line.
    return enqueue('/mutes', { muted: [...muted], off: officeMode, allowed: [...allowed] })
  }

  function isMuted(ids: Array<string | null | undefined>): boolean {
    return ids.some((id) => typeof id === 'string' && muted.has(id))
  }

  function isAllowed(ids: Array<string | null | undefined>): boolean {
    return ids.some((id) => typeof id === 'string' && allowed.has(id))
  }

  function speaks(ids: Array<string | null | undefined>): boolean {
    return officeMode ? isAllowed(ids) : !isMuted(ids)
  }

  async function refreshStatusBar(): Promise<void> {
    let text = '🔊 Talkback'
    let tone: 'neutral' | 'success' = 'success'
    let tooltip = target ? `Speaking replies from ${target.name}. Click to mute it.` : 'Speaking replies. Click to mute the workspace on screen.'
    if (officeMode && target && isAllowed(target.ids)) {
      text = '🔊 Talkback'
      tooltip = `Office mode: speaking only ${target.name} and other sessions you turned on. Click to silence it.`
    } else if (officeMode) {
      text = '🔇 Talkback office'
      tone = 'neutral'
      tooltip = target
        ? `Office mode: every session is silent. Click to turn Talkback on for ${target.name}.`
        : 'Office mode: every session is silent. Open a session and click to turn it on there.'
    } else if (target && isMuted(target.ids)) {
      text = '🔇 Talkback'
      tone = 'neutral'
      tooltip = `Muted for ${target.name}. Click to unmute.`
    }
    try {
      await orca.host.call('statusBar.update', { id: STATUS_BAR_ID, text, tone, tooltip })
    } catch (error) {
      orca.log(`status bar update failed: ${String(error)}`)
    }
  }

  orca.commands.register('talkback.toggleHere', async () => {
    await settingsLoaded
    await syncOfficeMode()
    if (!target) return 'Open a workspace or send a chat a prompt first.'
    if (officeMode) {
      const nowOn = !isAllowed(target.ids)
      if (nowOn) {
        allowed.add(target.ids[0])
      } else {
        for (const id of target.ids) allowed.delete(id)
        void enqueue('/stop', {})
      }
      await orca.storage.set('allowed', [...allowed])
      void sendMutes()
      await refreshStatusBar()
      return nowOn ? `Office mode: Talkback is on for ${target.name} only.` : `Office mode: ${target.name} is silent again.`
    }
    const nowMuted = !isMuted(target.ids)
    if (nowMuted) {
      muted.add(target.ids[0])
      void enqueue('/stop', {})
    } else {
      for (const id of target.ids) muted.delete(id)
    }
    await orca.storage.set('muted', [...muted])
    void sendMutes()
    await refreshStatusBar()
    return nowMuted ? `Talkback muted for ${target.name}.` : `Talkback unmuted for ${target.name}.`
  })

  orca.commands.register('talkback.replay', async () => {
    try {
      const response = await fetch(`${DAEMON_URL}/replay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // Includes what is on screen, so a daemon that just restarted still knows where to look.
        body: JSON.stringify({ context: (lastFocusPayload as { context?: unknown } | undefined)?.context ?? null }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (response.status === 404) return 'Replay needs orca-talkback 0.1.4 or newer: run uv tool upgrade orca-talkback.'
      if (!response.ok) return `orca-talkback could not replay (HTTP ${response.status}).`
      const result = (await response.json()) as { replayed?: boolean }
      return result.replayed ? 'Replaying the last reply.' : 'Nothing to replay yet: the chat on screen has no finished reply.'
    } catch (error) {
      logFailure(`orca-talkback daemon unreachable: ${String(error)}`)
      return 'orca-talkback is not running, so there is nothing to replay.'
    }
  })

  orca.commands.register('talkback.toggleEverywhere', async () => {
    await settingsLoaded
    await syncOfficeMode()
    const next = !officeMode
    await orca.host.call('settings.set', { key: OFFICE_MODE_SETTING, value: next })
    await applyOfficeMode(next)
    return next
      ? 'Office mode: every session is silent. Click 🔇 Talkback to turn one on.'
      : 'Talkback is on everywhere.'
  })

  orca.events.on('workspace.changed', async (payload) => {
    await settingsLoaded
    lastFocusPayload = payload
    const context = payload.context
    target = context?.workspaceId ? { ids: [context.workspaceId], name: context.displayName || 'this workspace' } : null
    await refreshStatusBar()
    await enqueue('/focus', payload)
  })

  orca.events.on('agent.status.changed', async (payload) => {
    await settingsLoaded
    await syncOfficeMode()
    const event = payload as StatusPayload
    const previousState = paneStates.get(event.paneKey)
    paneStates.set(event.paneKey, event.state)
    if (event.state === 'working' && previousState && PROMPTED_FROM_STATES.has(previousState) && event.workspaceId) {
      const ids = [event.workspaceId, event.workspaceListId].filter((id): id is string => typeof id === 'string')
      target = { ids, name: event.title || 'this chat' }
      await refreshStatusBar()
    }
    // Re-sending unchanged settings and focus is a no-op on the daemon, and it survives daemon restarts.
    void sendMutes()
    if (!speaks([event.workspaceId, event.workspaceListId])) return
    if (lastFocusPayload !== undefined) {
      void enqueue('/focus', lastFocusPayload)
    }
    await enqueue('/status', payload)
  })
}
