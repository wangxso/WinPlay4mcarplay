export const BENCH_EVENT_NAMES = [
  'run.started', 'run.stopped', 'run.timeout', 'step.started', 'step.completed', 'step.failed',
  'fault.applied', 'fault.released', 'iap.link.open', 'iap.link.ready', 'iap.message.received',
  'iap.message.sent', 'iap.csm.received', 'iap.identification.accepted', 'iap.authentication.completed',
  'network.cancelled', 'endpoint.discovered', 'endpoint.pending', 'endpoint.probed', 'pair.setup.completed', 'pair.verify.completed', 'pairing.rejected',
  'session.generation.started', 'network.profile.rotated',
  'rtsp.setup.request', 'rtsp.setup.completed', 'rtsp.record.request', 'rtsp.record.completed',
  'video.tcp.connected', 'video.tcp.closed', 'video.config', 'video.first-frame', 'video.frame', 'video.recovery.started', 'video.keyframe.idr', 'video.keyframe.requested', 'hid.report.sent', 'audio.setup',
  'audio.first-packet', 'audio.packet', 'audio.frame', 'audio.interrupted', 'audio.closed', 'audio.focus.changed', 'feedback.received', 'media.timestamp',
  'touch.sent', 'touch.round-trip', 'mode.changed', 'resource.preempted', 'resource.stream.stopped', 'screen.borrowed', 'screen.returned', 'viewArea.changed', 'rtsp.teardown.request',
  'transport.closed', 'session.closed', 'assertion.result', 'evidence.written'
] as const

export type BenchEventName = typeof BENCH_EVENT_NAMES[number]
export type BenchTransport = 'iap-rfcomm' | 'iap-tunnel' | 'discovery' | 'rtsp-control' | 'video-tcp' | 'audio-udp' | 'touch-hid'
export type BenchDirection = 'in' | 'out'
export type BenchResource = 'connection' | 'screen' | 'audio' | 'touch' | 'iap'
export type BenchCloseMode = 'fin' | 'eof' | 'rst' | 'blackhole'
export type BenchNetworkSecurity = 'open' | 'wpa2' | 'wpa3-transition' | 'wpa3-sae'

export interface BenchEventInput {
  name: BenchEventName
  generation?: number
  transport?: BenchTransport
  direction?: BenchDirection
  messageId?: number | string
  bytes?: number
  digest?: string
  result?: 'ok' | 'error' | 'dropped' | 'closed' | 'held' | 'released'
  attributes?: Record<string, string | number | boolean | null>
}

export interface BenchEvent extends BenchEventInput {
  sequence: number
  atMs: number
  generation: number
}

export interface BenchNetworkProfile {
  id: string
  family: 'ipv4' | 'ipv6' | 'dual'
  ssid: string
  security: BenchNetworkSecurity
  channel: number
  credentialRef?: string
  bindingId?: string
  endpoints?: Array<{ id: string; address: string; port: number; scopeId?: number; identityId?: string }>
}

export interface BenchReceiverIdentitySet {
  id: string
  deviceId?: string
  name: string
  model: string
  manufacturer: string
  sourceVersion: string
  accessoryVersion?: string
  bindingId?: string
}

export interface BenchMessage {
  protocol: 'iap2-csm' | 'rtsp' | 'raw'
  /** CSM message ID, RTSP method, or a named test message. */
  id: number | string
  /** Optional protocol payload bytes in hex. Evidence stores only byte count and SHA-256. */
  payloadHex?: string
  path?: string
}

export type BenchAction =
  | { type: 'delay'; transport: BenchTransport; ms: number; direction?: BenchDirection; generation?: number | 'current' | 'next' }
  | { type: 'jitter'; transport: BenchTransport; minMs: number; maxMs: number; count?: number; direction?: BenchDirection; generation?: number | 'current' | 'next' }
  | { type: 'drop'; transport: BenchTransport; count: number; message?: BenchMessage; direction?: BenchDirection; generation?: number | 'current' | 'next' }
  | { type: 'hold'; resource: BenchResource; releaseAfter?: BenchEventName; generation?: number | 'current' | 'next' }
  | { type: 'repeat'; transport: BenchTransport; message: BenchMessage; count: number; gapMs: number; direction?: BenchDirection; generation?: number | 'current' | 'next' }
  | { type: 'close'; transport: BenchTransport; mode: BenchCloseMode; afterMs?: number; generation?: number | 'current' | 'next' }
  | { type: 'suppressAck'; count: number; transport?: 'iap-rfcomm' | 'iap-tunnel'; generation?: number | 'current' | 'next' }
  | { type: 'replaceIdentity'; target: 'probe' | 'control' | 'discovery'; identityId: string; generation?: number | 'current' | 'next' }
  | { type: 'rotateNetwork'; profileId: string; generation?: number | 'current' | 'next' }
  | { type: 'resetReceiver'; afterRecordMs?: number; generation?: number | 'current' | 'next' }

export interface BenchStep {
  id: string
  when: {
    event: BenchEventName
    generation?: number | 'current' | 'next'
    occurrence?: number
    match?: Record<string, string | number | boolean>
  }
  actions: BenchAction[]
  manual?: boolean
}

export type BenchAssertion =
  | { type: 'eventCount'; event: BenchEventName; min?: number; max?: number; generation?: number | 'current' | 'next' | 'any' }
  | { type: 'eventOrder'; events: BenchEventName[]; withinMs?: number; generation?: number | 'current' | 'next' | 'any' }
  | { type: 'eventAbsent'; event: BenchEventName; withinMs?: number; generation?: number | 'current' | 'next' }
  | { type: 'stepCompleted'; stepId: string }

export interface BenchReplayEvent {
  afterMs: number
  event: BenchEventInput
}

export interface BenchScenarioV1 {
  schema: 'winplay-bench/v1'
  id: string
  seed: string
  timeoutMs: number
  networkProfiles: BenchNetworkProfile[]
  receiverIdentitySets: BenchReceiverIdentitySet[]
  steps: BenchStep[]
  assertions: BenchAssertion[]
  /** Deterministic input timeline for headless L2 replay. It never opens sockets. */
  replay?: BenchReplayEvent[]
}

export interface BenchRunInput {
  outputDir: string
  /** Optional deterministic/run-scoped identity supplied by a headless orchestrator. */
  runId?: string
  /** Optional exact evidence directory. Creates and fails on an existing trace file. */
  runDirectory?: string
  evidenceTier?: 'L1-replay' | 'L2-mock' | 'L2.5-live-wireless' | 'L2.5-live-wired'
  profileId?: string
  transport?: string
  mediaMode?: string
  configSha256?: string
  metadata?: Record<string, unknown>
  winplayCommit?: string
  mcarplayCandidateSha?: string
  platform?: string
  nodeVersion?: string
  electronVersion?: string
  enabledFlags?: string[]
  timeoutMs?: number
  generation?: number
}

export interface BenchRunStatus {
  runId: string | null
  scenarioId: string | null
  state: 'idle' | 'running' | 'passed' | 'failed' | 'stopped' | 'timed-out'
  startedAt?: string
  elapsedMs: number
  eventCount: number
  completedSteps: string[]
  failedSteps: string[]
  assertionFailures: string[]
  timedOut: boolean
}

export interface BenchEvidence {
  runId: string
  directory: string
  manifestPath: string
  tracePath: string
  summaryPath: string
  passed: boolean
  exitCode: number
}
