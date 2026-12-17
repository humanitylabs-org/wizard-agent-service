// A refused or reset connection to a box-local app (it is restarting): worth asking the same app once more before
// giving up on it (issue 987, AI Look up). Never a timeout or an HTTP answer.
const TRANSIENT_SOCKET = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_SOCKET'])

/** True for fetch's network failure on a refused or reset socket (`code`, or undici's `cause.code`). */
export function transientSocketError(error) {
  return TRANSIENT_SOCKET.has(error?.code) || TRANSIENT_SOCKET.has(error?.cause?.code)
}
