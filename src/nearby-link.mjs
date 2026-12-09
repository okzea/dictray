import http from 'node:http'
import os from 'node:os'

// TCP side of nearby pairing and ducking. A device whose firewall drops
// inbound LAN traffic (a freshly signed macOS app, say) still pairs and links
// by connecting out: replies on its own connections always come back.

export const LINK_PROBE_TIMEOUT_MS = 600
const LINK_SCAN_CONCURRENCY = 64
const MAX_BODY_BYTES = 16 * 1024
// Larger LANs are only scanned around this device's own address.
const MAX_SCAN_PREFIX_HOSTS = 254
// VPN tunnels, VM and container bridges: never where a paired device sits,
// and scanning them only costs time.
const VIRTUAL_INTERFACE = /^(utun|tun|tap|ppp|ipsec|bridge|vmnet|vboxnet|docker|br-|veth|virbr|awdl|llw|zt|tailscale|wg)|virtualbox|vmware|vethernet|hyper-v|wsl|loopback/i
// Adapters Windows names plainly ("Ethernet 2"): VirtualBox, VMware, Hyper-V.
const VIRTUAL_MAC = /^(0a:00:27|08:00:27|00:50:56|00:0c:29|00:05:69|00:15:5d)/i

function ipToNumber(ip) {
  return ip.split('.').reduce((total, part) => (total * 256) + Number(part), 0) >>> 0
}

function numberToIp(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.')
}

// Every other address on this device's IPv4 networks (each capped to a /24).
export function defaultScanAddresses() {
  const own = new Set()
  const addresses = new Set()
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal || !entry.netmask) {
        continue
      }
      own.add(entry.address)
      if (VIRTUAL_INTERFACE.test(name) || VIRTUAL_MAC.test(entry.mac || '') || entry.address.startsWith('169.254.')) {
        continue
      }
      const ip = ipToNumber(entry.address)
      let mask = ipToNumber(entry.netmask)
      if ((~mask >>> 0) > MAX_SCAN_PREFIX_HOSTS + 1) {
        mask = ipToNumber('255.255.255.0')
      }
      const network = (ip & mask) >>> 0
      const broadcast = (network | (~mask >>> 0)) >>> 0
      for (let candidate = network + 1; candidate < broadcast; candidate += 1) {
        addresses.add(numberToIp(candidate))
      }
    }
  }
  for (const address of own) {
    addresses.delete(address)
  }
  return [...addresses]
}

export function readJsonBody(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('Body too large.'), { statusCode: 413 }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'))
      } catch {
        reject(Object.assign(new Error('Invalid JSON.'), { statusCode: 400 }))
      }
    })
    request.on('error', reject)
  })
}

function splitTarget(target) {
  const text = String(target || '')
  const index = text.lastIndexOf(':')
  return { host: text.slice(0, index), port: Number(text.slice(index + 1)) }
}

// POSTs one JSON message and resolves with the JSON reply, or null for no
// answer (refused, timed out, nothing to say).
export function postMessage(target, path, message, { timeoutMs = LINK_PROBE_TIMEOUT_MS } = {}) {
  const { host, port } = splitTarget(target)
  const body = Buffer.from(JSON.stringify(message))
  return new Promise((resolve) => {
    const request = http.request({
      host,
      port,
      path,
      method: 'POST',
      agent: false,
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      timeout: timeoutMs
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        resolve(null)
        return
      }
      readJsonBody(response, 64 * 1024).then(resolve, () => resolve(null))
    })
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve(null))
    request.end(body)
  })
}

// Runs probe(target) over targets, a few dozen at a time; stops early once
// probe returns true.
export async function scanTargets(targets, probe, { concurrency = LINK_SCAN_CONCURRENCY } = {}) {
  let next = 0
  let found = false
  const worker = async () => {
    while (!found && next < targets.length) {
      const target = targets[next]
      next += 1
      if (await probe(target)) {
        found = true
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker))
  return found
}

// Opens a long-lived stream of newline-separated JSON messages.
export function openMessageStream(target, path, message, { onMessage, onClose, idleMs = 45000 } = {}) {
  const { host, port } = splitTarget(target)
  const body = Buffer.from(JSON.stringify(message))
  let closed = false
  let idleTimer = null
  let request = null
  const close = (reason) => {
    if (closed) {
      return
    }
    closed = true
    clearTimeout(idleTimer)
    request?.destroy()
    onClose?.(reason)
  }
  const touch = () => {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => close('idle'), idleMs)
    idleTimer.unref?.()
  }
  request = http.request({
    host,
    port,
    path,
    method: 'POST',
    agent: false,
    headers: { 'content-type': 'application/json', 'content-length': body.length },
    timeout: 5000
  }, (response) => {
    if (response.statusCode !== 200) {
      response.resume()
      close(`status ${response.statusCode}`)
      return
    }
    request.setTimeout(0)
    touch()
    let buffered = ''
    response.setEncoding('utf8')
    response.on('data', (chunk) => {
      touch()
      buffered += chunk
      if (buffered.length > MAX_BODY_BYTES * 4) {
        close('overflow')
        return
      }
      let index = buffered.indexOf('\n')
      while (index >= 0) {
        const line = buffered.slice(0, index).trim()
        buffered = buffered.slice(index + 1)
        if (line) {
          try {
            onMessage?.(JSON.parse(line))
          } catch {
            // A bad line is skipped; the next one may be fine.
          }
        }
        index = buffered.indexOf('\n')
      }
    })
    response.on('end', () => close('ended'))
    response.on('error', () => close('error'))
  })
  request.on('timeout', () => close('timeout'))
  request.on('error', () => close('error'))
  request.end(body)
  return { close: () => close('closed') }
}
