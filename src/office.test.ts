import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const originalFetch = globalThis.fetch
type Request = { path: string; body: Record<string, unknown> }

function captureRequests(): Request[] {
  const requests: Request[] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(String(init.body)) : {} })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch
  return requests
}

function focusOn(workspaceId: string, displayName: string) {
  return { context: { workspaceId, branch: 'main', displayName, terminals: [] } }
}

function done(workspaceId: string, paneKey: string) {
  return { workspaceId, paneKey, state: 'done' as const, receivedAt: 1 }
}

function lastStatusBar(worker: Awaited<ReturnType<typeof mountWorker>>) {
  const calls = worker.host.callsOf('statusBar.update') as { id?: string; text?: string; tooltip?: string }[]
  return calls.filter((call) => call.id === 'talkback').at(-1)
}

function lastMutes(requests: Request[]) {
  return requests.filter((request) => request.path === '/mutes').at(-1)?.body
}

async function inOffice(run: (worker: Awaited<ReturnType<typeof mountWorker>>, requests: Request[]) => Promise<void>, storage = {}) {
  const requests = captureRequests()
  try {
    const worker = await mountWorker(main, { host: mockHost({ settings: { officeMode: true }, storage }) })
    await run(worker, requests)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('office mode keeps every session silent', async () => {
  await inOffice(async (worker, requests) => {
    await worker.emit('workspace.changed', focusOn('workspace-1', 'Demo'))
    await worker.emit('agent.status.changed', done('workspace-1', 'pane-1'))
    assert.ok(!requests.some((request) => request.path === '/status'))
    assert.equal(lastMutes(requests)?.off, true)
    assert.match(lastStatusBar(worker)?.text ?? '', /🔇 Talkback office/)
  })
})

test('in office mode the button turns Talkback on for just the session on screen', async () => {
  await inOffice(async (worker, requests) => {
    await worker.emit('workspace.changed', focusOn('workspace-1', 'Demo'))
    const message = await worker.command('talkback.toggleHere')
    assert.match(String(message), /on for Demo/)
    assert.deepEqual(worker.host.data().storage.allowed, ['workspace-1'])
    assert.deepEqual(lastMutes(requests)?.allowed, ['workspace-1'])
    assert.match(lastStatusBar(worker)?.text ?? '', /🔊/)
    await worker.emit('agent.status.changed', done('workspace-1', 'pane-1'))
    assert.ok(requests.some((request) => request.path === '/status'))
    requests.length = 0
    await worker.emit('agent.status.changed', done('workspace-2', 'pane-2'))
    assert.ok(!requests.some((request) => request.path === '/status'))
    await worker.command('talkback.toggleHere')
    assert.deepEqual(worker.host.data().storage.allowed, [])
  })
})

test('turning office mode off speaks everywhere again and forgets the sessions turned on', async () => {
  await inOffice(async (worker, requests) => {
    await worker.emit('workspace.changed', focusOn('workspace-1', 'Demo'))
    await worker.command('talkback.toggleHere')
    const message = await worker.command('talkback.toggleEverywhere')
    assert.match(String(message), /on everywhere/)
    assert.equal(worker.host.data().settings.officeMode, false)
    assert.deepEqual(worker.host.data().storage.allowed, [])
    assert.equal(lastMutes(requests)?.off, false)
    requests.length = 0
    await worker.emit('agent.status.changed', done('workspace-2', 'pane-2'))
    assert.ok(requests.some((request) => request.path === '/status'))
  })
})

test('the palette command turns office mode on and stops what is playing', async () => {
  const requests = captureRequests()
  try {
    const worker = await mountWorker(main)
    const message = await worker.command('talkback.toggleEverywhere')
    assert.match(String(message), /Office mode/)
    assert.equal(worker.host.data().settings.officeMode, true)
    assert.ok(requests.some((request) => request.path === '/stop'))
    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('the old off-everywhere switch becomes office mode', async () => {
  const requests = captureRequests()
  try {
    const worker = await mountWorker(main, { host: mockHost({ storage: { off: true } }) })
    await worker.emit('agent.status.changed', done('workspace-1', 'pane-1'))
    assert.equal(worker.host.data().settings.officeMode, true)
    assert.notEqual(worker.host.data().storage.off, true)
    assert.ok(!requests.some((request) => request.path === '/status'))
    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('switching office mode in Orca Settings takes effect', async () => {
  const requests = captureRequests()
  try {
    const worker = await mountWorker(main)
    worker.host.respond('settings.get', { settings: { officeMode: true } })
    await worker.emit('agent.status.changed', done('workspace-1', 'pane-1'))
    assert.ok(!requests.some((request) => request.path === '/status'))
    assert.match(lastStatusBar(worker)?.text ?? '', /office/)
    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})
