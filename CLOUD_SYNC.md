# Cloud Sync (fork feature)

This fork can keep FreeTube's settings, watch history, playlists and profiles
(subscriptions) in sync between computers through any WebDAV server, for
example Nextcloud. It merges changes instead of copying files over each other,
so using FreeTube on two computers between syncs doesn't lose anything.

The fork uses the same data folder as regular FreeTube, so installing it over
an existing FreeTube keeps your data.

## Setting up a server (Nextcloud on PikaPods)

1. Create a Nextcloud pod on PikaPods and sign in to it.
2. In Nextcloud, open **Personal settings → Security → Devices & sessions**
   and create an **app password** named "FreeTube". Use it instead of your
   real password (it can be revoked on its own).
3. Your WebDAV URL is
   `https://<your-pod>/remote.php/dav/files/<your-username>/`
   (Nextcloud shows it under **Files → Files settings → WebDAV**).

Any other WebDAV server works too; it only needs to support `PUT`, `GET` and
`MKCOL`, ideally with ETags (Nextcloud does).

## Setting up FreeTube

On each computer: **Settings → Cloud Sync**

- **WebDAV Server URL**, **Username**, **Password**: from above.
- **Remote Folder**: defaults to `AppSync/freetube`. Use the same folder on
  every computer. Other apps can use sibling folders (`AppSync/<app>`).
- **Encryption Passphrase** (optional): encrypts everything before upload
  (AES-256-GCM, key derived with scrypt). Use the same passphrase on every
  computer; it can't be recovered. Decide before the first sync: switching
  later means choosing a new remote folder.
- **Test Connection**, then turn on **Enable Cloud Sync**.

Set up the computer with the data you want to keep first. When a second
computer joins, both computers' history, playlists and subscriptions are
combined; for settings that differ, the first computer's value wins.

## When it syncs

- shortly after FreeTube starts,
- every few minutes while it runs (**Sync Interval**, default 5),
- when FreeTube quits (waits at most 15 seconds),
- when you press **Sync Now**.

Changes from the other computer appear in open windows without a restart.

## What syncs

| Data | Merge rule when both computers changed the same thing |
| --- | --- |
| Settings | The computer that syncs later wins (on its very first sync, the server wins). Device-specific settings (window size, UI scale, proxy, external player, screenshot folder, backend) are never synced. |
| Watch history | Per video; the most recent viewing wins (progress, last playlist). Deleting a video or clearing history syncs. |
| Playlists | Per playlist and per video in it: additions and removals from both computers are kept. The same video added on both before syncing appears once. A playlist's name and description follow the most recent edit (on a computer's first sync, the server's). |
| Profiles | Per profile; subscriptions merged channel by channel. |
| Search history | Off by default. Per search; most recent wins. |

The subscription video cache is not synced (it's rebuilt from YouTube).

If one computer deletes something while the other edits it, the edited
version is kept.

## Adding a freshly installed computer

A computer's first sync never deletes anything and never overrides the
server: for settings, playlist names/descriptions and profiles, the server's
values win; history, playlist videos and subscriptions are combined. So a
fresh install's defaults can't replace your data.

If you reinstall, delete FreeTube's whole data folder
(`%APPDATA%\FreeTube` on Windows, `~/Library/Application Support/FreeTube`
on macOS), not just the `.db` files. The `cloud-sync` folder inside it
remembers what that computer last synced; if it survives while the `.db`
files are emptied, the next sync treats the missing items as deleted on
purpose and removes them from the server too.

## Resetting

Deleting the remote folder on the server is safe: on the next sync each
computer re-uploads its data and the computers are merged again, as on the
first sync. Nothing is deleted locally because of a missing server folder.

## Backups and restoring

Each computer keeps backups of the synced data for 14 days (at least the
newest three, however old) in `cloud-sync/backups` in FreeTube's data folder:

- once a day,
- before a sync that removes a lot,
- before a computer's first sync,
- before every restore, so a restore can be undone.

They hold what this computer and the server last agreed on, for the data that
is turned on under **What to Sync**. Changes made since the last successful
sync and device-specific settings are not included. They are not encrypted,
just like FreeTube's own `.db` files next to them.

To restore, open **Settings → Cloud Sync → Restore a Backup**, choose a backup
and what to restore, check the preview, and press **Restore**. Sync has to be
on. There are two modes:

- **Bring back what's missing** adds history, playlists, playlist videos,
  subscriptions etc. that are in the backup but no longer here. Everything
  else stays as it is.
- **Return exactly to this backup** also undoes changes made since, and
  removes everything added since.

The other computers follow with their next sync. If one of them deleted things
before it learned of the restore, those deletions are ignored (delete them
again if you meant it); what was watched or added there is kept. This needs a
version with this feature on that computer. An older one still syncs, but if
its own data was wiped, that wipe can undo the restore.

If a computer's own data keeps getting damaged, turn off sync there before
restoring.

As a second safety net, Nextcloud keeps previous versions of each file
(**Versions** in the file's details). Putting one back returns every computer
to exactly that state for that file.

## Building the fork

GitHub Actions in this fork only builds when started by hand: open
**Actions → Build → Run workflow**, pick the branch, and download the
installers from the run's artifacts. macOS builds are unsigned, so the
first launch needs right-click → **Open**.

Locally: `pnpm install`, then `pnpm run build`.

## For developers

- `src/sync-core/`: the reusable, app-agnostic engine (WebDAV client,
  three-way merge, encryption, backups). See its README for the protocol.
- `src/main/cloudSync/collections.js`: how FreeTube's datastores map onto
  sync-core collections and the merge rules above.
- `src/main/cloudSync/service.js`: config, scheduling and status in the main
  process. Config lives in `<userData>/cloud-sync/config.json`; the password
  and passphrase are encrypted with the OS keychain (Electron `safeStorage`)
  when available, except on macOS (see `usesSafeStorage` there: the fork's
  builds aren't signed with an Apple Team ID, so the keychain would ask for
  the password after every update).
- `src/renderer/components/CloudSyncSettings/`: the settings page.

Tests (Node's built-in runner, no extra dependencies):

```
pnpm run test:sync
```

To run the FreeTube collection tests against a real WebDAV server, set
`WEBDAV_TEST_URL`, `WEBDAV_TEST_USER` and `WEBDAV_TEST_PASSWORD`.
