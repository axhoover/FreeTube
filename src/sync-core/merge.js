// Generic three-way merge helpers.
//
// Everything in this file is pure and app-agnostic: it operates on plain JSON
// values (null, booleans, numbers, strings, arrays and plain objects).
//
// Terminology used throughout:
//   base   - the state both sides agreed on at the end of the previous sync
//            (`undefined` when an item did not exist, or on the very first sync)
//   local  - the state on this device now
//   remote - the state on the server now
//
// `undefined` always means "absent" (never synced / deleted).

/**
 * Structural equality for JSON values. Object key order is ignored, array
 * order is significant. `undefined`-valued object keys are treated as absent,
 * matching what JSON serialisation does.
 * @param {any} a
 * @param {any} b
 * @returns {boolean}
 */
export function deepEqual(a, b) {
  if (a === b) {
    return true
  }

  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    // Covers NaN !== NaN, which can't appear in JSON anyway
    return false
  }

  const aIsArray = Array.isArray(a)
  if (aIsArray !== Array.isArray(b)) {
    return false
  }

  if (aIsArray) {
    if (a.length !== b.length) {
      return false
    }

    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) {
        return false
      }
    }

    return true
  }

  const aKeys = Object.keys(a).filter(key => a[key] !== undefined)
  const bKeys = Object.keys(b).filter(key => b[key] !== undefined)

  if (aKeys.length !== bKeys.length) {
    return false
  }

  for (const key of aKeys) {
    if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) {
      return false
    }
  }

  return true
}

/**
 * @typedef {'local' | 'remote'} Side
 */

/**
 * Resolves a single value three ways.
 *
 * Returns `{ value }` when the result is unambiguous, or `{ conflict: true }`
 * when both sides changed the value differently.
 *
 * Rules:
 * - both sides equal                        -> that value
 * - one side unchanged relative to base     -> the other side (including deletion)
 * - added on both sides with different values, or modified on both sides
 *                                           -> conflict
 * - deleted on one side, modified on the other
 *                                           -> the modified value (data is never
 *                                              dropped because of a conflict)
 * @param {any} base
 * @param {any} local
 * @param {any} remote
 * @returns {{ conflict: false, value: any } | { conflict: true }}
 */
export function resolveThreeWay(base, local, remote) {
  if (deepEqual(local, remote)) {
    return { conflict: false, value: local }
  }

  if (base !== undefined) {
    if (deepEqual(local, base)) {
      return { conflict: false, value: remote }
    }

    if (deepEqual(remote, base)) {
      return { conflict: false, value: local }
    }
  }

  // Both differ from base (or there is no base) and from each other
  if (local === undefined) {
    return { conflict: false, value: remote }
  }

  if (remote === undefined) {
    return { conflict: false, value: local }
  }

  return { conflict: true }
}

/**
 * Three-way merge of two keyed maps (plain objects: key -> item).
 *
 * `mergeItem` is only called for real conflicts: the item exists on both
 * sides with different contents and both sides changed it relative to base
 * (or it has no base).
 *
 * The result never contains `undefined` values: deleted keys are omitted.
 * @param {Record<string, any> | undefined} base
 * @param {Record<string, any>} local
 * @param {Record<string, any>} remote
 * @param {(base: any, local: any, remote: any, key: string) => any} mergeItem
 * @returns {Record<string, any>}
 */
export function mergeMaps(base, local, remote, mergeItem) {
  const baseMap = base ?? {}

  /** @type {Record<string, any>} */
  const result = {}

  // Local keys first, then remote-only keys, so the result order is stable
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)])

  for (const key of keys) {
    const b = Object.hasOwn(baseMap, key) ? baseMap[key] : undefined
    const l = Object.hasOwn(local, key) ? local[key] : undefined
    const r = Object.hasOwn(remote, key) ? remote[key] : undefined

    const resolved = resolveThreeWay(b, l, r)
    const value = resolved.conflict ? mergeItem(b, l, r, key) : resolved.value

    if (value !== undefined) {
      result[key] = value
    }
  }

  return result
}

