// Run with: node --test src/renderer/helpers/tests/forkUpdates.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { compareVersions, parseVersion } from '../forkUpdates.js'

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
