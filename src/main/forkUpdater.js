/*
 * Fork-specific: installs this fork's latest GitHub release in place.
 *
 * The builds are not signed with paid certificates, which rules out electron-updater on macOS
 * (Squirrel.Mac only accepts updates for apps signed with an Apple Developer ID). Instead:
 * - Windows (installer builds): download the NSIS installer, then once FreeTube has quit,
 *   run it silently. It installs over the existing installation and starts FreeTube again.
 * - macOS: download the .zip, unpack and check it, then once FreeTube has quit,
 *   swap the app bundle for the new one and open it.
 * Downloads are checked against the SHA-256 files that .github/workflows/fork-release.yml publishes.
 *
 * In both cases a helper process waits for FreeTube to exit, so the normal quit sequence
 * (final cloud sync, database compaction) finishes before any file is replaced.
 */

import { app, net } from 'electron'
import { execFile, spawn } from 'child_process'
import { createHash } from 'crypto'
import { constants as fsConstants, createWriteStream } from 'fs'
import fs from 'fs/promises'
import path from 'path'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { promisify } from 'util'

import packageDetails from '../../package.json'
import { getLatestForkRelease, getUpdateAssetName, parseSha256File } from '../forkUpdates/release.js'

const execFileAsync = promisify(execFile)

const MAX_DOWNLOAD_BYTES = 1024 ** 3
const MAX_CHECKSUM_FILE_BYTES = 4096

/**
 * @typedef InstallSupport
 * @property {boolean} supported
 * @property {string} [reason] Why updating in place is not possible
 */

/**
 * @typedef InstallResult
 * @property {'ok' | 'error'} status
 * @property {string} message The new version on success, otherwise what went wrong
 */

/**
 * @typedef DownloadProgress
 * @property {number} received Bytes
 * @property {number} total Bytes
 */

function getWorkDirectory() {
  return path.join(app.getPath('temp'), 'freetube-fork-update')
}

/** Written by the macOS helper script, read and removed on the next start */
function getResultFilePath() {
  return path.join(app.getPath('userData'), 'fork-update-result.txt')
}

/**
 * `process.execPath` is `<bundle>/Contents/MacOS/<executable>`
 * @returns {string | null}
 */
function getMacAppBundlePath() {
  const bundle = path.resolve(process.execPath, '..', '..', '..')
  return bundle.endsWith('.app') ? bundle : null
}

/**
 * @param {string} filePath
 * @param {number} [mode]
 */
async function isAccessible(filePath, mode = fsConstants.F_OK) {
  try {
    await fs.access(filePath, mode)
    return true
  } catch {
    return false
  }
}

/**
 * Whether this installation can be updated in place.
 * @returns {Promise<InstallSupport>}
 */
export async function getInstallSupport() {
  if (!app.isPackaged) {
    return { supported: false, reason: 'Development builds can not be updated in place.' }
  }

  if (getUpdateAssetName('0.0.0', process.platform, process.arch) === null) {
    return { supported: false, reason: 'No in-place updates are published for this platform.' }
  }

  if (process.platform === 'win32') {
    if (process.env.PORTABLE_EXECUTABLE_FILE) {
      return { supported: false, reason: 'The portable version can not be updated in place.' }
    }

    // The NSIS installer puts its uninstaller next to the executable; zip and 7z extractions have none
    const uninstaller = path.join(path.dirname(process.execPath), `Uninstall ${packageDetails.productName}.exe`)

    if (!await isAccessible(uninstaller)) {
      return { supported: false, reason: 'Only copies installed with the FreeTube installer can be updated in place.' }
    }

    return { supported: true }
  }

  // macOS
  const bundle = getMacAppBundlePath()

  if (bundle === null) {
    return { supported: false, reason: 'Could not find the FreeTube app bundle.' }
  }

  // Running from the disk image, or from the read-only copy macOS makes of apps opened in place after downloading
  if (bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) {
    return { supported: false, reason: 'Move FreeTube to the Applications folder to update it in place.' }
  }

  if (!await isAccessible(path.dirname(bundle), fsConstants.W_OK) || !await isAccessible(bundle, fsConstants.W_OK)) {
    return { supported: false, reason: `FreeTube does not have permission to replace itself in ${path.dirname(bundle)}.` }
  }

  return { supported: true }
}

/**
 * @param {string} url
 * @param {number} maxBytes
 */
async function downloadText(url, maxBytes) {
  const response = await net.fetch(url)

  if (!response.ok) {
    throw new Error(`Downloading ${url} failed with HTTP ${response.status}`)
  }

  const text = await response.text()

  if (text.length > maxBytes) {
    throw new Error(`${url} is larger than expected`)
  }

  return text
}

