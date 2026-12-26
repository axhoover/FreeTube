// Where the cloud sync service keeps the WebDAV password and the passphrase.

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import Datastore from '@seald-io/nedb'

import { createFakeWebDav } from '../../../sync-core/tests/fakeWebDav.js'
import { createCloudSyncService, usesSafeStorage } from '../service.js'

/** Stands in for Electron's safeStorage; "encrypts" by reversing and counts keychain accesses. */
function createFakeSafeStorage({ available = true, denied = false } = {}) {
  const fake = {
    calls: 0,
    isEncryptionAvailable: () => available,
    encryptString(value) {
      fake.calls++
      return Buffer.from(`enc:${[...value].reverse().join('')}`)
    },
    decryptString(buffer) {
      fake.calls++
      if (denied) {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
      }
      const text = buffer.toString()
      assert.ok(text.startsWith('enc:'))
      return [...text.slice(4)].reverse().join('')
    },
  }
  return fake
}

function encrypted(value) {
  return { encrypted: true, data: Buffer.from(`enc:${[...value].reverse().join('')}`).toString('base64') }
}

describe('cloud sync secrets', () => {
  let userDataPath
  let configPath

  beforeEach(async () => {
    userDataPath = await mkdtemp(join(tmpdir(), 'freetube-cloud-sync-test-'))
    configPath = join(userDataPath, 'cloud-sync', 'config.json')
  })

  afterEach(async () => {
    await rm(userDataPath, { recursive: true, force: true })
  })

  function createService(platform, safeStorage) {
    return createCloudSyncService({
      userDataPath,
      safeStorage,
      db: null,
      onApplied: () => {},
      onStatus: () => {},
      platform,
    })
  }

  async function writeStoredConfig(secrets) {
    await mkdir(join(userDataPath, 'cloud-sync'), { recursive: true })
    await writeFile(configPath, JSON.stringify({ enabled: false, deviceId: 'device', secrets }))
  }

  async function readStoredSecrets() {
    return JSON.parse(await readFile(configPath, 'utf8')).secrets
  }

  it('uses safeStorage everywhere except macOS', () => {
    assert.equal(usesSafeStorage('darwin'), false)
    assert.equal(usesSafeStorage('win32'), true)
    assert.equal(usesSafeStorage('linux'), true)
  })

  it('stores new secrets without the keychain on macOS', async () => {
    const safeStorage = createFakeSafeStorage()
    const service = createService('darwin', safeStorage)

    const config = await service.setConfig({ password: 'app-password', passphrase: 'phrase' })

    assert.equal(safeStorage.calls, 0)
    assert.equal(config.secretsEncrypted, false)
    assert.equal(config.keychainSkipped, true)
    assert.deepEqual(await readStoredSecrets(), {
      password: { encrypted: false, data: 'app-password' },
      passphrase: { encrypted: false, data: 'phrase' },
    })
  })

  it('still encrypts secrets on Windows', async () => {
    const safeStorage = createFakeSafeStorage()
    const service = createService('win32', safeStorage)

    const config = await service.setConfig({ password: 'app-password' })

    assert.equal(config.secretsEncrypted, true)
    assert.equal(config.keychainSkipped, false)
    assert.deepEqual((await readStoredSecrets()).password, encrypted('app-password'))
  })

  it('moves keychain-encrypted secrets out of the keychain once on macOS', async () => {
    await writeStoredConfig({ password: encrypted('app-password'), passphrase: encrypted('phrase') })

    const safeStorage = createFakeSafeStorage()
    await createService('darwin', safeStorage).getConfig()

    assert.equal(safeStorage.calls, 2)
    assert.deepEqual(await readStoredSecrets(), {
      password: { encrypted: false, data: 'app-password' },
      passphrase: { encrypted: false, data: 'phrase' },
    })

    // The next start (e.g. after an update) doesn't touch the keychain
    const nextStart = createFakeSafeStorage()
    const config = await createService('darwin', nextStart).getConfig()
    assert.equal(nextStart.calls, 0)
    assert.equal(config.hasPassword, true)
    assert.equal(config.hasPassphrase, true)
  })

  it('keeps a secret it could not decrypt so a later start can retry', async () => {
    await writeStoredConfig({ password: encrypted('app-password'), passphrase: null })

    await createService('darwin', createFakeSafeStorage({ denied: true })).getConfig()

    assert.deepEqual(await readStoredSecrets(), { password: encrypted('app-password'), passphrase: null })
  })

  it('leaves encrypted secrets alone on Windows', async () => {
    await writeStoredConfig({ password: encrypted('app-password'), passphrase: null })

    const safeStorage = createFakeSafeStorage()
    await createService('win32', safeStorage).getConfig()

    assert.equal(safeStorage.calls, 0)
    assert.deepEqual((await readStoredSecrets()).password, encrypted('app-password'))
  })
})

