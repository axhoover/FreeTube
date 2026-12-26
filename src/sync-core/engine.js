// App-agnostic sync engine.
//
// Remote layout (all paths relative to the configured remote folder):
//   manifest.json          - format version, app id, dataset id, encryption parameters
//   <collection>.json      - one file per collection (e.g. history.json)
//
// See README.md in this folder for the full protocol.

import { randomUUID } from 'crypto'
import { gunzip, gzip } from 'zlib'
import { promisify } from 'util'

import { createKdfParams, createKeyCheck, decrypt, deriveKeyCached, encrypt, verifyKeyCheck } from './crypto.js'
import { deepEqual, mergeMaps } from './merge.js'
import { addMissing, countChanges, isLargeRemoval } from './restore.js'
import { splitRemotePath } from './webdav.js'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

export const FORMAT = 'sync-core/1'
const MANIFEST_FILE = 'manifest.json'
const MAX_ATTEMPTS = 4

export class SyncError extends Error {
  /**
   * @param {string} message
   * @param {'passphrase-required' | 'wrong-passphrase' | 'encryption-mismatch' | 'wrong-app' | 'bad-data' | 'contention' | 'etag-rejected'} code
   */
  constructor(message, code) {
    super(message)
    this.name = 'SyncError'
    this.code = code
  }
}

/**
 * @typedef {object} MergeContext
 * @property {boolean} firstSync true when this device has no base for the collection, and on its first
 *   sync after another device restored a backup. In both cases the server should win ties.
 * @property {string} key
 */

/**
 * @typedef {object} CollectionAdapter
 * @property {string} name file name stem on the server, e.g. 'history'
 * @property {() => Promise<Record<string, any>>} readLocal
 *   Returns the current local items as a map of key -> item (JSON-safe, normalised).
 * @property {(changes: { upserts: any[], deletes: string[] }) => Promise<void>} applyLocal
 *   Writes merged changes to the local store.
 * @property {(base: any, local: any, remote: any, context: MergeContext) => any} mergeItem
 *   Resolves an item that both sides changed differently.
 * @property {(item: any, key: string) => boolean} isValidItem
 *   Rejects malformed items from the server before they reach the local store.
 * @property {(key: string) => boolean} [isUnmanagedKey]
 *   Keys this device doesn't sync (e.g. device-specific settings) but must not
 *   delete either. They are left on the server untouched and never merged.
 * @property {import('./restore.js').MemberList[]} [memberLists]
 *   Lists inside an item whose members are merged one by one. Needed to restore single members.
 */

/**
 * @typedef {object} CollectionResult
 * @property {string} name
 * @property {boolean} ok
 * @property {boolean} [uploaded] the server copy was updated
 * @property {number} [upserted] local items added or changed
 * @property {number} [deleted] local items removed
 * @property {string} [error]
 */

export class SyncEngine {
  /**
   * @param {object} options
   * @param {import('./webdav.js').WebDavClient} options.client
   * @param {string} options.remotePath e.g. 'AppSync/freetube'
   * @param {string} options.appId e.g. 'freetube'; stored in the manifest so two apps can't share a folder by accident
   * @param {CollectionAdapter[]} options.collections
   * @param {import('./stateStore.js').FileStateStore} options.stateStore
   * @param {import('./backupStore.js').FileBackupStore | null} [options.backupStore] keeps older copies on this device
   * @param {string | null} [options.passphrase] enables end-to-end encryption
   * @param {{ deviceId: string, deviceName: string }} options.device
   * @param {() => number} [options.now]
   */
  constructor({ client, remotePath, appId, collections, stateStore, backupStore = null, passphrase = null, device, now = Date.now }) {
    this.client = client
    this.root = splitRemotePath(remotePath)
    if (this.root.length === 0) {
      throw new SyncError('The remote folder must not be empty', 'bad-data')
    }
    this.appId = appId
    this.collections = collections
    this.stateStore = stateStore
    this.backupStore = backupStore
    this.passphrase = passphrase || null
    this.device = device
    this.now = now

    /** @type {Buffer | null} */
    this.key = null
    this.manifest = null
  }

