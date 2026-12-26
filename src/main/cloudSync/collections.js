// FreeTube-specific part of cloud sync: how each FreeTube datastore maps onto
// a sync-core collection, and how conflicts are resolved for each data type.

import { keyedListMerger, maxFieldMerger, mergeRecords, resolveThreeWay } from '../../sync-core/index.js'

/**
 * Settings that only make sense on the device they were set on.
 * Keep in sync with NON_TRANSFERABLE_SETTINGS in src/renderer/store/modules/settings.js
 * (that module can't be imported here, as it depends on the renderer).
 */
export const DEVICE_SPECIFIC_SETTINGS = new Set([
  // Window position and size
  'bounds',

  // Display scaling differs between screens
  'uiScale',

  // NON_TRANSFERABLE_SETTINGS
  'useProxy',
  'proxyProtocol',
  'proxyHostname',
  'proxyPort',
  'proxyUsername',
  'proxyPassword',
  'externalPlayer',
  'externalPlayerExecutable',
  'externalPlayerIgnoreWarnings',
  'externalPlayerIgnoreDefaultArgs',
  'externalPlayerCustomArgs',
  'showAddedExternalPlayerCustomArgs',
  'disableSmoothScrolling',
  'hideToTrayOnMinimize',
  'screenshotAskPath',
  'screenshotFolderPath',
  'backendFallback',
  'backendPreference',
  'proxyVideos',
])

const HISTORY_PLAYLIST_FIELDS = ['lastViewedPlaylistId', 'lastViewedPlaylistType', 'lastViewedPlaylistItemId']

const SUBSCRIPTIONS = {
  keyOf: channel => channel?.id,
}

const PLAYLIST_VIDEOS = {
  keyOf: video => video?.playlistItemId ?? video?.videoId,
  // The same video added on both devices before they synced: keep one copy
  dedupeOf: video => video?.videoId,
}

export const COLLECTION_NAMES = ['settings', 'profiles', 'playlists', 'history', 'searchHistory']

/**
 * @param {any} value
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Removes NeDB's internal `_id` from documents that are keyed by something else.
 * @param {Record<string, any>} doc
 */
function withoutNedbId(doc) {
  const { _id, ...rest } = doc
  return rest
}

/**
 * Picks the conflict winner by comparing a timestamp field.
 * Equal or missing timestamps: the server wins on a first sync (so a newly
 * added device adopts the existing data), otherwise this device wins.
 * @param {any} local
 * @param {any} remote
 * @param {string} field
 * @param {boolean} firstSync
 * @returns {'local' | 'remote'}
 */
function winnerByTimestamp(local, remote, field, firstSync) {
  const l = typeof local?.[field] === 'number' ? local[field] : -Infinity
  const r = typeof remote?.[field] === 'number' ? remote[field] : -Infinity

  if (l > r) {
    return 'local'
  }

  if (r > l) {
    return 'remote'
  }

  return firstSync ? 'remote' : 'local'
}

/**
 * @param {any} _base
 * @param {any} local
 * @param {any} remote
 * @param {'local' | 'remote'} winner
 */
function minFieldMerger(_base, local, remote, winner) {
  if (typeof local === 'number' && typeof remote === 'number') {
    return Math.min(local, remote)
  }

  return winner === 'local' ? local : remote
}

/**
 * @typedef {object} AppliedChanges
 * @property {any[]} upserts
 * @property {string[]} deletes
 */

/**
 * @param {object} options
 * @param {typeof import('../../datastores/index')} options.db the NeDB datastores
 * @param {(collection: string, changes: AppliedChanges) => Promise<void> | void} options.onApplied
 *   Called after changes are written locally, so open windows can be updated.
 * @param {Record<string, boolean>} options.enabled which collections to sync
 * @returns {import('../../sync-core/engine.js').CollectionAdapter[]}
 */
