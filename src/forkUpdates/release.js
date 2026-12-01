/*
 * Fork-specific: update checks against this fork's own GitHub Releases instead of upstream FreeTube's.
 * Shared by the renderer (update banner) and the main process (installing updates, see src/main/forkUpdater.js).
 *
 * Kept in its own files so that upstream changes to App.vue and the main process only conflict with a few lines there.
 * Fork releases are versioned `<upstream version>-fork.<n>` (see .github/workflows/fork-release.yml),
 * so they are compared with SemVer 2.0.0 precedence rules, which order `0.26.0-fork.2` < `0.26.0-fork.10` < `0.26.1-fork.1`.
 */

/** The GitHub `owner/repo` whose releases this build updates from. */
export const FORK_RELEASES_REPO = 'axhoover/FreeTube'

export const FORK_LATEST_RELEASE_API_URL = `https://api.github.com/repos/${FORK_RELEASES_REPO}/releases/latest`

/** Every release asset download URL starts with this */
export const FORK_RELEASE_DOWNLOAD_URL_PREFIX = `https://github.com/${FORK_RELEASES_REPO}/releases/download/`

/**
 * @typedef ParsedVersion
 * @property {number} major
 * @property {number} minor
 * @property {number} patch
 * @property {(string|number)[]} prerelease Numeric identifiers are numbers, alphanumeric ones are strings
 */

const VERSION_REGEX = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/**
 * Parses a SemVer version string, optionally prefixed with `v`. Build metadata (`+...`) is ignored.
 * @param {string} version
 * @returns {ParsedVersion | null} `null` if the string is not a valid version
 */
export function parseVersion(version) {
  const match = VERSION_REGEX.exec(version.trim())

  if (match === null) {
    return null
  }

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined
      ? []
      : match[4].split('.').map(identifier => /^\d+$/.test(identifier) ? Number(identifier) : identifier)
  }
}

/**
 * Compares two parsed versions by SemVer 2.0.0 precedence (https://semver.org/#spec-item-11).
 * @param {ParsedVersion} a
 * @param {ParsedVersion} b
 * @returns {number} negative if `a` < `b`, 0 if equal, positive if `a` > `b`
 */
export function compareVersions(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) {
      return a[key] - b[key]
    }
  }

  // A version without pre-release identifiers has higher precedence than one with them
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return b.prerelease.length - a.prerelease.length
  }

  const length = Math.min(a.prerelease.length, b.prerelease.length)

  for (let i = 0; i < length; i++) {
    const x = a.prerelease[i]
    const y = b.prerelease[i]

    if (x === y) {
      continue
    }

    const xIsNumber = typeof x === 'number'
    const yIsNumber = typeof y === 'number'

    if (xIsNumber && yIsNumber) {
      return x - y
    } else if (xIsNumber !== yIsNumber) {
      // Numeric identifiers have lower precedence than alphanumeric ones
      return xIsNumber ? -1 : 1
    } else {
      // Both alphanumeric: compared lexically in ASCII sort order
      return x < y ? -1 : 1
    }
  }

  // All shared identifiers are equal, the longer set has higher precedence
  return a.prerelease.length - b.prerelease.length
}

/**
 * @typedef ForkReleaseAsset
 * @property {string} name
 * @property {string} downloadUrl
 * @property {number} size In bytes
 */

/**
 * @typedef ForkRelease
 * @property {string} tagName
 * @property {string} version The release's version, without the leading `v`
 * @property {string} name The release title
 * @property {string} body The release notes (Markdown)
 * @property {string} url The release's page on GitHub
 * @property {boolean} isNewer Whether the release is newer than the running version
 * @property {ForkReleaseAsset[]} assets Only assets downloadable from this repository's releases
 */

/**
 * Fetches the fork's latest published (non-draft, non-prerelease) release.
 * @param {string} currentVersion The running app's version (`package.json` version)
 * @param {typeof fetch} [fetchImplementation] e.g. Electron's `net.fetch` in the main process, so the app's proxy settings apply
 * @returns {Promise<ForkRelease | null>} `null` if the fork has no published release yet
 */
export async function getLatestForkRelease(currentVersion, fetchImplementation = fetch) {
  const response = await fetchImplementation(FORK_LATEST_RELEASE_API_URL, {
    headers: { Accept: 'application/vnd.github+json' }
  })

  if (response.status === 404) {
    return null
  }

  if (!response.ok) {
    throw new Error(`GitHub API responded with HTTP ${response.status}`)
  }

  const release = await response.json()

  /** @type {string} */
  const tagName = release.tag_name
  const latest = parseVersion(tagName)
  const current = parseVersion(currentVersion)

  if (latest === null) {
    throw new Error(`Latest release tag "${tagName}" is not a valid version`)
  }

  if (current === null) {
    throw new Error(`App version "${currentVersion}" is not a valid version`)
  }

  /** @type {ForkReleaseAsset[]} */
  const assets = []

  if (Array.isArray(release.assets)) {
    for (const asset of release.assets) {
      if (
        typeof asset?.name === 'string' &&
        typeof asset.browser_download_url === 'string' &&
        asset.browser_download_url.startsWith(FORK_RELEASE_DOWNLOAD_URL_PREFIX) &&
        Number.isSafeInteger(asset.size)
      ) {
        assets.push({ name: asset.name, downloadUrl: asset.browser_download_url, size: asset.size })
      }
    }
  }

  return {
    tagName,
    version: tagName.replace(/^v/, ''),
    name: typeof release.name === 'string' && release.name.length > 0 ? release.name : tagName,
    body: typeof release.body === 'string' ? release.body : '',
    // Built from the tag rather than taken from the response, so that only this repository's pages are ever opened
    url: `https://github.com/${FORK_RELEASES_REPO}/releases/tag/${encodeURIComponent(tagName)}`,
    isNewer: compareVersions(latest, current) > 0,
    assets
  }
}

/**
 * The release asset that installs an update in place, as named by .github/workflows/fork-release.yml.
 * @param {string} version The release's version, without the leading `v`
 * @param {string} platform `process.platform`
 * @param {string} arch `process.arch`
 * @returns {string | null} `null` if there is no in-place update for this platform
 */
export function getUpdateAssetName(version, platform, arch) {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return `FreeTube-${version}-mac-${arch}.zip`
  }

  if (platform === 'win32' && arch === 'x64') {
    return `FreeTube-${version}-win-x64-setup.exe`
  }

  return null
}

/**
 * Reads the digest for `assetName` from a `<asset>.sha256` file
 * (`sha256sum` output: `<hex digest> *<name>` in binary mode, `<hex digest>  <name>` in text mode).
 * @param {string} content
 * @param {string} assetName
 * @returns {string} The lowercase hex SHA-256 digest
 */
export function parseSha256File(content, assetName) {
  for (const line of content.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line)

    if (match !== null && match[2] === assetName) {
      return match[1].toLowerCase()
    }
  }

  throw new Error(`No SHA-256 digest for ${assetName} in its checksum file`)
}