/**
 * @typedef {(base: any, local: any, remote: any, winner: Side) => any} FieldMerger
 */

/**
 * Field-by-field three-way merge of two records (plain objects). Fields
 * changed on only one side are taken from that side. Fields changed on both
 * sides are resolved by `fieldMergers[field]` when one is given, otherwise by
 * taking the value from `winner`.
 * @param {Record<string, any> | undefined} base
 * @param {Record<string, any>} local
 * @param {Record<string, any>} remote
 * @param {Side} winner
 * @param {Record<string, FieldMerger>} [fieldMergers]
 * @returns {Record<string, any>}
 */
export function mergeRecords(base, local, remote, winner, fieldMergers = {}) {
  const baseRecord = base ?? {}

  /** @type {Record<string, any>} */
  const result = {}

  const keys = new Set([...Object.keys(local), ...Object.keys(remote)])

  for (const key of keys) {
    const b = baseRecord[key]
    const l = local[key]
    const r = remote[key]

    const resolved = resolveThreeWay(b, l, r)

    let value

    if (!resolved.conflict) {
      value = resolved.value
    } else if (Object.hasOwn(fieldMergers, key)) {
      // Custom mergers can do better than "one side wins",
      // e.g. merging two lists or taking a maximum.
      value = fieldMergers[key](b, l, r, winner)
    } else {
      value = winner === 'local' ? l : r
    }

    if (value !== undefined) {
      result[key] = value
    }
  }

  return result
}

/**
 * Field merger that keeps the larger of two numbers (e.g. "last played at").
 * Like every field merger it is only called when both sides changed the field
 * differently. Non-numbers fall back to the winner's value.
 * @type {FieldMerger}
 */
export function maxFieldMerger(_base, local, remote, winner) {
  if (typeof local === 'number' && typeof remote === 'number') {
    return Math.max(local, remote)
  }

  return winner === 'local' ? local : remote
}

/**
 * @typedef {object} KeyedListOptions
 * @property {(item: any) => string} keyOf
 *   Stable identity of a list item (e.g. a playlist item id).
 * @property {(base: any, local: any, remote: any, winner: Side) => any} [mergeItem]
 *   Resolves an item changed on both sides. Defaults to `mergeRecords` with
 *   the list's winner.
 * @property {(item: any) => string} [dedupeOf]
 *   Optional secondary identity. When the same "thing" (e.g. the same video)
 *   is added on both sides concurrently under different keys, only the
 *   winner's copy is kept.
 */

/**
 * Builds a field merger for arrays of keyed items (e.g. the videos in a
 * playlist, or the channels in a profile). Items are merged three ways by
 * key, so additions and removals on both sides are all preserved.
 *
 * Ordering: the winner's order is kept, and items only known to the other side
 * are inserted after the item that precedes them on that side (or appended).
 * @param {KeyedListOptions} options
 * @returns {FieldMerger}
 */