/**
 * Streams a download to disk, hashing it on the way.
 * @param {string} url
 * @param {string} destination
 * @param {number} expectedSize Bytes, from the GitHub API
 * @param {(progress: DownloadProgress) => void} onProgress
 * @returns {Promise<string>} The lowercase hex SHA-256 digest of the downloaded file
 */
async function downloadFile(url, destination, expectedSize, onProgress) {
  const response = await net.fetch(url)

  if (!response.ok || response.body === null) {
    throw new Error(`Downloading ${url} failed with HTTP ${response.status}`)
  }

  const hash = createHash('sha256')
  let received = 0

  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length

      if (received > expectedSize) {
        callback(new Error('The download is larger than expected.'))
        return
      }

      hash.update(chunk)
      onProgress({ received, total: expectedSize })
      callback(null, chunk)
    }
  })

  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(destination))

  if (received !== expectedSize) {
    throw new Error('The download is incomplete.')
  }

  return hash.digest('hex')
}

/**
 * Starts a detached process and resolves once it is running.
 * @param {string} command
 * @param {string[]} args
 * @param {Record<string, string>} env
 */
function spawnDetached(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env
    })

    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

/**
 * Waits for this process to exit, then runs the installer silently.
 * `--updated` tells electron-builder's installer that this is an update, `--force-run` starts FreeTube afterwards.
 * The installer reuses the existing installation's folder and asks for elevation itself when that needs it.
 * @param {string} installerPath
 */
async function startWindowsInstaller(installerPath) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    // Throws if the process already exited or is still running after the timeout; either way, continue
    'try { Wait-Process -Id ([int]$env:FT_UPDATE_PID) -Timeout 120 } catch { }',
    "Start-Process -FilePath $env:FT_UPDATE_INSTALLER -ArgumentList '--updated', '/S', '--force-run'"
  ].join('; ')

  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

  // Paths are passed through the environment, so they never need quoting inside the script
  await spawnDetached(
    powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', script],
    {
      ...process.env,
      FT_UPDATE_PID: String(process.pid),
      FT_UPDATE_INSTALLER: installerPath
    }
  )
}

// All inputs come from environment variables, so no value is ever interpolated into the script
const MAC_SWAP_SCRIPT = `#!/bin/bash
set -u

result() {
  printf '%s\\n%s\\n' "$1" "$2" > "$FT_RESULT_FILE"
}

# Wait up to 2 minutes for FreeTube to finish quitting (final cloud sync, database compaction)
for _ in $(seq 1 600); do
  kill -0 "$FT_PID" 2> /dev/null || break
  sleep 0.2
done

if kill -0 "$FT_PID" 2> /dev/null; then
  result error 'FreeTube did not quit within 2 minutes, so the update was not installed.'
  exit 1
fi

app_dir="$(dirname "$FT_APP")"
staged="$app_dir/.FreeTube-update-$$.app"
previous="$app_dir/.FreeTube-previous-$$.app"

if ! /usr/bin/ditto "$FT_NEW_APP" "$staged"; then
  rm -rf "$staged"
  result error "Could not copy the new version into $app_dir."
  /usr/bin/open "$FT_APP"
  exit 1
fi

if ! mv "$FT_APP" "$previous"; then
  rm -rf "$staged"
  result error 'Could not move the current version aside. If macOS showed a prompt, allow FreeTube under System Settings > Privacy & Security > App Management and try again.'
  /usr/bin/open "$FT_APP"
  exit 1
fi

if ! mv "$staged" "$FT_APP"; then
  mv "$previous" "$FT_APP"
  rm -rf "$staged"
  result error 'Could not move the new version into place, so the current version was kept.'
  /usr/bin/open "$FT_APP"
  exit 1
fi

rm -rf "$previous"
/usr/bin/xattr -dr com.apple.quarantine "$FT_APP" 2> /dev/null
result ok "$FT_VERSION"
/usr/bin/open "$FT_APP"
`

/**
 * @param {string} bundle
 * @param {string} key
 */
async function readInfoPlistValue(bundle, key) {
  const { stdout } = await execFileAsync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', path.join(bundle, 'Contents', 'Info.plist')])
  return stdout.trim()
}

/**
 * Unpacks and checks the new app bundle, then starts a helper that swaps it in once this process has exited.
 * @param {string} zipPath
 * @param {string} workDirectory
 * @param {string} version
 */