  /**
   * @param {string} fileName
   */
  path(fileName) {
    return [...this.root, fileName]
  }

  /**
   * Runs one full sync of every collection. Collections are independent:
   * a failure in one is reported and the others still sync.
   * Errors that affect everything (network, auth, manifest) are thrown.
   * @returns {Promise<CollectionResult[]>}
   */
  async sync() {
    await this.loadOrCreateManifest()
    return await this.syncCollections(this.collections)
  }

  /**
   * Restores collections from a backup, on this device and on the server.
   * Other devices get the result with their next sync.
   *
   * Sync successfully right before this: changes that this device hasn't synced
   * yet are treated like those of any other device that didn't know of the restore.
   * @param {Record<string, Record<string, any>>} backups collection name -> items
   * @param {import('./restore.js').RestoreMode} mode
   * @returns {Promise<CollectionResult[]>}
   */
  async restore(backups, mode) {
    const collections = this.collections.filter(({ name }) => Object.hasOwn(backups, name))

    // Checks every backup before anything is changed
    /** @type {Map<string, (current: Record<string, any>) => Record<string, any>>} */
    const plans = new Map()
    for (const collection of collections) {
      const items = usableBackupItems(collection, backups[collection.name])
      plans.set(collection.name, current => planRestore(collection, items, current, mode))
    }

    await this.loadOrCreateManifest()

    // Before the data, so no device can get the restored data without the marker.
    // If the restore stops after this, the marker alone does no harm.
    await this.addRestoreMarkers(collections.map(({ name }) => name))

    return await this.syncCollections(collections, plans)
  }

  /**
   * @param {CollectionAdapter[]} collections
   * @param {Map<string, (current: Record<string, any>) => Record<string, any>>} [plans] for restores
   * @returns {Promise<CollectionResult[]>}
   */
  async syncCollections(collections, plans) {
    const startedAt = this.now()

    /** @type {CollectionResult[]} */
    const results = []

    for (const collection of collections) {
      try {
        results.push(await this.syncCollection(collection, startedAt, plans?.get(collection.name)))
      } catch (error) {
        // Connection-level problems will hit every collection the same way
        if (error?.name === 'WebDavError' && (error.kind === 'network' || error.kind === 'auth')) {
          throw error
        }
        results.push({ name: collection.name, ok: false, error: error?.message ?? String(error) })
      }
    }

    return results
  }

  /**
   * @returns {Promise<{ manifest: any, etag: string | null } | null>}
   */
  async fetchManifest() {
    const response = await this.client.get(this.path(MANIFEST_FILE))
    if (!response.found) {
      return null
    }

    try {
      return { manifest: JSON.parse(response.body.toString('utf8')), etag: response.etag }
    } catch {
      throw new SyncError('The manifest.json on the server is not valid JSON', 'bad-data')
    }
  }

  /**
   * Like `fetchManifest`, but fails if the folder was recreated since the manifest was first loaded.
   */
  async refetchManifest() {
    const existing = await this.fetchManifest()
    if (existing?.manifest?.format !== FORMAT || existing.manifest.datasetId !== this.manifest.datasetId) {
      throw new SyncError('The remote folder was reset during the sync, try again', 'contention')
    }
    return existing
  }

  /**
   * Records in the manifest that these collections are being restored.
   * @param {string[]} names
   */
  async addRestoreMarkers(names) {
    const marker = { id: randomUUID(), at: new Date(this.now()).toISOString() }

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { manifest, etag } = await this.refetchManifest()

      const updated = {
        ...manifest,
        restores: {
          ...(isPlainObject(manifest.restores) ? manifest.restores : {}),
          ...Object.fromEntries(names.map(name => [name, marker])),
        },
      }

      const { written } = await this.client.put(this.path(MANIFEST_FILE), JSON.stringify(updated, null, 2), { ifMatch: etag })
      if (written) {
        this.manifest = updated
        return
      }
    }

