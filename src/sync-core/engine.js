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
 * @property {boolean} firstSync true when this device has no base for the collection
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
   * @param {string | null} [options.passphrase] enables end-to-end encryption
   * @param {{ deviceId: string, deviceName: string }} options.device
   * @param {() => number} [options.now]
   */
  constructor({ client, remotePath, appId, collections, stateStore, passphrase = null, device, now = Date.now }) {
    this.client = client
    this.root = splitRemotePath(remotePath)
    if (this.root.length === 0) {
      throw new SyncError('The remote folder must not be empty', 'bad-data')
    }
    this.appId = appId
    this.collections = collections
    this.stateStore = stateStore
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

    /** @type {CollectionResult[]} */
    const results = []

    for (const collection of this.collections) {
      try {
        results.push(await this.syncCollection(collection))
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

  async loadOrCreateManifest() {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const existing = await this.client.get(this.path(MANIFEST_FILE))

      if (existing.found) {
        let manifest
        try {
          manifest = JSON.parse(existing.body.toString('utf8'))
        } catch {
          throw new SyncError('The manifest.json on the server is not valid JSON', 'bad-data')
        }

        await this.useManifest(manifest)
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
   * @param {CollectionAdapter} collection
   * @returns {Promise<CollectionResult>}
   */
  async syncCollection(collection) {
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
      let base
      if (remote.exists && !remote.stale) {
        base = await this.stateStore.loadBase(datasetId, name)
      }

      const firstSync = base === undefined
      const merged = mergeMaps(base, local, remoteItems, (b, l, r, key) => collection.mergeItem(b, l, r, { firstSync, key }))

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
      await this.stateStore.saveBase(datasetId, name, merged)

      return { name, ok: true, uploaded: needsUpload, upserted: upserts.length, deleted: deletes.length }
    }

    throw new SyncError(`${name}: the server copy kept changing during sync, try again`, 'contention')
  }
}
