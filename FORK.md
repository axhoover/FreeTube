# Fork maintenance

This fork of [FreeTube](https://github.com/FreeTubeApp/FreeTube) follows upstream's **releases** and adds its own features on top.
Upstream does not accept AI-written pull requests, so fork work stays in this repository.

## Branches

- `stable` (default branch): the latest upstream release tag, plus this fork's features. Releases are built from here.
  Open feature pull requests against `stable`.
- `development`: upstream's development branch as it was when the fork was created. Not used for builds.

Upstream tags its releases on its `master` branch, not on `development`, which is why `stable` exists.

## Following upstream releases

`.github/workflows/fork-upstream-sync.yml` runs daily (and on demand from the Actions tab, optionally with a specific tag):

1. It looks up upstream's newest published release (drafts excluded; upstream marks every release as a pre-release, so those count). If `stable` already contains it, it stops.
2. It merges the release tag into a new `upstream-sync/<tag>` branch and opens a pull request.
3. **No conflicts:** a separate job without access to secrets runs `.github/fork/verify.sh` (lint, webpack build, tests).
   If that passes, `stable` is fast-forwarded to the merge, which marks the pull request merged and starts a release build.
   Set the repository variable `UPSTREAM_SYNC_AUTOMERGE` to `false` to review these pull requests by hand instead.
   If the checks fail, the run fails and the pull request gets a comment linking to the logs.
4. **Conflicts:** the merge is committed with its conflict markers, the pull request is opened as a draft listing the
   conflicted files and the commands to resolve them, and the run fails so that GitHub emails you.
   While that branch exists, later runs leave that release alone instead of opening duplicates.

Updates are merged, not rebased. A merge keeps `stable`'s history intact, so resolved conflicts stay resolved,
open pull requests against `stable` keep working, and release versions keep increasing.
When merging a sync pull request by hand, use **Create a merge commit**: squash and rebase merges lose the link to
the upstream tag, and the next run would merge the same release again.

## Watching upstream between releases

YouTube changes can break playback well before upstream's next release. `.github/workflows/fork-upstream-watch.yml`
runs on Mondays and Thursdays (and on demand) and uploads an `upstream-watch` artifact with upstream's recent pull
requests, busy issues, commits on `development`, and YouTube.js / googlevideo / BgUtils releases. It only reads.

A scheduled Claude check reads that artifact afterwards. When an unreleased upstream fix matters for playback, it
cherry-picks it with `git cherry-pick -x` onto a branch and opens a pull request against `stable`; the later sync
merge of the upstream release then sees the same change. It also reports failed or cancelled fork release and sync runs.

## Releases

`.github/workflows/fork-release.yml` runs on every push to `stable` (except Markdown-only changes) and can be started by hand.
It builds macOS (Apple silicon and Intel) and Windows x64 packages and publishes them as a release of this repository.

Versions are `<upstream version>-fork.<n>`, where `<n>` is the number of commits on `stable` that are not in the upstream
release tag, for example `0.26.0-fork.7`. That number only grows as long as `stable` is never force-pushed, so later
builds always compare as newer, and a new upstream release (`0.26.1-fork.3`) is newer than any build of the previous one.

The app's "new version available" banner checks this repository's latest release
(`src/forkUpdates/release.js`) instead of upstream's, and its download button opens that release's page.

## In-place updates

When a newer release exists, the release notes prompt also shows **Install and Restart** (`src/main/forkUpdater.js`).
It downloads the update for the running platform, checks it against the release's `.sha256` file, and then:

- **Windows** (copies installed with the setup .exe): as FreeTube quits, starts the installer silently over the
  existing installation; it starts FreeTube again when done. Not offered for the portable .exe or zip versions.
  If FreeTube is installed for all users (in Program Files), Windows asks for administrator approval.
- **macOS:** unpacks the .zip, checks the app's signature, bundle identifier and version, and once FreeTube has quit,
  swaps the app bundle and opens the new one. The result appears as a message on the next start.
  Not offered while FreeTube runs from the disk image or outside a folder it can write to; move it to Applications first.

FreeTube quits normally first, so the final cloud sync finishes before any file is replaced.

Each step is logged to `fork-update.log` in FreeTube's data folder (`%APPDATA%\FreeTube` on Windows,
`~/Library/Application Support/FreeTube` on macOS). On the next start, FreeTube shows whether the update installed;
if it did not, the downloaded installer or archive is kept so it can be installed by hand.

## One-time setup

1. **Default branch:** Settings → General → Default branch → `stable`. Scheduled workflows only run from the default branch.
2. **Actions:** if the Actions tab asks, enable workflows for this fork.
3. **Sync token:** create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new)
   with access to only this repository and these repository permissions:
   Contents (read and write), Pull requests (read and write), Workflows (read and write).
   Save it as the repository secret `UPSTREAM_SYNC_TOKEN` (Settings → Secrets and variables → Actions).
   The built-in `GITHUB_TOKEN` can not be used: it is not allowed to push changes to `.github/workflows`, which upstream
   releases almost always include. Renew the token before it expires; the sync run fails with a clear error without it.

## Code signing

The fork has no paid certificates, so:

- **macOS:** builds are ad-hoc signed (as upstream's are) but not notarized. On first install, macOS blocks the app;
  allow it in System Settings → Privacy & Security → **Open Anyway**. The standard Electron updater (Squirrel.Mac) only
  updates apps signed with an Apple Developer ID (US$99 per year), so in-place updates replace the app bundle
  directly instead. macOS may ask once to allow FreeTube under Privacy & Security → App Management.
- **Windows:** builds are unsigned. A browser-downloaded installer shows SmartScreen's "Windows protected your PC";
  choose More info → Run anyway. In-place updates run the installer without that warning, since the app's own
  downloads are not marked as coming from the internet.
