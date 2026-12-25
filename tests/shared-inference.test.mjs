import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SharedInferenceClient,
  SharedInferenceServer,
  deriveSharedInferenceKey,
  openFrame,
  sealFrame
} from '../src/shared-inference.mjs'

const SECRET = 'paired-secret'

async function startServer(overrides = {}) {
  const calls = []
  const server = new SharedInferenceServer({
    sharedSecret: SECRET,
    port: 0,
    host: '127.0.0.1',
    deviceName: 'pc',
    transcribe: async (audio, contentType, options) => {
      calls.push({ audio: Buffer.from(audio), contentType, options })
      return { transcript: `heard ${audio.length} bytes`, language: options.language || 'en', timingsMs: { transcribe: 5 } }
    },
    health: async () => ({ ok: true, model: 'large-v3', device: 'cuda' }),
    ...overrides
  })
  const port = await server.start()
  return { server, port, calls }
}

async function clientFor(port, secret = SECRET, options = {}) {
  const client = new SharedInferenceClient({ sharedSecret: secret, deviceName: 'mac', ...options })
  await client.setHost({ address: '127.0.0.1', port, deviceName: 'pc' })
  return client
}

test('frames round-trip and refuse the wrong key or direction', () => {
  const key = deriveSharedInferenceKey(SECRET)
  const frame = sealFrame(key, { a: 1 }, Buffer.from('audio'))
  const opened = openFrame(key, frame)
  assert.deepEqual(opened.meta, { a: 1 })
  assert.equal(opened.payload.toString(), 'audio')
  assert.throws(() => openFrame(deriveSharedInferenceKey('other'), frame))
  assert.throws(() => openFrame(key, frame, 'response'))
  const tampered = Buffer.from(frame)
  tampered[20] ^= 1
  assert.throws(() => openFrame(key, tampered))
})

test('a paired client transcribes on the host with its own language and prompt', async () => {
  const { server, port, calls } = await startServer()
  try {
    const client = await clientFor(port)
    const health = await client.health()
    assert.equal(health.model, 'large-v3')
    const result = await client.transcribe(Buffer.alloc(3200, 7), 'audio/wav', { language: 'en,fr', languageHint: 'fr', initialPrompt: 'DicTray' })
    assert.equal(result.transcript, 'heard 3200 bytes')
    assert.equal(calls[0].options.language, 'en,fr')
    assert.equal(calls[0].options.languageHint, 'fr')
    assert.equal(calls[0].options.initialPrompt, 'DicTray')
    assert.equal(calls[0].audio.length, 3200)
  } finally {
    await server.dispose()
  }
})

test('a device without the pairing secret is refused', async () => {
  const { server, port, calls } = await startServer()
  try {
    const stranger = await clientFor(port, 'not-paired')
    assert.equal(stranger.isAvailable(), false)
    await assert.rejects(stranger.transcribe(Buffer.alloc(10), 'audio/wav'))
    assert.equal(calls.length, 0)
  } finally {
    await server.dispose()
  }
})

test('a replayed request is refused', async () => {
  const { server, port, calls } = await startServer()
  try {
    const key = deriveSharedInferenceKey(SECRET)
    const frame = sealFrame(key, { action: 'transcribe', ts: Date.now(), nonce: 'n1' }, Buffer.alloc(10))
    const send = () => fetch(`http://127.0.0.1:${port}/v1`, { method: 'POST', body: frame })
    assert.equal((await send()).status, 200)
    assert.equal((await send()).status, 409)
    assert.equal(calls.length, 1)
  } finally {
    await server.dispose()
  }
})

test('a host error reaches the client as an error', async () => {
  const { server, port } = await startServer({
    transcribe: async () => {
      throw new Error('CUDA out of memory')
    }
  })
  try {
    await assert.rejects((await clientFor(port)).transcribe(Buffer.alloc(10), 'audio/wav'), /CUDA out of memory/)
  } finally {
    await server.dispose()
  }
})

test('the client forgets a host whose announcements stopped', async () => {
  const { server, port } = await startServer()
  try {
    const client = await clientFor(port, SECRET, { hostStaleMs: 1000 })
    assert.equal(client.isAvailable(), true)
    client.host.seenAt -= 2000
    assert.equal(client.isAvailable(), false)
  } finally {
    await server.dispose()
  }
})

test('health answers quickly even while the host model is busy', async () => {
  const { server, port } = await startServer({
    health: () => new Promise(() => {})
  })
  try {
    const client = await clientFor(port)
    const started = Date.now()
    const health = await client.health()
    assert.equal(health.ok, true)
    assert.ok(Date.now() - started < 2900)
  } finally {
    await server.dispose()
  }
})

test('a host that went away fails fast so the dictation can fall back', async () => {
  const { server, port } = await startServer()
  const client = await clientFor(port)
  await server.dispose()
  const started = Date.now()
  await assert.rejects(client.transcribe(Buffer.alloc(10), 'audio/wav'))
  assert.ok(Date.now() - started < 2000)
})

