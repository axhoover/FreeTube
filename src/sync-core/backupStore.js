// Keeps older copies of each collection on this device, so that a sync problem
// can be rolled back. See "Backups and restores" in README.md.
//
// One gzipped JSON file per collection and backup. Everything needed to list
// and clean up backups is in the file name, so only the backup being restored
// has to be read:
//   <createdAt>-<asOf>-<reason>-<collection>.json.gz   (times in ms since 1970)

import { mkdir, open, readFile, readdir, rename, rm, stat } from 'fs/promises'
import { join } from 'path'
import { promisify } from 'util'
import { gunzip, gzip } from 'zlib'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

export const BACKUP_FORMAT = 'sync-core-backup/1'

const FILE_PATTERN = /^(\d{1,15})-(\d{1,15})-(daily|first-sync|before-removal|before-restore)-([a-zA-Z0-9_-]+)\.json\.gz$/

/** @type {BackupReason[]} */
const REASONS_BY_IMPORTANCE = ['before-restore', 'before-removal', 'first-sync', 'daily']

/**
 * How long after a backup of the same collection and reason the next automatic one is due.
 * Keeps a sync that fails or removes data again and again from filling the disk.
 */
const MIN_AGE_MS = {
  daily: DAY_MS,
  'first-sync': DAY_MS,
  'before-removal': HOUR_MS,
}

/**
 * Backups of a state that was synced hold the same data when their time is the same.
 * @param {BackupReason} reason
 */
function isSyncedState(reason) {
  return reason === 'daily' || reason === 'before-removal'
}

/**
 * @typedef {'daily' | 'first-sync' | 'before-removal' | 'before-restore'} BackupReason
 */

/**
 * @typedef {object} BackupFile
 * @property {string} fileName
 * @property {number} createdAt when the backup was made
 * @property {number} asOf when the data in it was current
 * @property {BackupReason} reason
 * @property {string} collection
 */

/**
 * @typedef {object} Backup the collections that were backed up during the same sync or restore
 * @property {string} id
 * @property {number} createdAt
 * @property {number} asOf
 * @property {BackupReason} reason the most notable one, if the collections have different reasons
 * @property {string[]} collections
 */

export class FileBackupStore {
  /**
   * @param {string} directory a directory used for nothing else
   * @param {object} options
   * @param {string} options.appId
   * @param {number} [options.maxAgeDays] older backups are deleted …
   * @param {number} [options.minCount] … except for this many of the newest ones of each collection
   * @param {() => number} [options.now]
   */
  constructor(directory, { appId, maxAgeDays = 14, minCount = 3, now = Date.now }) {
    this.directory = directory
    this.appId = appId
    this.maxAgeMs = maxAgeDays * DAY_MS
    this.minCount = minCount
    this.now = now
  }

