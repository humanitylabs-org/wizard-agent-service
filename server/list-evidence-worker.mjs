import { parentPort, workerData } from 'node:worker_threads'
import { createListEvidenceReader } from './list-evidence.mjs'

const reader = parentPort ? createListEvidenceReader(workerData.hermesStatePath) : null
// Each reply carries this thread's own CPU so far (ms; issue 761, round 21), so the Service's speed windows can say how
// much of the process's CPU the list reads used here, where its main-thread profile cannot see.
const cpuMs = () => { try { const usage = process.threadCpuUsage?.(); return usage ? (usage.user + usage.system) / 1000 : null } catch { return null } }
parentPort?.on('message', ({ id, input }) => {
  try { parentPort.postMessage({ id, value: reader.read(input), cpu_ms: cpuMs() }) }
  catch { parentPort.postMessage({ id, error: 'list evidence read failed', cpu_ms: cpuMs() }) }
})
parentPort?.on('close', () => reader.close())
