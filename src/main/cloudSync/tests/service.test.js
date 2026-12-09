// Where the cloud sync service keeps the WebDAV password and the passphrase.

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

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