export function keyedListMerger({ keyOf, mergeItem, dedupeOf }) {
  return (base, local, remote, winner) => {
    // Lists changed on only one side are taken as a whole (this keeps a
    // reorder done on one side). Only real conflicts are merged item by item.
    const resolved = resolveThreeWay(base, local, remote)
    if (!resolved.conflict) {
      return resolved.value
    }

    // A non-array on either side means the data isn't what we expect;
    // let the winner decide rather than guessing.
    if (!Array.isArray(local) || !Array.isArray(remote) || (base !== undefined && !Array.isArray(base))) {
      return winner === 'local' ? local : remote
    }

    const toMap = (list) => {
      /** @type {Record<string, any>} */
      const map = {}
      for (const item of list) {
        const key = keyOf(item)
        // Keep the first occurrence if a key is duplicated within one list
        if (!Object.hasOwn(map, key)) {
          map[key] = item
        }
      }
      return map
    }

    const baseMap = toMap(base ?? [])
    const localMap = toMap(local)
    const remoteMap = toMap(remote)

    const itemMerger = mergeItem ?? ((b, l, r, w) => mergeRecords(b, l, r, w))

    const merged = mergeMaps(baseMap, localMap, remoteMap, (b, l, r) => itemMerger(b, l, r, winner))

    /** @type {Map<string, string>} */
    let aliases = new Map()
    if (dedupeOf) {
      aliases = dedupeConcurrentAdditions(merged, baseMap, localMap, remoteMap, winner, keyOf, dedupeOf)
    }

    const winnerList = winner === 'local' ? local : remote
    const otherList = winner === 'local' ? remote : local

    return orderMergedList(merged, winnerList, otherList, keyOf, aliases)
  }
}

/**
 * Removes items that were added on both sides concurrently (not in base) and
 * represent the same thing according to `dedupeOf`, keeping the winner's copy.
 * Mutates `merged`.
 * @param {Record<string, any>} merged
 * @param {Record<string, any>} baseMap
 * @param {Record<string, any>} localMap
 * @param {Record<string, any>} remoteMap
 * @param {Side} winner
 * @param {(item: any) => string} keyOf
 * @param {(item: any) => string} dedupeOf
 * @returns {Map<string, string>} removed key -> key of the copy that was kept
 */
function dedupeConcurrentAdditions(merged, baseMap, localMap, remoteMap, winner, keyOf, dedupeOf) {
  const winnerMap = winner === 'local' ? localMap : remoteMap
  const loserMap = winner === 'local' ? remoteMap : localMap

  /** @type {Map<string, string>} identity -> winner key */
  const winnerAdded = new Map()

  for (const key of Object.keys(winnerMap)) {
    if (!Object.hasOwn(baseMap, key) && !Object.hasOwn(loserMap, key) && Object.hasOwn(merged, key)) {
      const identity = dedupeOf(winnerMap[key])
      // Items without an identity are never considered duplicates
      if (identity != null && !winnerAdded.has(identity)) {
        winnerAdded.set(identity, keyOf(winnerMap[key]))
      }
    }
  }

  /** @type {Map<string, string>} */
  const aliases = new Map()

  for (const key of Object.keys(loserMap)) {
    if (!Object.hasOwn(baseMap, key) && !Object.hasOwn(winnerMap, key) && Object.hasOwn(merged, key)) {
      const identity = dedupeOf(loserMap[key])
      if (identity != null && winnerAdded.has(identity)) {
        delete merged[key]
        aliases.set(key, winnerAdded.get(identity))
      }
    }
  }

  return aliases
}

/**
 * @param {Record<string, any>} merged
 * @param {any[]} primary
 * @param {any[]} secondary
 * @param {(item: any) => string} keyOf
 * @param {Map<string, string>} aliases keys removed by dedupe -> the key that replaced them
 * @returns {any[]}
 */
function orderMergedList(merged, primary, secondary, keyOf, aliases) {
  /** @type {string[]} */
  const order = []
  const placed = new Set()

  for (const item of primary) {
    const key = keyOf(item)
    if (Object.hasOwn(merged, key) && !placed.has(key)) {
      order.push(key)
      placed.add(key)
    }
  }

  // Insert secondary-only items right after their predecessor in the secondary list
  let previousKey = null
  for (const item of secondary) {
    const ownKey = keyOf(item)
    const key = aliases.get(String(ownKey)) ?? ownKey

    if (Object.hasOwn(merged, key) && !placed.has(key)) {
      const insertAt = previousKey === null ? 0 : order.indexOf(previousKey) + 1
      order.splice(insertAt, 0, key)
      placed.add(key)
    }

    if (placed.has(key)) {
      previousKey = key
    }
  }

  return order.map(key => merged[key])
}
