/*
 * Fork-specific: update checks against this fork's own GitHub Releases instead of upstream FreeTube's.
 *
 * Kept in its own file so that upstream changes to App.vue only conflict with a few lines there.
 * Fork releases are versioned `<upstream version>-fork.<n>` (see .github/workflows/fork-release.yml),
 * so they are compared with SemVer 2.0.0 precedence rules, which order `0.26.0-fork.2` < `0.26.0-fork.10` < `0.26.1-fork.1`.
 */

/** The GitHub `owner/repo` whose releases this build updates from. */
export const FORK_RELEASES_REPO = 'axhoover/FreeTube'

export const FORK_LATEST_RELEASE_API_URL = `https://api.github.com/repos/${FORK_RELEASES_REPO}/releases/latest`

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
 * @typedef ForkRelease
 * @property {string} version The release's version, without the leading `v`
 * @property {string} name The release title
 * @property {string} body The release notes (Markdown)
 * @property {string} url The release's page on GitHub
 * @property {boolean} isNewer Whether the release is newer than the running version
 */

/**
 * Fetches the fork's latest published (non-draft, non-prerelease) release.
 * @param {string} currentVersion The running app's version (`package.json` version)
 * @returns {Promise<ForkRelease | null>} `null` if the fork has no published release yet
 */
export async function getLatestForkRelease(currentVersion) {
  const response = await fetch(FORK_LATEST_RELEASE_API_URL, {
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

  return {
    version: tagName.replace(/^v/, ''),
    name: typeof release.name === 'string' && release.name.length > 0 ? release.name : tagName,
    body: typeof release.body === 'string' ? release.body : '',
    // Built from the tag rather than taken from the response, so that only this repository's pages are ever opened
    url: `https://github.com/${FORK_RELEASES_REPO}/releases/tag/${encodeURIComponent(tagName)}`,
    isNewer: compareVersions(latest, current) > 0
  }
}
