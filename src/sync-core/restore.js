// Pure helpers for backups and restores. Like merge.js, they work on plain JSON
// values and know nothing about the app.

import { deepEqual } from './merge.js'

/**
 * @typedef {object} MemberList a list of keyed things inside an item, e.g. the videos in a playlist
 * @property {string} field
 * @property {(member: any) => string} keyOf stable identity of a member
 * @property {(member: any) => string} [dedupeOf]
 *   Optional secondary identity: a missing member isn't put back when the list
 *   already has another one with the same secondary identity.
 */

/**
 * @typedef {'missing' | 'exact'} RestoreMode
 *   missing: put back what's missing, keep everything else as it is
 *   exact:   return to the backup, also undoing additions and changes
 */

/**
 * Returns `current` plus everything that `older` has and `current` doesn't:
 * whole items, and members of the lists inside items. Nothing in `current` is
 * changed or removed.
 * @param {Record<string, any>} older
 * @param {Record<string, any>} current
 * @param {MemberList[]} [memberLists]
 * @returns {Record<string, any>}
 */
export function addMissing(older, current, memberLists = []) {
  const result = { ...current }

  for (const [key, olderItem] of Object.entries(older)) {
    if (!Object.hasOwn(current, key)) {
      result[key] = olderItem
      continue
    }

    for (const { field, keyOf, dedupeOf } of memberLists) {
      const olderList = olderItem?.[field]
      const currentList = result[key]?.[field]
      if (Array.isArray(olderList) && Array.isArray(currentList)) {
        const list = addMissingMembers(olderList, currentList, keyOf, dedupeOf)
        if (list !== currentList) {
          result[key] = { ...result[key], [field]: list }
        }
      }
    }
  }

  return result
}

/**
 * Missing members go right after the member that precedes them in `older`.
 * So if `current` is `older` with some members removed, the result equals `older`.
 * @param {any[]} older
 * @param {any[]} current
 * @param {(member: any) => string} keyOf
 * @param {((member: any) => string) | undefined} dedupeOf
 * @returns {any[]} `current` itself when nothing is missing
 */
function addMissingMembers(older, current, keyOf, dedupeOf) {
  const currentKeys = new Set(current.map(keyOf))
  const olderKeys = new Set(older.map(keyOf))

  // Only members added since `older` can replace a missing one. Two copies that
  // were both in `older` are there on purpose.
  const replacements = new Set()
  if (dedupeOf) {
    for (const member of current) {
      if (!olderKeys.has(keyOf(member))) {
        replacements.add(dedupeOf(member))
      }
    }
  }

  /** @type {any[]} */
  const atStart = []
  /** @type {Map<string, any[]>} key of a current member -> missing members that follow it */
  const following = new Map()
  let target = atStart
  let found = false
  const added = new Set()

  for (const member of older) {
    const key = keyOf(member)
    if (currentKeys.has(key)) {
      if (!following.has(key)) {
        following.set(key, [])
      }
      target = following.get(key)
    } else if (!added.has(key) && !(dedupeOf && dedupeOf(member) != null && replacements.has(dedupeOf(member)))) {
      target.push(member)
      added.add(key)
      found = true
    }
  }

  if (!found) {
    return current
  }

  const result = [...atStart]
  for (const member of current) {
    const key = keyOf(member)
    result.push(member, ...(following.get(key) ?? []))
    following.delete(key)
  }
  return result
}

/**
 * @typedef {object} Changes
 * @property {number} added items
 * @property {number} changed items
 * @property {number} removed items
 * @property {number} membersAdded members of lists inside items, including those of added items
 * @property {number} membersRemoved members of lists inside items, including those of removed items
 */

/**
 * Counts what changes between two states of a collection.
 * @param {Record<string, any>} from
 * @param {Record<string, any>} to
 * @param {MemberList[]} [memberLists]
 * @returns {Changes}
 */
export function countChanges(from, to, memberLists = []) {
  const changes = { added: 0, changed: 0, removed: 0, membersAdded: 0, membersRemoved: 0 }

  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const before = Object.hasOwn(from, key) ? from[key] : undefined
    const after = Object.hasOwn(to, key) ? to[key] : undefined

    if (before === undefined) {
      changes.added++
    } else if (after === undefined) {
      changes.removed++
    } else if (deepEqual(before, after)) {
      continue
    } else {
      changes.changed++
    }

    for (const { field, keyOf } of memberLists) {
      const keys = item => new Set(Array.isArray(item?.[field]) ? item[field].map(keyOf) : [])
      const beforeKeys = keys(before)
      const afterKeys = keys(after)
      for (const memberKey of afterKeys) {
        if (!beforeKeys.has(memberKey)) {
          changes.membersAdded++
        }
      }
      for (const memberKey of beforeKeys) {
        if (!afterKeys.has(memberKey)) {
          changes.membersRemoved++
        }
      }
    }
  }

  return changes
}

/**
 * Whether going from `from` to `to` removes so much that it could be a mistake:
 * at least 100 things, or at least 5 that make up 10 % or more.
 * @param {Record<string, any>} from
 * @param {Record<string, any>} to
 * @param {MemberList[]} [memberLists]
 */
export function isLargeRemoval(from, to, memberLists = []) {
  const { removed, membersRemoved } = countChanges(from, to, memberLists)
  const count = removed + membersRemoved
  if (count >= 100) {
    return true
  }

  // Everything that is removed when nothing is left
  const all = countChanges(from, {}, memberLists)
  return count >= 5 && count >= 0.1 * (all.removed + all.membersRemoved)
}
