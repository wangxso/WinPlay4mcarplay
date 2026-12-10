import fs from 'node:fs'
import path from 'node:path'
import type net from 'node:net'
import { CpStack } from './protocol/cpStack'
import type { CpIcon, CpStackConfig } from './protocol/types'
import type { MfiSigner } from './protocol/mfiSigner'
import type { VehicleProfile } from './vehicleProfiles'
import { createTestBenchPlan, type TestBenchOptions, type TestBenchPlan } from './testBench'
import { FaultAdapter, type BenchFaultHooks } from './bench/faultAdapter'
import type { BenchAction, BenchDirection, BenchTransport, BenchResource } from './bench/types'

export type ReceiverTransportType = 'wireless-hotspot' | 'wireless-lan' | 'wired-usb'

export interface ReceiverObservation {
  name: string
  atMs?: number
  generation?: number
  transport?: BenchTransport
  direction?: BenchDirection
  attributes?: Record<string, string | number | boolean | null>
  [key: string]: unknown
}

export interface ReceiverConfigurationInput {
  profileId?: string
  width: number
  height: number
  fps: number
  port: number
  deviceId: string
  btMac: string
  networkScope?: number
  mfi: MfiSigner
  icons: CpIcon[]
  mediaVolume?: number
  callVolume?: number
  audioDevice?: () => string | undefined
  audioInputDevice?: () => string | undefined
  testBenchOptions?: TestBenchOptions
  strictConformance?: boolean
  benchScenario?: boolean
  rightHandDrive?: boolean
  transport: ReceiverTransportType
  send?: (message: unknown) => void
  nowMs?: () => number
}

export interface ReceiverConfiguration {
  plan: TestBenchPlan
  vehicleProfile: VehicleProfile
  config: CpStackConfig
}

export interface ReceiverCommandHost {
  getActive(): CpStack | undefined
  getVideoOwner?(): CpStack | undefined
  getSessions(): Iterable<CpStack>
  getVideoGate?(): { ack(message: any): void; recover(reason: any): void } | undefined
  getFaults?(): FaultAdapter | undefined
  getSettings?(): { mediaVolume: number; callVolume: number }
  getGeneration?(): number
  observe(name: string, fields?: Record<string, unknown>): void
  supportsMainScreenHandoff?(): boolean
  mainScreenHandoff?(action: 'take' | 'request', strict: boolean): void
  networkConditions?(message: Record<string, unknown>): void
  screenReturned?(accepted: boolean): void
  trackScreenReturnTimer?(timer: NodeJS.Timeout): void
  seek?(positionMs: number): void
  microphone?(id: number, data: Buffer, samples: number): void
}

export function monotonicNowMs(): number {
  const clock = (process as unknown as { hrtime?: { bigint?: () => bigint } }).hrtime
  return typeof clock?.bigint === 'function' ? Number(clock.bigint() / 1_000_000n) : Date.now()
}

export function loadReceiverIcons(resourcesDirectory: string): CpIcon[] {
  return [256, 512].map(size => ({
    widthPixels: size,
    heightPixels: size,
    data: fs.readFileSync(path.join(resourcesDirectory, 'icons', `winplay-${size}.png`))
  }))
}

