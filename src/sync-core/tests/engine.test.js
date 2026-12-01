import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { SyncEngine } from '../engine.js'
import { FileStateStore } from '../stateStore.js'
import { WebDavClient } from '../webdav.js'
import { createFakeWebDav } from './fakeWebDav.js'

/**
 * A device with one in-memory collection ("notes": key -> { text, t }).
 * Conflicts: the item with the larger `t` wins; on a first sync, the server wins ties.
 */
function createDevice(name, server, stateDir, { passphrase = null, appId = 'testapp', password = 'pass' } = {}) {
  const device = {
    notes: {},
    applied: [],
    engine: null,
  }

  const collection = {
    name: 'notes',
    readLocal: async () => structuredClone(device.notes),
    applyLocal: async ({ upserts, deletes }) => {
      device.applied.push({ upserts, deletes })
      for (const item of upserts) {
        device.notes[item.id] = structuredClone(item)
      }
      for (const key of deletes) {
        delete device.notes[key]
      }
    },
    mergeItem: (base, local, remote, { firstSync }) => {
      if (local.t !== remote.t) {
        return local.t > remote.t ? local : remote
      }
      return firstSync ? remote : local
    },
    isValidItem: (item, key) => typeof item === 'object' && item !== null && item.id === key && typeof item.t === 'number',
  }

  device.makeEngine = (options = {}) => new SyncEngine({
    client: new WebDavClient({ baseUrl: 'https://cloud.test/dav/', username: 'user', password, fetch: server.fetch }),
    remotePath: 'AppSync/testapp',
    appId,
    collections: [collection],
    stateStore: new FileStateStore(join(stateDir, name)),
    passphrase,
    device: { deviceId: name, deviceName: name },
    ...options,
  })

  device.sync = () => device.makeEngine().sync()

  return device
}

