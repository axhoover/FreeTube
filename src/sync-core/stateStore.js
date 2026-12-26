// Persists the "base" snapshot of each collection: the state that this
// device and the server agreed on at the end of the last successful sync.
// The three-way merge needs it to tell "deleted here" apart from "added there".

import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises'
import { join } from 'path'

const META_FILE = 'meta.json'

/**
 * @typedef {object} Base
 * @property {Record<string, any>} items
 * @property {number} savedAt when this device and the server agreed on the items
 * @property {string | null} restoreId the last restore of this collection that the items include
 */

export class FileStateStore {
  /**
   * @param {string} directory a directory dedicated to one sync target
   */
  constructor(directory) {
    this.directory = directory
  }

  /**
   * @param {string} name
   */
  static collectionFile(name) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
      throw new Error(`Invalid collection name: ${name}`)
    }
    return `collection-${name}.json`
  }

  /**
   * @param {string} fileName
   */
  async readJson(fileName) {
    try {
      return JSON.parse(await readFile(join(this.directory, fileName), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') {
        return undefined
      }
      // A corrupt base is not fatal: the next sync just behaves like a first sync
      if (error instanceof SyntaxError) {
        return undefined
      }
      throw error
    }
  }

  /**
   * Write to a temporary file first and rename it over the target, so a crash
   * mid-write never leaves a truncated file behind.
   * @param {string} fileName
   * @param {any} value
   */
  async writeJson(fileName, value) {
    await mkdir(this.directory, { recursive: true })
    const target = join(this.directory, fileName)
    const temporary = `${target}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(value), 'utf8')
    await rename(temporary, target)
  }

  /**
   * @param {string} datasetId
   * @param {string} name
   * @returns {Promise<Base | undefined>}
   */
  async loadBase(datasetId, name) {
    const meta = await this.readJson(META_FILE)
    if (meta?.datasetId !== datasetId) {
      return undefined
    }

    const stored = await this.readJson(FileStateStore.collectionFile(name))
    if (stored?.datasetId !== datasetId || typeof stored.items !== 'object' || stored.items === null) {
      return undefined
    }

    let savedAt = stored.savedAt
    if (typeof savedAt !== 'number') {
      // Saved by a version that didn't record the time
      savedAt = (await stat(join(this.directory, FileStateStore.collectionFile(name)))).mtimeMs
    }

    return {
      items: stored.items,
      savedAt,
      restoreId: typeof stored.restoreId === 'string' ? stored.restoreId : null,
    }
  }

  /**
   * @param {string} datasetId
   * @param {string} name
   * @param {Base} base
   */
  async saveBase(datasetId, name, { items, savedAt, restoreId }) {
    const meta = await this.readJson(META_FILE)
    if (meta?.datasetId !== datasetId) {
      // Different dataset (e.g. the server folder was recreated): old bases are meaningless
      await this.clear()
      await this.writeJson(META_FILE, { datasetId })
    }

    await this.writeJson(FileStateStore.collectionFile(name), { datasetId, savedAt, restoreId, items })
  }

  async clear() {
    await rm(this.directory, { recursive: true, force: true })
  }
}
