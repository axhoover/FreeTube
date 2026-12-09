<template>
  <FtSettingsSection
    :title="t('Settings.Cloud Sync Settings.Cloud Sync Settings')"
  >
    <p class="cloudSyncDescription">
      {{ t('Settings.Cloud Sync Settings.Description') }}
    </p>
    <template v-if="loaded">
      <FtFlexBox class="settingsFlexStart500px">
        <FtToggleSwitch
          :label="t('Settings.Cloud Sync Settings.Enable Cloud Sync')"
          :default-value="enabled"
          :disabled="busy"
          @change="handleEnabledChange"
        />
      </FtFlexBox>
      <FtFlexBox>
        <FtInput
          class="cloudSyncWideInput"
          :placeholder="t('Settings.Cloud Sync Settings.Server URL')"
          :show-action-button="false"
          show-label
          :value="form.serverUrl"
          @input="value => form.serverUrl = value"
        />
      </FtFlexBox>
      <p class="cloudSyncHint">
        {{ t('Settings.Cloud Sync Settings.Server URL Hint') }}
      </p>
      <FtFlexBox>
        <FtInput
          :placeholder="t('Settings.Cloud Sync Settings.Username')"
          :show-action-button="false"
          show-label
          :value="form.username"
          @input="value => form.username = value"
        />
        <FtInput
          :placeholder="hasPassword ? t('Settings.Cloud Sync Settings.Password (saved)') : t('Settings.Cloud Sync Settings.Password')"
          :show-action-button="false"
          show-label
          input-type="password"
          :value="form.password"
          @input="value => form.password = value"
        />
      </FtFlexBox>
      <FtFlexBox>
        <FtInput
          :placeholder="t('Settings.Cloud Sync Settings.Remote Folder')"
          :show-action-button="false"
          show-label
          :value="form.remoteFolder"
          @input="value => form.remoteFolder = value"
        />
        <FtInput
          :placeholder="t('Settings.Cloud Sync Settings.Sync Interval (minutes)')"
          :show-action-button="false"
          show-label
          :value="form.intervalMinutes"
          :maxlength="4"
          @input="value => form.intervalMinutes = value"
        />
      </FtFlexBox>
      <p class="cloudSyncHint">
        {{ t('Settings.Cloud Sync Settings.Remote Folder Hint') }}
      </p>
      <FtFlexBox>
        <FtInput
          :placeholder="hasPassphrase ? t('Settings.Cloud Sync Settings.Encryption Passphrase (saved)') : t('Settings.Cloud Sync Settings.Encryption Passphrase (optional)')"
          :show-action-button="false"
          show-label
          input-type="password"
          :value="form.passphrase"
          @input="value => form.passphrase = value"
        />
        <FtInput
          :placeholder="t('Settings.Cloud Sync Settings.Device Name')"
          :show-action-button="false"
          show-label
          :value="form.deviceName"
          @input="value => form.deviceName = value"
        />
      </FtFlexBox>
      <p class="cloudSyncHint">
        {{ t('Settings.Cloud Sync Settings.Encryption Hint') }}
      </p>
      <p
        v-if="keychainSkipped"
        class="cloudSyncHint"
      >
        {{ t('Settings.Cloud Sync Settings.Secrets Not In Keychain Hint') }}
      </p>
      <p
        v-else-if="!secretsEncrypted"
        class="cloudSyncWarning"
      >
        {{ t('Settings.Cloud Sync Settings.Secrets Not Encrypted Warning') }}
      </p>
      <h4 class="cloudSyncSubheading">
        {{ t('Settings.Cloud Sync Settings.What to Sync') }}
      </h4>
      <FtFlexBox class="settingsFlexStart500px cloudSyncCollections">
        <FtToggleSwitch
          v-for="name in COLLECTION_NAMES"
          :key="name"
          :label="collectionLabels[name]"
          :default-value="form.collections[name]"
          compact
          @change="value => form.collections[name] = value"
        />
      </FtFlexBox>
      <FtFlexBox>
        <FtButton
          :label="t('Settings.Cloud Sync Settings.Save')"
          :disabled="busy"
          @click="save"
        />
        <FtButton
          :label="t('Settings.Cloud Sync Settings.Test Connection')"
          :disabled="busy"
          @click="testConnection"
        />
        <FtButton
          v-if="enabled"
          :label="t('Settings.Cloud Sync Settings.Sync Now')"
          :disabled="busy || status.running"
          @click="syncNow"
        />
        <FtButton
          v-if="hasPassphrase"
          :label="t('Settings.Cloud Sync Settings.Remove Passphrase')"
          :disabled="busy"
          @click="removePassphrase"
        />
      </FtFlexBox>
      <p
        class="cloudSyncStatus"
        role="status"
      >
        {{ statusText }}
      </p>
      <p
        v-if="status.lastError && !status.running"
        class="cloudSyncError"
      >
        {{ status.lastError }}
      </p>
    </template>
  </FtSettingsSection>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import FtSettingsSection from '../FtSettingsSection/FtSettingsSection.vue'
