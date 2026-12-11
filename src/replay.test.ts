import { readFile } from 'node:fs/promises'
import { assert, mountWorker, test } from 'orca/testing'
import * as main from './worker'

const originalFetch = globalThis.fetch

function answerReplay(status: number, body: object | null): string[] {
  const paths: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname
    paths.push(path)
    if (path === '/replay') {
      return new Response(body === null ? null : JSON.stringify(body), { status })
    }
    return new Response(null, { status: 200 })
  }) as typeof fetch
  return paths
}

test('the replay button asks the daemon to replay the chat on screen', async () => {
  const paths = answerReplay(200, { ok: true, replayed: true })
  try {
    const worker = await mountWorker(main)
    const message = await worker.command('talkback.replay')
    assert.ok(paths.includes('/replay'))
    assert.match(String(message), /Replaying/)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('replay says when there is nothing finished to replay', async () => {
  answerReplay(200, { ok: true, replayed: false })
  try {
    const worker = await mountWorker(main)
    assert.match(String(await worker.command('talkback.replay')), /Nothing to replay/)
    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('replay explains an older daemon or one that is not running', async () => {
  answerReplay(404, null)
  try {
    const worker = await mountWorker(main)
    assert.match(String(await worker.command('talkback.replay')), /0\.1\.4/)
    globalThis.fetch = (async () => { throw new TypeError('fetch failed') }) as typeof fetch
    assert.match(String(await worker.command('talkback.replay')), /not running/)
    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('the manifest adds a speaking-person replay button and command', async () => {
  const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const button = manifest.contributes.statusBarItems.find((item: { id: string }) => item.id === 'talkback-replay')
  assert.equal(button?.text, '🗣️')
  assert.equal(button?.command, 'talkback.replay')
  assert.ok(manifest.contributes.commands.some((command: { id: string }) => command.id === 'talkback.replay'))
})
