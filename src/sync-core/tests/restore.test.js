import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { FileBackupStore } from '../backupStore.js'
import { SyncEngine } from '../engine.js'
import { addMissing, countChanges, isLargeRemoval } from '../restore.js'
import { FileStateStore } from '../stateStore.js'
import { WebDavClient } from '../webdav.js'
import { createFakeWebDav } from './fakeWebDav.js'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const NOTES = 'AppSync/testapp/notes.json'
const MANIFEST = 'AppSync/testapp/manifest.json'

const LISTS = [{ field: 'tags', keyOf: tag => tag.id, dedupeOf: tag => tag.name }]

const tag = (id, name = id) => ({ id, name })

describe('addMissing', () => {
  it('adds missing items without changing existing ones', () => {
    const older = { a: { v: 1 }, b: { v: 1 } }
    const current = { b: { v: 2 }, c: { v: 3 } }
    assert.deepEqual(addMissing(older, current), { a: { v: 1 }, b: { v: 2 }, c: { v: 3 } })
    assert.deepEqual(current, { b: { v: 2 }, c: { v: 3 } })
  })

  it('recreates the older list exactly, whichever members were removed', () => {
    const tags = ['1', '2', '3', '4', '5'].map(id => tag(id))
    for (let mask = 0; mask < 2 ** tags.length; mask++) {
      const current = { a: { tags: tags.filter((_, index) => mask & (1 << index)) } }
      assert.deepEqual(addMissing({ a: { tags } }, current, LISTS), { a: { tags } })
    }
  })

  it('keeps new members and the current order', () => {
    const older = { a: { tags: [tag('1'), tag('2'), tag('3')] } }
    const current = { a: { tags: [tag('3'), tag('new'), tag('1')], other: true } }
    assert.deepEqual(addMissing(older, current, LISTS), { a: { tags: [tag('3'), tag('new'), tag('1'), tag('2')], other: true } })
  })

  it('does not put back a member that was replaced by a new one for the same thing', () => {
    const older = { a: { tags: [tag('1', 'x'), tag('2', 'y')] } }
    const current = { a: { tags: [tag('9', 'x')] } }
    assert.deepEqual(addMissing(older, current, LISTS), { a: { tags: [tag('2', 'y'), tag('9', 'x')] } })
  })

  it('puts back one of two copies that were both there on purpose', () => {
    const older = { a: { tags: [tag('1', 'x'), tag('2', 'x')] } }
    assert.deepEqual(addMissing(older, { a: { tags: [tag('1', 'x')] } }, LISTS), older)
  })
})

describe('countChanges and isLargeRemoval', () => {
  it('counts items and members', () => {
    const from = { a: { tags: [tag('1'), tag('2')] }, b: { tags: [tag('3')] }, same: { tags: [] } }
    const to = { a: { tags: [tag('2'), tag('4')] }, c: { tags: [tag('5')] }, same: { tags: [] } }
    assert.deepEqual(countChanges(from, to, LISTS), { added: 1, changed: 1, removed: 1, membersAdded: 2, membersRemoved: 2 })
  })

  it('recognises large removals', () => {
    const items = count => Object.fromEntries(Array.from({ length: count }, (_, index) => [`n${index}`, { v: 1 }]))
    assert.equal(isLargeRemoval(items(1000), items(901)), false)
    assert.equal(isLargeRemoval(items(1000), items(900)), true)
    assert.equal(isLargeRemoval(items(50), items(45)), true)
    assert.equal(isLargeRemoval(items(60), items(55)), false)
    assert.equal(isLargeRemoval(items(4), {}), false)
    assert.equal(isLargeRemoval(items(5), items(500)), false)
    assert.equal(isLargeRemoval({ a: { tags: ['1', '2', '3', '4', '5'].map(id => tag(id)) } }, { a: { tags: [] } }, LISTS), true)
  })
})

