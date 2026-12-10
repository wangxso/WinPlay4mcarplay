import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync, writeFileSync, type WriteStream } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import type { BenchEvidence, BenchEvent, BenchRunInput, BenchRunStatus, BenchScenarioV1 } from './types'
import { scenarioSha256 } from './scenario'

export interface EvidenceSummary {
  state: BenchRunStatus['state']
  passed: boolean
  firstFailure?: string
  eventCounts: Record<string, number>
  assertionFailures: string[]
  timedOut: boolean
  cleanup: 'complete' | 'pending' | 'failed'
  conclusion: 'L2_PASS' | 'L2_FAIL' | 'L2_INCOMPLETE'
  startedAt: string
  finishedAt: string
  elapsedMs: number
  exitCode: number
}

/** Writes one run's manifest, append-only event trace, and final verdict. */
export class EvidenceSink {
  readonly runId: string
  readonly directory: string
  readonly manifestPath: string
  readonly tracePath: string
  readonly summaryPath: string
  private trace: WriteStream
  private counts: Record<string, number> = {}
  private closed = false

  private constructor(directory: string, private readonly startedAt: string, runId: string) {
    this.runId = runId
    this.directory = directory
    this.manifestPath = join(directory, 'manifest.json')
    this.tracePath = join(directory, 'trace.ndjson')
    this.summaryPath = join(directory, 'summary.json')
    this.trace = createWriteStream(this.tracePath, { flags: 'wx', encoding: 'utf8' })
  }

  static async create(scenario: BenchScenarioV1, input: BenchRunInput): Promise<EvidenceSink> {
    const now = new Date()
    const runId = input.runId ?? randomUUID()
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) throw new Error('runId must use letters, digits, dot, underscore or dash')
    const directory = input.runDirectory
      ? resolve(input.runDirectory)
      : resolve(input.outputDir, `${safeId(scenario.id)}-${now.toISOString().replace(/[:.]/g, '-')}-${runId.slice(0, 8)}`)
    mkdirSync(directory, { recursive: true })
    const sink = new EvidenceSink(directory, now.toISOString(), runId)
    const manifest = {
      schema: 'winplay-bench-evidence/v1', ...(input.metadata ?? {}), runId: sink.runId, scenarioId: scenario.id,
      ...(input.profileId ? { profileId: input.profileId } : {}),
      ...(input.transport ? { transport: input.transport } : {}),
      ...(input.mediaMode ? { mediaMode: input.mediaMode } : {}),
      ...(input.evidenceTier ? { evidenceTier: input.evidenceTier } : {}),
      ...(input.configSha256 ? { configSha256: input.configSha256 } : {}),
      scenarioSha256: scenarioSha256(scenario), seed: scenario.seed,
      winplayCommit: input.winplayCommit ?? gitCommit(), mcarplayCandidateSha: input.mcarplayCandidateSha ?? null,
      platform: input.platform ?? `${process.platform} ${os.release()}`,
      nodeVersion: input.nodeVersion ?? process.versions.node,
      electronVersion: input.electronVersion ?? process.versions.electron ?? null,
      enabledFlags: [...(input.enabledFlags ?? [])], startedAt: sink.startedAt,
      privacy: { secretsStored: false, networkAndIdentityValues: 'sha256-pseudonymized', rawPayloadsStored: false },
      conclusionScope: 'L2 simulation/receiver evidence only; no physical vehicle, Bluetooth, Wi-Fi, or audio-route claim'
    }
    writeFileSync(sink.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' })
    return sink
  }

  append(event: BenchEvent): void {
    if (this.closed) return
    this.counts[event.name] = (this.counts[event.name] ?? 0) + 1
    const safe = sanitizeEvent(event)
    this.trace.write(`${JSON.stringify(safe)}\n`)
  }

  async finish(status: BenchRunStatus, cleanup: EvidenceSummary['cleanup'] = 'complete'): Promise<BenchEvidence> {
    if (this.closed) throw new Error('evidence sink is already finalized')
    this.closed = true
    await new Promise<void>((resolvePromise, reject) => {
      this.trace.end((error?: Error | null) => error ? reject(error) : resolvePromise())
    })
    const passed = status.state === 'passed' && status.assertionFailures.length === 0 && status.failedSteps.length === 0
    const conclusion: EvidenceSummary['conclusion'] = status.timedOut || status.state === 'stopped' ? 'L2_INCOMPLETE' : passed ? 'L2_PASS' : 'L2_FAIL'
    const firstFailure = status.assertionFailures[0] ?? status.failedSteps[0]
    const summary: EvidenceSummary = {
      state: status.state, passed, ...(firstFailure ? { firstFailure } : {}), eventCounts: this.counts,
      assertionFailures: status.assertionFailures, timedOut: status.timedOut, cleanup, conclusion,
      startedAt: status.startedAt ?? this.startedAt, finishedAt: new Date().toISOString(), elapsedMs: status.elapsedMs,
      exitCode: passed ? 0 : 1
    }
    writeFileSync(this.summaryPath, `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx' })
    return { runId: this.runId, directory: this.directory, manifestPath: this.manifestPath, tracePath: this.tracePath, summaryPath: this.summaryPath, passed, exitCode: summary.exitCode }
  }
}

function sanitizeEvent(event: BenchEvent): BenchEvent {
  const attributes: NonNullable<BenchEvent['attributes']> = {}
  for (const [key, value] of Object.entries(event.attributes ?? {})) {
    if (value === null || typeof value !== 'string') { attributes[key] = value; continue }
    if (/password|secret|private|certificate|pairing|credential|ssid|address|(^|\.)ip($|\.)|mac|bssid|uuid|identity|binding/i.test(key)) {
      attributes[key] = 'sha256:' + createHash('sha256').update(value).digest('hex').slice(0, 20)
    } else attributes[key] = value.replace(/((?:password|passphrase|secret|token)=)\S+/ig, '$1[REDACTED]').slice(0, 256)
  }
  return { ...event, attributes: Object.keys(attributes).length ? attributes : undefined }
}

function safeId(value: string): string { return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'scenario' }
function gitCommit(): string | null {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500 }).toString('utf8').trim() || null }
  catch { return null }
}
