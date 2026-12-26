import { ipcRenderer, webFrame } from 'electron/renderer'
import { IpcChannels } from '../constants.js'

/**
 * Linux fix for dynamically updating theme preference, this works on
 * all systems running the electron app.
 */
ipcRenderer.on(IpcChannels.NATIVE_THEME_UPDATE, (_, shouldUseDarkColors) => {
  document.body.dataset.systemTheme = shouldUseDarkColors ? 'dark' : 'light'
})

// Force update the window title whenever the page title changes
// as Electron doesn't do it when the back button is pressed, probably a bug.
// It doesn't even fire the `page-title-updated` in the main process.

const titleMutationObserver = new MutationObserver((mutations) => {
  ipcRenderer.send(IpcChannels.SET_WINDOW_TITLE, mutations[0].addedNodes[0].textContent)
})
document.addEventListener('DOMContentLoaded', () => {
  titleMutationObserver.observe(document.querySelector('title'), { childList: true })
}, { once: true })

let currentUpdateSearchInputTextListener
let currentCloudSyncStatusListener
let currentForkUpdateProgressListener

export default {
  /**
   * @returns {Promise<string>}
   */
  getSystemLocale: () => {
    return ipcRenderer.invoke(IpcChannels.GET_SYSTEM_LOCALE)
  },

  /**
   * @returns {Promise<boolean>}
   */
  isWaylandPlatform: () => {
    return ipcRenderer.invoke(IpcChannels.IS_WAYLAND_PLATFORM)
  },

  /**
   * @param {string} path
   * @param {Record<string, string> | null | undefined} query
   * @param {string | null | undefined} searchQueryText
   */
  openInNewWindow: (path, query, searchQueryText) => {
    ipcRenderer.send(IpcChannels.CREATE_NEW_WINDOW, path, query, searchQueryText)
  },

  /**
   * @param {string} url
   */
  enableProxy: (url) => {
    ipcRenderer.send(IpcChannels.ENABLE_PROXY, url)
  },

  disableProxy: () => {
    ipcRenderer.send(IpcChannels.DISABLE_PROXY)
  },

  /**
   * @param {string} authorization
   * @param {string} url
   */
  setInvidiousAuthorization: (authorization, url) => {
    ipcRenderer.send(IpcChannels.SET_INVIDIOUS_AUTHORIZATION, authorization, url)
  },

  clearInvidiousAuthorization: () => {
    ipcRenderer.send(IpcChannels.SET_INVIDIOUS_AUTHORIZATION, null)
  },

  startPowerSaveBlocker: () => {
    ipcRenderer.send(IpcChannels.START_POWER_SAVE_BLOCKER)
  },

  stopPowerSaveBlocker: () => {
    ipcRenderer.send(IpcChannels.STOP_POWER_SAVE_BLOCKER)
  },

  /**
   * @returns {Promise<boolean>}
   */
  getReplaceHttpCache: () => {
    return ipcRenderer.invoke(IpcChannels.GET_REPLACE_HTTP_CACHE)
  },

  /**
   * @returns {Promise<boolean>}
   */
  getDisableHardwareAcceleration: () => {
    return ipcRenderer.invoke(IpcChannels.GET_DISABLE_HARDWARE_ACCELERATION)
  },

  toggleReplaceHttpCache: () => {
    ipcRenderer.send(IpcChannels.TOGGLE_REPLACE_HTTP_CACHE)
  },

  toggleDisableHardwareAcceleration: () => {
    ipcRenderer.send(IpcChannels.TOGGLE_DISABLE_HARDWARE_ACCELERATION)
  },

  // Allows programmatic toggling of picture-in-picture mode without accompanying user interaction.
  // See: https://developer.mozilla.org/en-US/docs/Web/Security/User_activation#transient_activation
  requestPiP: () => {
    webFrame.executeJavaScript('document.querySelector("video.player")?.ui.getControls().togglePiP()', true).catch()
  },

  // Allows programmatic toggling of fullscreen without accompanying user interaction.
  // See: https://developer.mozilla.org/en-US/docs/Web/Security/User_activation#transient_activation
  requestFullscreen: () => {
    webFrame.executeJavaScript('document.querySelector("video.player")?.ui.getControls().toggleFullScreen()', true).catch()
  },

  /**
   * @param {string} key
   * @returns {Promise<ArrayBuffer>}
   */
  playerCacheGet: (key) => {
    return ipcRenderer.invoke(IpcChannels.PLAYER_CACHE_GET, key)
  },

  /**
   * @param {string} key
   * @param {ArrayBuffer} value
   */
  playerCacheSet: async (key, value) => {
    await ipcRenderer.invoke(IpcChannels.PLAYER_CACHE_SET, key, value)
  },

  /**
   * @param {string} videoId
   * @param {string} context
   * @param {string} initialAttestationData
   * @param {string} ytConfig
   * @returns {Promise<string>}
   */
  generatePoToken: (videoId, context, initialAttestationData, ytConfig) => {
    return ipcRenderer.invoke(IpcChannels.GENERATE_PO_TOKEN, videoId, context, initialAttestationData, ytConfig)
  },

  chooseDefaultFolder: () => {
    ipcRenderer.send(IpcChannels.CHOOSE_DEFAULT_FOLDER)
  },

  /**
   * @param {string} filename
   * @param {ArrayBuffer} contents
   * @returns {Promise<boolean>}
   */
  writeToDefaultFolder: async (filename, contents) => {
    return await ipcRenderer.invoke(IpcChannels.WRITE_TO_DEFAULT_FOLDER, filename, contents)
  },

  relaunch: () => {
    ipcRenderer.send(IpcChannels.RELAUNCH_REQUEST)
  },

  /**
   * @param {import('../main/externalPlayer').ExternalPlayerPayload} payload
   */
  openInExternalPlayer: (payload) => {
    // require the user to have interacted with the page recently
    if (navigator.userActivation.isActive) {
      ipcRenderer.send(IpcChannels.OPEN_IN_EXTERNAL_PLAYER, payload)
    }
  },

  /**
   * @param {(
   *   externalPlayer: string,
   *   unsuportedActions: (import('../constants').UnsupportedPlayerAction)[],
   *   isPlaylist: boolean
   * ) => void} handler
   */
  handleOpenInExternalPlayerResult: (handler) => {
    ipcRenderer.on(IpcChannels.OPEN_IN_EXTERNAL_PLAYER_RESULT,
      (event, externalPlayer, unsupportedActions, isPlaylist) => {
        handler(externalPlayer, unsupportedActions, isPlaylist)
      })
  },

  /**
   * @param {number} factor
   */
  setZoomFactor: (factor) => {
    if (typeof factor === 'number' && factor > 0) {
      webFrame.setZoomFactor(factor)
    }
  },

  /**
   * @returns {Promise<{ label: string, value: number, active: boolean }[]>}
   */
  getNavigationHistory: () => {
    return ipcRenderer.invoke(IpcChannels.GET_NAVIGATION_HISTORY)
  },

  /**
   * @param {number} action
   * @param {any} [data]
   */
  dbSettings: (action, data) => {
    return ipcRenderer.invoke(IpcChannels.DB_SETTINGS, data ? { action, data } : { action })
  },

  /**
   * @param {number} action
   * @param {any} [data]
   */
  dbHistory: (action, data) => {
    return ipcRenderer.invoke(IpcChannels.DB_HISTORY, data ? { action, data } : { action })
  },

  /**
   * @param {number} action
   * @param {any} [data]
   */
  dbProfiles: (action, data) => {
    return ipcRenderer.invoke(IpcChannels.DB_PROFILES, data ? { action, data } : { action })
  },

  /**
   * @param {number} action
   * @param {any} [data]
   */
  dbPlaylists: (action, data) => {
    return ipcRenderer.invoke(IpcChannels.DB_PLAYLISTS, data ? { action, data } : { action })
  },

  /**
   * @param {number} action
   * @param {any} [data]
   */
  dbSearchHistory: (action, data) => {
    return ipcRenderer.invoke(IpcChannels.DB_SEARCH_HISTORY, data ? { action, data } : { action })
  },

  /**
   * @param {number} action
   * @param {any} [data]
   */
  dbSubscriptionCache: (action, data) => {
    return ipcRenderer.invoke(IpcChannels.DB_SUBSCRIPTION_CACHE, data ? { action, data } : { action })
  },

  /**
   * @param {(route: string) => void} handler
   */
  handleChangeView: (handler) => {
    ipcRenderer.on(IpcChannels.CHANGE_VIEW, (_, route) => {
      handler(route)
    })
  },

  /**
   * @param {(url: string) => void} handler
   */
  handleOpenUrl: (handler) => {
    ipcRenderer.on(IpcChannels.OPEN_URL, (_, url) => {
      handler(url)
    })
    ipcRenderer.send(IpcChannels.APP_READY)
  },

  /**
   * Pass `null` to clear the handler
   * @param {(text: string) => void | null} handler
   */
  handleUpdateSearchInputText: (handler) => {
    if (currentUpdateSearchInputTextListener) {
      ipcRenderer.off(IpcChannels.UPDATE_SEARCH_INPUT_TEXT, currentUpdateSearchInputTextListener)
      currentUpdateSearchInputTextListener = undefined
    }

    if (handler) {
      currentUpdateSearchInputTextListener = (_, text) => {
        handler(text)
      }

      ipcRenderer.on(IpcChannels.UPDATE_SEARCH_INPUT_TEXT, currentUpdateSearchInputTextListener)
      ipcRenderer.send(IpcChannels.SEARCH_INPUT_HANDLING_READY)
    }
  },

  /**
   * @param {(event: number, data: any) => void} handler
   */
  handleSyncSettings: (handler) => {
    ipcRenderer.on(IpcChannels.SYNC_SETTINGS, (_, { event, data }) => {
      handler(event, data)
    })
  },

  /**
   * @param {(event: number, data: any) => void} handler
   */
  handleSyncHistory: (handler) => {
    ipcRenderer.on(IpcChannels.SYNC_HISTORY, (_, { event, data }) => {
      handler(event, data)
    })
  },

  /**
   * @param {(event: number, data: any) => void} handler
   */
  handleSyncSearchHistory: (handler) => {
    ipcRenderer.on(IpcChannels.SYNC_SEARCH_HISTORY, (_, { event, data }) => {
      handler(event, data)
    })
  },

  /**
   * @param {(event: number, data: any) => void} handler
   */
  handleSyncProfiles: (handler) => {
    ipcRenderer.on(IpcChannels.SYNC_PROFILES, (_, { event, data }) => {
      handler(event, data)
    })
  },

  /**
   * @param {(event: number, data: any) => void} handler
   */
  handleSyncPlaylists: (handler) => {
    ipcRenderer.on(IpcChannels.SYNC_PLAYLISTS, (_, { event, data }) => {
      handler(event, data)
    })
  },

  /**
   * @param {(event: number, data: any) => void} handler
   */
  handleSyncSubscriptionCache: (handler) => {
    ipcRenderer.on(IpcChannels.SYNC_SUBSCRIPTION_CACHE, (_, { event, data }) => {
      handler(event, data)
    })
  },

  // Cloud sync

  /**
   * @returns {Promise<import('../main/cloudSync/service').PublicConfig>}
   */
  cloudSyncGetConfig: () => {
    return ipcRenderer.invoke(IpcChannels.CLOUD_SYNC_GET_CONFIG)
  },

  /**
   * @param {object} update `password`/`passphrase`: omit to keep, '' to remove
   * @returns {Promise<import('../main/cloudSync/service').PublicConfig>}
   */
  cloudSyncSetConfig: (update) => {
    return ipcRenderer.invoke(IpcChannels.CLOUD_SYNC_SET_CONFIG, update)
  },

  /**
   * @returns {Promise<import('../main/cloudSync/service').SyncStatus>}
   */
  cloudSyncGetStatus: () => {
    return ipcRenderer.invoke(IpcChannels.CLOUD_SYNC_GET_STATUS)
  },

  /**
   * @returns {Promise<void>}
   */
  cloudSyncNow: () => {
    return ipcRenderer.invoke(IpcChannels.CLOUD_SYNC_NOW)
  },

  /**
   * @param {{ serverUrl: string, username: string, password?: string, remoteFolder: string }} candidate
   * @returns {Promise<{ folderExists: boolean, encrypted: boolean, appId: string | null }>}
   */
  cloudSyncTest: (candidate) => {
    return ipcRenderer.invoke(IpcChannels.CLOUD_SYNC_TEST, candidate)
  },

  /**
   * @returns {Promise<import('../sync-core/backupStore').Backup[]>}
   */
  cloudSyncListBackups: () => {
    return ipcRenderer.invoke(IpcChannels.CLOUD_SYNC_LIST_BACKUPS)
  },

  /**
   * @param {import('../main/cloudSync/service').RestoreRequest} request
   * @returns {Promise<Record<string, import('../sync-core/restore').Changes>>}
   */
  cloudSyncPreviewBackup: (request) => {
    return ipcRenderer.invoke(IpcChannels.CLOUD_SYNC_PREVIEW_BACKUP, request)
  },

  /**
   * @param {import('../main/cloudSync/service').RestoreRequest} request
   * @returns {Promise<void>}
   */
  cloudSyncRestoreBackup: (request) => {
    return ipcRenderer.invoke(IpcChannels.CLOUD_SYNC_RESTORE_BACKUP, request)
  },

  /**
   * Tells the main process this window is listening for data changes,
   * so the startup sync can begin.
   */
  cloudSyncRendererReady: () => {
    ipcRenderer.send(IpcChannels.CLOUD_SYNC_RENDERER_READY)
  },

  /**
   * Pass `null` to clear the handler
   * @param {((status: import('../main/cloudSync/service').SyncStatus) => void) | null} handler
   */
  handleCloudSyncStatus: (handler) => {
    if (currentCloudSyncStatusListener) {
      ipcRenderer.off(IpcChannels.CLOUD_SYNC_STATUS, currentCloudSyncStatusListener)
      currentCloudSyncStatusListener = undefined
    }

    if (handler) {
      currentCloudSyncStatusListener = (_, status) => {
        handler(status)
      }

      ipcRenderer.on(IpcChannels.CLOUD_SYNC_STATUS, currentCloudSyncStatusListener)
    }
  },

  /**
   * Fork-specific: whether this installation can install updates in place
   * @returns {Promise<import('../main/forkUpdater').InstallSupport>}
   */
  forkUpdateGetSupport: () => {
    return ipcRenderer.invoke(IpcChannels.FORK_UPDATE_GET_SUPPORT)
  },

  /**
   * Fork-specific: downloads and installs the latest release, then FreeTube quits and restarts
   * @returns {Promise<void>}
   */
  forkUpdateInstall: () => {
    return ipcRenderer.invoke(IpcChannels.FORK_UPDATE_INSTALL)
  },

  /**
   * Fork-specific: the outcome of the last update installed on macOS, reported once
   * @returns {Promise<import('../main/forkUpdater').InstallResult | null>}
   */
  forkUpdateTakeLastResult: () => {
    return ipcRenderer.invoke(IpcChannels.FORK_UPDATE_TAKE_LAST_RESULT)
  },

  /**
   * Fork-specific: pass `null` to clear the handler
   * @param {((percent: number) => void) | null} handler
   */
  handleForkUpdateProgress: (handler) => {
    if (currentForkUpdateProgressListener) {
      ipcRenderer.off(IpcChannels.FORK_UPDATE_PROGRESS, currentForkUpdateProgressListener)
      currentForkUpdateProgressListener = undefined
    }

    if (handler) {
      currentForkUpdateProgressListener = (_, percent) => {
        handler(percent)
      }

      ipcRenderer.on(IpcChannels.FORK_UPDATE_PROGRESS, currentForkUpdateProgressListener)
    }
  },
}