async function startMacBundleSwap(zipPath, workDirectory, version) {
  const bundle = getMacAppBundlePath()

  if (bundle === null) {
    throw new Error('Could not find the FreeTube app bundle.')
  }

  const extractDirectory = path.join(workDirectory, 'extracted')
  await execFileAsync('/usr/bin/ditto', ['-x', '-k', zipPath, extractDirectory])

  const apps = (await fs.readdir(extractDirectory)).filter(name => name.endsWith('.app'))

  if (apps.length !== 1) {
    throw new Error('The downloaded archive does not contain exactly one app.')
  }

  const newBundle = path.join(extractDirectory, apps[0])

  // The builds are ad-hoc signed, so this checks the bundle is complete and unmodified, not who made it
  await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', newBundle])

  const [currentId, newId, newVersion] = await Promise.all([
    readInfoPlistValue(bundle, 'CFBundleIdentifier'),
    readInfoPlistValue(newBundle, 'CFBundleIdentifier'),
    readInfoPlistValue(newBundle, 'CFBundleShortVersionString'),
  ])

  if (newId !== currentId) {
    throw new Error(`The downloaded app has a different bundle identifier (${newId}).`)
  }

  if (newVersion !== version) {
    throw new Error(`The downloaded app is version ${newVersion}, expected ${version}.`)
  }

  const scriptPath = path.join(workDirectory, 'install-update.sh')
  await fs.writeFile(scriptPath, MAC_SWAP_SCRIPT, { mode: 0o700 })
  await fs.rm(getResultFilePath(), { force: true })

  await spawnDetached('/bin/bash', [scriptPath], {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    FT_PID: String(process.pid),
    FT_APP: bundle,
    FT_NEW_APP: newBundle,
    FT_VERSION: version,
    FT_RESULT_FILE: getResultFilePath(),
  })
}

let installStarted = false

/**
 * Downloads the latest release, checks it, and starts installing it. Quits FreeTube on success.
 * @param {(progress: DownloadProgress) => void} onProgress
 * @returns {Promise<void>} Resolves once the installer is waiting for FreeTube to quit
 */
export async function installLatestRelease(onProgress) {
  if (installStarted) {
    throw new Error('An update is already being installed.')
  }

  installStarted = true

  try {
    const support = await getInstallSupport()

    if (!support.supported) {
      throw new Error(support.reason)
    }

    const release = await getLatestForkRelease(packageDetails.version, net.fetch)

    if (release === null || !release.isNewer) {
      throw new Error('FreeTube is already up to date.')
    }

    const assetName = getUpdateAssetName(release.version, process.platform, process.arch)
    const asset = release.assets.find(({ name }) => name === assetName)
    const checksumAsset = release.assets.find(({ name }) => name === `${assetName}.sha256`)

    if (asset === undefined || checksumAsset === undefined) {
      throw new Error(`Release ${release.tagName} has no ${assetName} download with a checksum.`)
    }

    if (asset.size > MAX_DOWNLOAD_BYTES || checksumAsset.size > MAX_CHECKSUM_FILE_BYTES) {
      throw new Error(`Release ${release.tagName} has unexpectedly large files.`)
    }

    const workDirectory = getWorkDirectory()
    await fs.rm(workDirectory, { recursive: true, force: true })
    await fs.mkdir(workDirectory, { recursive: true })

    const expectedDigest = parseSha256File(await downloadText(checksumAsset.downloadUrl, MAX_CHECKSUM_FILE_BYTES), assetName)
    const filePath = path.join(workDirectory, assetName)
    const digest = await downloadFile(asset.downloadUrl, filePath, asset.size, onProgress)

    if (digest !== expectedDigest) {
      throw new Error('The download does not match its published SHA-256 checksum.')
    }

    if (process.platform === 'win32') {
      await startWindowsInstaller(filePath)
    } else {
      await startMacBundleSwap(filePath, workDirectory, release.version)
    }
  } catch (error) {
    installStarted = false
    throw error
  }

  // Let the IPC reply reach the renderer before quitting
  setTimeout(() => app.quit(), 500)
}

/**
 * The outcome of the last macOS install, which the helper records after FreeTube has quit.
 * Removed once read, so it is reported only once.
 * @returns {Promise<InstallResult | null>}
 */
export async function takeLastInstallResult() {
  const resultFile = getResultFilePath()
  let content

  try {
    content = await fs.readFile(resultFile, 'utf8')
  } catch {
    return null
  }

  await fs.rm(resultFile, { force: true })

  const [status, ...message] = content.trim().split('\n')

  if (status !== 'ok' && status !== 'error') {
    return null
  }

  return { status, message: message.join('\n') }
}

/**
 * Removes downloads left over from an earlier update.
 * Called a while after startup, as on Windows the installer may still be running from that folder.
 */
export async function removeLeftoverDownloads() {
  if (!installStarted) {
    await fs.rm(getWorkDirectory(), { recursive: true, force: true })
  }
}