describe('FileBackupStore', () => {
  let directory
  let now
  let store

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'sync-core-backups-'))
    now = 1_800_000_000_000
    store = new FileBackupStore(directory, { appId: 'testapp', now: () => now })
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  const daily = (items = {}, collection = 'notes') => store.saveIfDue(collection, items, { reason: 'daily', createdAt: now, asOf: now - 1000 })

  it('lists collections that were backed up together as one backup, and reads them back', async () => {
    await store.save('notes', { n: { text: 'é' } }, { reason: 'before-restore', createdAt: now, asOf: now - 5 })
    await store.save('my-other_notes', {}, { reason: 'before-restore', createdAt: now, asOf: now - 1 })

    const [backup, ...others] = await store.list()
    assert.equal(others.length, 0)
    assert.deepEqual({ ...backup, collections: backup.collections.toSorted() },
      { id: String(now), createdAt: now, asOf: now - 1, reason: 'before-restore', collections: ['my-other_notes', 'notes'] })
    assert.deepEqual(await store.read(backup.id, 'notes'), { n: { text: 'é' } })
    await assert.rejects(store.read(backup.id, 'missing'), /no longer exists/)
    await assert.rejects(store.read('../../etc', 'notes'), /no longer exists/)
  })

  it('shows the most notable reason when collections were backed up for different ones', async () => {
    await store.save('a', {}, { reason: 'daily', createdAt: now, asOf: now })
    await store.save('b', {}, { reason: 'before-removal', createdAt: now, asOf: now })
    await store.save('c', {}, { reason: 'daily', createdAt: now, asOf: now })
    const backups = await store.list()
    assert.equal(backups.length, 1)
    assert.equal(backups[0].reason, 'before-removal')
    assert.equal(backups[0].collections.length, 3)
  })

  it('has no backups when the folder does not exist', async () => {
    assert.deepEqual(await new FileBackupStore(join(directory, 'none'), { appId: 'testapp' }).list(), [])
  })

  it('makes one daily backup per day and collection', async () => {
    assert.equal(await daily(), true)
    now += 23 * HOUR
    assert.equal(await daily(), false)
    assert.equal(await daily({}, 'other'), true)
    now += HOUR
    assert.equal(await daily(), true)
  })

  it('does not store the same state twice', async () => {
    await store.saveIfDue('notes', {}, { reason: 'daily', createdAt: now, asOf: 5 })
    assert.equal(await store.saveIfDue('notes', {}, { reason: 'before-removal', createdAt: now + 1, asOf: 5 }), false)
  })

  it('keeps making backups after the clock was wrong', async () => {
    now += 365 * DAY
    await daily()
    now -= 365 * DAY
    assert.equal(await daily(), true)
    now += HOUR
    assert.equal(await daily(), false)
  })

  it('deletes backups after 14 days, but always keeps the newest three', async () => {
    for (let day = 0; day < 20; day++) {
      await daily()
      now += DAY
    }
    now -= DAY
    assert.equal((await store.list()).length, 15) // today and the 14 days before

    now += 100 * DAY
    await store.cleanUp()
    assert.equal((await store.list()).length, 3)
  })

  it('leaves other files alone and removes only old unfinished backups', async () => {
    await writeFile(join(directory, 'notes.txt'), '')
    await writeFile(join(directory, 'new.json.gz.tmp'), '')
    await writeFile(join(directory, 'old.json.gz.tmp'), '')
    await utimes(join(directory, 'old.json.gz.tmp'), new Date(0), new Date(0))
    await store.cleanUp()
    assert.deepEqual((await readdir(directory)).toSorted(), ['new.json.gz.tmp', 'notes.txt'])
  })

  it('refuses damaged backups and backups of another app', async () => {
    await daily({ n: 1 })
    const [{ id }] = await store.list()
    await assert.rejects(new FileBackupStore(directory, { appId: 'other' }).read(id, 'notes'), /unexpected format/)

    const file = join(directory, (await readdir(directory))[0])
    const content = await readFile(file)
    await writeFile(file, content.subarray(0, content.length - 10))
    await assert.rejects(store.read(id, 'notes'), /can't be read/)
  })
})