import FtToggleSwitch from '../FtToggleSwitch/FtToggleSwitch.vue'
import FtButton from '../FtButton/FtButton.vue'
import FtInput from '../FtInput/FtInput.vue'
import FtFlexBox from '../ft-flex-box/ft-flex-box.vue'

import { showToast } from '../../helpers/utils'

const { locale, t } = useI18n()

const COLLECTION_NAMES = ['settings', 'profiles', 'playlists', 'history', 'searchHistory']

const collectionLabels = computed(() => ({
  settings: t('Settings.Cloud Sync Settings.Collections.Settings'),
  profiles: t('Settings.Cloud Sync Settings.Collections.Profiles and Subscriptions'),
  playlists: t('Settings.Cloud Sync Settings.Collections.Playlists'),
  history: t('Settings.Cloud Sync Settings.Collections.Watch History'),
  searchHistory: t('Settings.Cloud Sync Settings.Collections.Search History'),
}))

const loaded = ref(false)
const busy = ref(false)
const enabled = ref(false)
const hasPassword = ref(false)
const hasPassphrase = ref(false)
const secretsEncrypted = ref(true)
const keychainSkipped = ref(false)

const form = reactive({
  serverUrl: '',
  username: '',
  password: '',
  remoteFolder: '',
  intervalMinutes: '5',
  passphrase: '',
  deviceName: '',
  collections: {},
})

/**
 * Errors from the main process arrive wrapped as
 * "Error invoking remote method '<channel>': <message>"
 * @param {unknown} error
 */
