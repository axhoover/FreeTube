// Runs cloud sync in the Electron main process: stores the configuration,
// schedules syncs (startup, interval, exit, on demand) and reports status.
//
// Everything app-specific is injected, so this file has no knowledge of
// windows or IPC; see src/main/index.js for the wiring.

import { createHash, randomUUID } from 'crypto'
import { mkdir, readFile, rename, writeFile } from 'fs/promises'
import { hostname } from 'os'
import { join } from 'path'

import { FileBackupStore, FileStateStore, SyncEngine, WebDavClient, previewRestore, splitRemotePath } from '../../sync-core/index.js'
import { COLLECTION_NAMES, createFreeTubeCollections } from './collections.js'

const APP_ID = 'freetube'
const CONFIG_VERSION = 1
const MIN_INTERVAL_MINUTES = 1
const MAX_INTERVAL_MINUTES = 24 * 60
const EXIT_SYNC_TIMEOUT_MS = 15_000

/**
 * @typedef {object} PublicConfig what the renderer sees (never contains secrets)
 * @property {boolean} enabled
 * @property {string} serverUrl
 * @property {string} username
 * @property {string} remoteFolder
 * @property {number} intervalMinutes
 * @property {Record<string, boolean>} collections
 * @property {boolean} hasPassword
 * @property {boolean} hasPassphrase
 * @property {boolean} secretsEncrypted true when secrets are protected by the OS keychain
 * @property {boolean} keychainSkipped true when secrets are stored unencrypted on purpose (macOS, see usesSafeStorage)
 * @property {string} deviceName
 */

/**
 * @typedef {object} SyncStatus
 * @property {boolean} running
 * @property {number | null} lastSyncAt
 * @property {'never' | 'ok' | 'partial' | 'error'} lastOutcome
 * @property {string | null} lastError
 * @property {{ name: string, ok: boolean, error?: string }[]} lastCollections
 */

/**
 * @typedef {object} RestoreRequest
 * @property {string} id a backup from `listBackups()`
 * @property {'missing' | 'exact'} mode see RestoreMode in src/sync-core/restore.js
 * @property {string[]} collections
 */

function defaultConfig() {
  return {
    version: CONFIG_VERSION,
    enabled: false,
    serverUrl: '',
    username: '',
    remoteFolder: `AppSync/${APP_ID}`,
    intervalMinutes: 5,
    collections: {
      settings: true,
      profiles: true,
      playlists: true,
      history: true,
      searchHistory: false,
    },
    secrets: {
      password: null,
      passphrase: null,
    },
    deviceId: randomUUID(),
    deviceName: hostname(),
  }
}

/**
 * Whether secrets should be encrypted with Electron's safeStorage on this platform.
 *
 * Not on macOS: safeStorage keeps its key in the login keychain ("FreeTube Safe Storage"),
 * and the keychain lets an app in by its partition ID. For an app that is not signed with an
 * Apple-issued certificate (the fork's builds are ad-hoc signed, and a self-signed certificate
 * has no Team ID either) that ID is the app's code hash, which changes with every build.
 * So every update would ask for the keychain password again, even after "Always Allow".
 * On macOS the secrets are therefore stored like on Linux without a keyring: in the config
 * file, which only this user can read.
 * @param {NodeJS.Platform} platform
 */
export function usesSafeStorage(platform) {
  return platform !== 'darwin'
}

/**
 * @param {object} options
 * @param {string} options.userDataPath
 * @param {Pick<Electron.SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>} options.safeStorage
 * @param {typeof import('../../datastores/index')} options.db
 * @param {(collection: string, changes: { upserts: any[], deletes: string[] }) => Promise<void> | void} options.onApplied
 * @param {(status: SyncStatus) => void} options.onStatus
 * @param {NodeJS.Platform} [options.platform]
 */
