import { profileHidDescriptor, parseHidReportDescriptor } from '../protocol/hid'
import type { VehicleProfile } from '../vehicleProfiles'

export interface ConformanceObservation {
  name: string
  atMs?: number
  sequence?: number
  attributes?: Record<string, string | number | boolean | null>
}

export interface StrictViolation {
  code: string
  message: string
  atMs: number
  sequence?: number
  expected?: number | string
  actual?: number | string
}

/** Stable code list consumed by coverage and negative-matrix tooling. */
export const STRICT_RULE_CODES = [
  'SCREEN_RECOVERY_BLACK_FRAME',
  'SCREEN_RECOVERY_FRAME_MISSING',
  'H264_B_FRAME',
  'H264_IDR_MISSING_PARAMETER_SETS',
  'MEDIA_FRAME_PTS_NOT_MONOTONIC',
  'IDR_RESPONSE_TIMEOUT',
  'FEEDBACK_JITTER',
  'MODE_STREAM_STOP_TIMEOUT',
  'AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP',
  'AUDIO_CLOCK_DRIFT',
  'AUDIO_FORMAT_UNSUPPORTED',
  'AUDIO_FRAME_INVALID',
  'MEDIA_TIMESTAMP_NOT_MONOTONIC',
  'AV_TIMESTAMP_OFFSET',
  'VIDEO_DIMENSIONS_MISMATCH'
] as const

export interface VehicleRunSummary {
  schema: 'winplay-vehicle-run/v1'
  profileId: string
  evidenceStatus: string
  strictMode: boolean
  passed: boolean
  metrics: {
    handshakeMs?: number
    firstFrameMs?: number
    screenRecoveryFirstFrameMs?: number
    screenRecoveryDecodedFrameMs?: number
    screenRecoveryImage?: { nonBlack: boolean; nonBlackPixels: number; sampledPixels: number; source: string }
    forceKeyFrameResponseMs: number[]
    touchRoundTripMs: number[]
    feedbackJitterMs: number[]
    audioClockDriftMs: number[]
    maxAudioClockDriftMs?: number
    maxAvSyncOffsetMs?: number
  }
  negotiated: {
    displays: Array<{ id: string; role: string; widthPixels: number; heightPixels: number; fps: number; initialViewArea: number }>
    hidDevices: Array<{ uuid: string; name: string; kind: string; reportBytes: number; contacts: number }>
    audio: { enabled: boolean; sampleRate: number; formats: number; streamLabels: string[] }
  }
  observed: {
    videoConfigs: Array<{ codec: string; width?: number; height?: number }>
    audioStreams: Array<{ stream: string; streamType: number; audioType: string; codec: string; audioFormat: number; sampleRate: number; channels: number; audioLatencyMs: number }>
    activeViewArea?: { index: number; width: number; height: number }
  }
  strictViolations: StrictViolation[]
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function mainDisplay(profile: VehicleProfile) {
  return profile.displays.find(display => display.role === 'main')!
}

/** Event-level conformance checks shared by live Strict Mode and the headless CI runner. */
export class StrictConformanceMonitor {
  private startAt?: number
  private handshakeStart?: number
  private handshakeEnd?: number
  private firstFrameAt?: number
  private screenReturnAt?: number
  private screenRecoveryFirstFrameMs?: number
  private screenRecoveryDecodedFrameMs?: number
  private screenRecoveryImage?: { nonBlack: boolean; nonBlackPixels: number; sampledPixels: number; source: string }
  private activeWidth: number
  private activeHeight: number
  private mainAudioOwner = 'unknown'
  private pendingStops = new Map<string, { atMs: number; deadlineMs: number }>()
  private keyframeRequests: number[] = []
  private touchSent = new Map<number | string, number>()
  private lastFeedbackAt?: number
  private lastTimestamps = new Map<string, number>()
  private lastFramePtsUs = new Map<string, number>()
  private latestAvTimestamps = new Map<string, number>()
  private forceKeyFrameResponseMs: number[] = []
  private touchRoundTripMs: number[] = []
  private feedbackJitterMs: number[] = []
  private audioClockDriftMs: number[] = []
  private audioClockAnchors = new Map<string, { atMs: number; timestampMs: number }>()
  private videoConfigs: Array<{ codec: string; width?: number; height?: number }> = []
  private audioStreams: Array<{ stream: string; streamType: number; audioType: string; codec: string; audioFormat: number; sampleRate: number; channels: number; audioLatencyMs: number }> = []
  private activeViewArea?: { index: number; width: number; height: number }
  private violations: StrictViolation[] = []
  private eventTime = 0
  private timedOutChecks = new Set<string>()

