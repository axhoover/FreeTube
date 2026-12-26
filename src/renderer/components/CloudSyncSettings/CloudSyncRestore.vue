<template>
  <h4 class="restoreText">
    {{ t('Settings.Cloud Sync Settings.Restore.Restore a Backup') }}
  </h4>
  <p class="restoreText">
    {{ t('Settings.Cloud Sync Settings.Restore.Description') }}
  </p>
  <p
    v-if="backups.length === 0"
    class="restoreText"
  >
    {{ t('Settings.Cloud Sync Settings.Restore.No Backups Yet') }}
  </p>
  <template v-else>
    <FtFlexBox>
      <FtSelect
        class="wideSelect"
        :placeholder="t('Settings.Cloud Sync Settings.Restore.Backup')"
        :value="selectedId"
        :select-names="backupNames"
        :select-values="backupIds"
        :icon="['fas', 'history']"
        :disabled="restoring"
        @change="value => selectedId = value"
      />
      <FtSelect
        class="wideSelect"
        :placeholder="t('Settings.Cloud Sync Settings.Restore.Mode')"
        :value="mode"
        :select-names="modeNames"
        :select-values="MODES"
        :icon="['fas', 'sliders-h']"
        :disabled="restoring"
        @change="value => mode = value"
      />
    </FtFlexBox>
    <p class="restoreText">
      {{ modeHint }}
    </p>
    <FtFlexBox class="settingsFlexStart500px">
      <FtToggleSwitch
        v-for="name in selectedBackup.collections"
        :key="name"
        :label="collectionLabels[name]"
        :default-value="!excluded.has(name)"
        :disabled="restoring"
        compact
        @change="value => setIncluded(name, value)"
      />
    </FtFlexBox>
    <div
      class="restoreText"
      role="status"
    >
      <p v-if="previewError">
        {{ t('Settings.Cloud Sync Settings.Restore.Preview Failed', { error: previewError }) }}
      </p>
      <p v-else-if="preview && !hasChanges">
        {{ t('Settings.Cloud Sync Settings.Restore.Nothing to Restore') }}
      </p>
      <template v-else>
        <p
          v-for="line in previewLines"
          :key="line"
          class="previewLine"
        >
          {{ line }}
        </p>
      </template>
    </div>
    <p
      v-if="!enabled"
      class="restoreText"
    >
      {{ t('Settings.Cloud Sync Settings.Restore.Turn On Sync') }}
    </p>
    <FtFlexBox>
      <FtButton
        :label="restoring ? t('Settings.Cloud Sync Settings.Restore.Restoring') : t('Settings.Cloud Sync Settings.Restore.Restore')"
        :disabled="!enabled || restoring || !hasChanges"
        @click="showConfirmation = true"
      />
    </FtFlexBox>
  </template>
  <FtPrompt
    v-if="showConfirmation"
    :label="t('Settings.Cloud Sync Settings.Restore.Confirm')"
    :extra-labels="previewLines"
    :option-names="[t('Settings.Cloud Sync Settings.Restore.Yes, Restore'), t('Cancel')]"
    :option-values="['restore', 'cancel']"
    autosize
    @click="handleConfirmation"
  />
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import FtButton from '../FtButton/FtButton.vue'
import FtFlexBox from '../ft-flex-box/ft-flex-box.vue'
import FtPrompt from '../FtPrompt/FtPrompt.vue'
import FtSelect from '../FtSelect/FtSelect.vue'
import FtToggleSwitch from '../FtToggleSwitch/FtToggleSwitch.vue'

import { showToast } from '../../helpers/utils'
import { errorMessage } from './errorMessage'

const { locale, t } = useI18n()

const MODES = ['missing', 'exact']

const props = defineProps({
  enabled: {
    type: Boolean,
    required: true
  },
  running: {
    type: Boolean,
    required: true
  },
  collectionLabels: {
    type: Object,
    required: true
  },
})

/** @type {import('vue').Ref<import('../../../sync-core/backupStore').Backup[]>} */
const backups = ref([])
const selectedId = ref('')
const mode = ref('missing')
/** @type {import('vue').Ref<Set<string>>} */
const excluded = ref(new Set())

/** @type {import('vue').Ref<Record<string, import('../../../sync-core/restore').Changes> | null>} */
const preview = ref(null)
const previewError = ref('')
const showConfirmation = ref(false)
const restoring = ref(false)

const backupIds = computed(() => backups.value.map(({ id }) => id))

