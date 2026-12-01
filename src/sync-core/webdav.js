// Minimal WebDAV client: just what the sync engine needs.
//
// Tested against Nextcloud and WsgiDAV. Uses conditional requests
// (If-Match / If-None-Match) so that two devices writing at the same time
// can't silently overwrite each other's changes.

export class WebDavError extends Error {
  /**
   * @param {string} message
   * @param {number | null} status
   * @param {'auth' | 'network' | 'http' | 'config'} kind
   */
  constructor(message, status, kind) {
    super(message)
    this.name = 'WebDavError'
    this.status = status
    this.kind = kind
  }
}

/**
 * Splits a slash-separated remote path into validated segments.
 * @param {string} path
 * @returns {string[]}
 */
export function splitRemotePath(path) {
  const segments = String(path ?? '').split('/').map(segment => segment.trim()).filter(segment => segment.length > 0)

  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.includes('\\')) {
      throw new WebDavError(`Invalid remote path segment: "${segment}"`, null, 'config')
    }
  }

  return segments
}

export class WebDavClient {
  /**
   * @param {object} options
   * @param {string} options.baseUrl WebDAV root, e.g. https://cloud.example.com/remote.php/dav/files/alex/
   * @param {string} [options.username]
   * @param {string} [options.password]
   * @param {typeof fetch} [options.fetch]
   * @param {number} [options.timeoutMs]
   */
  constructor({ baseUrl, username = '', password = '', fetch: fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
    let url
    try {
      url = new URL(baseUrl)
    } catch {
      throw new WebDavError('The server URL is not a valid URL', null, 'config')
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new WebDavError('The server URL must start with https:// or http://', null, 'config')
    }

    if (url.username || url.password) {
      throw new WebDavError('Put the username and password in their own fields, not in the server URL', null, 'config')
    }

    url.search = ''
    url.hash = ''
    if (!url.pathname.endsWith('/')) {
      url.pathname += '/'
    }

    this.baseUrl = url.toString()
    this.fetch = fetchImpl
    this.timeoutMs = timeoutMs

    /** @type {Record<string, string>} */
    this.authHeaders = {}
    if (username || password) {
      const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
      this.authHeaders.Authorization = `Basic ${token}`
    }
  }

  /**
   * @param {string[]} segments
   * @param {boolean} [isDirectory]
   */
  urlFor(segments, isDirectory = false) {
    const path = segments.map(segment => encodeURIComponent(segment)).join('/')
    return this.baseUrl + path + (isDirectory && path.length > 0 ? '/' : '')
  }

  /**
   * @param {string} method
   * @param {string} url
   * @param {Record<string, string>} [headers]
   * @param {Buffer | string} [body]
   */
  async request(method, url, headers = {}, body = undefined) {
    let response
    try {
      response = await this.fetch(url, {
        method,
        headers: { ...this.authHeaders, ...headers },
        body,
        redirect: 'follow',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      const reason = error?.name === 'TimeoutError' ? 'timed out' : (error?.cause?.code ?? error?.message ?? String(error))
      throw new WebDavError(`Could not reach the sync server (${reason})`, null, 'network')
    }

    if (response.status === 401 || response.status === 403) {
      // Drain the body so the connection can be reused
      await response.arrayBuffer().catch(() => {})
      throw new WebDavError('The sync server rejected the username or password', response.status, 'auth')
    }

    return response
  }

  /**
   * @param {Response} response
   * @param {string} action
   */
  static async unexpected(response, action) {
    await response.arrayBuffer().catch(() => {})
    return new WebDavError(`${action} failed: HTTP ${response.status} ${response.statusText}`.trim(), response.status, 'http')
  }

  /**
   * Checks that the URL is a WebDAV collection and the credentials work.
   */
  async testConnection() {
    const response = await this.request('PROPFIND', this.baseUrl, { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>')

    if (response.status !== 207) {
      throw await WebDavClient.unexpected(response, 'Checking the server URL')
    }

    await response.arrayBuffer().catch(() => {})
  }

  /**
   * Creates every missing directory along `segments` (like `mkdir -p`).
   * @param {string[]} segments
   */
  async ensureDirectory(segments) {
    for (let i = 1; i <= segments.length; i++) {
      const url = this.urlFor(segments.slice(0, i), true)
      const response = await this.request('MKCOL', url)
      await response.arrayBuffer().catch(() => {})

      // 201 Created; 405 Method Not Allowed means it already exists
      if (response.status !== 201 && response.status !== 405) {
        throw new WebDavError(`Creating the remote folder "${segments.slice(0, i).join('/')}" failed: HTTP ${response.status}`, response.status, 'http')
      }
    }
  }

  /**
   * @param {string[]} segments
   * @returns {Promise<{ found: false } | { found: true, body: Buffer, etag: string | null }>}
   */
  async get(segments) {
    // Ask for an uncompressed response: compressing servers and proxies may
    // change the ETag (Apache's mod_deflate appends "-gzip"), and the changed
    // ETag then never matches on upload (HTTP 412 forever).
    const response = await this.request('GET', this.urlFor(segments), { 'Cache-Control': 'no-cache', 'Accept-Encoding': 'identity' })

    if (response.status === 404) {
      await response.arrayBuffer().catch(() => {})
      return { found: false }
    }

    if (response.status !== 200) {
      throw await WebDavClient.unexpected(response, `Downloading "${segments.join('/')}"`)
    }

    const body = Buffer.from(await response.arrayBuffer())
    return { found: true, body, etag: usableEtag(response.headers.get('etag'), response.headers.get('content-encoding')) }
  }

  /**
   * Uploads a file.
   *
   * - `ifMatch: '<etag>'` only writes if the file is unchanged since it was read
   * - `ifNoneMatch: true` only writes if the file doesn't exist yet
   * - neither: unconditional write (used when the server gives no usable ETag)
   * @param {string[]} segments
   * @param {Buffer | string} body
   * @param {{ ifMatch?: string | null, ifNoneMatch?: boolean }} [conditions]
   * @returns {Promise<{ written: true } | { written: false }>} `written: false` when a condition failed
   */
  async put(segments, body, { ifMatch = null, ifNoneMatch = false } = {}) {
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': 'application/json' }

    if (ifMatch) {
      headers['If-Match'] = ifMatch
    } else if (ifNoneMatch) {
      headers['If-None-Match'] = '*'
    }

    const response = await this.request('PUT', this.urlFor(segments), headers, body)
    await response.arrayBuffer().catch(() => {})

    if (response.status === 412) {
      return { written: false }
    }

    if (response.status !== 200 && response.status !== 201 && response.status !== 204) {
      throw new WebDavError(`Uploading "${segments.join('/')}" failed: HTTP ${response.status}`, response.status, 'http')
    }

    return { written: true }
  }
}

/**
 * Returns the ETag to send back in If-Match, or null if there is none usable.
 *
 * - Weak ETags can't be used with If-Match (RFC 9110 requires strong
 *   comparison), so they're treated as absent.
 * - If the server compressed the response anyway, Apache-style servers append
 *   the encoding to the ETag ("abc" becomes "abc-gzip") but only accept the
 *   original in If-Match, so the suffix is removed.
 * @param {string | null} etag
 * @param {string | null} [contentEncoding]
 */
export function usableEtag(etag, contentEncoding = null) {
  if (!etag || etag.startsWith('W/')) {
    return null
  }

  const encoding = contentEncoding?.trim().toLowerCase()
  if (encoding && encoding !== 'identity') {
    const suffix = `-${encoding}"`
    if (etag.length > suffix.length + 1 && etag.endsWith(suffix)) {
      return `${etag.slice(0, -suffix.length)}"`
    }
  }

  return etag
}