  /**
   * @returns {Promise<BackupFile[]>} newest first
   */
  async listFiles() {
    let names
    try {
      names = await readdir(this.directory)
    } catch (error) {
      if (error.code === 'ENOENT') {
        return []
      }
      throw error
    }

    const files = []
    for (const fileName of names) {
      const match = FILE_PATTERN.exec(fileName)
      if (match) {
        files.push({
          fileName,
          createdAt: Number(match[1]),
          asOf: Number(match[2]),
          reason: /** @type {BackupReason} */ (match[3]),
          collection: match[4],
        })
      }
    }

    return files.sort((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * @returns {Promise<Backup[]>} newest first
   */
  async list() {
    /** @type {Map<string, Backup>} */
    const backups = new Map()

    for (const { createdAt, asOf, reason, collection } of await this.listFiles()) {
      const id = String(createdAt)
      const backup = backups.get(id)
      if (backup) {
        backup.asOf = Math.max(backup.asOf, asOf)
        backup.collections.push(collection)
        if (REASONS_BY_IMPORTANCE.indexOf(reason) < REASONS_BY_IMPORTANCE.indexOf(backup.reason)) {
          backup.reason = reason
        }
      } else {
        backups.set(id, { id, createdAt, asOf, reason, collections: [collection] })
      }
    }

    return [...backups.values()]
  }

  /**
   * Makes an automatic backup, unless a recent one makes it unnecessary.
   * @param {string} collection
   * @param {Record<string, any>} items
   * @param {{ reason: Exclude<BackupReason, 'before-restore'>, createdAt: number, asOf: number }} details
   * @returns {Promise<boolean>} whether a backup was made
   */
  async saveIfDue(collection, items, details) {
    const now = this.now()

    // Backups from the future (the clock was wrong) don't count as recent,
    // otherwise they would prevent new ones until that time comes.
    const unnecessary = (await this.listFiles()).some(file => file.collection === collection && (
      (isSyncedState(file.reason) && isSyncedState(details.reason) && file.asOf === details.asOf) ||
      (file.reason === details.reason && file.createdAt <= now && now - file.createdAt < MIN_AGE_MS[details.reason])
    ))

    if (unnecessary) {
      return false
    }

    await this.save(collection, items, details)
    return true
  }

  /**
   * @param {string} collection
   * @param {Record<string, any>} items
   * @param {{ reason: BackupReason, createdAt: number, asOf: number }} details
   */
  async save(collection, items, { reason, createdAt, asOf }) {
    const fileName = `${Math.floor(createdAt)}-${Math.floor(asOf)}-${reason}-${collection}.json.gz`
    if (!FILE_PATTERN.test(fileName)) {
      throw new Error(`Invalid backup name: ${fileName}`)
    }

    const content = await gzipAsync(JSON.stringify({ format: BACKUP_FORMAT, appId: this.appId, collection, createdAt, asOf, reason, items }))

    await mkdir(this.directory, { recursive: true })
    const target = join(this.directory, fileName)
    const temporary = `${target}.tmp`

    // Flushed before the rename, so a power cut can't leave an empty file under the final name
    const handle = await open(temporary, 'w', 0o600)
    try {
      await handle.writeFile(content)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, target)

    try {
      await this.cleanUp()
    } catch (error) {
      // The new backup is safe; old ones are cleaned up after the next one
      console.error('Could not delete old backups', error)
    }
  }

  async cleanUp() {
    const cutoff = this.now() - this.maxAgeMs

    /** @type {Record<string, number>} */
    const seen = {}
    for (const { fileName, collection, createdAt } of await this.listFiles()) {
      seen[collection] = (seen[collection] ?? 0) + 1
      if (seen[collection] > this.minCount && createdAt < cutoff) {
        await rm(join(this.directory, fileName), { force: true })
      }
    }

    // Left over when the app was killed while writing a backup
    for (const fileName of await readdir(this.directory)) {
      if (fileName.endsWith('.json.gz.tmp')) {
        const path = join(this.directory, fileName)
        const info = await stat(path).catch(() => null)
        if (info && Date.now() - info.mtimeMs > DAY_MS) {
          await rm(path, { force: true })
        }
      }
    }
  }

  /**
   * @param {string} id from `list()`
   * @param {string} collection
   * @returns {Promise<Record<string, any>>} the items
   */
  async read(id, collection) {
    const file = (await this.listFiles()).find(file => String(file.createdAt) === id && file.collection === collection)
    if (!file) {
      throw new Error(`This backup no longer exists (${collection})`)
    }

    let content
    try {
      content = JSON.parse((await gunzipAsync(await readFile(join(this.directory, file.fileName)))).toString('utf8'))
    } catch (error) {
      throw new Error(`This backup can't be read (${collection}): ${error.message}`, { cause: error })
    }

    const items = content?.items
    if (content?.format !== BACKUP_FORMAT || content.appId !== this.appId || content.collection !== collection ||
      typeof items !== 'object' || items === null || Array.isArray(items)) {
      throw new Error(`This backup has an unexpected format (${collection})`)
    }

    return items
  }
}
