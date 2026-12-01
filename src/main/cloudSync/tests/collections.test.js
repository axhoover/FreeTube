// Two simulated FreeTube installs ("mac" and "windows"), each with real NeDB
// datastores (in memory), syncing through a WebDAV server.
//
// Uses an in-memory fake server by default. To run against a real server:
//   WEBDAV_TEST_URL=http://127.0.0.1:8765/dav/ WEBDAV_TEST_USER=alex WEBDAV_TEST_PASSWORD=secret \
//     node --test src/main/cloudSync/tests/

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'crypto'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import Datastore from '@seald-io/nedb'

import { FileStateStore, SyncEngine, WebDavClient } from '../../../sync-core/index.js'
import { createFakeWebDav } from '../../../sync-core/tests/fakeWebDav.js'
import { createFreeTubeCollections } from '../collections.js'

const ALL_ON = { settings: true, profiles: true, playlists: true, history: true, searchHistory: true }

function createDb() {
  const make = () => new Datastore({ inMemoryOnly: true })
  return {
    settings: make(),
    profiles: make(),
    playlists: make(),
    history: make(),
    searchHistory: make(),
  }
}

function createInstall(name, server, stateDir, remotePath) {
  const install = {
    db: createDb(),
    applied: [],
  }

  install.sync = async () => {
    const client = server.real
      ? new WebDavClient({ baseUrl: server.url, username: server.username, password: server.password })
      : new WebDavClient({ baseUrl: 'https://cloud.test/dav/', username: 'user', password: 'pass', fetch: server.fetch })

    const engine = new SyncEngine({
      client,
      remotePath,
      appId: 'freetube',
      collections: createFreeTubeCollections({
        db: install.db,
        enabled: ALL_ON,
        onApplied: (collection, changes) => {
          install.applied.push({ collection, changes })
        },
      }),
      stateStore: new FileStateStore(join(stateDir, name)),
      device: { deviceId: name, deviceName: name },
    })

    const results = await engine.sync()
    for (const result of results) {
      assert.equal(result.ok, true, `${name} ${result.name}: ${result.error}`)
    }
    return results
  }

  install.setting = async (_id) => (await install.db.settings.findOneAsync({ _id }))?.value
  install.historyIds = async () => (await install.db.history.findAsync({})).map(doc => doc.videoId).sort()
  install.playlist = async (_id) => install.db.playlists.findOneAsync({ _id })
  install.profile = async (_id) => install.db.profiles.findOneAsync({ _id })

  return install
}

function video(videoId, playlistItemId, timeAdded) {
  return { videoId, title: `Title ${videoId}`, author: 'Someone', authorId: 'UC1', lengthSeconds: 60, timeAdded, playlistItemId, type: 'video' }
}

function historyRecord(videoId, timeWatched, watchProgress) {
  return { videoId, title: `Title ${videoId}`, author: 'Someone', authorId: 'UC1', published: 0, description: '', viewCount: 1, lengthSeconds: 600, watchProgress, timeWatched, isLive: false, type: 'video' }
}