  constructor(private readonly profile: VehicleProfile, private readonly strict = true) {
    const display = mainDisplay(profile)
    const area = display.viewAreas?.[display.initialViewArea ?? 0]
    this.activeWidth = display.widthPixels - (area?.left ?? 0) - (area?.right ?? 0)
    this.activeHeight = display.heightPixels - (area?.top ?? 0) - (area?.bottom ?? 0)
  }

  observe(event: ConformanceObservation): void {
    const atMs = Math.max(this.eventTime, number(event.atMs) ?? (this.eventTime + 1))
    this.eventTime = atMs
    const attrs = event.attributes ?? {}
    const sequence = event.sequence
    const violation = (code: string, message: string, expected?: number | string, actual?: number | string) => {
      this.violations.push({ code, message, atMs, ...(sequence !== undefined ? { sequence } : {}), ...(expected !== undefined ? { expected } : {}), ...(actual !== undefined ? { actual } : {}) })
    }

    if (event.name === 'run.started') this.startAt = atMs
    if (event.name === 'iap.link.open' && this.handshakeStart === undefined) this.handshakeStart = atMs
    if (event.name === 'iap.authentication.completed' || event.name === 'pair.verify.completed') {
      if (this.handshakeEnd === undefined) this.handshakeEnd = atMs
    }
    if (event.name === 'video.first-frame') {
      if (this.firstFrameAt === undefined) this.firstFrameAt = atMs
      if (this.screenReturnAt !== undefined && this.screenRecoveryFirstFrameMs === undefined) {
        this.screenRecoveryFirstFrameMs = atMs - this.screenReturnAt
      }
    }
    if (event.name === 'screen.returned' && attrs.accepted !== false) this.screenReturnAt = atMs
    if (event.name === 'screen.recovery.image') {
      const sampledPixels = number(attrs.sampledPixels) ?? 0
      const nonBlackPixels = number(attrs.nonBlackPixels) ?? 0
      const nonBlack = attrs.nonBlack === true && sampledPixels > 0 && nonBlackPixels > 0
      this.screenRecoveryDecodedFrameMs = this.screenReturnAt === undefined ? undefined : atMs - this.screenReturnAt
      this.screenRecoveryImage = { nonBlack, nonBlackPixels, sampledPixels, source: String(attrs.source ?? 'unknown') }
      if (!nonBlack) violation('SCREEN_RECOVERY_BLACK_FRAME', 'decoded screen recovery frame is black or unavailable', 'non-black decoded pixels', `${nonBlackPixels}/${sampledPixels}`)
      this.screenReturnAt = undefined
    }
    if (event.name === 'run.stopped' && this.screenReturnAt !== undefined) {
      violation('SCREEN_RECOVERY_FRAME_MISSING', 'session ended before a decoded screen recovery image was observed', 'decoded recovery image', 'missing')
      this.screenReturnAt = undefined
    }

    if (event.name === 'viewArea.changed') {
      const width = number(attrs.width)
      const height = number(attrs.height)
      if (width && height) {
        this.activeWidth = width; this.activeHeight = height
        this.activeViewArea = { index: number(attrs.index) ?? 0, width, height }
      }
    }
    if (event.name === 'video.config') {
      this.checkVideoDimensions(attrs, atMs, sequence, violation)
      this.videoConfigs.push({ codec: String(attrs.codec ?? 'unknown'), ...(number(attrs.width) !== undefined ? { width: number(attrs.width) } : {}), ...(number(attrs.height) !== undefined ? { height: number(attrs.height) } : {}) })
    }
    if (event.name === 'video.frame') {
      this.checkVideoDimensions(attrs, atMs, sequence, violation)
      if (attrs.containsBFrame === true) violation('H264_B_FRAME', 'H.264 stream contains a B slice')
      if (attrs.isIdr === true && (attrs.hasSpsBeforeIdr !== true || attrs.hasPpsBeforeIdr !== true)) {
        violation('H264_IDR_MISSING_PARAMETER_SETS', 'IDR frame is missing SPS or PPS before the slice', 'SPS+PPS before IDR', 'missing')
      }
      const framePtsUs = number(attrs.framePtsUs)
      if (framePtsUs !== undefined) {
        const stream = String(attrs.stream ?? 'video:main')
        const previous = this.lastFramePtsUs.get(stream)
        if (previous !== undefined && framePtsUs <= previous) {
          violation('MEDIA_FRAME_PTS_NOT_MONOTONIC', `${stream} frame PTS did not advance`, previous + 1, framePtsUs)
        }
        this.lastFramePtsUs.set(stream, framePtsUs)
      }
    }
    if (event.name === 'video.keyframe.requested') this.keyframeRequests.push(atMs)
    if (event.name === 'video.keyframe.idr' || (event.name === 'video.frame' && attrs.isIdr === true)) {
      const requestedAt = this.keyframeRequests.shift()
      if (requestedAt !== undefined) {
        const responseMs = atMs - requestedAt
        this.forceKeyFrameResponseMs.push(responseMs)
        const timeoutKey = `idr:${requestedAt}`
        if (responseMs > this.idrWindowMs() && !this.timedOutChecks.has(timeoutKey)) {
          this.timedOutChecks.add(timeoutKey)
          violation('IDR_RESPONSE_TIMEOUT', 'IDR response exceeded the configured forceKeyFrame window', this.idrWindowMs(), responseMs)
        }
      }
    }

    if (event.name === 'feedback.received') {
      if (this.lastFeedbackAt !== undefined) {
        const delta = atMs - this.lastFeedbackAt
        const expected = number(attrs.expectedIntervalMs) ?? 1000
        const jitter = Math.abs(delta - expected)
        this.feedbackJitterMs.push(jitter)
        if (jitter > this.feedbackJitterLimitMs()) violation('FEEDBACK_JITTER', 'feedback heartbeat jitter exceeded the configured limit', this.feedbackJitterLimitMs(), jitter)
      }
      this.lastFeedbackAt = atMs
    }

    if (event.name === 'mode.changed' || event.name === 'resource.preempted') {
      const resource = String(attrs.resource ?? (Number(attrs.resourceID) === 2 ? 'MainAudio' : Number(attrs.resourceID) === 1 ? 'screen' : 'unknown'))
      const owner = String(attrs.owner ?? '')
      if (resource.toLowerCase() === 'mainaudio' && owner) this.mainAudioOwner = owner.toLowerCase()
      const action = String(attrs.action ?? '')
      if (['borrow', 'preempt', 'take', 'revoke'].includes(action.toLowerCase()) || event.name === 'resource.preempted') {
        this.pendingStops.set(resource.toLowerCase(), { atMs, deadlineMs: this.resourceStopTimeoutMs() })
      }
    }
    if (event.name === 'resource.stream.stopped') {
      const resource = String(attrs.resource ?? 'unknown').toLowerCase()
      const pending = this.pendingStops.get(resource)
      if (pending) {
        const elapsed = atMs - pending.atMs
        const timeoutKey = `stop:${resource}:${pending.atMs}`
        if (elapsed > pending.deadlineMs && !this.timedOutChecks.has(timeoutKey)) {
          this.timedOutChecks.add(timeoutKey)
          violation('MODE_STREAM_STOP_TIMEOUT', `${resource} stream stopped after the preemption deadline`, pending.deadlineMs, elapsed)
        }
        this.pendingStops.delete(resource)
      }
    }
    if (event.name === 'audio.packet') {
      const stream = String(attrs.stream ?? attrs.audioType ?? '')
      if (stream.toLowerCase() === 'mainaudio' && this.mainAudioOwner !== 'phone') {
        violation('AUDIO_WITHOUT_MAIN_AUDIO_OWNERSHIP', 'MainAudio packets arrived while the phone did not own MainAudio', 'phone', this.mainAudioOwner)
      }
      const timestampMs = number(attrs.timestampMs) ?? number(attrs.timestamp)
      if (timestampMs !== undefined && (stream === 'MainAudio' || stream === 'AltAudio')) {
        const previous = this.audioClockAnchors.get(stream)
        if (!previous) this.audioClockAnchors.set(stream, { atMs, timestampMs })
        else if (atMs - previous.atMs >= this.audioClockWindowMs()) {
          const wallElapsed = atMs - previous.atMs
          const mediaElapsed = timestampMs - previous.timestampMs
          if (mediaElapsed >= 0) {
            const drift = Math.abs(mediaElapsed - wallElapsed)
            this.audioClockDriftMs.push(drift)
            if (drift > this.audioClockDriftLimitMs()) violation('AUDIO_CLOCK_DRIFT', `${stream} media clock drift exceeded the configured limit`, this.audioClockDriftLimitMs(), drift)
          }
          this.audioClockAnchors.set(stream, { atMs, timestampMs })
        }
      }
    }
    if (event.name === 'audio.setup') {
      const stream = String(attrs.stream ?? (Number(attrs.streamType) === 101 ? 'AltAudio' : 'MainAudio'))
      const streamType = number(attrs.streamType) ?? 0
      const audioType = String(attrs.audioType ?? 'default')
      const codec = String(attrs.codec ?? 'unknown')
      const audioFormat = number(attrs.audioFormat) ?? 0
      const sampleRate = number(attrs.sampleRate) ?? 0
      const channels = number(attrs.channels) ?? 0
      const audioLatencyMs = number(attrs.audioLatencyMs) ?? 0
      this.audioStreams.push({ stream, streamType, audioType, codec, audioFormat, sampleRate, channels, audioLatencyMs })
      if (!this.isAdvertisedAudioFormat(streamType, audioType, audioFormat)) {
        violation('AUDIO_FORMAT_UNSUPPORTED', 'negotiated audio format was not advertised by this vehicle profile', 'advertised audio output format', `0x${audioFormat.toString(16)}/${audioType}/type-${streamType}`)
      }
    }
    if (event.name === 'audio.frame' && attrs.valid === false) {
      violation('AUDIO_FRAME_INVALID', 'audio frame does not match the negotiated packet format', String(attrs.expected ?? 'valid encoded frame'), String(attrs.actual ?? attrs.codec ?? 'invalid'))
    }

    if (event.name === 'touch.sent') this.touchSent.set((attrs.cseq as string | number) ?? 'latest', atMs)
    if (event.name === 'touch.round-trip') {
      const id = (attrs.cseq as string | number) ?? 'latest'
      const sentAt = this.touchSent.get(id) ?? this.touchSent.get('latest')
      if (sentAt !== undefined) {
        this.touchRoundTripMs.push(atMs - sentAt)
        this.touchSent.delete(id)
      }
    }

    const timestamp = number(attrs.timestampMs) ?? number(attrs.timestamp)
    if (event.name === 'media.timestamp' || ((event.name === 'video.frame' || event.name === 'audio.packet') && timestamp !== undefined)) {
      if (timestamp !== undefined) {
        const stream = String(attrs.stream ?? attrs.streamId ?? (event.name === 'video.frame' ? 'video:main' : 'audio:main'))
        const previous = this.lastTimestamps.get(stream)
        if (previous !== undefined && timestamp <= previous) violation('MEDIA_TIMESTAMP_NOT_MONOTONIC', `${stream} timestamp did not advance`, previous + 1, timestamp)
        this.lastTimestamps.set(stream, timestamp)
        if (attrs.clockDomain === 'shared-media') {
          this.latestAvTimestamps.set(event.name === 'video.frame' ? 'video' : 'audio', timestamp)
          const audio = this.latestAvTimestamps.get('audio'), video = this.latestAvTimestamps.get('video')
          if (audio !== undefined && video !== undefined) {
            const offset = Math.abs(audio - video)
            if (offset > this.maxAvSyncOffsetMs()) violation('AV_TIMESTAMP_OFFSET', 'audio/video timestamp offset exceeded the configured limit', this.maxAvSyncOffsetMs(), offset)
          }
        }
      }
    }
  }