function errorMessage(error) {
  return String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

const status = reactive({
  running: false,
  lastSyncAt: null,
  lastOutcome: 'never',
  lastError: null,
})

/**
 * @param {import('../../../main/cloudSync/service').PublicConfig} config
 */
function applyConfig(config) {
  enabled.value = config.enabled
  hasPassword.value = config.hasPassword
  hasPassphrase.value = config.hasPassphrase
  secretsEncrypted.value = config.secretsEncrypted
  keychainSkipped.value = config.keychainSkipped === true

  form.serverUrl = config.serverUrl
  form.username = config.username
  form.remoteFolder = config.remoteFolder
  form.intervalMinutes = String(config.intervalMinutes)
  form.deviceName = config.deviceName
  form.collections = { ...config.collections }

  // Secrets never come back from the main process; empty means "keep the saved one"
  form.password = ''
  form.passphrase = ''
}

function applyStatus(newStatus) {
  Object.assign(status, newStatus)
}

onMounted(async () => {
  try {
    applyConfig(await window.ftElectron.cloudSyncGetConfig())
    applyStatus(await window.ftElectron.cloudSyncGetStatus())
  } catch (error) {
    console.error(error)
  }

  window.ftElectron.handleCloudSyncStatus(applyStatus)
  loaded.value = true
})

onBeforeUnmount(() => {
  window.ftElectron.handleCloudSyncStatus(null)
})

const statusText = computed(() => {
  if (status.running) {
    return t('Settings.Cloud Sync Settings.Status.Syncing')
  }

  if (status.lastSyncAt === null) {
    return enabled.value ? t('Settings.Cloud Sync Settings.Status.Not Synced Yet') : t('Settings.Cloud Sync Settings.Status.Off')
  }

  const time = new Date(status.lastSyncAt).toLocaleString([locale.value, 'en'])

  switch (status.lastOutcome) {
    case 'ok':
      return t('Settings.Cloud Sync Settings.Status.Last Synced', { time })
    case 'partial':
      return t('Settings.Cloud Sync Settings.Status.Partially Synced', { time })
    default:
      return t('Settings.Cloud Sync Settings.Status.Failed', { time })
  }
})

function formToUpdate() {
  const update = {
    serverUrl: form.serverUrl,
    username: form.username,
    remoteFolder: form.remoteFolder,
    intervalMinutes: Number(form.intervalMinutes),
    deviceName: form.deviceName,
    collections: { ...form.collections },
  }

  // Only send secrets the user typed, so saved ones are kept otherwise
  if (form.password !== '') {
    update.password = form.password
  }

  if (form.passphrase !== '') {
    update.passphrase = form.passphrase
  }

  return update
}

/**
 * @param {object} update
 * @param {string} successMessage
 */
async function sendUpdate(update, successMessage) {
  busy.value = true

  try {
    applyConfig(await window.ftElectron.cloudSyncSetConfig(update))
    showToast(successMessage)
    return true
  } catch (error) {
    showToast(t('Settings.Cloud Sync Settings.Save Failed', { error: errorMessage(error) }), 10000)
    return false
  } finally {
    busy.value = false
  }
}

function save() {
  return sendUpdate(formToUpdate(), t('Settings.Cloud Sync Settings.Saved'))
}

async function handleEnabledChange(value) {
  // Save the form together with the switch, so turning sync on uses what's on screen
  const ok = await sendUpdate(
    { ...formToUpdate(), enabled: value },
    value ? t('Settings.Cloud Sync Settings.Sync Enabled') : t('Settings.Cloud Sync Settings.Sync Disabled')
  )

  if (!ok) {
    // The switch already shows the new value internally; bounce the prop so it flips back
    enabled.value = value
    await nextTick()
    enabled.value = !value
  }
}

function removePassphrase() {
  return sendUpdate({ passphrase: '' }, t('Settings.Cloud Sync Settings.Passphrase Removed'))
}

async function testConnection() {
  busy.value = true

  try {
    const candidate = {
      serverUrl: form.serverUrl,
      username: form.username,
      remoteFolder: form.remoteFolder,
    }
    if (form.password !== '') {
      candidate.password = form.password
    }

    const result = await window.ftElectron.cloudSyncTest(candidate)

    if (!result.folderExists) {
      showToast(t('Settings.Cloud Sync Settings.Test.Connected, New Folder'))
    } else if (result.appId !== 'freetube') {
      showToast(t('Settings.Cloud Sync Settings.Test.Connected, Other App', { app: String(result.appId) }), 10000)
    } else if (result.encrypted) {
      showToast(t('Settings.Cloud Sync Settings.Test.Connected, Encrypted Data'))
    } else {
      showToast(t('Settings.Cloud Sync Settings.Test.Connected, Existing Data'))
    }
  } catch (error) {
    showToast(t('Settings.Cloud Sync Settings.Test.Failed', { error: errorMessage(error) }), 10000)
  } finally {
    busy.value = false
  }
}

async function syncNow() {
  try {
    await window.ftElectron.cloudSyncNow()
  } catch (error) {
    // The status line shows the error
    console.error(error)
  }
}
</script>

<style scoped src="./CloudSyncSettings.css" />