export function createCloudSyncService({ userDataPath, safeStorage, db, onApplied, onStatus, platform = process.platform }) {
  const directory = join(userDataPath, 'cloud-sync')
  const configPath = join(directory, 'config.json')
  const keychainSkipped = !usesSafeStorage(platform)

  const backupStore = new FileBackupStore(join(directory, 'backups'), { appId: APP_ID })

  let config = null
  let intervalHandle = null
  let startupSyncRequested = false

  /** @type {Promise<void> | null} */
  let currentSync = null

  /** @type {SyncStatus} */
  const status = {
    running: false,
    lastSyncAt: null,
    lastOutcome: 'never',
    lastError: null,
    lastCollections: [],
  }

  // ---------- configuration ----------

  async function loadConfig() {
    if (config) {
      return config
    }

    let stored = null
    try {
      stored = JSON.parse(await readFile(configPath, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error('Cloud sync: could not read the config, using defaults', error)
      }
    }

    const defaults = defaultConfig()
    config = {
      ...defaults,
      ...stored,
      collections: { ...defaults.collections, ...stored?.collections },
      secrets: { ...defaults.secrets, ...stored?.secrets },
    }

    if (!stored) {
      // Persist the generated device id
      await saveConfig()
    } else if (keychainSkipped) {
      await moveSecretsOutOfKeychain()
    }

    return config
  }

  /**
   * Secrets saved by older builds on macOS are encrypted with the keychain key.
   * Decrypting them asks for the keychain password one last time; afterwards they are
   * stored unencrypted and the keychain is no longer used.
   * A secret that can't be decrypted (e.g. "Deny" was clicked) is left as it is,
   * so the next start can try again, and entering it again in the settings replaces it.
   */
  async function moveSecretsOutOfKeychain() {
    let changed = false

    for (const name of ['password', 'passphrase']) {
      const secret = config.secrets[name]
      if (secret?.encrypted) {
        const value = revealSecret(secret)
        if (value !== null) {
          config.secrets[name] = { encrypted: false, data: value }
          changed = true
        }
      }
    }

    if (changed) {
      await saveConfig()
    }
  }

  function canEncrypt() {
    return !keychainSkipped && safeStorage.isEncryptionAvailable()
  }

  async function saveConfig() {
    await mkdir(directory, { recursive: true })
    const temporary = `${configPath}.tmp`
    await writeFile(temporary, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, configPath)
  }

  /**
   * @param {string} value
   */
  function protectSecret(value) {
    if (canEncrypt()) {
      return { encrypted: true, data: safeStorage.encryptString(value).toString('base64') }
    }

    // macOS (see usesSafeStorage) or Linux without a keyring: the config file is only readable by this user
    return { encrypted: false, data: value }
  }

  /**
   * @param {{ encrypted: boolean, data: string } | null} secret
   * @returns {string | null}
   */
  function revealSecret(secret) {
    if (!secret) {
      return null
    }

    if (!secret.encrypted) {
      return secret.data
    }

    try {
      return safeStorage.decryptString(Buffer.from(secret.data, 'base64'))
    } catch (error) {
      console.error('Cloud sync: could not decrypt a stored secret', error)
      return null
    }
  }

  /**
   * @returns {PublicConfig}
   */
  function toPublicConfig() {
    return {
      enabled: config.enabled,
      serverUrl: config.serverUrl,
      username: config.username,
      remoteFolder: config.remoteFolder,
      intervalMinutes: config.intervalMinutes,
      collections: { ...config.collections },
      hasPassword: config.secrets.password !== null,
      hasPassphrase: config.secrets.passphrase !== null,
      secretsEncrypted: canEncrypt(),
      keychainSkipped,
      deviceName: config.deviceName,
    }
  }

  async function getConfig() {
    await loadConfig()
    return toPublicConfig()
  }

  /**
   * Validates and applies a partial update from the settings page.
   * `password` / `passphrase`: undefined keeps the stored value, '' removes it.
   * @param {Partial<PublicConfig> & { password?: string, passphrase?: string }} update
   */
  async function setConfig(update) {
    await loadConfig()

    const next = structuredClone(config)

    if (update.serverUrl !== undefined) {
      next.serverUrl = String(update.serverUrl).trim()
      if (next.serverUrl !== '') {
        // Throws a readable error for bad URLs
        // eslint-disable-next-line no-new
        new WebDavClient({ baseUrl: next.serverUrl })
      }
    }

    if (update.username !== undefined) {
      next.username = String(update.username).trim()
    }

    if (update.remoteFolder !== undefined) {
      const segments = splitRemotePath(update.remoteFolder)
      if (segments.length === 0) {
        throw new Error('The remote folder must not be empty')
      }
      next.remoteFolder = segments.join('/')
    }

    if (update.intervalMinutes !== undefined) {
      const minutes = Math.round(Number(update.intervalMinutes))
      if (!Number.isFinite(minutes)) {
        throw new Error('The sync interval must be a number')
      }
      next.intervalMinutes = Math.min(MAX_INTERVAL_MINUTES, Math.max(MIN_INTERVAL_MINUTES, minutes))
    }

    if (update.collections !== undefined) {
      for (const name of COLLECTION_NAMES) {
        if (typeof update.collections[name] === 'boolean') {
          next.collections[name] = update.collections[name]
        }
      }
    }

    if (update.deviceName !== undefined) {
      next.deviceName = String(update.deviceName).trim() || hostname()
    }

    if (typeof update.password === 'string') {
      next.secrets.password = update.password === '' ? null : protectSecret(update.password)
    }

    if (typeof update.passphrase === 'string') {
      next.secrets.passphrase = update.passphrase === '' ? null : protectSecret(update.passphrase)
    }

    if (update.enabled !== undefined) {
      next.enabled = update.enabled === true
    }

    if (next.enabled && next.serverUrl === '') {
      throw new Error('Enter the server URL before turning sync on')
    }

    const wasEnabled = config.enabled
    config = next
    await saveConfig()

    reschedule()

    if (config.enabled && !wasEnabled) {
      syncNow().catch(() => {})
    }

    return toPublicConfig()
  }

  // ---------- syncing ----------

  /**
   * One folder of base snapshots per server + account + remote folder, so
   * switching servers never merges against the wrong base.
   */
  function stateDirectory() {
    const target = JSON.stringify([config.serverUrl, config.username, config.remoteFolder])
    const id = createHash('sha256').update(target).digest('hex').slice(0, 16)
    return join(directory, 'state', id)
  }

  function createClient(serverUrl = config.serverUrl, username = config.username, password = revealSecret(config.secrets.password) ?? '') {
    return new WebDavClient({ baseUrl: serverUrl, username, password })
  }

  function createCollections() {
    return createFreeTubeCollections({ db, onApplied, enabled: config.collections })
  }

  function createEngine() {
    return new SyncEngine({
      client: createClient(),
      remotePath: config.remoteFolder,
      appId: APP_ID,
      collections: createCollections(),
      stateStore: new FileStateStore(stateDirectory()),
      backupStore,
      passphrase: revealSecret(config.secrets.passphrase),
      device: { deviceId: config.deviceId, deviceName: config.deviceName },
    })
  }

  function isConfigured() {
    return config.enabled && config.serverUrl !== ''
  }

  /**
   * Runs a sync or restore and keeps the status up to date.
   * @param {() => Promise<import('../../sync-core/engine.js').CollectionResult[]>} action
   */
  async function runWithStatus(action) {
    status.running = true
    onStatus({ ...status })

    try {
      const results = await action()
      const failed = results.filter(result => !result.ok)

      status.lastOutcome = failed.length === 0 ? 'ok' : 'partial'
      status.lastError = failed.length === 0 ? null : failed.map(result => `${result.name}: ${result.error}`).join('\n')
      status.lastCollections = results.map(({ name, ok, error }) => ({ name, ok, error }))

      if (failed.length > 0) {
        console.error('Cloud sync: some collections failed', failed)
      }
    } catch (error) {
      status.lastOutcome = 'error'
      status.lastError = error?.message ?? String(error)
      status.lastCollections = []
      console.error('Cloud sync failed', error)
      throw error
    } finally {
      status.running = false
      status.lastSyncAt = Date.now()
      onStatus({ ...status })
    }
  }

  /**
   * Starts a sync, or joins the one already running.
   * Rejects with the error when the whole sync fails.
   */
  function syncNow() {
    if (currentSync) {
      return currentSync
    }

    currentSync = (async () => {
      await loadConfig()

      if (isConfigured()) {
        await runWithStatus(() => createEngine().sync())
      }
    })().finally(() => {
      currentSync = null
    })

    return currentSync
  }

  // ---------- backups ----------

  /**
   * The backups that have something to restore with the current settings, newest first.
   */
  async function listBackups() {
    await loadConfig()

    const backups = await backupStore.list()
    return backups
      .map(backup => ({ ...backup, collections: COLLECTION_NAMES.filter(name => config.collections[name] && backup.collections.includes(name)) }))
      .filter(backup => backup.collections.length > 0)
  }

  /**
   * Checks a request from the settings page and reads the backup.
   * @param {RestoreRequest} request
   */
  async function loadBackup(request) {
    const backup = (await listBackups()).find(({ id }) => id === request?.id)
    if (!backup) {
      throw new Error('This backup no longer exists')
    }

    if (request.mode !== 'missing' && request.mode !== 'exact') {
      throw new Error('Unknown restore mode')
    }

    const names = Array.isArray(request.collections) ? backup.collections.filter(name => request.collections.includes(name)) : []
    if (names.length === 0) {
      throw new Error('Choose what to restore')
    }

    /** @type {Record<string, Record<string, any>>} */
    const items = {}
    for (const name of names) {
      items[name] = await backupStore.read(backup.id, name)
    }
    return items
  }

  /**
   * What restoring would change on this computer. Changes nothing.
   * @param {RestoreRequest} request
   * @returns {Promise<Record<string, import('../../sync-core/restore.js').Changes>>} by collection
   */
  async function previewBackup(request) {
    const backups = await loadBackup(request)

    /** @type {Record<string, import('../../sync-core/restore.js').Changes>} */
    const previews = {}
    for (const collection of createCollections()) {
      if (Object.hasOwn(backups, collection.name)) {
        previews[collection.name] = await previewRestore(collection, backups[collection.name], request.mode)
      }
    }
    return previews
  }

  /**
   * Restores a backup on this computer and the server; other devices follow with their next sync.
   * Rejects if anything could not be restored.
   * @param {RestoreRequest} request
   */
  async function restoreBackup(request) {
    // Read first: the sync below may make a new backup and delete an old one
    const backups = await loadBackup(request)
    const names = Object.keys(backups)

    // Never at the same time as a sync. Another one may start while waiting, hence the loop.
    // eslint-disable-next-line no-unmodified-loop-condition -- modified by syncNow
    while (currentSync) {
      await currentSync.catch(() => {})
    }

    if (!isConfigured()) {
      throw new Error('Turn on cloud sync before restoring a backup')
    }

    currentSync = runWithStatus(async () => {
      const engine = createEngine()

      const syncResults = await engine.sync()
      const failed = syncResults.filter(result => names.includes(result.name) && !result.ok)
      if (failed.length > 0 || names.some(name => !syncResults.some(result => result.name === name))) {
        throw new Error(['Nothing was restored, because syncing failed.', ...failed.map(({ name, error }) => `${name}: ${error}`)].join('\n'))
      }

      // So the restore itself can be undone. If this fails, nothing is restored.
      const createdAt = Date.now()
      for (const collection of engine.collections) {
        if (names.includes(collection.name)) {
          await backupStore.save(collection.name, await collection.readLocal(), { reason: 'before-restore', createdAt, asOf: createdAt })
        }
      }

      const restoreResults = await engine.restore(backups, request.mode)
      return syncResults.map(result => restoreResults.find(({ name }) => name === result.name) ?? result)
    }).finally(() => {
      currentSync = null
    })

    await currentSync

    const failed = status.lastCollections.filter(({ name, ok }) => names.includes(name) && !ok)
    if (failed.length > 0) {
      throw new Error(['Not everything was restored.', ...failed.map(({ name, error }) => `${name}: ${error}`)].join('\n'))
    }
  }

  function reschedule() {
    if (intervalHandle) {
      clearInterval(intervalHandle)
      intervalHandle = null
    }

    if (config?.enabled) {
      intervalHandle = setInterval(() => {
        syncNow().catch(() => {})
      }, config.intervalMinutes * 60_000)
    }
  }

  /**
   * Called when a window has loaded its data and is listening for changes,
   * so that the first sync's changes show up in it. Only the first call syncs.
   */
  async function handleRendererReady() {
    await loadConfig()
    reschedule()

    if (!startupSyncRequested) {
      startupSyncRequested = true
      syncNow().catch(() => {})
    }
  }

  /**
   * Final sync before the app quits. Waits for a running sync, then syncs once
   * more to include the latest changes. Never takes longer than the timeout.
   */
  async function syncBeforeExit() {
    if (intervalHandle) {
      clearInterval(intervalHandle)
      intervalHandle = null
    }

    await loadConfig().catch(() => {})
    if (!config?.enabled) {
      return
    }

    let timeout
    const timedOut = new Promise(resolve => {
      timeout = setTimeout(resolve, EXIT_SYNC_TIMEOUT_MS)
    })

    const sync = (async () => {
      await currentSync?.catch(() => {})
      await syncNow().catch(() => {})
    })()

    await Promise.race([sync, timedOut])
    clearTimeout(timeout)
  }

  /**
   * Checks the connection settings from the settings page without saving them.
   * @param {{ serverUrl: string, username: string, password?: string, remoteFolder: string }} candidate
   *   `password` undefined means "use the stored password"
   */
  async function testConnection(candidate) {
    await loadConfig()

    const password = typeof candidate.password === 'string' ? candidate.password : (revealSecret(config.secrets.password) ?? '')
    const client = createClient(String(candidate.serverUrl).trim(), String(candidate.username).trim(), password)
    await client.testConnection()

    const segments = splitRemotePath(candidate.remoteFolder)
    const manifest = await client.get([...segments, 'manifest.json'])

    if (!manifest.found) {
      return { folderExists: false, encrypted: false, appId: null }
    }

    let parsed = null
    try {
      parsed = JSON.parse(manifest.body.toString('utf8'))
    } catch {}

    return { folderExists: true, encrypted: !!parsed?.encryption, appId: parsed?.appId ?? null }
  }

  function getStatus() {
    return { ...status }
  }

  return {
    getConfig,
    setConfig,
    getStatus,
    syncNow,
    testConnection,
    listBackups,
    previewBackup,
    restoreBackup,
    handleRendererReady,
    syncBeforeExit,
  }
}