  summary(): VehicleRunSummary {
    const baseline = this.startAt ?? 0
    for (const [resource, pending] of this.pendingStops) {
      if (this.eventTime - pending.atMs > pending.deadlineMs) {
        const timeoutKey = `stop:${resource}:${pending.atMs}`
        if (!this.timedOutChecks.has(timeoutKey)) {
          this.timedOutChecks.add(timeoutKey)
          this.violations.push({ code: 'MODE_STREAM_STOP_TIMEOUT', message: `${resource} stream did not stop before the preemption deadline`, atMs: this.eventTime, expected: pending.deadlineMs, actual: this.eventTime - pending.atMs })
        }
      }
    }
    for (const requestedAt of this.keyframeRequests) {
      const timeoutKey = `idr:${requestedAt}`
      if (this.eventTime - requestedAt > this.idrWindowMs() && !this.timedOutChecks.has(timeoutKey)) {
        this.timedOutChecks.add(timeoutKey)
        this.violations.push({ code: 'IDR_RESPONSE_TIMEOUT', message: 'No IDR arrived within the configured forceKeyFrame window', atMs: this.eventTime, expected: this.idrWindowMs(), actual: this.eventTime - requestedAt })
      }
    }
    const main = mainDisplay(this.profile)
    const hidDevices = this.profile.inputDevices.map(device => {
      const display = this.profile.displays.find(item => item.id === device.displayId) ?? main
      const layout = parseHidReportDescriptor(profileHidDescriptor(device, display.widthPixels, display.heightPixels))
      return { uuid: device.uuid, name: device.name, kind: device.kind, reportBytes: layout.inputReportBytes, contacts: layout.contactCount }
    })
    return {
      schema: 'winplay-vehicle-run/v1',
      profileId: this.profile.id,
      evidenceStatus: this.profile.evidence.status,
      strictMode: this.strict,
      passed: !this.strict || this.violations.length === 0,
      metrics: {
        ...(this.handshakeStart !== undefined && this.handshakeEnd !== undefined ? { handshakeMs: this.handshakeEnd - this.handshakeStart } : {}),
        ...(this.firstFrameAt !== undefined ? { firstFrameMs: this.firstFrameAt - baseline } : {}),
        ...(this.screenRecoveryFirstFrameMs !== undefined ? { screenRecoveryFirstFrameMs: this.screenRecoveryFirstFrameMs } : {}),
        ...(this.screenRecoveryDecodedFrameMs !== undefined ? { screenRecoveryDecodedFrameMs: this.screenRecoveryDecodedFrameMs } : {}),
        ...(this.screenRecoveryImage ? { screenRecoveryImage: { ...this.screenRecoveryImage } } : {}),
        forceKeyFrameResponseMs: [...this.forceKeyFrameResponseMs],
        touchRoundTripMs: [...this.touchRoundTripMs],
        feedbackJitterMs: [...this.feedbackJitterMs],
        audioClockDriftMs: [...this.audioClockDriftMs],
        ...(this.audioClockDriftMs.length ? { maxAudioClockDriftMs: Math.max(...this.audioClockDriftMs) } : {}),
        ...(this.latestAvTimestamps.size === 2 ? { maxAvSyncOffsetMs: Math.abs(this.latestAvTimestamps.get('audio')! - this.latestAvTimestamps.get('video')!) } : {})
      },
      negotiated: {
        displays: this.profile.displays.map(display => ({ id: display.id, role: display.role, widthPixels: display.widthPixels, heightPixels: display.heightPixels, fps: display.fps ?? 60, initialViewArea: display.initialViewArea ?? 0 })),
        hidDevices,
        audio: { enabled: this.profile.audio.enabled, sampleRate: this.profile.audio.sampleRate, formats: this.profile.capabilities.audioFormats.length, streamLabels: [...(this.profile.audio.streamLabels ?? [])] }
      },
      observed: { videoConfigs: [...this.videoConfigs], audioStreams: [...this.audioStreams], ...(this.activeViewArea ? { activeViewArea: { ...this.activeViewArea } } : {}) },
      strictViolations: this.violations.map(item => ({ ...item, ...(this.strict ? {} : { code: `WARN_${item.code}` }) }))
    }
  }