function behavior(profile: VehicleProfile): Record<string, unknown> {
  return profile.behavior ?? {}
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function runtimeProfile(plan: TestBenchPlan, input: ReceiverConfigurationInput): VehicleProfile {
  const profile = plan.vehicleProfile
  if (plan.id !== 'off') return profile
  return {
    ...profile,
    displays: profile.displays.map(display => display.role === 'main'
      ? { ...display, widthPixels: input.width, heightPixels: input.height, fps: input.fps }
      : display)
  }
}

function mainDisplay(profile: VehicleProfile) {
  return profile.displays.find(display => display.role === 'main')!
}

function clusterDisplay(profile: VehicleProfile) {
  return profile.displays.find(display => display.role === 'cluster')
}

function displayConfig(display: VehicleProfile['displays'][number], width: number, height: number, fps: number, includeViewArea: boolean): NonNullable<CpStackConfig['main']> {
  const area = display.viewAreas?.[display.initialViewArea ?? 0]
  return {
    widthPixels: width,
    heightPixels: height,
    widthPhysicalMm: display.widthPhysicalMm,
    heightPhysicalMm: display.heightPhysicalMm,
    fps,
    primaryInputDevice: display.primaryInputDevice,
    featureFlags: display.featureFlags,
    viewAreas: display.viewAreas,
    initialViewArea: display.initialViewArea,
    ...(area && includeViewArea ? { viewArea: area } : {}),
    safeArea: display.safeArea,
    safeAreaDrawOutside: display.safeAreaDrawOutside
  }
}

export function createReceiverConfiguration(input: ReceiverConfigurationInput): ReceiverConfiguration {
  const plan = createTestBenchPlan(input.profileId, input.testBenchOptions)
  const profile = runtimeProfile(plan, input)
  const profileMain = mainDisplay(profile)
  const profileCluster = clusterDisplay(profile)
  const selectedBehavior = behavior(profile)
  const geometry = plan.airplayVideo ?? plan.display
  const width = geometry?.width ?? profileMain.widthPixels
  const height = geometry?.height ?? profileMain.heightPixels
  const fps = geometry?.fps ?? profileMain.fps ?? input.fps
  const includeViewArea = selectedBehavior.omitMainViewArea !== true
  const main = displayConfig(profileMain, width, height, fps, includeViewArea)
  const cluster = profileCluster
    ? {
        ...displayConfig(profileCluster, profileCluster.widthPixels, profileCluster.heightPixels, profileCluster.fps ?? input.fps, true),
        initialUrl: profileCluster.initialUrl
      }
    : undefined
  const testBench: NonNullable<CpStackConfig['testBench']> = {}
  if (selectedBehavior.crashOnPostRecordIapLink === true) testBench.crashOnPostRecordIapLink = true
  if (selectedBehavior.crashOnTunnelType130 === true) testBench.crashOnTunnelType130 = true
  if (selectedBehavior.omitSetupViewAreas === true) testBench.omitSetupViewAreas = true
  const callVolume = input.callVolume ?? 1
  const mediaVolume = input.mediaVolume ?? 1
  const config: CpStackConfig = {
    networkScope: input.networkScope,
    deviceName: plan.identity.name,
    deviceModel: plan.infoIdentity?.model ?? plan.identity.model,
    manufacturer: plan.infoIdentity?.manufacturer ?? plan.identity.manufacturer,
    keepAliveSendStatsAsBody: plan.keepAliveSendStatsAsBody,
    deviceId: input.deviceId,
    btMac: input.btMac,
    sourceVersion: plan.infoIdentity?.sourceVersion ?? plan.identity.sourceVersion,
    hevc: false,
    h264: true,
    main,
    ...(cluster ? { cluster } : {}),
    vehicleProfile: profile,
    strictConformance: input.strictConformance === true,
    port: input.port,
    entertainmentSampleRate: profile.audio.sampleRate,
    disableAudioOutput: plan.disableAudioOutput,
    audioVolume: type => type === 2 ? callVolume : type === 1 ? 1 : mediaVolume,
    audioDevice: input.audioDevice ? () => input.audioDevice!() ?? '' : undefined,
    audioInputDevice: input.audioInputDevice ? () => input.audioInputDevice!() ?? '' : undefined,
    mfi: input.mfi,
    oemLabel: plan.identity.manufacturer,
    icons: input.icons,
    rightHandDrive: input.rightHandDrive === true || selectedBehavior.rightHandDrive === true,
    ...(Object.keys(testBench).length ? { testBench } : {}),
    benchScenario: input.benchScenario === true || input.strictConformance === true
  }
  return { plan, vehicleProfile: profile, config }
}

/**
 * Shared L1 receiver boundary. It owns profile-derived stack configuration,
 * generation-scoped fault injection and the common bench observation shape.
 * Transport code still owns discovery, sockets and the hardware-specific start.
 */
export class BenchReceiverCore {
  readonly plan: TestBenchPlan
  readonly vehicleProfile: VehicleProfile
  readonly config: CpStackConfig
  readonly transport: ReceiverTransportType
  readonly scenarioEnabled: boolean
  readonly strictEnabled: boolean
  private readonly send?: (message: unknown) => void
  private readonly startedAtMs: number
  private readonly nowMs: () => number
  private generation = 0
  private faults?: FaultAdapter

  constructor(input: ReceiverConfigurationInput) {
    const configuration = createReceiverConfiguration(input)
    this.plan = configuration.plan
    this.vehicleProfile = configuration.vehicleProfile
    this.config = configuration.config
    this.transport = input.transport
    this.scenarioEnabled = input.benchScenario === true
    this.strictEnabled = input.strictConformance === true
    this.send = input.send
    this.nowMs = input.nowMs ?? monotonicNowMs
    this.startedAtMs = this.nowMs()
  }

  get enabled(): boolean {
    return this.scenarioEnabled || this.strictEnabled
  }

  get mainScreenHandoff(): boolean {
    return this.vehicleProfile.behavior?.mainScreenHandoff === true
  }

  get requestUiRecoveryMs(): number {
    return finiteNumber(this.vehicleProfile.behavior?.requestUiRecoveryMs) ?? 8000
  }

  get desktopResidenceMs(): number {
    return finiteNumber(this.vehicleProfile.behavior?.desktopResidenceMs) ?? 10000
  }

  get suspendVideoRecovery(): boolean {
    return this.vehicleProfile.behavior?.suspendVideoRecovery === true
  }

  setFaults(adapter: FaultAdapter | undefined): void {
    this.faults = adapter
  }

  getFaults(): FaultAdapter | undefined {
    return this.faults
  }

  setGeneration(generation: number): number {
    if (!Number.isInteger(generation) || generation < 0) throw new Error('bench generation must be a non-negative integer')
    this.generation = generation
    return generation
  }

  get generationNumber(): number {
    return this.generation
  }

  observe(name: string, fields: Record<string, unknown> = {}): ReceiverObservation | null {
    if (!this.enabled) return null
    const generation = Number.isInteger(fields.generation) ? Number(fields.generation) : this.generation
    const event: ReceiverObservation = {
      name,
      ...fields,
      atMs: Number.isFinite(fields.atMs) ? Number(fields.atMs) : Math.max(0, this.nowMs() - this.startedAtMs),
      generation
    }
    this.faults?.releaseOn(name, generation)
    if (this.scenarioEnabled) this.send?.({ type: 'bench-observation', event })
    if (this.strictEnabled) this.send?.({ type: 'strict-observation', event })
    return event
  }

  emitProfileEvent(event: Record<string, unknown>): void {
    this.send?.({ type: 'bench-event', profile: this.plan.id, event })
  }

  createStack(generation = this.generation): { stack: CpStack; config: CpStackConfig } {
    this.setGeneration(generation)
    const config: CpStackConfig = {
      ...this.config,
      main: { ...this.config.main },
      ...(this.config.cluster ? { cluster: { ...this.config.cluster } } : {}),
      benchGeneration: generation,
      benchScenario: this.enabled,
      benchFault: this.scenarioEnabled
        ? (transport, direction, stackGeneration, payload, forward, messageId, messagePath) => {
            const adapter = this.faults
            if (!adapter) {
              void forward(payload)
              return
            }
            return adapter.intercept({
              transport: transport as BenchTransport,
              direction,
              generation: stackGeneration,
              messageId,
              path: messagePath,
              protocolMessage: transport === 'rtsp-control' && messageId !== undefined
            }, payload, forward)
          }
        : undefined
    }
    const stack = new CpStack(config)
    stack.setBenchGeneration(generation)
    return { stack, config }
  }
}

export interface ReceiverFaultRuntimeHooks {
  close?: (transport: BenchTransport, mode: 'fin' | 'eof' | 'rst' | 'blackhole', generation: number) => void | Promise<void>
  replaceIdentity?: BenchFaultHooks['replaceIdentity']
  rotateNetwork?: BenchFaultHooks['rotateNetwork']
  resetReceiver?: BenchFaultHooks['resetReceiver']
  release?: BenchFaultHooks['release']
  releaseAction?: BenchFaultHooks['releaseAction']
}

export function createReceiverFaultRuntime(
  core: BenchReceiverCore,
  hooks: ReceiverFaultRuntimeHooks = {}
): FaultAdapter | undefined {
  if (!core.scenarioEnabled) {
    core.setFaults(undefined)
    return undefined
  }
  const adapter = new FaultAdapter({
    ...hooks,
    event: (name, generation, attributes) => core.observe(name, { generation, attributes })
  })
  core.setFaults(adapter)
  return adapter
}

export function closeBenchSocket(socket: net.Socket | undefined, mode: string): void {
  if (!socket || socket.destroyed) return
  if (mode === 'blackhole') {
    ;(socket as unknown as { __benchBlackholed?: boolean }).__benchBlackholed = true
    socket.pause()
    return
  }
  if (mode === 'fin' || mode === 'eof') socket.end()
  else socket.destroy()
}

/** Apply delay/drop/repeat/close rules at the raw RTSP control socket boundary. */
export function installBenchSocketFault(
  socket: net.Socket,
  adapter: FaultAdapter | undefined,
  generation: number,
  transport: 'rtsp-control' = 'rtsp-control'
): void {
  if (!adapter) return
  const originalEmit = socket.emit.bind(socket)
  let incoming = Promise.resolve()
  ;(socket as unknown as { emit: net.Socket['emit'] }).emit = (event: string, ...args: unknown[]) => {
    if (event !== 'data' || !Buffer.isBuffer(args[0])) return originalEmit(event, ...args as never[])
    if ((socket as unknown as { __benchBlackholed?: boolean }).__benchBlackholed) return true
    const bytes = Buffer.from(args[0])
    incoming = incoming.then(() => new Promise<void>(resolve => {
      const current = adapter
      if (!current) {
        originalEmit('data', bytes)
        resolve()
        return
      }
      void current.intercept({ transport, direction: 'in', generation }, bytes, payload => {
        originalEmit('data', payload)
        resolve()
      }).then(forwarded => {
        if (!forwarded) resolve()
      }, error => {
        resolve()
        socket.destroy(error instanceof Error ? error : undefined)
      })
    }))
    return true
  }
  const originalWrite = socket.write.bind(socket)
  let outgoing = Promise.resolve()
  ;(socket as unknown as { write: net.Socket['write'] }).write = ((chunk: unknown, ...args: unknown[]) => {
    const callback = args.find(value => typeof value === 'function') as ((error?: Error | null) => void) | undefined
    const encoding = typeof args[0] === 'string' ? args[0] as BufferEncoding : undefined
    if ((socket as unknown as { __benchBlackholed?: boolean }).__benchBlackholed) {
      queueMicrotask(() => callback?.())
      return true
    }
    const bytes = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk), encoding)
    outgoing = outgoing.then(() => new Promise<void>(resolve => {
      const current = adapter
      if (!current) {
        if (encoding) originalWrite(bytes, encoding, callback)
        else originalWrite(bytes, callback)
        resolve()
        return
      }
      void current.intercept({ transport, direction: 'out', generation }, bytes, payload => {
        if (encoding) originalWrite(payload, encoding, callback)
        else originalWrite(payload, callback)
        resolve()
      }).then(forwarded => {
        if (!forwarded) {
          callback?.()
          resolve()
        }
      }, error => {
        callback?.(error instanceof Error ? error : undefined)
        resolve()
        socket.destroy(error instanceof Error ? error : undefined)
      })
    }))
    return true
  }) as net.Socket['write']
}