    throw new SyncError('Could not update the manifest on the server, try again', 'contention')
  }

  /**
   * @param {string} name
   * @returns {string | null} the last restore of the collection
   */
  restoreId(name) {
    const restores = this.manifest.restores
    const id = isPlainObject(restores) && Object.hasOwn(restores, name) ? restores[name]?.id : null
    return typeof id === 'string' ? id : null
  }

  async loadOrCreateManifest() {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const existing = await this.fetchManifest()

      if (existing) {
        await this.useManifest(existing.manifest)
        return
      }

      // First device to use this folder: create it
      await this.client.ensureDirectory(this.root)

      const manifest = {
        format: FORMAT,
        appId: this.appId,
        datasetId: randomUUID(),
        createdAt: new Date(this.now()).toISOString(),
        createdBy: this.device.deviceName,
        encryption: null,
      }

      if (this.passphrase) {
        const kdf = createKdfParams()
        const key = await deriveKeyCached(this.passphrase, kdf)
        manifest.encryption = { kdf, keyCheck: createKeyCheck(key, manifest.datasetId) }
      }

      const { written } = await this.client.put(this.path(MANIFEST_FILE), JSON.stringify(manifest, null, 2), { ifNoneMatch: true })

      // If another device created it at the same moment, loop and use theirs
      if (written) {
        await this.useManifest(manifest)
        return
      }
    }

    throw new SyncError('Could not create the manifest on the server', 'contention')
  }

  /**
   * @param {any} manifest
   */
  async useManifest(manifest) {
    if (manifest?.format !== FORMAT || typeof manifest.datasetId !== 'string' || manifest.datasetId.length === 0) {
      throw new SyncError(`The remote folder contains data in an unsupported format (${manifest?.format})`, 'bad-data')
    }

    if (manifest.appId !== this.appId) {
      throw new SyncError(`The remote folder is used by another app ("${manifest.appId}"). Choose a different folder.`, 'wrong-app')
    }

    if (manifest.encryption) {
      if (!this.passphrase) {
        throw new SyncError('The data on the server is encrypted. Enter the encryption passphrase.', 'passphrase-required')
      }

      const key = await deriveKeyCached(this.passphrase, manifest.encryption.kdf)
      if (!verifyKeyCheck(key, manifest.encryption.keyCheck, manifest.datasetId)) {
        throw new SyncError('The encryption passphrase is wrong.', 'wrong-passphrase')
      }

      this.key = key
    } else {
      if (this.passphrase) {
        throw new SyncError('The data on the server is not encrypted. Remove the passphrase, or choose a new remote folder to start an encrypted one.', 'encryption-mismatch')
      }

      this.key = null
    }

    this.manifest = manifest
  }

  /**
   * @param {string} name
   * @returns {Promise<{ exists: false } | { exists: true, etag: string | null, items: Record<string, any> }>}
   */
  async fetchCollection(name) {
    const response = await this.client.get(this.path(`${name}.json`))
    if (!response.found) {
      return { exists: false }
    }

    let document
    try {
      document = JSON.parse(response.body.toString('utf8'))
    } catch {
      throw new SyncError(`${name}.json on the server is not valid JSON`, 'bad-data')
    }

    if (document?.format !== FORMAT) {
      throw new SyncError(`${name}.json on the server has an unsupported format`, 'bad-data')
    }

    // Left over from a previous dataset (the folder was reset): its contents
    // must not be merged, but we still need its ETag to replace it.
    if (document.datasetId !== this.manifest.datasetId) {
      return { exists: true, etag: response.etag, items: {}, stale: true }
    }

    let payload
    if (this.key) {
      if (!document.encrypted) {
        throw new SyncError(`${name}.json on the server is not encrypted, but the manifest says it should be`, 'bad-data')
      }
      const compressed = decrypt(this.key, document.encrypted, this.associatedData(name))
      payload = JSON.parse((await gunzipAsync(compressed)).toString('utf8'))
    } else {
      if (document.encrypted) {
        throw new SyncError(`${name}.json on the server is encrypted, but the manifest says it shouldn't be`, 'bad-data')
      }
      payload = document
    }

    const items = payload?.items
    if (typeof items !== 'object' || items === null || Array.isArray(items)) {
      throw new SyncError(`${name}.json on the server has no items`, 'bad-data')
    }

    return { exists: true, etag: response.etag, items }
  }

  /**
   * @param {string} name
   */
  associatedData(name) {
    return `${FORMAT}:${this.manifest.datasetId}:${name}`
  }

  /**
   * @param {string} name
   * @param {Record<string, any>} items
   */
  async serializeCollection(name, items) {
    const payload = {
      updatedAt: new Date(this.now()).toISOString(),
      updatedBy: this.device.deviceName,
      items,
    }

    if (this.key) {
      const compressed = await gzipAsync(Buffer.from(JSON.stringify(payload), 'utf8'))
      return JSON.stringify({
        format: FORMAT,
        datasetId: this.manifest.datasetId,
        collection: name,
        encrypted: encrypt(this.key, compressed, this.associatedData(name)),
      })
    }

    return JSON.stringify({
      format: FORMAT,
      datasetId: this.manifest.datasetId,
      collection: name,
      ...payload,
    })
  }

  /**
   * Makes a backup of what this sync is about to replace, when one is due.
   * @param {CollectionAdapter} collection
   * @param {number} startedAt
   * @param {import('./stateStore.js').Base | undefined} base
   * @param {Record<string, any>} local
   * @param {Record<string, any>} merged
   */
  async backUp({ name, memberLists }, startedAt, base, local, merged) {
    if (!this.backupStore) {
      return
    }

    try {
      if (base === undefined) {
        if (Object.keys(local).length > 0) {
          await this.backupStore.saveIfDue(name, local, { reason: 'first-sync', createdAt: startedAt, asOf: startedAt })
        }
      } else {
        // The base rather than the local data, which may be what went wrong
        const reason = isLargeRemoval(base.items, merged, memberLists) ? 'before-removal' : 'daily'
        await this.backupStore.saveIfDue(name, base.items, { reason, createdAt: startedAt, asOf: base.savedAt })
      }
    } catch (error) {
      // Not being able to make a backup shouldn't stop devices from syncing
      console.error(`Could not back up ${name}`, error)
    }
  }

  /**
   * @param {CollectionAdapter} collection
   * @param {number} startedAt
   * @param {(current: Record<string, any>) => Record<string, any>} [plan] for a restore: turns the current items into the restored ones
   * @returns {Promise<CollectionResult>}
   */
  async syncCollection(collection, startedAt, plan) {
    const { name } = collection
    const datasetId = this.manifest.datasetId

    /** ETag sent with the previous, rejected upload */
    let rejectedEtag = null

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const local = await collection.readLocal()
      const remote = await this.fetchCollection(name)

      // The upload was refused as "changed since you read it", yet the file
      // still has the same ETag: the server rejects its own ETags, and retrying
      // can't help. Say so instead of blaming other devices.
      if (rejectedEtag !== null && remote.exists && remote.etag === rejectedEtag) {
        throw new SyncError(
          `${name}: the server rejected the upload (HTTP 412) although ${name}.json hadn't changed. ` +
          'A proxy or compression on the server is probably altering ETags.',
          'etag-rejected'
        )
      }

      /** @type {Record<string, any>} */
      const remoteItems = {}
      /** @type {Record<string, any>} */
      const unmanaged = {}
      for (const [key, item] of Object.entries(remote.exists ? remote.items : {})) {
        if (collection.isUnmanagedKey?.(key)) {
          unmanaged[key] = item
        } else if (collection.isValidItem(item, key)) {
          remoteItems[key] = item
        } else {
          throw new SyncError(`${name}.json on the server contains an invalid item (${key}); nothing was changed`, 'bad-data')
        }
      }

      for (const key of Object.keys(local)) {
        if (collection.isUnmanagedKey?.(key)) {
          throw new Error(`${name}: readLocal returned the unmanaged key ${key}`)
        }
      }

      // A missing (or stale) remote file means the server copy was reset, not
      // that every item was deleted, so merge as if this were the first sync.
      /** @type {import('./stateStore.js').Base | undefined} */
      let base
      if (remote.exists && !remote.stale) {
        base = await this.stateStore.loadBase(datasetId, name)
      }

      const firstSync = base === undefined

      // Another device may have started a restore after the manifest was loaded. It writes its marker
      // before the data, so reading the manifest again now, after the data, can't miss it.
      // Not needed when nothing has changed anywhere, as in most syncs.
      if (firstSync || !deepEqual(local, base.items) || !deepEqual(remoteItems, base.items)) {
        this.manifest = (await this.refetchManifest()).manifest
      }

      // The first sync since the collection was restored on another device: what was deleted here before
      // that must not be deleted again. New and changed items still count.
      const restoreId = this.restoreId(name)
      const restoredElsewhere = !firstSync && restoreId !== base.restoreId
      const mergeLocal = restoredElsewhere ? addMissing(base.items, local, collection.memberLists) : local

      let merged = mergeMaps(base?.items, mergeLocal, remoteItems,
        (b, l, r, key) => collection.mergeItem(b, l, r, { firstSync: firstSync || restoredElsewhere, key }))

      if (plan) {
        merged = plan(merged)
      } else {
        await this.backUp(collection, startedAt, base, local, merged)
      }

      const needsUpload = !remote.exists || remote.stale || !deepEqual(merged, remoteItems)
      if (needsUpload) {
        const body = await this.serializeCollection(name, { ...merged, ...unmanaged })
        const conditions = remote.exists ? { ifMatch: remote.etag } : { ifNoneMatch: true }
        const { written } = await this.client.put(this.path(`${name}.json`), body, conditions)

        if (!written) {
          // Another device wrote in between: start over with fresh data
          rejectedEtag = remote.exists ? remote.etag : null
          continue
        }
      }

      const upserts = []
      for (const [key, item] of Object.entries(merged)) {
        if (!deepEqual(item, local[key])) {
          upserts.push(item)
        }
      }

      const deletes = Object.keys(local).filter(key => !Object.hasOwn(merged, key))

      if (upserts.length > 0 || deletes.length > 0) {
        await collection.applyLocal({ upserts, deletes })
      }

      // Saved last: if anything above fails, the next sync redoes the merge
      // from the previous base, which is always safe.
      await this.stateStore.saveBase(datasetId, name, { items: merged, savedAt: this.now(), restoreId })

      return { name, ok: true, uploaded: needsUpload, upserted: upserts.length, deleted: deletes.length }
    }

    throw new SyncError(`${name}: the server copy kept changing during sync, try again`, 'contention')
  }
}

