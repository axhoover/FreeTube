/**
 * Errors from the main process arrive wrapped as
 * "Error invoking remote method '<channel>': <message>"
 * @param {unknown} error
 */
export function errorMessage(error) {
  return String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}