  private checkVideoDimensions(
    attrs: Record<string, string | number | boolean | null>,
    atMs: number,
    sequence: number | undefined,
    violation: (code: string, message: string, expected?: number | string, actual?: number | string) => void
  ): void {
    const width = number(attrs.width), height = number(attrs.height)
    if (width !== undefined && height !== undefined && (width !== this.activeWidth || height !== this.activeHeight)) {
      violation('VIDEO_DIMENSIONS_MISMATCH', 'video dimensions do not match the active viewArea', `${this.activeWidth}x${this.activeHeight}`, `${width}x${height}`)
    }
  }

  private idrWindowMs(): number { return number((this.profile as any).strict?.idrWindowMs) ?? 300 }
  private feedbackJitterLimitMs(): number { return number((this.profile as any).strict?.feedbackJitterMs) ?? 100 }
  private resourceStopTimeoutMs(): number { return number((this.profile as any).strict?.resourceStopTimeoutMs) ?? 300 }
  private maxAvSyncOffsetMs(): number { return number((this.profile as any).strict?.maxAvSyncOffsetMs) ?? 250 }
  private audioClockWindowMs(): number { return number((this.profile as any).strict?.audioClockWindowMs) ?? 5000 }
  private audioClockDriftLimitMs(): number { return number((this.profile as any).strict?.audioClockDriftMs) ?? 250 }
  private isAdvertisedAudioFormat(streamType: number, audioType: string, audioFormat: number): boolean {
    if (!this.profile.audio.enabled || !audioFormat) return false
    const formats = this.profile.capabilities.audioFormats.filter(format => Number(format.type) === streamType)
    if (!formats.length) return false
    const exact = formats.filter(format => String(format.audioType ?? '') === audioType)
    const candidates = exact.length ? exact : formats.filter(format => format.audioType === undefined)
    return candidates.some(format => ((Number(format.audioOutputFormats) || 0) & audioFormat) !== 0)
  }
}

export function evaluateStrictConformance(profile: VehicleProfile, observations: ConformanceObservation[], strict = true): VehicleRunSummary {
  const monitor = new StrictConformanceMonitor(profile, strict)
  for (const event of observations) monitor.observe(event)
  return monitor.summary()
}
