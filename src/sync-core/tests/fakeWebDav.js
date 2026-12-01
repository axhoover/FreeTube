// In-memory WebDAV server exposed as a `fetch` implementation, for tests.
// Implements just enough of RFC 4918 for the client: PROPFIND (depth 0),
// MKCOL, GET and PUT with If-Match / If-None-Match.

/**
 * @param {object} [options]
 * @param {string} [options.username]
 * @param {string} [options.password]
 * @param {'none' | 'unless-identity' | 'always'} [options.compression]
 *   Emulates Apache's mod_deflate, which marks compressed responses with an
 *   altered ETag ("abc-gzip") but only accepts the original ETag in If-Match.
 *   'unless-identity' compresses unless the client sends `Accept-Encoding: identity`
 *   (like Apache); 'always' compresses regardless (like some proxies).
 * @param {boolean} [options.rejectIfMatch] answer every If-Match upload with 412
 */
export function createFakeWebDav({ username = 'user', password = 'pass', compression = 'none', rejectIfMatch = false } = {}) {
  /** @type {Map<string, { body: Buffer, etag: string }>} */
  const files = new Map()
  /** @type {Set<string>} */
  const directories = new Set([''])
  let etagCounter = 0
  const log = []
  /** @type {null | ((method: string, path: string) => void | Promise<void>)} */
  let beforeRequest = null

  const expectedAuth = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`

  /**
   * @param {string} url
   * @param {RequestInit} init
   */
  async function fetch(url, init = {}) {
    const method = init.method ?? 'GET'
    const headers = new Headers(init.headers)
    const path = decodeURIComponent(new URL(url).pathname).replace(/^\/dav\/?/, '').replace(/\/$/, '')

    log.push(`${method} ${path}`)

    if (beforeRequest) {
      await beforeRequest(method, path)
    }

    if (headers.get('authorization') !== expectedAuth) {
      return new Response('', { status: 401 })
    }

    const parent = path.split('/').slice(0, -1).join('/')

    switch (method) {
      case 'PROPFIND':
        return new Response('<multistatus/>', { status: directories.has(path) || files.has(path) ? 207 : 404 })

      case 'MKCOL':
        if (directories.has(path) || files.has(path)) {
          return new Response('', { status: 405 })
        }
        if (!directories.has(parent)) {
          return new Response('', { status: 409 })
        }
        directories.add(path)
        return new Response('', { status: 201 })

      case 'GET': {
        const file = files.get(path)
        if (!file) {
          return new Response('', { status: 404 })
        }
        // Clients that send no Accept-Encoding get Node fetch's default, "gzip, deflate"
        const acceptEncoding = headers.get('accept-encoding') ?? 'gzip, deflate'
        const compressed = compression === 'always' || (compression === 'unless-identity' && acceptEncoding !== 'identity')
        if (compressed) {
          // The body stays uncompressed: only the headers matter for these tests
          return new Response(file.body, { status: 200, headers: { ETag: `${file.etag.slice(0, -1)}-gzip"`, 'Content-Encoding': 'gzip' } })
        }
        return new Response(file.body, { status: 200, headers: { ETag: file.etag } })
      }

      case 'PUT': {
        if (!directories.has(parent)) {
          return new Response('', { status: 409 })
        }

        const existing = files.get(path)
        const ifMatch = headers.get('if-match')
        const ifNoneMatch = headers.get('if-none-match')

        if (ifMatch && (rejectIfMatch || !existing || existing.etag !== ifMatch)) {
          return new Response('', { status: 412 })
        }
        if (ifNoneMatch === '*' && existing) {
          return new Response('', { status: 412 })
        }

        const body = Buffer.from(typeof init.body === 'string' ? init.body : init.body)
        files.set(path, { body, etag: `"${++etagCounter}"` })
        return new Response(null, { status: existing ? 204 : 201 })
      }

      default:
        return new Response('', { status: 405 })
    }
  }

  return {
    fetch,
    files,
    directories,
    log,
    /** @param {typeof beforeRequest} hook */
    setBeforeRequest(hook) {
      beforeRequest = hook
    },
    /**
     * @param {string} path
     */
    readJson(path) {
      const file = files.get(path)
      return file ? JSON.parse(file.body.toString('utf8')) : undefined
    },
    /**
     * Writes a file directly, as another client would.
     * @param {string} path
     * @param {any} value
     */
    writeJson(path, value) {
      files.set(path, { body: Buffer.from(JSON.stringify(value)), etag: `"${++etagCounter}"` })
    },
  }
}