const backupNames = computed(() => backups.value.map(({ asOf, reason }) => {
  const time = new Date(asOf).toLocaleString([locale.value, 'en'])

  switch (reason) {
    case 'first-sync':
      return t('Settings.Cloud Sync Settings.Restore.Reasons.First Sync', { time })
    case 'before-removal':
      return t('Settings.Cloud Sync Settings.Restore.Reasons.Before Removal', { time })
    case 'before-restore':
      return t('Settings.Cloud Sync Settings.Restore.Reasons.Before Restore', { time })
    default:
      return t('Settings.Cloud Sync Settings.Restore.Reasons.Daily', { time })
  }
}))

const modeNames = computed(() => [
  t('Settings.Cloud Sync Settings.Restore.Modes.Missing'),
  t('Settings.Cloud Sync Settings.Restore.Modes.Exact'),
])

const modeHint = computed(() => mode.value === 'exact'
  ? t('Settings.Cloud Sync Settings.Restore.Mode Hints.Exact')
  : t('Settings.Cloud Sync Settings.Restore.Mode Hints.Missing'))

const selectedBackup = computed(() => backups.value.find(({ id }) => id === selectedId.value) ?? backups.value[0])

const request = computed(() => selectedBackup.value
  ? {
      id: selectedBackup.value.id,
      mode: mode.value,
      collections: selectedBackup.value.collections.filter(name => !excluded.value.has(name)),
    }
  : null)

const changedCollections = computed(() => Object.entries(preview.value ?? {})
  .filter(([, { added, changed, removed }]) => added + changed + removed > 0))

const hasChanges = computed(() => changedCollections.value.length > 0)

const previewLines = computed(() => changedCollections.value.map(([collection, changes]) => {
  const values = { name: props.collectionLabels[collection], ...changes }

  switch (collection) {
    case 'playlists':
      return t('Settings.Cloud Sync Settings.Restore.Video Changes', values)
    case 'profiles':
      return t('Settings.Cloud Sync Settings.Restore.Subscription Changes', values)
    default:
      return t('Settings.Cloud Sync Settings.Restore.Changes', values)
  }
}))

/**
 * @param {string} name
 * @param {boolean} included
 */
function setIncluded(name, included) {
  const updated = new Set(excluded.value)
  if (included) {
    updated.delete(name)
  } else {
    updated.add(name)
  }
  excluded.value = updated
}

async function loadBackups() {
  try {
    backups.value = await window.ftElectron.cloudSyncListBackups()
  } catch (error) {
    console.error(error)
    return
  }

  if (!backupIds.value.includes(selectedId.value)) {
    selectedId.value = backupIds.value[0] ?? ''
  }
}

let latestPreview = 0
let previewedRequest = ''

async function loadPreview() {
  // Only the answer to the latest request counts
  const number = ++latestPreview

  // Never show the preview of another choice. After a sync only the numbers may change,
  // so the old ones stay until the new ones are there.
  const newRequest = JSON.stringify(request.value)
  if (newRequest !== previewedRequest) {
    previewedRequest = newRequest
    preview.value = null
    previewError.value = ''
    showConfirmation.value = false
  }

  if (!request.value || request.value.collections.length === 0) {
    return
  }

  let result = null
  let failure = ''
  try {
    result = await window.ftElectron.cloudSyncPreviewBackup(request.value)
  } catch (error) {
    failure = errorMessage(error)
  }

  if (number === latestPreview) {
    preview.value = result
    previewError.value = failure
  }
}

/**
 * @param {'restore' | 'cancel' | null} option
 */
async function handleConfirmation(option) {
  showConfirmation.value = false
  if (option !== 'restore') {
    return
  }

  restoring.value = true
  try {
    await window.ftElectron.cloudSyncRestoreBackup(request.value)
    showToast(t('Settings.Cloud Sync Settings.Restore.Restored'), 10000)
  } catch (error) {
    showToast(t('Settings.Cloud Sync Settings.Restore.Failed', { error: errorMessage(error) }), 10000)
  } finally {
    restoring.value = false
  }

  await loadBackups()
}

onMounted(loadBackups)

// `backups` is replaced after every sync, which also refreshes the preview
watch([backups, selectedId, mode, excluded], loadPreview)

watch(() => props.running, (running) => {
  if (!running) {
    loadBackups()
  }
})
</script>

<style scoped src="./CloudSyncRestore.css" />