export interface IapLinkLike {
  send(data: Buffer, session?: number): void
  emit(event: string, ...args: unknown[]): boolean
  on(event: string, listener: (...args: any[]) => void): unknown
  setWriter(writer: (payload: Buffer) => void): void
  setBenchBlackhole?(): void
  close(): void
}

export function instrumentIapLink(
  link: IapLinkLike,
  options: {
    adapter?: FaultAdapter
    generation: number
    transport: 'iap-rfcomm' | 'iap-tunnel'
    observe(name: string, fields?: Record<string, unknown>): void
  }
): void {
  const { adapter, generation, transport, observe } = options
  const rawWriter = ((link as unknown as { writer: (payload: Buffer) => void }).writer).bind(link)
  if (adapter) {
    link.setWriter(payload => {
      if (payload.length === 9 && (payload[4] & 64)) {
        void adapter.intercept({ transport, direction: 'out', generation, messageId: 'ack' }, payload, data => {
          if (!(link as unknown as { __benchBlackholed?: boolean }).__benchBlackholed) rawWriter(data)
        })
        return
      }
      rawWriter(payload)
    })
  }
  observe('iap.link.open', { generation, transport, direction: 'in' })
  link.on('ready', () => observe('iap.link.ready', { generation, transport, direction: 'in' }))
  const emit = link.emit.bind(link)
  ;(link as unknown as { emit: IapLinkLike['emit'] }).emit = (event: string, ...args: unknown[]) => {
    if (event === 'csm' && adapter) {
      const id = Number(args[0])
      const payload = Buffer.alloc(6)
      payload.writeUInt16BE(0x4040, 0)
      payload.writeUInt16BE(6, 2)
      payload.writeUInt16BE(id, 4)
      void adapter.intercept({ transport, direction: 'in', generation, messageId: id }, payload, () => {
        emit('csm', ...args)
      })
      return true
    }
    return emit(event, ...args)
  }
  link.on('csm', (...args: any[]) => {
    const id = Number(args[0])
    observe(id === 0x4301 ? 'iap.csm.received' : 'iap.message.received', {
      generation,
      transport,
      direction: 'in',
      messageId: id
    })
  })
  const send = link.send.bind(link)
  ;(link as unknown as { send: IapLinkLike['send'] }).send = (data: Buffer, session = 10) => {
    if (session === 10 && data.length >= 6 && data.readUInt16BE(0) === 0x4040 && adapter) {
      const id = data.readUInt16BE(4)
      observe('iap.message.sent', { generation, transport, direction: 'out', messageId: id, bytes: data.length })
      void adapter.intercept({ transport, direction: 'out', generation, messageId: id }, data, payload => {
        send(payload, session)
      })
      return
    }
    send(data, session)
  }
}

