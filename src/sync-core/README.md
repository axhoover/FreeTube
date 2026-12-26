# sync-core

App-agnostic sync of JSON collections through any WebDAV server (Nextcloud,
ownCloud, Apache mod_dav, rclone, WsgiDAV, …), with three-way merging and
optional end-to-end encryption.

Nothing in this folder imports app code, so it can be copied into another
project as-is. It needs Node.js 18+ (global `fetch`, `crypto`, `zlib`).

## Using it in an app

An app provides one adapter per collection (see `CollectionAdapter` in
`engine.js`):

| member | purpose |
| --- | --- |
| `name` | file name on the server (`<name>.json`) |
| `readLocal()` | current local data as `{ key: item }` (plain JSON) |
| `applyLocal({ upserts, deletes })` | write merged changes locally |
| `mergeItem(base, local, remote, { firstSync, key })` | resolve an item changed on both sides |
| `isValidItem(item, key)` | reject malformed items from the server |
| `isUnmanagedKey(key)` *(optional)* | keys this device neither syncs nor deletes (e.g. device-specific settings) |
| `memberLists` *(optional)* | lists inside items that are merged member by member, so restores can put back single members |

```js
import { SyncEngine, WebDavClient, FileStateStore, FileBackupStore } from './sync-core/index.js'

const engine = new SyncEngine({
  client: new WebDavClient({ baseUrl, username, password }),
  remotePath: 'AppSync/myapp', // one folder per app
  appId: 'myapp',
  collections: [/* adapters */],
  stateStore: new FileStateStore('/path/to/app-data/sync-state/<target-hash>'),
  backupStore: new FileBackupStore('/path/to/app-data/sync-backups', { appId: 'myapp' }), // optional
  passphrase: null, // or a string to enable encryption
  device: { deviceId, deviceName },
})

const results = await engine.sync() // one result per collection
```

`merge.js` has building blocks for `mergeItem`: `mergeRecords` (field-by-field
three-way merge), `keyedListMerger` (lists of items with ids, e.g. playlist
entries) and `maxFieldMerger` (timestamps).

Use a separate `FileStateStore` directory per server/account/folder: the base
snapshots are only meaningful for the target they were synced with.

## Remote layout

```
<remotePath>/
  manifest.json      format, appId, datasetId, encryption parameters
  <collection>.json  one file per collection
```

Several apps can share one server by using different folders, e.g.
`AppSync/freetube`, `AppSync/otherapp`. The manifest records the app id, and a
client refuses a folder that belongs to a different app.

`manifest.json`:

```json
{
  "format": "sync-core/1",
  "appId": "freetube",
  "datasetId": "random UUID, changes if the folder is recreated",
  "createdAt": "ISO date",
  "createdBy": "device name",
  "encryption": null,
  "restores": { "<collection>": { "id": "random UUID", "at": "ISO date" } }
}
```

`restores` is only there once a backup was restored. Clients that don't know
it must leave unknown manifest fields alone (all versions so far do).

With encryption, `encryption` is
`{ "kdf": { "name": "scrypt", "N": 65536, "r": 8, "p": 1, "salt": "…" }, "keyCheck": { …encrypted blob… } }`.

`<collection>.json` (unencrypted):

```json
{
  "format": "sync-core/1",
  "datasetId": "…",
  "collection": "history",
  "updatedAt": "ISO date",
  "updatedBy": "device name",
  "items": { "<key>": { … } }
}
```

Encrypted collections replace `updatedAt`, `updatedBy` and `items` with
`"encrypted": { "v": 1, "alg": "AES-256-GCM", "iv", "tag", "data" }`, where
`data` is the gzipped JSON of those three fields. The authenticated data is
`sync-core/1:<datasetId>:<collection>`, so files can't be swapped or moved
between datasets without detection.

## How a sync works

For each collection:

1. Read local items, download `<collection>.json` and its ETag.
2. Load the **base**: the merged result this device stored at the end of its
   previous successful sync with this dataset.
3. Three-way merge per key:
   - changed on one side only: take that side (including deletions);
   - changed on both sides: `mergeItem` decides;
   - deleted on one side and modified on the other: keep the modified item.
4. If the result differs from the server copy, upload it with
   `If-Match: <ETag>` (or `If-None-Match: *` for a new file). If another
   device wrote in between, the server answers 412 and the whole step is
   retried with fresh data, so concurrent writes are never lost.
5. Apply the difference between the result and the local items locally.
6. Save the result as the new base, with the id of the collection's last restore.

Every step is safe to interrupt: until step 6 completes, the next sync just
redoes the merge against the previous base.

Safety rules:

- With no base (first sync on a device), nothing is ever deleted: data from
  both sides is combined.
- A missing collection file, or one from an older dataset (the folder was
  deleted and recreated), is treated as a reset, never as "delete everything".
- Malformed items from the server abort that collection before anything
  local is changed.
- Servers that don't return strong ETags get unconditional uploads (no
  concurrency protection). Nextcloud and WsgiDAV return strong ETags.
- Downloads ask for `Accept-Encoding: identity`. Compressing servers and
  proxies (Apache `mod_deflate`, Caddy `encode`) append the encoding to strong
  ETags (`"abc"` becomes `"abc-gzip"`) but pass `If-Match` through unchanged,
  so a compressed download's ETag would never match on upload. If a response
  is compressed anyway, the matching suffix is removed from its ETag.
- If an upload is refused (412) while the file's ETag hasn't changed, the
  sync stops with an error saying the server rejects its own ETags, instead
  of retrying as if another device had written.

## Backups and restores

With a `backupStore`, the engine keeps old bases as gzipped files on the
device instead of just replacing them: daily, and before a sync that removes a
lot (`isLargeRemoval` in `restore.js`). The base is used rather than the local
data, because damaged local data may be the reason for the removal. Before a
first sync, when there is no base, it saves the local data. Backups are kept
for 14 days, and the newest three of each collection for as long as needed.
Failing to make a backup is logged, but doesn't stop the sync.

`engine.restore({ <collection>: items }, mode)` restores items read with
`backupStore.read()`. Call it right after a successful `sync()`, and save a
backup of the current state first so it can be undone. The mode is `'missing'`
(add what's missing) or `'exact'` (replace everything). `previewRestore()`
counts what would change locally.

A restore is uploaded like any other change, so up-to-date devices simply take
it. The danger is a device that hasn't synced since before the restore, with
deletions of its own, perhaps from the very problem that made the restore
necessary: a normal merge would delete the restored items again. Therefore:

1. The restoring device first writes a new id for the collection to
   `restores` in the manifest (with `If-Match`), and then uploads the data.
2. If anything changed, a syncing device reads the manifest again *after* the
   collection. So it can't get restored data without also seeing the id.
3. If the id differs from the one saved with its base, the device merges once
   with these changes: its own deletions since the base are ignored, also in
   `memberLists`, and `mergeItem` gets `firstSync: true`, so the server wins ties.

If a restore is interrupted between the marker and the upload, no data has
changed; after the upload, the next sync finishes it. A client that doesn't
know about `restores` still syncs correctly, but its earlier deletions count.

## Tests

```
node --test "src/sync-core/tests/*.test.js"
```