/**
 * @param {any} value
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * @param {CollectionAdapter} collection
 * @param {Record<string, any>} items
 */
function usableBackupItems(collection, items) {
  // A key may have become device-specific since the backup was made
  const managed = Object.entries(items).filter(([key]) => !collection.isUnmanagedKey?.(key))

  for (const [key, item] of managed) {
    if (!collection.isValidItem(item, key)) {
      throw new SyncError(`The backup of ${collection.name} contains an invalid item (${key}); nothing was changed`, 'bad-data')
    }
  }

  return Object.fromEntries(managed)
}

/**
 * @param {CollectionAdapter} collection
 * @param {Record<string, any>} backup
 * @param {Record<string, any>} current
 * @param {import('./restore.js').RestoreMode} mode
 */
function planRestore(collection, backup, current, mode) {
  switch (mode) {
    case 'missing':
      return addMissing(backup, current, collection.memberLists)
    case 'exact':
      return backup
    default:
      throw new Error(`Unknown restore mode: ${mode}`)
  }
}

/**
 * What restoring a backup would change on this device, without changing anything.
 * @param {CollectionAdapter} collection
 * @param {Record<string, any>} backup
 * @param {import('./restore.js').RestoreMode} mode
 */
export async function previewRestore(collection, backup, mode) {
  const local = await collection.readLocal()
  const restored = planRestore(collection, usableBackupItems(collection, backup), local, mode)
  return countChanges(local, restored, collection.memberLists)
}