function clamp01(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : 0
}

export async function handleCommonReceiverCommand(
  message: Record<string, any>,
  host: ReceiverCommandHost
): Promise<boolean> {
  const command = String(message?.command || '')
  const active = host.getActive()
  if (command === 'bench-install-action') {
    const faults = host.getFaults?.()
    if (faults) await faults.install(String(message.actionId || 'runtime-action'), { ...message.action, generation: Number(message.generation) || 0 } as BenchAction, Number(message.generation) || 0)
    return true
  }
  if (command === 'bench-release-action') {
    const faults = host.getFaults?.()
    if (faults) await faults.releaseAction(String(message.actionId || ''))
    return true
  }
  if (command === 'bench-release-resource') {
    const faults = host.getFaults?.()
    if (faults) await faults.release(message.resource as BenchResource, Number(message.generation) || 0)
    return true
  }
  if (command === 'bench-borrow-screen') {
    const stack = active || host.getVideoOwner?.()
    const durationMs = Math.max(500, Math.min(10000, Number(message.durationMs) || 3000))
    const generation = host.getGeneration?.() ?? 0
    const borrowed = stack?.takeMainScreen() === true
    host.observe('screen.borrowed', { generation, attributes: { durationMs, accepted: borrowed } })
    if (borrowed && stack) {
      const timer = setTimeout(() => {
        const returned = stack.requestCarPlayUi(false)
        host.observe('screen.returned', { generation, attributes: { accepted: returned } })
        if (host.screenReturned) host.screenReturned(returned)
        else if (returned) stack.forceMainKeyframe()
      }, durationMs)
      host.trackScreenReturnTimer?.(timer)
      timer.unref?.()
    }
    return true
  }
  if (command === 'bench-set-view-area') {
    const index = Number(message.index)
    for (const stack of host.getSessions()) stack.setMainViewArea(index)
    return true
  }
  if (command === 'bench-network-conditions') {
    if (!host.networkConditions) return false
    host.networkConditions(message)
    return true
  }
  if (command === 'bench-audio-focus') {
    const owner = message.owner === 'phone' ? 'phone' : 'receiver'
    const stream = String(message.stream || 'media')
    const focus = stream === 'phone' ? 'call' : stream
    const settings = host.getSettings?.() ?? { mediaVolume: 1, callVolume: 1 }
    for (const stack of host.getSessions()) {
      stack.setAudioActive(owner === 'phone' && focus !== 'radio')
      stack.setStreamVolume(3, focus === 'navigation' ? 0.2 : focus === 'call' ? 0.1 : focus === 'radio' ? 0 : settings.mediaVolume, 120)
      stack.setStreamVolume(4, focus === 'navigation' ? 1 : focus === 'radio' ? 0 : settings.mediaVolume, 100)
      stack.setStreamVolume(2, focus === 'call' ? 1 : focus === 'radio' ? 0 : settings.callVolume, 80)
    }
    const generation = host.getGeneration?.() ?? 0
    host.observe('mode.changed', { generation, attributes: { resource: 'MainAudio', resourceID: 2, owner, stream, action: owner === 'phone' ? 'return' : 'preempt' } })
    host.observe('audio.focus.changed', { generation, attributes: { owner, stream } })
    return true
  }
  if (command === 'bench-hid') {
    if (!active) return true
    if (message.kind === 'touch') {
      const x = Number(message.x)
      const y = Number(message.y)
      if (Number.isFinite(x) && Number.isFinite(y)) active.sendTouches([{ x: clamp01(x), y: clamp01(y), down: message.down === true, id: 0 }])
    } else if (message.kind === 'knob') {
      if (message.press !== undefined) active.sendKnobSelect(message.press === true)
      else if (Number.isInteger(message.steps)) active.sendKnob({ wheel: message.steps })
    } else if (message.kind === 'media' && Number.isInteger(message.index)) {
      active.sendMedia(message.down === false ? 0 : message.index, message.down === undefined)
    } else if (message.kind === 'telephony' && Number.isInteger(message.index)) {
      active.sendTelephony(message.down === false ? 0 : message.index, message.down === undefined)
    }
    return true
  }
  if (command === 'mbux-take-main-screen') {
    if (!host.supportsMainScreenHandoff?.()) return true
    host.mainScreenHandoff?.('take', message.strict !== false)
    return true
  }
  if (command === 'mbux-request-ui') {
    if (!host.supportsMainScreenHandoff?.()) return true
    host.mainScreenHandoff?.('request', message.strict !== false)
    return true
  }
  if (command === 'request-keyframe') {
    ;(active || host.getVideoOwner?.())?.forceMainKeyframe()
    return true
  }
  if (command === 'video-ack') {
    host.getVideoGate?.()?.ack(message)
    return true
  }
  if (command === 'video-recover') {
    host.getVideoGate?.()?.recover(message.reason === 'ipc-overflow' ? 'ipc-overflow' : 'transport-overflow')
    return true
  }
  if (command === 'touch' && active) {
    const x = Number(message.x)
    const y = Number(message.y)
    if (Number.isFinite(x) && Number.isFinite(y)) active.sendTouches([{ x: clamp01(x), y: clamp01(y), down: message.down === true, id: 0 }])
    return true
  }
  if (command === 'media') {
    if (Number.isInteger(message.index) && message.index >= 1 && message.index <= 5) active?.sendMedia(message.index)
    return true
  }
  if (command === 'siri') {
    active?.invokeSiri()
    return true
  }
  if (command === 'knob' && active) {
    if (message.action === 'press' && typeof message.down === 'boolean') active.sendKnobSelect(message.down)
    if (message.action === 'rotate' && Number.isInteger(message.steps) && message.steps !== 0 && Math.abs(message.steps) <= 12) active.sendKnob({ wheel: message.steps })
    return true
  }
  if (command === 'audio') {
    const settings = host.getSettings?.()
    if (!settings) return true
    settings.mediaVolume = clamp01(message.mediaVolume)
    settings.callVolume = clamp01(message.callVolume)
    for (const stack of host.getSessions()) {
      stack.setStreamVolume(3, settings.mediaVolume, 0)
      stack.setStreamVolume(4, settings.mediaVolume, 0)
      stack.setStreamVolume(2, settings.callVolume, 0)
    }
    return true
  }
  if (command === 'seek') {
    if (Number.isFinite(message.ms)) host.seek?.(Number(message.ms))
    return true
  }
  if (command === 'mic') {
    if (Buffer.isBuffer(message.data)) host.microphone?.(Number(message.id), message.data, message.samples)
    return true
  }
  return false
}