for (const passphrase of [null, 'correct horse']) {
  describe(`restoring a backup ${passphrase ? 'with' : 'without'} encryption`, () => {
    let stateDir
    let server

    beforeEach(async () => {
      stateDir = await mkdtemp(join(tmpdir(), 'sync-core-restore-'))
      server = createFakeWebDav()
    })

    afterEach(async () => {
      await rm(stateDir, { recursive: true, force: true })
    })

    /** Conflicts: the larger `t` wins; ties go to the server on a first sync, otherwise to this device. */
    function createDevice(name) {
      const device = { notes: {}, clock: 1_800_000_000_000, failApply: false }

      device.backups = new FileBackupStore(join(stateDir, name, 'backups'), { appId: 'testapp', now: () => device.clock })
      device.state = new FileStateStore(join(stateDir, name, 'state'))
      device.collection = {
        name: 'notes',
        readLocal: async () => structuredClone(device.notes),
        applyLocal: async ({ upserts, deletes }) => {
          if (device.failApply) {
            throw new Error('crashed')
          }
          for (const item of upserts) {
            device.notes[item.id] = structuredClone(item)
          }
          for (const key of deletes) {
            delete device.notes[key]
          }
        },
        mergeItem: (_base, local, remote, { firstSync }) => {
          if (local.t !== remote.t) {
            return local.t > remote.t ? local : remote
          }
          return firstSync ? remote : local
        },
        isValidItem: (item, key) => item?.id === key && typeof item.t === 'number',
        memberLists: LISTS,
      }

      const engine = () => new SyncEngine({
        client: new WebDavClient({ baseUrl: 'https://cloud.test/dav/', username: 'user', password: 'pass', fetch: server.fetch }),
        remotePath: 'AppSync/testapp',
        appId: 'testapp',
        collections: [device.collection],
        stateStore: device.state,
        backupStore: device.backups,
        passphrase,
        device: { deviceId: name, deviceName: name },
        now: () => device.clock,
      })

      device.sync = async () => {
        const [result] = await engine().sync()
        assert.equal(result.ok, true, result.error)
        return result
      }
      device.restore = async (items, mode) => (await engine().restore({ notes: items }, mode))[0]
      device.write = (id, t, extra = {}) => {
        device.notes[id] = { id, t, ...extra }
      }
      device.ids = () => Object.keys(device.notes).toSorted().join(' ')
      return device
    }

    /** Three synced devices and a backup, after which one of them added a note. */
    async function setUp() {
      const [a, b, late] = ['a', 'b', 'late'].map(createDevice)
      for (let i = 1; i <= 6; i++) {
        a.write(`n${i}`, i)
      }
      for (const device of [a, b, late]) {
        await device.sync()
      }
      const backup = structuredClone(a.notes)
      return { a, b, late, backup }
    }

    it('brings back what is missing, keeps newer notes, and reaches the other devices', async () => {
      const { a, b, late, backup } = await setUp()
      a.notes = {}
      a.write('new', 50)
      await a.sync()
      await b.sync()
      assert.equal(b.ids(), 'new')

      const result = await a.restore(backup, 'missing')
      assert.deepEqual(result, { name: 'notes', ok: true, uploaded: true, upserted: 6, deleted: 0 })
      late.write('offline', 60)
      for (const device of [b, late, a, b]) {
        await device.sync()
      }
      for (const device of [a, b, late]) {
        assert.equal(device.ids(), 'n1 n2 n3 n4 n5 n6 new offline')
      }
    })

    it('returns exactly to the backup, also on a device that reconnects late', async () => {
      const { a, b, late, backup } = await setUp()
      a.write('junk', 50)
      a.write('n1', 51)
      delete a.notes.n2
      for (const device of [a, b, late]) {
        await device.sync()
      }

      await b.restore(backup, 'exact')
      for (const device of [a, late, b]) {
        await device.sync()
        assert.deepEqual(device.notes, backup)
      }
    })

    it('ignores deletions made before a device learned of the restore, but keeps its new notes', async () => {
      const { a, late, backup } = await setUp()
      a.notes = {}
      await a.sync()
      await a.restore(backup, 'missing')

      late.notes = {}
      late.write('offline', 60)
      await late.sync()
      await a.sync()
      assert.equal(a.ids(), 'n1 n2 n3 n4 n5 n6 offline')
      assert.deepEqual(a.notes, late.notes)

      // Only once: later deletions are real
      delete late.notes.n1
      await late.sync()
      await a.sync()
      assert.equal(a.ids(), 'n2 n3 n4 n5 n6 offline')
    })

    it('ignores such deletions inside lists too', async () => {
      const [a, late] = ['a', 'late'].map(createDevice)
      a.write('list', 1, { tags: [tag('1'), tag('2'), tag('3')] })
      await a.sync()
      await late.sync()
      const backup = structuredClone(a.notes)
      a.write('list', 2, { tags: [] })
      await a.sync()
      await a.restore(backup, 'exact')

      late.write('list', 1, { tags: [tag('2'), tag('9')] })
      await late.sync()
      assert.deepEqual(late.notes.list.tags, [tag('1'), tag('2'), tag('3'), tag('9')])
    })

    it('lets the restored value win a tie on a late device', async () => {
      const { a, late, backup } = await setUp()
      a.write('n1', 5, { from: 'a' })
      await a.sync()
      await a.restore({ ...backup, n1: { id: 'n1', t: 5, from: 'backup' } }, 'exact')
      late.write('n1', 5, { from: 'late' })
      await late.sync()
      assert.equal(late.notes.n1.from, 'backup')
    })

    it('protects the data from a late wipe even if the restore changes nothing', async () => {
      const { a, late, backup } = await setUp()
      await a.restore(backup, 'exact')
      late.notes = {}
      await late.sync()
      assert.deepEqual(late.notes, backup)
    })

    it('is finished by the next sync when interrupted after the upload', async () => {
      const { a, b, backup } = await setUp()
      a.notes = {}
      await a.sync()

      a.failApply = true
      const result = await a.restore(backup, 'missing')
      assert.equal(result.ok, false)
      a.failApply = false

      await b.sync()
      await a.sync()
      assert.deepEqual(a.notes, backup)
      assert.deepEqual(b.notes, backup)
    })

    it('changes no data when interrupted between the marker and the upload', async () => {
      const { a, b, backup } = await setUp()
      a.notes = {}
      a.write('new', 50)
      await a.sync()

      server.setBeforeRequest((method, path) => {
        if (method === 'PUT' && path === NOTES) {
          throw new Error('connection lost')
        }
      })
      await assert.rejects(a.restore(backup, 'exact'), /connection lost/)
      server.setBeforeRequest(null)

      await a.sync()
      await b.sync()
      assert.equal(a.ids(), 'new')
      assert.equal(b.ids(), 'new')
      await a.restore(backup, 'exact')
      await b.sync()
      assert.deepEqual(b.notes, backup)
    })

    it('includes what another device uploads during the restore', async () => {
      const { a, b, backup } = await setUp()
      a.notes = {}
      await a.sync()
      await b.sync()

      let intruded = false
      server.setBeforeRequest(async (method, path) => {
        if (method === 'PUT' && path === NOTES && !intruded) {
          intruded = true
          b.write('from b', 70)
          await b.sync()
        }
      })
      await a.restore(backup, 'missing')
      server.setBeforeRequest(null)
      await b.sync()
      assert.equal(a.ids(), 'from b n1 n2 n3 n4 n5 n6')
      assert.equal(b.ids(), a.ids())
    })

    it('notices a restore that starts while a device with a pending wipe is syncing', async () => {
      const { a, late, backup } = await setUp()
      a.write('junk', 50)
      await a.sync()
      late.notes = {}

      // The late device has already read the manifest when the restore happens
      let restored = false
      server.setBeforeRequest(async (method, path) => {
        if (method === 'GET' && path === NOTES && !restored) {
          restored = true
          await a.restore(backup, 'exact')
        }
      })
      await late.sync()
      server.setBeforeRequest(null)
      await a.sync()
      assert.deepEqual(late.notes, backup)
      assert.deepEqual(a.notes, backup)
    })

    it('keeps both markers when two devices restore at the same time', async () => {
      const { a, b, late, backup } = await setUp()
      let nested = false
      server.setBeforeRequest(async (method, path) => {
        if (method === 'PUT' && path === MANIFEST && !nested) {
          nested = true
          await b.restore(backup, 'missing')
        }
      })
      await a.restore(backup, 'missing')
      server.setBeforeRequest(null)
      late.notes = {}
      for (const device of [late, a, b]) {
        await device.sync()
        assert.deepEqual(device.notes, backup)
      }
    })

    it('stops when the folder is reset during a sync', async () => {
      const { a } = await setUp()
      a.write('new', 50)
      server.setBeforeRequest((method, path) => {
        if (method === 'GET' && path === NOTES) {
          server.files.delete(MANIFEST)
        }
      })
      await assert.rejects(a.sync(), /was reset during the sync/)
    })

    it('changes nothing when the backup has an invalid item', async () => {
      const { a, backup } = await setUp()
      server.log.length = 0
      await assert.rejects(a.restore({ ...backup, bad: { id: 'bad' } }, 'missing'), /invalid item/)
      assert.deepEqual(server.log, [])
    })

    it('needs one extra request only when something changed', async () => {
      const { a } = await setUp()
      server.log.length = 0
      await a.sync()
      assert.deepEqual(server.log, [`GET ${MANIFEST}`, `GET ${NOTES}`])
    })

    it('backs up the last synced state before a wipe spreads, on every device', async () => {
      const { a, b, backup } = await setUp()
      for (const device of [a, b]) {
        device.clock += HOUR
      }
      a.notes = {} // e.g. a damaged database
      await a.sync()
      await b.sync()

      for (const device of [a, b]) {
        const saved = (await device.backups.list()).find(({ reason }) => reason === 'before-removal')
        assert.equal(saved.asOf, device.clock - HOUR)
        assert.deepEqual(await device.backups.read(saved.id, 'notes'), backup)
      }
    })

    it('backs up local data before the first sync, and then daily', async () => {
      const a = createDevice('a')
      a.write('n1', 1)
      await a.sync()
      a.clock++
      await a.sync()
      assert.deepEqual((await a.backups.list()).map(({ reason }) => reason), ['daily', 'first-sync'])
      a.clock += HOUR
      await a.sync()
      a.clock += HOUR
      await a.sync()
      assert.deepEqual((await a.backups.list()).map(({ reason }) => reason), ['daily', 'first-sync'])
      a.clock += DAY
      await a.sync()
      assert.deepEqual((await a.backups.list()).map(({ reason }) => reason), ['daily', 'daily', 'first-sync'])
    })

    it('still syncs when no backup can be made', async (context) => {
      context.mock.method(console, 'error', () => {})
      const a = createDevice('a')
      a.backups.save = async () => {
        throw new Error('disk full')
      }
      a.write('n1', 1)
      await a.sync()
      assert.equal(console.error.mock.callCount(), 1)
    })

    it('continues from sync records saved before restores existed', async () => {
      const { a, b } = await setUp()
      const file = join(stateDir, 'b', 'state', 'collection-notes.json')
      const { datasetId, items } = JSON.parse(await readFile(file, 'utf8'))
      await writeFile(file, JSON.stringify({ datasetId, items }))
      delete b.notes.n1
      await b.sync()
      await a.sync()
      assert.equal(a.ids(), 'n2 n3 n4 n5 n6')
    })
  })
}