test('a host that stops announcing is reported once', async () => {
  const lines = []
  const { server, port } = await startServer()
  try {
    const client = await clientFor(port, SECRET, { hostStaleMs: 1000, logger: (line) => lines.push(line) })
    client.host.seenAt -= 2000
    client.isAvailable()
    client.isAvailable()
    assert.equal(lines.filter((line) => line.includes('went quiet')).length, 1)
  } finally {
    await server.dispose()
  }
})

test('a spoofed host replaying a recorded reply is never used', async () => {
  const key = deriveSharedInferenceKey(SECRET)
  // What an attacker could have recorded from the real host earlier.
  const recorded = sealFrame(key, { ok: true, transcript: 'transfer the money', requestNonce: 'old' }, Buffer.alloc(0), 'response')
  const http = await import('node:http')
  const fake = http.createServer((request, response) => {
    request.resume()
    request.on('end', () => response.writeHead(200).end(recorded))
  })
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve))
  try {
    const client = new SharedInferenceClient({ sharedSecret: SECRET })
    assert.equal(await client.setHost({ address: '127.0.0.1', port: fake.address().port }), false)
    assert.equal(client.isAvailable(), false)
  } finally {
    await new Promise((resolve) => fake.close(resolve))
  }
})

test('a spoofed host cannot displace the verified one', async () => {
  const { server, port } = await startServer()
  try {
    const client = await clientFor(port)
    assert.equal(await client.setHost({ address: '127.0.0.1', port: 9 }), false)
    assert.equal(client.currentHost().port, port)
  } finally {
    await server.dispose()
  }
})

test('the host refuses an oversized upload before reading it', async () => {
  const { server, port } = await startServer()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1`, {
      method: 'POST',
      headers: { 'content-length': String(200 * 1024 * 1024) },
      body: Buffer.alloc(10)
    }).catch((error) => ({ status: error?.cause?.code || 'error' }))
    assert.notEqual(response.status, 200)
  } finally {
    await server.dispose()
  }
})

test('the host lists a linked client, and only one that is paired', async () => {
  let changes = 0
  const { server, port } = await startServer({ onPeersChanged: () => { changes += 1 } })
  try {
    assert.deepEqual(server.activePeers(), [])
    const client = await clientFor(port)
    assert.ok(client.currentHost())
    assert.deepEqual(server.activePeers().map((peer) => peer.deviceName), ['mac'])
    assert.equal(changes, 1)
    await client.health()
    assert.equal(changes, 1, 'a known peer does not trigger another refresh')
    assert.deepEqual(server.activePeers(-1), [], 'a peer ages out')
    await clientFor(port, 'other-secret').catch(() => null)
    assert.equal(server.activePeers().length, 1)
  } finally {
    await server.dispose()
  }
})

test('the heartbeat drops a host that stopped answering', async () => {
  const { server, port } = await startServer()
  const messages = []
  const client = await clientFor(port, SECRET, { logger: (message) => messages.push(message) })
  try {
    assert.ok(client.currentHost())
    await client.beat()
    assert.ok(client.currentHost(), 'a healthy host stays')
    await server.dispose()
    await client.beat()
    assert.equal(client.currentHost(), null)
    assert.ok(messages.some((message) => message.includes('Lost the link to pc')))
  } finally {
    client.dispose()
    await server.dispose().catch(() => null)
  }
})

test('both devices swap their language choice with each health check', async () => {
  const heard = { host: [], client: [] }
  const { server, port } = await startServer({
    languageChoice: async () => ({ languages: ['en'], changedAt: 5 }),
    onPeerLanguageChoice: (choice) => heard.host.push(choice)
  })
  let own = { languages: ['en', 'fr'], changedAt: 9 }
  const client = await clientFor(port, SECRET, {
    languageChoice: async () => own,
    onPeerLanguageChoice: (choice) => heard.client.push(choice)
  })
  try {
    assert.equal(client.currentHost().model, 'large-v3')
    own = { languages: ['fr'], changedAt: 12 }
    await client.beat()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(heard.host, [{ languages: ['en', 'fr'], changedAt: 9 }, { languages: ['fr'], changedAt: 12 }])
    assert.deepEqual(heard.client, [{ languages: ['en'], changedAt: 5 }, { languages: ['en'], changedAt: 5 }])
  } finally {
    client.dispose()
    await server.dispose()
  }
})

test('a failing language choice never costs the link', async () => {
  const fail = () => { throw new Error('broken') }
  const { server, port } = await startServer({ languageChoice: fail, onPeerLanguageChoice: fail })
  const client = await clientFor(port, SECRET, { languageChoice: async () => ({ languages: ['fr'], changedAt: 1 }), onPeerLanguageChoice: fail })
  try {
    await client.beat()
    assert.ok(client.currentHost())
  } finally {
    client.dispose()
    await server.dispose()
  }
})