describe('cloud sync backups', () => {
  const HISTORY = 'AppSync/freetube/history.json'
  let userDataPath
  let server
  let db
  let service

  beforeEach(async (context) => {
    userDataPath = await mkdtemp(join(tmpdir(), 'freetube-cloud-sync-test-'))
    server = createFakeWebDav()
    context.mock.method(globalThis, 'fetch', server.fetch)
    context.mock.method(console, 'error', () => {})

    db = Object.fromEntries(['settings', 'profiles', 'playlists', 'history', 'searchHistory'].map(name => [name, new Datastore({ inMemoryOnly: true })]))
    service = createCloudSyncService({
      userDataPath, safeStorage: createFakeSafeStorage(), db, onApplied: () => {}, onStatus: () => {}, platform: 'darwin',
    })
    await db.history.insertAsync(['v1', 'v2'].map((videoId, index) => ({ videoId, title: videoId, timeWatched: index + 1 })))
    await service.setConfig({ serverUrl: 'https://cloud.test/dav/', username: 'user', password: 'pass', enabled: true, intervalMinutes: 1440 })
    await service.syncNow()
  })

  afterEach(async () => {
    server.setBeforeRequest(null)
    await service.syncBeforeExit() // also stops the timer
    await rm(userDataPath, { recursive: true, force: true })
  })

  const ids = async () => (await db.history.findAsync({})).map(({ videoId }) => videoId).sort()

  async function wipe() {
    await db.history.removeAsync({}, { multi: true })
    await service.syncNow()
    assert.deepEqual(server.readJson(HISTORY).items, {})
  }

  it('previews and restores a backup, and the restore can be undone', async () => {
    const [backup] = await service.listBackups()
    assert.equal(backup.reason, 'first-sync')
    assert.deepEqual(backup.collections, ['history'])
    await wipe()

    const request = { id: backup.id, mode: 'missing', collections: ['history'] }
    assert.equal((await service.previewBackup(request)).history.added, 2)
    assert.deepEqual(await ids(), [])

    await service.restoreBackup(request)
    assert.deepEqual(await ids(), ['v1', 'v2'])
    assert.deepEqual(Object.keys(server.readJson(HISTORY).items).sort(), ['v1', 'v2'])

    const undo = (await service.listBackups()).find(({ reason }) => reason === 'before-restore')
    await service.restoreBackup({ id: undo.id, mode: 'exact', collections: ['history'] })
    assert.deepEqual(await ids(), [])
  })

  it('waits for a running sync', async () => {
    const [{ id }] = await service.listBackups()
    await wipe()
    const sync = service.syncNow()
    await service.restoreBackup({ id, mode: 'missing', collections: ['history'] })
    await sync
    assert.deepEqual(await ids(), ['v1', 'v2'])
  })

  it('restores nothing when the sync before it fails', async () => {
    const [{ id }] = await service.listBackups()
    await wipe()
    const manifest = server.readJson('AppSync/freetube/manifest.json')
    server.setBeforeRequest((method, path) => {
      if (method === 'GET' && path === HISTORY) {
        server.writeJson(HISTORY, { format: 'broken' })
      }
    })
    await assert.rejects(service.restoreBackup({ id, mode: 'missing', collections: ['history'] }), /Nothing was restored/)
    assert.deepEqual(await ids(), [])
    assert.deepEqual(server.readJson('AppSync/freetube/manifest.json'), manifest)
    assert.equal(service.getStatus().running, false)
  })

  it('refuses invalid requests, and restores while sync is off', async () => {
    const [{ id }] = await service.listBackups()
    await assert.rejects(service.restoreBackup({ id: '../x', mode: 'exact', collections: ['history'] }), /no longer exists/)
    await assert.rejects(service.restoreBackup({ id, mode: 'all', collections: ['history'] }), /Unknown restore mode/)
    await assert.rejects(service.restoreBackup({ id, mode: 'exact', collections: ['settings'] }), /Choose what to restore/)
    await service.setConfig({ enabled: false })
    await assert.rejects(service.restoreBackup({ id, mode: 'exact', collections: ['history'] }), /Turn on cloud sync/)
  })
})
