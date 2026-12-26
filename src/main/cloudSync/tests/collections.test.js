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

import { FileStateStore, SyncEngine, WebDavClient, previewRestore } from '../../../sync-core/index.js'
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

  const createEngine = () => {
    const client = server.real
      ? new WebDavClient({ baseUrl: server.url, username: server.username, password: server.password })
      : new WebDavClient({ baseUrl: 'https://cloud.test/dav/', username: 'user', password: 'pass', fetch: server.fetch })

    return new SyncEngine({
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
  }

  const check = (results) => {
    for (const result of results) {
      assert.equal(result.ok, true, `${name} ${result.name}: ${result.error}`)
    }
    return results
  }

  install.sync = async () => check(await createEngine().sync())
  install.restore = async (backups, mode) => check(await createEngine().restore(backups, mode))
  install.preview = async (name, items, mode) => previewRestore(createEngine().collections.find(collection => collection.name === name), items, mode)
  install.backUp = async () => Object.fromEntries(await Promise.all(createEngine().collections.map(async ({ name, readLocal }) => [name, await readLocal()])))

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

  it('restores playlist videos and subscriptions without undoing newer changes', async () => {
    const mac = createInstall('mac', server, stateDir, remotePath)
    const win = createInstall('windows', server, stateDir, remotePath)
    const channels = ['UC1', 'UC2', 'UC3'].map(id => ({ id, name: id, thumbnail: null }))
    const profile = { _id: 'allChannels', name: 'All Channels', bgColor: '#000', textColor: '#fff', subscriptions: channels }
    const playlist = { _id: 'watchLater', playlistName: 'Watch Later', videos: [video('v1', 'p1', 1), video('v2', 'p2', 2)], createdAt: 1, lastUpdatedAt: 2 }
    await mac.db.profiles.insertAsync(profile)
    await mac.db.playlists.insertAsync(playlist)
    await mac.db.history.insertAsync(['v1', 'v2'].map((id, index) => historyRecord(id, 100 + index, 5)))
    await mac.db.settings.insertAsync({ _id: 'baseTheme', value: 'dark' })
    await mac.sync()
    await win.sync()
    const backup = await mac.backUp()

    await win.db.profiles.updateAsync({ _id: 'allChannels' }, { ...profile, name: 'Renamed', subscriptions: [{ id: 'UC9', name: 'UC9', thumbnail: null }] })
    await win.db.playlists.updateAsync({ _id: 'watchLater' }, { ...playlist, videos: [video('v3', 'p3', 3)], lastUpdatedAt: 3 })
    await win.db.history.removeAsync({}, { multi: true })
    await win.db.settings.updateAsync({ _id: 'baseTheme' }, { _id: 'baseTheme', value: 'light' })
    await win.sync()
    await mac.sync()

    assert.deepEqual(await mac.preview('profiles', backup.profiles, 'missing'), { added: 0, changed: 1, removed: 0, membersAdded: 3, membersRemoved: 0 })
    assert.deepEqual(await mac.preview('playlists', backup.playlists, 'exact'), { added: 0, changed: 1, removed: 0, membersAdded: 2, membersRemoved: 1 })
    assert.deepEqual(await mac.preview('history', backup.history, 'missing'), { added: 2, changed: 0, removed: 0, membersAdded: 0, membersRemoved: 0 })

    await mac.restore(backup, 'missing')
    await win.sync()
    for (const install of [mac, win]) {
      const { name, subscriptions } = await install.profile('allChannels')
      assert.equal(name, 'Renamed')
      assert.deepEqual(subscriptions.map(({ id }) => id).toSorted(), ['UC1', 'UC2', 'UC3', 'UC9'])
      assert.deepEqual((await install.playlist('watchLater')).videos.map(({ videoId }) => videoId).toSorted(), ['v1', 'v2', 'v3'])
      assert.deepEqual(await install.historyIds(), ['v1', 'v2'])
      assert.equal(await install.setting('baseTheme'), 'light')
    }

    await mac.restore(backup, 'exact')
    await win.sync()
    for (const install of [mac, win]) {
      assert.deepEqual(await install.backUp(), backup)
    }
  })

  // The first iPad app (freetube-ios) doesn't know about restores. This follows its SyncClient.swift:
  // it needs these exact fields, only writes history.json, and only sends new viewings.
  async function syncLikeFirstIPadApp(viewings) {
    const auth = `Basic ${Buffer.from('user:pass').toString('base64')}`
    const request = (method, name, headers = {}, body = undefined) => server.fetch(`https://cloud.test/dav/${remotePath}/${name}`, {
      method, headers: { Authorization: auth, 'Accept-Encoding': 'identity', ...headers }, body,
    })

    const manifest = await (await request('GET', 'manifest.json')).json()
    assert.equal(manifest.format, 'sync-core/1')
    assert.equal(manifest.appId, 'freetube')
    assert.equal(manifest.encryption, null)

    let history
    for (const name of ['profiles.json', 'playlists.json', 'history.json']) {
      const response = await request('GET', name)
      assert.equal(response.status, 200)
      const document = await response.json()
      assert.equal(document.format, 'sync-core/1')
      assert.equal(document.datasetId, manifest.datasetId)
      assert.ok(document.items !== null && typeof document.items === 'object' && !Array.isArray(document.items))
      history = { document, etag: response.headers.get('etag') }
    }

    const { document, etag } = history
    for (const { videoId, timeWatched, watchProgress } of viewings) {
      const existing = document.items[videoId]
      assert.ok(!existing || typeof existing.timeWatched === 'number')
      if (!existing) {
        document.items[videoId] = historyRecord(videoId, timeWatched, watchProgress)
      } else if (existing.timeWatched < timeWatched) {
        document.items[videoId] = { ...existing, timeWatched, watchProgress }
      }
    }
    const response = await request('PUT', 'history.json', { 'If-Match': etag }, JSON.stringify({ ...document, updatedBy: 'iPad' }))
    assert.equal(response.status, 204)
  }

  for (const mode of ['missing', 'exact']) {
    it(`works with the first iPad app reconnecting after a restore (${mode})`, async (context) => {
      if (server.real) {
        context.skip('uses the fake server')
        return
      }

      const mac = createInstall('mac', server, stateDir, remotePath)
      const win = createInstall('windows', server, stateDir, remotePath)
      await mac.db.history.insertAsync(['v1', 'v2', 'v3'].map((id, index) => historyRecord(id, 100 + index, 5)))
      await mac.sync()
      await win.sync()
      const backup = await mac.backUp()

      await mac.db.history.removeAsync({}, { multi: true })
      await mac.db.history.insertAsync(historyRecord('junk', 200, 1))
      await mac.sync()
      await mac.restore(backup, mode)

      // Watched offline: a restored video, a new one, and one with older progress than the server's
      await syncLikeFirstIPadApp([
        { videoId: 'v1', timeWatched: 300, watchProgress: 42 },
        { videoId: 'plane', timeWatched: 301, watchProgress: 43 },
        { videoId: 'v2', timeWatched: 1, watchProgress: 44 },
      ])

      for (const install of [win, mac]) {
        await install.sync()
        assert.deepEqual(await install.historyIds(), [...(mode === 'missing' ? ['junk'] : []), 'plane', 'v1', 'v2', 'v3'])
        const items = (await install.backUp()).history
        assert.equal(items.v1.watchProgress, 42)
        assert.equal(items.v2.watchProgress, 5)
      }
      assert.ok(server.readJson(`${remotePath}/manifest.json`).restores.history.id)
    })
  }
})
