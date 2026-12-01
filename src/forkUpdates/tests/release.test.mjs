// Run with: node --test src/forkUpdates/tests/*.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { compareVersions, getLatestForkRelease, getUpdateAssetName, parseSha256File, parseVersion } from '../release.js'

describe('parseVersion', () => {
  it('parses versions with and without a v prefix', () => {
    assert.deepEqual(parseVersion('v0.26.0-beta'), { major: 0, minor: 26, patch: 0, prerelease: ['beta'] })
    assert.deepEqual(parseVersion('0.26.0-fork.12'), { major: 0, minor: 26, patch: 0, prerelease: ['fork', 12] })
    assert.deepEqual(parseVersion('1.2.3+build.4'), { major: 1, minor: 2, patch: 3, prerelease: [] })
  })

  it('rejects invalid versions', () => {
    for (const version of ['', '0.26', 'v0.26.0-', '1.2.3-a..b', 'latest', '1.2.3.4']) {
      assert.equal(parseVersion(version), null, version)
    }
  })
})

describe('compareVersions', () => {
  // Strictly increasing by SemVer precedence
  const ordered = [
    '0.9.0',
    '0.25.3',
    '0.26.0-alpha',
    '0.26.0-alpha.1',
    '0.26.0-alpha.beta',
    '0.26.0-beta',
    '0.26.0-fork.2',
    '0.26.0-fork.10',
    '0.26.0-fork.10.1',
    '0.26.0',
    'v0.26.1-fork.1',
    '0.26.1+build.5',
    '1.0.0',
  ]

  it('orders versions by SemVer precedence', () => {
    for (let i = 0; i < ordered.length; i++) {
      for (let j = 0; j < ordered.length; j++) {
        const actual = Math.sign(compareVersions(parseVersion(ordered[i]), parseVersion(ordered[j])))
        assert.equal(actual, Math.sign(i - j), `${ordered[i]} vs ${ordered[j]}`)
      }
    }
  })

  it('ignores build metadata', () => {
    assert.equal(compareVersions(parseVersion('1.0.0+a'), parseVersion('1.0.0+b')), 0)
  })
})

describe('getUpdateAssetName', () => {
  it('names the assets published by fork-release.yml', () => {
    assert.equal(getUpdateAssetName('0.26.0-fork.3', 'darwin', 'arm64'), 'FreeTube-0.26.0-fork.3-mac-arm64.zip')
    assert.equal(getUpdateAssetName('0.26.0-fork.3', 'darwin', 'x64'), 'FreeTube-0.26.0-fork.3-mac-x64.zip')
    assert.equal(getUpdateAssetName('0.26.0-fork.3', 'win32', 'x64'), 'FreeTube-0.26.0-fork.3-win-x64-setup.exe')
  })

  it('returns null where nothing is published', () => {
    assert.equal(getUpdateAssetName('0.26.0-fork.3', 'win32', 'arm64'), null)
    assert.equal(getUpdateAssetName('0.26.0-fork.3', 'linux', 'x64'), null)
  })
})

describe('parseSha256File', () => {
  const digest = 'AB'.repeat(32)

  it('reads binary and text mode sha256sum output', () => {
    assert.equal(parseSha256File(`${digest} *FreeTube.zip\n`, 'FreeTube.zip'), digest.toLowerCase())
    assert.equal(parseSha256File(`${digest}  FreeTube.zip\r\n`, 'FreeTube.zip'), digest.toLowerCase())
  })

  it('rejects other files and malformed digests', () => {
    assert.throws(() => parseSha256File(`${digest} *Other.zip`, 'FreeTube.zip'))
    assert.throws(() => parseSha256File(`${digest.slice(1)} *FreeTube.zip`, 'FreeTube.zip'))
    assert.throws(() => parseSha256File('', 'FreeTube.zip'))
  })
})

describe('getLatestForkRelease', () => {
  /**
   * @param {number} status
   * @param {object} [body]
   */
  function fakeFetch(status, body) {
    return async () => new Response(body === undefined ? null : JSON.stringify(body), { status })
  }

  const release = {
    tag_name: 'v0.26.0-fork.5',
    name: 'FreeTube 0.26.0-fork.5',
    body: 'Notes',
    assets: [
      { name: 'FreeTube-0.26.0-fork.5-mac-arm64.zip', browser_download_url: 'https://github.com/axhoover/FreeTube/releases/download/v0.26.0-fork.5/FreeTube-0.26.0-fork.5-mac-arm64.zip', size: 1000 },
      { name: 'evil.zip', browser_download_url: 'https://example.com/evil.zip', size: 10 },
      { name: 'no-size.zip', browser_download_url: 'https://github.com/axhoover/FreeTube/releases/download/v0.26.0-fork.5/no-size.zip' },
    ]
  }

  it('compares against the running version and keeps only this repository\'s assets', async () => {
    const result = await getLatestForkRelease('0.26.0-fork.2', fakeFetch(200, release))

    assert.equal(result.isNewer, true)
    assert.equal(result.version, '0.26.0-fork.5')
    assert.equal(result.url, 'https://github.com/axhoover/FreeTube/releases/tag/v0.26.0-fork.5')
    assert.deepEqual(result.assets.map(({ name }) => name), ['FreeTube-0.26.0-fork.5-mac-arm64.zip'])

    assert.equal((await getLatestForkRelease('0.26.0-fork.5', fakeFetch(200, release))).isNewer, false)
  })

  it('returns null when there is no release, and throws on other errors', async () => {
    assert.equal(await getLatestForkRelease('0.26.0', fakeFetch(404)), null)
    await assert.rejects(getLatestForkRelease('0.26.0', fakeFetch(500)))
    await assert.rejects(getLatestForkRelease('0.26.0', fakeFetch(200, { ...release, tag_name: 'nightly' })))
  })
})