describe('SyncEngine', () => {
  let stateDir
  let server

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'sync-core-test-'))
    server = createFakeWebDav()
  })

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true })
  })

  it('creates the folder and manifest, then uploads local data', async () => {
    const a = createDevice('a', server, stateDir)
    a.notes = { n1: { id: 'n1', text: 'hello', t: 1 } }

    const [result] = await a.sync()

    assert.deepEqual(result, { name: 'notes', ok: true, uploaded: true, upserted: 0, deleted: 0 })
    assert.equal(server.directories.has('AppSync/testapp'), true)
    const manifest = server.readJson('AppSync/testapp/manifest.json')
    assert.equal(manifest.appId, 'testapp')
    assert.equal(manifest.encryption, null)
    assert.deepEqual(server.readJson('AppSync/testapp/notes.json').items, a.notes)
  })

  it('is idempotent: a second sync with no changes uploads nothing', async () => {
    const a = createDevice('a', server, stateDir)
    a.notes = { n1: { id: 'n1', text: 'hello', t: 1 } }
    await a.sync()

    server.log.length = 0
    const [result] = await a.sync()

    assert.equal(result.uploaded, false)
    assert.equal(server.log.some(entry => entry.startsWith('PUT')), false)
  })

  it('combines data from two devices and propagates later edits and deletions', async () => {
    const a = createDevice('a', server, stateDir)
    const b = createDevice('b', server, stateDir)

    a.notes = { n1: { id: 'n1', text: 'from a', t: 1 }, shared: { id: 'shared', text: 'a version', t: 5 } }
    b.notes = { n2: { id: 'n2', text: 'from b', t: 1 }, shared: { id: 'shared', text: 'b version', t: 3 } }

    await a.sync()
    await b.sync()
    await a.sync()

    const expected = {
      n1: { id: 'n1', text: 'from a', t: 1 },
      n2: { id: 'n2', text: 'from b', t: 1 },
      shared: { id: 'shared', text: 'a version', t: 5 },
    }
    assert.deepEqual(a.notes, expected)
    assert.deepEqual(b.notes, expected)

    // b deletes n1 and edits n2; a edits shared
    delete b.notes.n1
    b.notes.n2 = { id: 'n2', text: 'edited on b', t: 2 }
    a.notes.shared = { id: 'shared', text: 'edited on a', t: 6 }

    await b.sync()
    await a.sync()
    await b.sync()

    const expectedAfter = {
      n2: { id: 'n2', text: 'edited on b', t: 2 },
      shared: { id: 'shared', text: 'edited on a', t: 6 },
    }
    assert.deepEqual(a.notes, expectedAfter)
    assert.deepEqual(b.notes, expectedAfter)
  })

  it('keeps an item edited on one device and deleted on the other', async () => {
    const a = createDevice('a', server, stateDir)
    const b = createDevice('b', server, stateDir)
    a.notes = { n1: { id: 'n1', text: 'v1', t: 1 } }
    await a.sync()
    await b.sync()

    delete a.notes.n1
    b.notes.n1 = { id: 'n1', text: 'v2', t: 2 }

    await a.sync()
    await b.sync()
    await a.sync()

    assert.deepEqual(a.notes, { n1: { id: 'n1', text: 'v2', t: 2 } })
    assert.deepEqual(b.notes, { n1: { id: 'n1', text: 'v2', t: 2 } })
  })

  it('treats a deleted server folder as a reset, not as "delete everything"', async () => {
    const a = createDevice('a', server, stateDir)
    a.notes = { n1: { id: 'n1', text: 'keep me', t: 1 } }
    await a.sync()

    server.files.clear()
    server.directories.clear()
    server.directories.add('')

    await a.sync()

    assert.deepEqual(a.notes, { n1: { id: 'n1', text: 'keep me', t: 1 } })
    assert.deepEqual(server.readJson('AppSync/testapp/notes.json').items, a.notes)
  })

  it('treats a missing collection file as a reset even when a base exists', async () => {
    const a = createDevice('a', server, stateDir)
    a.notes = { n1: { id: 'n1', text: 'keep me', t: 1 } }
    await a.sync()

    server.files.delete('AppSync/testapp/notes.json')
    await a.sync()

    assert.deepEqual(a.notes, { n1: { id: 'n1', text: 'keep me', t: 1 } })
    assert.deepEqual(server.readJson('AppSync/testapp/notes.json').items, a.notes)
  })

  it('retries when another device writes between download and upload', async () => {
    const a = createDevice('a', server, stateDir)
    const b = createDevice('b', server, stateDir)
    b.notes = { nb: { id: 'nb', text: 'from b', t: 1 } }
    await b.sync()
    await a.sync()

    a.notes.na = { id: 'na', text: 'from a', t: 1 }

    // Right before a uploads, b sneaks in a write of its own
    let interfered = false
    server.setBeforeRequest(async (method, path) => {
      if (!interfered && method === 'PUT' && path.endsWith('notes.json')) {
        interfered = true
        server.setBeforeRequest(null)
        b.notes.nb2 = { id: 'nb2', text: 'sneaky', t: 2 }
        await b.sync()
      }
    })

    const [result] = await a.sync()
    assert.equal(result.ok, true)
    assert.equal(interfered, true)

    await b.sync()

    const expected = {
      nb: { id: 'nb', text: 'from b', t: 1 },
      na: { id: 'na', text: 'from a', t: 1 },
      nb2: { id: 'nb2', text: 'sneaky', t: 2 },
    }
    assert.deepEqual(a.notes, expected)
    assert.deepEqual(b.notes, expected)
    assert.deepEqual(server.readJson('AppSync/testapp/notes.json').items, expected)
  })

  it('on a first sync, lets the server win ties (joining an existing setup)', async () => {
    const a = createDevice('a', server, stateDir)
    const b = createDevice('b', server, stateDir)
    a.notes = { s: { id: 's', text: 'a', t: 0 } }
    b.notes = { s: { id: 's', text: 'b', t: 0 } }
    await a.sync()
    await b.sync()
    assert.deepEqual(b.notes.s.text, 'a')
  })

  it('rejects invalid items from the server without touching local data', async () => {
    const a = createDevice('a', server, stateDir)
    a.notes = { n1: { id: 'n1', text: 'mine', t: 1 } }
    await a.sync()

    const document = server.readJson('AppSync/testapp/notes.json')
    document.items.bad = { nope: true }
    server.writeJson('AppSync/testapp/notes.json', document)

    const [result] = await a.sync()
    assert.equal(result.ok, false)
    assert.match(result.error, /invalid item/)
    assert.deepEqual(a.notes, { n1: { id: 'n1', text: 'mine', t: 1 } })
    assert.equal(a.applied.length, 0)
  })

  it('refuses a folder that belongs to another app', async () => {
    const a = createDevice('a', server, stateDir)
    await a.sync()
    const other = createDevice('o', server, stateDir, { appId: 'otherapp' })
    await assert.rejects(other.sync(), { code: 'wrong-app' })
  })

  it('reports bad credentials as an auth error', async () => {
    const a = createDevice('a', server, stateDir, { password: 'wrong' })
    await assert.rejects(a.sync(), { name: 'WebDavError', kind: 'auth' })
  })

  describe('servers that alter ETags', () => {
    async function syncTwiceWithChange(fakeServer) {
      const a = createDevice('a', fakeServer, stateDir)
      a.notes = { n1: { id: 'n1', text: 'one', t: 1 } }
      await a.sync()
      a.notes.n2 = { id: 'n2', text: 'two', t: 2 }
      return { a, results: await a.sync() }
    }

    it('asks for uncompressed downloads so the ETag stays usable (Apache mod_deflate)', async () => {
      const { a, results } = await syncTwiceWithChange(createFakeWebDav({ compression: 'unless-identity' }))
      assert.deepEqual(results.map(result => result.ok), [true])
      assert.deepEqual(Object.keys(a.notes).sort(), ['n1', 'n2'])
    })

    it('removes an encoding suffix from the ETag when the response was compressed anyway', async () => {
      const compressingServer = createFakeWebDav({ compression: 'always' })
      const { results } = await syncTwiceWithChange(compressingServer)
      assert.equal(results[0].ok, true)
      assert.deepEqual(Object.keys(compressingServer.readJson('AppSync/testapp/notes.json').items).sort(), ['n1', 'n2'])
    })

    it('reports a server that rejects its own ETags instead of retrying as if another device wrote', async () => {
      const { results } = await syncTwiceWithChange(createFakeWebDav({ rejectIfMatch: true }))
      assert.equal(results[0].ok, false)
      assert.match(results[0].error, /rejected the upload \(HTTP 412\) although notes\.json hadn't changed/)
    })
  })

  describe('encryption', () => {
    it('stores only ciphertext and syncs between devices with the same passphrase', async () => {
      const a = createDevice('a', server, stateDir, { passphrase: 'correct horse' })
      const b = createDevice('b', server, stateDir, { passphrase: 'correct horse' })
      a.notes = { n1: { id: 'n1', text: 'top secret text', t: 1 } }

      await a.sync()
      await b.sync()

      assert.deepEqual(b.notes, a.notes)
      const raw = server.files.get('AppSync/testapp/notes.json').body.toString('utf8')
      assert.equal(raw.includes('top secret'), false)
      // Item keys must not leak either. (Searching the raw text for a short key
      // like "n1" is flaky: it can occur by chance in the base64 ciphertext.)
      assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ['collection', 'datasetId', 'encrypted', 'format'])
      assert.deepEqual(Object.keys(JSON.parse(raw).encrypted).sort(), ['alg', 'data', 'iv', 'tag', 'v'])
      assert.ok(server.readJson('AppSync/testapp/manifest.json').encryption.kdf.salt)
    })

    it('rejects a wrong or missing passphrase, and a passphrase for unencrypted data', async () => {
      const a = createDevice('a', server, stateDir, { passphrase: 'right' })
      await a.sync()

      await assert.rejects(createDevice('b', server, stateDir, { passphrase: 'wrong' }).sync(), { code: 'wrong-passphrase' })
      await assert.rejects(createDevice('c', server, stateDir).sync(), { code: 'passphrase-required' })

      const plainServer = createFakeWebDav()
      await createDevice('d', plainServer, stateDir).sync()
      await assert.rejects(createDevice('e', plainServer, stateDir, { passphrase: 'x' }).sync(), { code: 'encryption-mismatch' })
    })

    it('detects tampering with the ciphertext', async () => {
      const a = createDevice('a', server, stateDir, { passphrase: 'pw' })
      a.notes = { n1: { id: 'n1', text: 'x', t: 1 } }
      await a.sync()

      const document = server.readJson('AppSync/testapp/notes.json')
      const data = Buffer.from(document.encrypted.data, 'base64')
      data[0] ^= 1
      document.encrypted.data = data.toString('base64')
      server.writeJson('AppSync/testapp/notes.json', document)

      const [result] = await a.sync()
      assert.equal(result.ok, false)
      assert.match(result.error, /Decryption failed/)
      assert.deepEqual(a.notes, { n1: { id: 'n1', text: 'x', t: 1 } })
    })
  })
})
