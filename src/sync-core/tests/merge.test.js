import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { deepEqual, keyedListMerger, maxFieldMerger, mergeMaps, mergeRecords, resolveThreeWay } from '../merge.js'

const localWins = (b, l) => l

describe('deepEqual', () => {
  it('ignores object key order but not array order', () => {
    assert.equal(deepEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }), true)
    assert.equal(deepEqual([1, 2], [2, 1]), false)
  })

  it('treats undefined-valued keys as absent', () => {
    assert.equal(deepEqual({ a: 1, b: undefined }, { a: 1 }), true)
  })

  it('distinguishes types', () => {
    assert.equal(deepEqual(0, false), false)
    assert.equal(deepEqual(null, {}), false)
    assert.equal(deepEqual([], {}), false)
    assert.equal(deepEqual('1', 1), false)
    assert.equal(deepEqual(undefined, null), false)
  })
})

describe('resolveThreeWay', () => {
  it('takes the side that changed', () => {
    assert.deepEqual(resolveThreeWay(1, 1, 2), { conflict: false, value: 2 })
    assert.deepEqual(resolveThreeWay(1, 2, 1), { conflict: false, value: 2 })
  })

  it('propagates deletions made on one side', () => {
    assert.deepEqual(resolveThreeWay(1, undefined, 1), { conflict: false, value: undefined })
    assert.deepEqual(resolveThreeWay(1, 1, undefined), { conflict: false, value: undefined })
  })

  it('prefers a modification over a concurrent deletion', () => {
    assert.deepEqual(resolveThreeWay(1, undefined, 2), { conflict: false, value: 2 })
    assert.deepEqual(resolveThreeWay(1, 2, undefined), { conflict: false, value: 2 })
  })

  it('reports conflicts', () => {
    assert.deepEqual(resolveThreeWay(1, 2, 3), { conflict: true })
    assert.deepEqual(resolveThreeWay(undefined, 2, 3), { conflict: true })
  })

  it('treats additions without a base as non-conflicting when one side is absent', () => {
    assert.deepEqual(resolveThreeWay(undefined, undefined, 3), { conflict: false, value: 3 })
    assert.deepEqual(resolveThreeWay(undefined, 2, undefined), { conflict: false, value: 2 })
  })
})

describe('mergeMaps', () => {
  it('unions independent additions and applies one-sided deletions', () => {
    const base = { a: 1, b: 2, c: 3 }
    const local = { a: 1, b: 20, d: 4 } // changed b, deleted c, added d
    const remote = { a: 1, b: 2, c: 3, e: 5 } // added e
    assert.deepEqual(mergeMaps(base, local, remote, localWins), { a: 1, b: 20, d: 4, e: 5 })
  })

  it('only calls mergeItem for real conflicts', () => {
    const calls = []
    const result = mergeMaps({ a: 1 }, { a: 2, b: 1 }, { a: 3, b: 1 }, (b, l, r, key) => {
      calls.push(key)
      return l + r
    })
    assert.deepEqual(calls, ['a'])
    assert.deepEqual(result, { a: 5, b: 1 })
  })

  it('without a base, never deletes anything', () => {
    assert.deepEqual(mergeMaps(undefined, { a: 1 }, { b: 2 }, localWins), { a: 1, b: 2 })
  })

  it('drops keys for which mergeItem returns undefined', () => {
    assert.deepEqual(mergeMaps(undefined, { a: 1 }, { a: 2 }, () => undefined), {})
  })
})

describe('mergeRecords', () => {
  it('merges fields changed on different sides', () => {
    const base = { title: 'A', progress: 0 }
    assert.deepEqual(
      mergeRecords(base, { title: 'B', progress: 0 }, { title: 'A', progress: 10 }, 'remote'),
      { title: 'B', progress: 10 }
    )
  })

  it('uses the winner for fields changed on both sides', () => {
    const base = { x: 0 }
    assert.deepEqual(mergeRecords(base, { x: 1 }, { x: 2 }, 'local'), { x: 1 })
    assert.deepEqual(mergeRecords(base, { x: 1 }, { x: 2 }, 'remote'), { x: 2 })
  })

  it('removes a field removed on one side', () => {
    assert.deepEqual(mergeRecords({ x: 1, y: 2 }, { x: 1 }, { x: 1, y: 2 }, 'remote'), { x: 1 })
  })

  it('only calls field mergers on real conflicts', () => {
    let called = false
    const mergers = { n: () => { called = true; return 99 } }
    assert.deepEqual(mergeRecords({ n: 1 }, { n: 1 }, { n: 0 }, 'local', mergers), { n: 0 })
    assert.equal(called, false)
    assert.deepEqual(mergeRecords({ n: 1 }, { n: 2 }, { n: 3 }, 'local', mergers), { n: 99 })
  })
})

