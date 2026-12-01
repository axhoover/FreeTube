// Optional end-to-end encryption for sync payloads.
//
// Key derivation: scrypt(passphrase, salt) -> 256-bit key. The salt and the
// scrypt parameters are stored (unencrypted) in the remote manifest, so every
// device derives the same key from the same passphrase.
//
// Encryption: AES-256-GCM with a fresh random 96-bit IV per write. The
// "additional authenticated data" binds each ciphertext to its dataset and
// file name, so the server can't swap one encrypted file for another.

import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'crypto'

const KEY_LENGTH = 32
const IV_LENGTH = 12
const KEY_CHECK_PLAINTEXT = 'sync-core key check v1'

export const DEFAULT_KDF_PARAMS = Object.freeze({
  name: 'scrypt',
  // 2^16 * r(8) * 128 bytes = 64 MiB of memory, a few hundred ms on a laptop
  N: 2 ** 16,
  r: 8,
  p: 1,
})

/**
 * @typedef {object} KdfParams
 * @property {'scrypt'} name
 * @property {number} N
 * @property {number} r
 * @property {number} p
 * @property {string} salt base64
 */

/**
 * @typedef {object} EncryptedBlob
 * @property {1} v
 * @property {'AES-256-GCM'} alg
 * @property {string} iv base64
 * @property {string} tag base64
 * @property {string} data base64
 */

export class DecryptionError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DecryptionError'
  }
}

/**
 * @returns {KdfParams}
 */
export function createKdfParams() {
  return {
    ...DEFAULT_KDF_PARAMS,
    salt: randomBytes(16).toString('base64'),
  }
}

/**
 * @param {string} passphrase
 * @param {KdfParams} params
 * @returns {Promise<Buffer>}
 */
export function deriveKey(passphrase, params) {
  if (params?.name !== 'scrypt') {
    return Promise.reject(new Error(`Unsupported key derivation function: ${params?.name}`))
  }

  const { N, r, p } = params

  // Refuse absurd parameters from a tampered manifest instead of exhausting memory
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N < 2 ** 14 || N > 2 ** 20 || r < 1 || r > 32 || p < 1 || p > 16) {
    return Promise.reject(new Error('Invalid key derivation parameters'))
  }

  const salt = Buffer.from(params.salt, 'base64')
  if (salt.length < 16) {
    return Promise.reject(new Error('Invalid key derivation salt'))
  }

  const maxmem = 128 * N * r * 2

  return new Promise((resolve, reject) => {
    scrypt(passphrase.normalize('NFC'), salt, KEY_LENGTH, { N, r, p, maxmem }, (error, key) => {
      if (error) {
        reject(error)
      } else {
        resolve(key)
      }
    })
  })
}

let cachedKey = null

/**
 * Same as `deriveKey`, but remembers the most recent result, so periodic syncs
 * don't pay for scrypt every time.
 * @param {string} passphrase
 * @param {KdfParams} params
 * @returns {Promise<Buffer>}
 */
export async function deriveKeyCached(passphrase, params) {
  const cacheId = JSON.stringify([passphrase, params?.name, params?.N, params?.r, params?.p, params?.salt])

  if (cachedKey?.cacheId !== cacheId) {
    cachedKey = { cacheId, key: await deriveKey(passphrase, params) }
  }

  return cachedKey.key
}

/**
 * @param {Buffer} key
 * @param {Buffer} plaintext
 * @param {string} associatedData
 * @returns {EncryptedBlob}
 */
export function encrypt(key, plaintext, associatedData) {
  const iv = randomBytes(IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(associatedData, 'utf8'))

  const data = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()

  return {
    v: 1,
    alg: 'AES-256-GCM',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
  }
}

/**
 * @param {Buffer} key
 * @param {EncryptedBlob} blob
 * @param {string} associatedData
 * @returns {Buffer}
 */
export function decrypt(key, blob, associatedData) {
  if (blob?.v !== 1 || blob.alg !== 'AES-256-GCM') {
    throw new DecryptionError('Unsupported encrypted payload format')
  }

  const iv = Buffer.from(blob.iv, 'base64')
  const tag = Buffer.from(blob.tag, 'base64')

  if (iv.length !== IV_LENGTH || tag.length !== 16) {
    throw new DecryptionError('Malformed encrypted payload')
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(associatedData, 'utf8'))
    decipher.setAuthTag(tag)

    return Buffer.concat([decipher.update(Buffer.from(blob.data, 'base64')), decipher.final()])
  } catch {
    throw new DecryptionError('Decryption failed: wrong passphrase or corrupted data')
  }
}

/**
 * @param {Buffer} key
 * @param {string} datasetId
 * @returns {EncryptedBlob}
 */
export function createKeyCheck(key, datasetId) {
  return encrypt(key, Buffer.from(KEY_CHECK_PLAINTEXT, 'utf8'), `keycheck:${datasetId}`)
}

/**
 * @param {Buffer} key
 * @param {EncryptedBlob} keyCheck
 * @param {string} datasetId
 * @returns {boolean}
 */
export function verifyKeyCheck(key, keyCheck, datasetId) {
  try {
    return decrypt(key, keyCheck, `keycheck:${datasetId}`).toString('utf8') === KEY_CHECK_PLAINTEXT
  } catch {
    return false
  }
}