describe('FreeTube collections', () => {
  let stateDir
  let server
  let remotePath

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'freetube-sync-test-'))
    // A fresh folder per test, so a real server can be reused across tests
    remotePath = `AppSyncTest/${randomUUID()}/freetube`

    if (process.env.WEBDAV_TEST_URL) {
      server = {
        real: true,
        url: process.env.WEBDAV_TEST_URL,
        username: process.env.WEBDAV_TEST_USER ?? '',
        password: process.env.WEBDAV_TEST_PASSWORD ?? '',
      }
    } else {
      server = createFakeWebDav()
    }
  })

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true })
  })

  it('merges two existing installs and then keeps them in sync', async () => {
    const mac = createInstall('mac', server, stateDir, remotePath)
    const win = createInstall('windows', server, stateDir, remotePath)

    // ----- Mac: set up first -----
    await mac.db.settings.insertAsync([
      { _id: 'baseTheme', value: 'dark' },
      { _id: 'defaultQuality', value: '1080' },
      { _id: 'uiScale', value: 125 },
      { _id: 'bounds', value: { x: 1, y: 2, width: 3, height: 4 } },
      { _id: 'useProxy', value: true },
    ])
    await mac.db.history.insertAsync([
      historyRecord('v1', 1000, 10),
      historyRecord('v2', 2000, 20),
    ])
    await mac.db.playlists.insertAsync([
      { _id: 'favorites', playlistName: 'Favorites', protected: false, description: '', videos: [video('A', 'pa', 100)], createdAt: 50, lastUpdatedAt: 100 },
      { _id: 'ft-playlist--mac', playlistName: 'Mac list', protected: false, description: '', videos: [video('M', 'pm', 100)], createdAt: 60, lastUpdatedAt: 100 },
    ])
    await mac.db.profiles.insertAsync([
      { _id: 'allChannels', name: 'All Channels', bgColor: '#000', textColor: '#fff', subscriptions: [{ id: 'c1', name: 'One', thumbnail: '' }] },
    ])

    // ----- Windows: used independently before sync was set up -----
    await win.db.settings.insertAsync([
      { _id: 'baseTheme', value: 'light' },
      { _id: 'uiScale', value: 150 },
      { _id: 'region', value: 'GB' },
    ])
    await win.db.history.insertAsync([
      historyRecord('v2', 3000, 250), // watched v2 again, later and further
      historyRecord('v3', 1500, 30),
    ])
    await win.db.playlists.insertAsync([
      { _id: 'favorites', playlistName: 'Favorites', protected: false, description: '', videos: [video('B', 'pb', 200)], createdAt: 40, lastUpdatedAt: 200 },
    ])
    await win.db.profiles.insertAsync([
      { _id: 'allChannels', name: 'All Channels', bgColor: '#000', textColor: '#fff', subscriptions: [{ id: 'c2', name: 'Two', thumbnail: '' }] },
    ])

    await mac.sync()
    await win.sync()
    await mac.sync()

    for (const install of [mac, win]) {
      // Synced settings: Windows joined, so the existing (Mac) value wins conflicts
      assert.equal(await install.setting('baseTheme'), 'dark')
      assert.equal(await install.setting('defaultQuality'), '1080')
      assert.equal(await install.setting('region'), 'GB')

      // History: union, with the most recent viewing of v2
      assert.deepEqual(await install.historyIds(), ['v1', 'v2', 'v3'])
      const v2 = await install.db.history.findOneAsync({ videoId: 'v2' })
      assert.equal(v2.timeWatched, 3000)
      assert.equal(v2.watchProgress, 250)

      // Playlists: favorites from both, the Mac-only playlist everywhere
      const favorites = await install.playlist('favorites')
      assert.deepEqual(favorites.videos.map(v => v.videoId).sort(), ['A', 'B'])
      assert.equal(favorites.createdAt, 40)
      assert.equal(favorites.lastUpdatedAt, 200)
      assert.ok(await install.playlist('ft-playlist--mac'))

      // Profiles: subscriptions from both
      const profile = await install.profile('allChannels')
      assert.deepEqual(profile.subscriptions.map(c => c.id).sort(), ['c1', 'c2'])

      // Exactly one document per key
      assert.equal(await install.db.history.countAsync({ videoId: 'v2' }), 1)
      assert.equal(await install.db.settings.countAsync({ _id: 'baseTheme' }), 1)
    }

    // Device-specific settings stay put
    assert.equal(await mac.setting('uiScale'), 125)
    assert.equal(await win.setting('uiScale'), 150)
    assert.equal(await mac.setting('useProxy'), true)
    assert.equal(await win.setting('useProxy'), undefined)
    assert.equal(await win.setting('bounds'), undefined)

    // ----- Later: changes on both computers -----
    await mac.db.history.removeAsync({ videoId: 'v1' })
    await mac.db.playlists.updateAsync({ _id: 'favorites' }, { $pull: { videos: { playlistItemId: 'pa' } }, $set: { lastUpdatedAt: 300 } })
    await win.db.settings.updateAsync({ _id: 'defaultQuality' }, { _id: 'defaultQuality', value: '720' }, { upsert: true })
    await win.db.history.updateAsync({ videoId: 'v3' }, { $set: { watchProgress: 99 } })
    await win.db.profiles.updateAsync({ _id: 'allChannels' }, { $pull: { subscriptions: { id: 'c1' } } })

    await mac.sync()
    await win.sync()
    await mac.sync()

    for (const install of [mac, win]) {
      assert.deepEqual(await install.historyIds(), ['v2', 'v3'])
      assert.equal((await install.db.history.findOneAsync({ videoId: 'v3' })).watchProgress, 99)
      assert.deepEqual((await install.playlist('favorites')).videos.map(v => v.videoId), ['B'])
      assert.equal(await install.setting('defaultQuality'), '720')
      assert.deepEqual((await install.profile('allChannels')).subscriptions.map(c => c.id), ['c2'])
    }

    // Nothing left to do
    const results = await mac.sync()
    assert.equal(results.every(result => !result.uploaded && result.upserted === 0 && result.deleted === 0), true)
  })

  it('a fresh install joining an existing setup adopts the server data and changes nothing on it', async () => {
    const mac = createInstall('mac', server, stateDir, remotePath)
    const win = createInstall('windows', server, stateDir, remotePath)

    // ----- Mac: the existing setup -----
    await mac.db.settings.insertAsync([
      { _id: 'baseTheme', value: 'dark' },
      { _id: 'quickBookmarkTargetPlaylistId', value: 'ft-playlist--mac' },
      { _id: 'defaultProfile', value: 'ft-profile-music' },
    ])
    await mac.db.history.insertAsync([historyRecord('v1', 1000, 10), historyRecord('v2', 2000, 20)])
    await mac.db.playlists.insertAsync([
      { _id: 'favorites', playlistName: 'My Faves', protected: false, description: 'edited on the mac', videos: [video('A', 'pa', 100)], createdAt: 50, lastUpdatedAt: 100 },
      { _id: 'watchLater', playlistName: 'Watch Later', protected: false, description: 'Videos to watch later', videos: [video('W', 'pw', 100)], createdAt: 50, lastUpdatedAt: 100 },
      { _id: 'ft-playlist--mac', playlistName: 'Mac list', protected: false, description: '', videos: [video('M', 'pm', 100)], createdAt: 60, lastUpdatedAt: 100 },
    ])
    await mac.db.profiles.insertAsync([
      { _id: 'allChannels', name: 'Alle Kanäle', bgColor: '#111111', textColor: '#eeeeee', subscriptions: [{ id: 'c1', name: 'One', thumbnail: '' }, { id: 'c2', name: 'Two', thumbnail: '' }] },
      { _id: 'ft-profile-music', name: 'Music', bgColor: '#222222', textColor: '#dddddd', subscriptions: [{ id: 'c2', name: 'Two', thumbnail: '' }] },
    ])
    await mac.sync()

    const snapshot = async (install) => ({
      settings: await install.db.settings.findAsync({}),
      history: (await install.db.history.findAsync({})).map(({ _id, ...rest }) => rest),
      playlists: await install.db.playlists.findAsync({}),
      profiles: await install.db.profiles.findAsync({}),
    })
    const sortById = list => [...list].sort((a, b) => String(a._id ?? a.videoId).localeCompare(String(b._id ?? b.videoId)))
    const normalized = async (install) => Object.fromEntries(Object.entries(await snapshot(install)).map(([name, list]) => [name, sortById(list)]))

    const macBefore = await normalized(mac)
    const serverBefore = server.real ? null : structuredClone(Object.fromEntries([...server.files].map(([path, file]) => [path, file.body.toString('utf8')])))

    // ----- Windows: freshly installed, as FreeTube creates it on first start -----
    const now = Date.now()
    await win.db.settings.insertAsync([{ _id: 'quickBookmarkTargetPlaylistId', value: 'favorites' }])
    await win.db.playlists.insertAsync([
      { _id: 'favorites', playlistName: 'Favorites', protected: false, description: 'Your favorite videos', videos: [], createdAt: now, lastUpdatedAt: now },
      { _id: 'watchLater', playlistName: 'Watch Later', protected: false, description: 'Videos to watch later', videos: [], createdAt: now, lastUpdatedAt: now },
    ])
    await win.db.profiles.insertAsync([
      { _id: 'allChannels', name: 'All Channels', bgColor: '#000000', textColor: '#FFFFFF', subscriptions: [] },
    ])

    const results = await win.sync()

    // The server copy is not touched, except for the default playlists' timestamps
    for (const result of results) {
      if (result.name === 'playlists') {
        assert.equal(result.uploaded, true) // lastUpdatedAt: max(mac, now)
      } else {
        assert.equal(result.uploaded, false, `${result.name} should not have been uploaded`)
      }
    }
    if (!server.real) {
      for (const [path, body] of Object.entries(serverBefore)) {
        if (!path.endsWith('/playlists.json')) {
          assert.equal(server.files.get(path).body.toString('utf8'), body, `${path} changed`)
        }
      }
    }

    // Windows now has exactly the Mac's data (apart from those timestamps)
    const withoutPlaylistTimes = data => ({
      ...data,
      playlists: data.playlists.map(({ lastUpdatedAt, createdAt, ...rest }) => rest),
    })
    assert.deepEqual(withoutPlaylistTimes(await normalized(win)), withoutPlaylistTimes(macBefore))

    // And the Mac gets nothing back but the timestamps
    await mac.sync()
    assert.deepEqual(withoutPlaylistTimes(await normalized(mac)), withoutPlaylistTimes(macBefore))
    assert.equal((await mac.playlist('favorites')).createdAt, 50)
  })

  it('reports applied changes so open windows can be updated', async () => {
    const mac = createInstall('mac', server, stateDir, remotePath)
    const win = createInstall('windows', server, stateDir, remotePath)

    await mac.db.settings.insertAsync({ _id: 'baseTheme', value: 'dark' })
    await mac.db.history.insertAsync(historyRecord('v1', 1000, 10))
    await mac.sync()
    await win.sync()

    const byCollection = Object.fromEntries(win.applied.map(({ collection, changes }) => [collection, changes]))
    assert.deepEqual(byCollection.settings, { upserts: [{ _id: 'baseTheme', value: 'dark' }], deletes: [] })
    assert.equal(byCollection.history.upserts[0].videoId, 'v1')
    // NeDB's internal ids are never synced
    assert.equal(Object.hasOwn(byCollection.history.upserts[0], '_id'), false)
    assert.equal(byCollection.playlists, undefined)
  })

  it('keeps device-specific settings from other devices on the server', async () => {
    const mac = createInstall('mac', server, stateDir, remotePath)
    await mac.db.settings.insertAsync({ _id: 'baseTheme', value: 'dark' })
    await mac.sync()

    if (server.real) {
      return
    }

    // e.g. a future version that syncs uiScale wrote it to the server
    const path = `${remotePath}/settings.json`
    const document = server.readJson(path)
    document.items.uiScale = { _id: 'uiScale', value: 200 }
    server.writeJson(path, document)

    await mac.db.settings.insertAsync({ _id: 'region', value: 'DE' })
    await mac.sync()

    const after = server.readJson(path).items
    assert.deepEqual(after.uiScale, { _id: 'uiScale', value: 200 })
    assert.deepEqual(after.region, { _id: 'region', value: 'DE' })
    assert.equal(await mac.setting('uiScale'), undefined)
  })

  it('history: keeps the last viewed playlist fields together', async () => {
    const mac = createInstall('mac', server, stateDir, remotePath)
    const win = createInstall('windows', server, stateDir, remotePath)

    await mac.db.history.insertAsync(historyRecord('v1', 1000, 10))
    await mac.sync()
    await win.sync()

    await mac.db.history.updateAsync({ videoId: 'v1' }, { $set: { timeWatched: 2000, lastViewedPlaylistId: 'p1', lastViewedPlaylistType: 'user', lastViewedPlaylistItemId: 'i1' } })
    await win.db.history.updateAsync({ videoId: 'v1' }, { $set: { timeWatched: 3000, lastViewedPlaylistId: 'p2', lastViewedPlaylistType: 'youtube' } })

    await mac.sync()
    await win.sync()
    await mac.sync()

    for (const install of [mac, win]) {
      const record = await install.db.history.findOneAsync({ videoId: 'v1' })
      assert.equal(record.timeWatched, 3000)
      assert.equal(record.lastViewedPlaylistId, 'p2')
      assert.equal(record.lastViewedPlaylistType, 'youtube')
      assert.equal(Object.hasOwn(record, 'lastViewedPlaylistItemId'), false)
    }
  })
})