describe('maxFieldMerger', () => {
  it('keeps the larger number', () => {
    assert.equal(maxFieldMerger(1, 5, 3, 'remote'), 5)
    assert.equal(maxFieldMerger(1, 3, 5, 'local'), 5)
  })

  it('falls back to the winner for non-numbers', () => {
    assert.equal(maxFieldMerger(1, 'a', 5, 'local'), 'a')
  })
})

describe('keyedListMerger', () => {
  const merge = keyedListMerger({ keyOf: item => item.id, dedupeOf: item => item.video })

  it('keeps a reorder done on only one side', () => {
    const base = [{ id: 1 }, { id: 2 }]
    assert.deepEqual(merge(base, base, [{ id: 2 }, { id: 1 }], 'local'), [{ id: 2 }, { id: 1 }])
  })

  it('combines additions and removals from both sides', () => {
    const base = [{ id: 1 }, { id: 2 }, { id: 3 }]
    const local = [{ id: 1 }, { id: 3 }, { id: 4 }] // removed 2, added 4
    const remote = [{ id: 1 }, { id: 2 }, { id: 5 }, { id: 3 }] // added 5 after 2
    assert.deepEqual(merge(base, local, remote, 'local').map(i => i.id), [1, 5, 3, 4])
  })

  it('places other-side additions after their predecessor', () => {
    const base = [{ id: 1 }, { id: 2 }]
    const local = [{ id: 1 }, { id: 2 }, { id: 3 }]
    const remote = [{ id: 1 }, { id: 9 }, { id: 2 }]
    assert.deepEqual(merge(base, local, remote, 'local').map(i => i.id), [1, 9, 2, 3])
  })

  it('places an other-side addition at the start when it has no predecessor', () => {
    const local = [{ id: 1 }, { id: 3 }]
    const remote = [{ id: 0 }, { id: 1 }]
    assert.deepEqual(merge([{ id: 1 }], local, remote, 'local').map(i => i.id), [0, 1, 3])
  })

  it('dedupes the same video added on both sides under different ids, keeping the winner', () => {
    const base = []
    const local = [{ id: 'l1', video: 'v' }]
    const remote = [{ id: 'r1', video: 'v' }, { id: 'r2', video: 'w' }]
    assert.deepEqual(merge(base, local, remote, 'local'), [{ id: 'l1', video: 'v' }, { id: 'r2', video: 'w' }])
    assert.deepEqual(merge(base, local, remote, 'remote'), [{ id: 'r1', video: 'v' }, { id: 'r2', video: 'w' }])
  })

  it('does not dedupe items that already existed in the base', () => {
    const base = [{ id: 'a', video: 'v' }]
    const local = [{ id: 'a', video: 'v' }, { id: 'b', video: 'x' }]
    const remote = [{ id: 'a', video: 'v' }, { id: 'c', video: 'v' }]
    assert.deepEqual(merge(base, local, remote, 'local').map(i => i.id), ['a', 'c', 'b'])
  })

  it('merges an item changed on both sides field by field', () => {
    const base = [{ id: 1, a: 0, b: 0 }]
    const result = merge(base, [{ id: 1, a: 1, b: 0 }], [{ id: 1, a: 0, b: 1 }], 'local')
    assert.deepEqual(result, [{ id: 1, a: 1, b: 1 }])
  })

  it('falls back to the winner when a side is not an array', () => {
    assert.deepEqual(merge(undefined, 'broken', [{ id: 1 }], 'remote'), [{ id: 1 }])
    assert.equal(merge(undefined, 'broken', [{ id: 1 }], 'local'), 'broken')
  })
})