export function createFreeTubeCollections({ db, onApplied, enabled }) {
  /** @type {Record<string, import('../../sync-core/engine.js').CollectionAdapter>} */
  const all = {
    settings: {
      name: 'settings',

      isUnmanagedKey: key => DEVICE_SPECIFIC_SETTINGS.has(key),

      readLocal: async () => {
        const docs = await db.settings.findAsync({})
        const items = {}
        for (const { _id, value } of docs) {
          if (typeof _id === 'string' && !DEVICE_SPECIFIC_SETTINGS.has(_id)) {
            items[_id] = { _id, value }
          }
        }
        return items
      },

      applyLocal: async (changes) => {
        for (const { _id, value } of changes.upserts) {
          await db.settings.updateAsync({ _id }, { _id, value }, { upsert: true })
        }
        for (const _id of changes.deletes) {
          await db.settings.removeAsync({ _id })
        }
        await onApplied('settings', changes)
      },

      // A setting is a single value, so one side wins as a whole
      mergeItem: (_base, local, remote, { firstSync }) => (firstSync ? remote : local),

      isValidItem: (item, key) => isPlainObject(item) && item._id === key && Object.hasOwn(item, 'value') && Object.keys(item).length === 2,
    },

    profiles: {
      name: 'profiles',

      readLocal: async () => {
        const docs = await db.profiles.findAsync({})
        return Object.fromEntries(docs.map(doc => [doc._id, doc]))
      },

      applyLocal: async (changes) => {
        for (const profile of changes.upserts) {
          await db.profiles.updateAsync({ _id: profile._id }, profile, { upsert: true })
        }
        for (const _id of changes.deletes) {
          await db.profiles.removeAsync({ _id })
        }
        await onApplied('profiles', changes)
      },

      // Profiles have no modification time: name/colours follow the usual
      // winner, while subscriptions are merged channel by channel.
      mergeItem: (base, local, remote, { firstSync }) => mergeRecords(base, local, remote, firstSync ? 'remote' : 'local', {
        subscriptions: keyedListMerger(SUBSCRIPTIONS),
      }),

      memberLists: [{ field: 'subscriptions', ...SUBSCRIPTIONS }],

      isValidItem: (item, key) => isPlainObject(item) && item._id === key && typeof item.name === 'string' && Array.isArray(item.subscriptions) &&
        item.subscriptions.every(channel => isPlainObject(channel) && typeof channel.id === 'string'),
    },

    playlists: {
      name: 'playlists',

      readLocal: async () => {
        const docs = await db.playlists.findAsync({})
        return Object.fromEntries(docs.map(doc => [doc._id, doc]))
      },

      applyLocal: async (changes) => {
        for (const playlist of changes.upserts) {
          await db.playlists.updateAsync({ _id: playlist._id }, playlist, { upsert: true })
        }
        for (const _id of changes.deletes) {
          await db.playlists.removeAsync({ _id })
        }
        await onApplied('playlists', changes)
      },

      // On a device's first sync, the server's name, description etc. win: a fresh
      // install creates its default playlists (Favorites, Watch Later) with
      // lastUpdatedAt = now, which would otherwise beat the existing, edited ones.
      // Videos are merged either way, so none are lost.
      mergeItem: (base, local, remote, { firstSync }) => mergeRecords(base, local, remote, firstSync ? 'remote' : winnerByTimestamp(local, remote, 'lastUpdatedAt', false), {
        videos: keyedListMerger(PLAYLIST_VIDEOS),
        lastUpdatedAt: maxFieldMerger,
        lastPlayedAt: maxFieldMerger,
        createdAt: minFieldMerger,
      }),

      memberLists: [{ field: 'videos', ...PLAYLIST_VIDEOS }],

      isValidItem: (item, key) => isPlainObject(item) && item._id === key && typeof item.playlistName === 'string' && Array.isArray(item.videos) &&
        item.videos.every(video => isPlainObject(video) && typeof video.videoId === 'string'),
    },

    history: {
      name: 'history',

      readLocal: async () => {
        const docs = await db.history.findAsync({})
        const items = {}
        for (const doc of docs) {
          if (typeof doc.videoId === 'string') {
            items[doc.videoId] = withoutNedbId(doc)
          }
        }
        return items
      },

      applyLocal: async (changes) => {
        for (const record of changes.upserts) {
          await db.history.updateAsync({ videoId: record.videoId }, record, { upsert: true })
        }
        for (const videoId of changes.deletes) {
          await db.history.removeAsync({ videoId }, { multi: true })
        }
        await onApplied('history', changes)
      },

      // The most recent viewing wins (watch progress, last viewed playlist),
      // other fields (title, etc.) merge normally.
      mergeItem: (base, local, remote, { firstSync }) => {
        const winner = winnerByTimestamp(local, remote, 'timeWatched', firstSync)
        const merged = mergeRecords(base, local, remote, winner, { timeWatched: maxFieldMerger })

        // The "last viewed playlist" fields only make sense together
        const pick = record => record === undefined
          ? undefined
          : Object.fromEntries(HISTORY_PLAYLIST_FIELDS.filter(field => record[field] !== undefined).map(field => [field, record[field]]))

        const resolved = resolveThreeWay(pick(base), pick(local), pick(remote))
        const group = resolved.conflict ? pick(winner === 'local' ? local : remote) : resolved.value

        for (const field of HISTORY_PLAYLIST_FIELDS) {
          if (group?.[field] === undefined) {
            delete merged[field]
          } else {
            merged[field] = group[field]
          }
        }

        return merged
      },

      isValidItem: (item, key) => isPlainObject(item) && item.videoId === key && typeof item.timeWatched === 'number' && !Object.hasOwn(item, '_id'),
    },

    searchHistory: {
      name: 'searchHistory',

      readLocal: async () => {
        const docs = await db.searchHistory.findAsync({})
        return Object.fromEntries(docs.map(doc => [doc._id, doc]))
      },

      applyLocal: async (changes) => {
        for (const entry of changes.upserts) {
          await db.searchHistory.updateAsync({ _id: entry._id }, entry, { upsert: true })
        }
        for (const _id of changes.deletes) {
          await db.searchHistory.removeAsync({ _id })
        }
        await onApplied('searchHistory', changes)
      },

      mergeItem: (base, local, remote, { firstSync }) => mergeRecords(base, local, remote, winnerByTimestamp(local, remote, 'lastUpdatedAt', firstSync), {
        lastUpdatedAt: maxFieldMerger,
      }),

      isValidItem: (item, key) => isPlainObject(item) && item._id === key,
    },
  }

  return COLLECTION_NAMES.filter(name => enabled[name]).map(name => all[name])
}
