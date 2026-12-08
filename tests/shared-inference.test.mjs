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

function clientFor(port, secret = SECRET) {
  const client = new SharedInferenceClient({ sharedSecret: secret, deviceName: 'mac' })
  client.setHost({ address: '127.0.0.1', port, deviceName: 'pc' })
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
    const client = clientFor(port)
    const health = await client.health()
    assert.equal(health.model, 'large-v3')
    const result = await client.transcribe(Buffer.alloc(3200, 7), 'audio/wav', { language: 'fr', initialPrompt: 'DicTray' })
    assert.equal(result.transcript, 'heard 3200 bytes')
    assert.equal(result.language, 'fr')
    assert.equal(calls[0].options.initialPrompt, 'DicTray')
    assert.equal(calls[0].audio.length, 3200)
  } finally {
    await server.dispose()
  }
})

test('a device without the pairing secret is refused', async () => {
  const { server, port, calls } = await startServer()
  try {
    const stranger = clientFor(port, 'not-paired')
    await assert.rejects(stranger.transcribe(Buffer.alloc(10), 'audio/wav'), /pair the devices again/)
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
    await assert.rejects(clientFor(port).transcribe(Buffer.alloc(10), 'audio/wav'), /CUDA out of memory/)
  } finally {
    await server.dispose()
  }
})

test('the client forgets a host whose announcements stopped', () => {
  const client = new SharedInferenceClient({ sharedSecret: SECRET, hostStaleMs: 1000 })
  client.setHost({ address: '10.0.0.2', port: 47322 })
  assert.equal(client.isAvailable(), true)
  client.host.seenAt -= 2000
  assert.equal(client.isAvailable(), false)
})

test('health answers quickly even while the host model is busy', async () => {
  const { server, port } = await startServer({
    health: () => new Promise(() => {})
  })
  try {
    const started = Date.now()
    const health = await clientFor(port).health()
    assert.equal(health.ok, true)
    assert.ok(Date.now() - started < 2900)
  } finally {
    await server.dispose()
  }
})

test('a host that went away fails fast so the dictation can fall back', async () => {
  const { server, port } = await startServer()
  await server.dispose()
  const client = clientFor(port)
  const started = Date.now()
  await assert.rejects(client.transcribe(Buffer.alloc(10), 'audio/wav'))
  assert.ok(Date.now() - started < 2000)
})

test('a host that stops announcing is reported once', () => {
  const lines = []
  const client = new SharedInferenceClient({ sharedSecret: SECRET, hostStaleMs: 1000, logger: (line) => lines.push(line) })
  client.setHost({ address: '10.0.0.2', port: 47322, deviceName: 'pc' })
  client.host.seenAt -= 2000
  client.isAvailable()
  client.isAvailable()
  assert.equal(lines.filter((line) => line.includes('went quiet')).length, 1)
})
