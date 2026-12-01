import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { usableEtag } from '../webdav.js'

describe('usableEtag', () => {
  it('keeps strong ETags as they are', () => {
    assert.equal(usableEtag('"abc"'), '"abc"')
    assert.equal(usableEtag('"abc-gzip"'), '"abc-gzip"')
    assert.equal(usableEtag('"abc"', 'identity'), '"abc"')
  })

  it('ignores missing and weak ETags', () => {
    assert.equal(usableEtag(null), null)
    assert.equal(usableEtag(''), null)
    assert.equal(usableEtag('W/"abc"'), null)
    assert.equal(usableEtag('W/"abc-gzip"', 'gzip'), null)
  })

  it('removes the suffix matching the response encoding', () => {
    assert.equal(usableEtag('"abc-gzip"', 'gzip'), '"abc"')
    assert.equal(usableEtag('"abc-br"', 'br'), '"abc"')
    assert.equal(usableEtag('"abc-gzip"', ' GZIP '), '"abc"')
  })

  it('leaves other ETags alone when the response was compressed', () => {
    assert.equal(usableEtag('"abc"', 'gzip'), '"abc"')
    assert.equal(usableEtag('"abc-br"', 'gzip'), '"abc-br"')
    assert.equal(usableEtag('"-gzip"', 'gzip'), '"-gzip"')
  })
})
