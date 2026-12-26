// Reusable, app-agnostic sync over WebDAV. Nothing in this folder may import
// app code, so it can be lifted into other projects as-is. See README.md.

export { SyncEngine, SyncError, FORMAT, previewRestore } from './engine.js'
export { WebDavClient, WebDavError, splitRemotePath } from './webdav.js'
export { FileStateStore } from './stateStore.js'
export { FileBackupStore } from './backupStore.js'
export { deepEqual, resolveThreeWay, mergeMaps, mergeRecords, maxFieldMerger, keyedListMerger } from './merge.js'
