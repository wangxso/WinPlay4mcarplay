import { BenchEventBus } from './eventBus'
import { RealBenchClock, VirtualBenchClock, type BenchClock } from './clock'
import { EvidenceSink } from './evidenceSink'
import { FaultAdapter, type BenchFaultHooks } from './faultAdapter'
import { validateScenario } from './scenario'
import type { BenchAction, BenchAssertion, BenchEvidence, BenchEvent, BenchEventInput, BenchRunInput, BenchRunStatus, BenchScenarioV1, BenchStep } from './types'

export interface BenchControllerOptions {
  clock?: BenchClock
  faultHooks?: BenchFaultHooks
  onEvent?: (event: BenchEvent) => void
  onTimeout?: () => void | Promise<void>
}

/** Shared live/UI/headless scenario runner. It opens no network sockets itself. */
export class ScenarioRunner {
  private scenario?: BenchScenarioV1
  private clock?: BenchClock
  private bus?: BenchEventBus
  private adapter?: FaultAdapter
  private sink?: EvidenceSink
  private runInput?: BenchRunInput
  private timeoutCancel?: () => void
  private stepOccurrences = new Map<string, number>()
  private runningSteps = new Set<string>()
  private completed = new Set<string>()
  private failed = new Set<string>()
  private failures: string[] = []
  private currentStatus: BenchRunStatus = emptyStatus()
  private startedAtMs = 0
  private finishPromise?: Promise<void>
  private finishing=false
  private evidence?: BenchEvidence

  constructor(private readonly options: BenchControllerOptions = {}) {}

  load(scenarioValue: BenchScenarioV1): void {
    if (this.currentStatus.state === 'running') throw new Error('stop the active bench run before loading a new scenario')
    this.scenario = validateScenario(scenarioValue)
  }

  async start(input: BenchRunInput): Promise<string> {
    if (!this.scenario) throw new Error('load a scenario before starting')
    if (this.currentStatus.state === 'running') throw new Error('a bench run is already active')
    if (!input.outputDir) throw new Error('outputDir is required')
    const startGeneration = input.generation ?? this.scenario.replay?.[0]?.event.generation ?? 0
    this.runInput = { ...input, generation: startGeneration }
    this.clock = this.options.clock ?? new RealBenchClock()
    this.bus = new BenchEventBus(this.clock)
    this.stepOccurrences.clear(); this.runningSteps.clear(); this.completed.clear(); this.failed.clear(); this.failures = []
    this.finishPromise = undefined; this.evidence = undefined
    this.finishing=false
    this.adapter = new FaultAdapter({ ...this.options.faultHooks, event: (name, generation, attributes) => this.publish({ name, generation, attributes }) }, this.clock)
    this.sink = await EvidenceSink.create(this.scenario, input)
    this.startedAtMs = this.clock.now()
    this.currentStatus = { runId: this.sink.runId, scenarioId: this.scenario.id, state: 'running', startedAt: new Date().toISOString(), elapsedMs: 0, eventCount: 0, completedSteps: [], failedSteps: [], assertionFailures: [], timedOut: false }
    this.bus.subscribe(event => {
      this.sink?.append(event)
      this.options.onEvent?.(event)
      this.adapter?.releaseOn(event.name, event.generation)
      this.onEvent(event)
    })
    this.publish({ name: 'run.started', generation: startGeneration, attributes: { scenarioId: this.scenario.id } })
    this.timeoutCancel = this.clock.schedule(input.timeoutMs ?? this.scenario.timeoutMs, () => void this.finish('timed-out'))
    return this.sink.runId
  }

  publish(event: BenchEventInput): BenchEvent {
    if (!this.bus) throw new Error('no bench run is active')
    return this.bus.publish(event)
  }

  async trigger(stepId: string): Promise<void> {
    const step = this.requireScenario().steps.find(item => item.id === stepId)
    if (!step) throw new Error(`unknown step '${stepId}'`)
    if (!step.manual) throw new Error(`step '${stepId}' is event-triggered and cannot be triggered manually`)
    if (this.currentStatus.state !== 'running') throw new Error('no bench run is active')
    if (this.completed.has(stepId) || this.runningSteps.has(stepId)) throw new Error(`step '${stepId}' has already run`)
    this.runningSteps.add(stepId)
    const current=this.bus!.currentGeneration
    const generation=step.when.generation==='next'?current+1:typeof step.when.generation==='number'?step.when.generation:current
    await this.executeStep(step, generation, true)
  }

  async status(runId?: string): Promise<BenchRunStatus> {
    if (runId && runId !== this.currentStatus.runId) throw new Error('unknown runId')
    return { ...this.currentStatus, completedSteps: [...this.completed], failedSteps: [...this.failed], assertionFailures: [...this.failures], elapsedMs: this.clock ? Math.round(this.clock.now() - this.startedAtMs) : 0 }
  }

  async stop(runId?: string): Promise<void> {
    if (runId && runId !== this.currentStatus.runId) throw new Error('unknown runId')
    if (this.currentStatus.state === 'running') await this.finish('stopped')
  }

  /** Ends an active run as a failed L2 result when receiver startup/runtime fails. */
  async fail(reason: string, runId?: string): Promise<void> {
    if (runId && runId !== this.currentStatus.runId) throw new Error('unknown runId')
    if (this.currentStatus.state !== 'running') return
    this.failures.push(safeError(reason))
    await this.finish('passed')
  }

  async complete(runId?: string): Promise<BenchEvidence> {
    if (runId && runId !== this.currentStatus.runId) throw new Error('unknown runId')
    if (this.currentStatus.state === 'running') await this.finish('passed')
    if (!this.evidence) throw new Error('no completed evidence is available')
    return this.evidence
  }

  async exportEvidence(runId?: string): Promise<BenchEvidence> {
    if (runId && runId !== this.currentStatus.runId) throw new Error('unknown runId')
    if (this.evidence) return this.evidence
    if (!this.sink) throw new Error('no evidence is available')
    return { runId: this.sink.runId, directory: this.sink.directory, manifestPath: this.sink.manifestPath, tracePath: this.sink.tracePath, summaryPath: this.sink.summaryPath, passed: false, exitCode: 1 }
  }

  get faultAdapter(): FaultAdapter {
    if (!this.adapter) throw new Error('no bench run is active')
    return this.adapter
  }

  /** Drives a replay scenario with a logical clock and finishes after all bounded assertions. */
  async runReplay(input: BenchRunInput): Promise<BenchEvidence> {
    if (!this.scenario?.replay) throw new Error('scenario has no replay timeline')
    if (!(this.options.clock instanceof VirtualBenchClock)) throw new Error('runReplay requires a VirtualBenchClock')
    await this.start(input)
    const actionTail = this.scenario.steps.flatMap(step => step.actions).reduce((tail, action) => Math.max(tail,
      action.type === 'delay' ? action.ms : action.type === 'repeat' ? action.count * action.gapMs : action.type === 'close' ? action.afterMs ?? 0 : 0), 0)
    const horizon = Math.max(0, ...this.scenario.replay.map(item => item.afterMs), ...this.scenario.assertions.map(assertion => assertion.type === 'eventAbsent' ? assertion.withinMs ?? this.scenario!.timeoutMs : 0)) + actionTail
    for (const item of this.scenario.replay) {
      await (this.clock as VirtualBenchClock).advanceTo(item.afterMs)
      if (this.currentStatus.state !== 'running') break
      const event = item.event
      if (event.transport) {
        const payload = Buffer.from(JSON.stringify(event), 'utf8')
        await this.adapter!.interceptReplay({ transport: event.transport, direction: event.direction ?? 'in', generation: event.generation ?? input.generation ?? 0, messageId: event.messageId }, payload, data => { this.publish(JSON.parse(data.toString('utf8')) as BenchEventInput) }, this.clock!)
      } else this.publish(event)
      await flushMicrotasks()
    }
    if (this.currentStatus.state === 'running') {
      const limit = input.timeoutMs ?? this.scenario.timeoutMs
      if (horizon <= limit) { this.timeoutCancel?.(); this.timeoutCancel = undefined }
      await (this.clock as VirtualBenchClock).advanceTo(Math.min(horizon, limit))
    }
    if (this.currentStatus.state === 'running') await this.finish('passed')
    if (this.finishPromise) await this.finishPromise
    if (!this.evidence) throw new Error('replay did not produce evidence')
    return this.evidence
  }

  private onEvent(event: BenchEvent): void {
    if (this.currentStatus.state !== 'running' || !this.scenario) return
    this.currentStatus.eventCount++
    if(this.finishing)return
    for (const step of this.scenario.steps) {
      if (this.completed.has(step.id) || this.runningSteps.has(step.id) || step.manual) continue
      if (!matchesStep(step, event, this.bus!.currentGeneration, this.runInput?.generation ?? 0)) continue
      const occurrences = (this.stepOccurrences.get(step.id) ?? 0) + 1
      this.stepOccurrences.set(step.id, occurrences)
      if (step.when.occurrence && step.when.occurrence !== occurrences) continue
      this.runningSteps.add(step.id)
      void this.executeStep(step, event.generation, false)
    }
  }

  private async executeStep(step: BenchStep, generation: number, manual: boolean): Promise<void> {
    try {
      this.publish({ name: 'step.started', generation, attributes: { stepId: step.id, manual } })
      for (let index = 0; index < step.actions.length; index++) {
        const action = step.actions[index]
        await this.adapter!.install(`${step.id}.${index + 1}`, action, generation)
      }
      this.completed.add(step.id)
      this.runningSteps.delete(step.id)
      this.publish({ name: 'step.completed', generation, attributes: { stepId: step.id } })
    } catch (error) {
      this.failed.add(step.id); this.runningSteps.delete(step.id)
      const message = safeError(error)
      this.publish({ name: 'step.failed', generation, result: 'error', attributes: { stepId: step.id, error: message } })
    }
  }

  private async finish(state: BenchRunStatus['state']): Promise<void> {
    if (this.finishPromise) { await this.finishPromise; return }
    if (!this.bus || !this.sink || !this.scenario) return
    this.timeoutCancel?.(); this.timeoutCancel = undefined
    this.finishing=true
    this.finishPromise = (async () => {
      if(state==='timed-out')await this.options.onTimeout?.()
      if (state === 'passed') this.evaluateAssertions()
      const finalState = state === 'passed' && (this.failures.length > 0 || this.failed.size > 0 || this.completed.size < this.scenario!.steps.filter(step => !step.manual).length) ? 'failed' : state
      this.adapter?.clear()
      this.publish({ name: state === 'timed-out' ? 'run.timeout' : 'run.stopped', result: finalState === 'passed' ? 'ok' : 'error', attributes: { state: finalState } })
      this.currentStatus.state = finalState
      this.currentStatus.timedOut = state === 'timed-out'
      this.currentStatus.elapsedMs = Math.round(this.clock!.now() - this.startedAtMs)
      this.currentStatus.completedSteps = [...this.completed]
      this.currentStatus.failedSteps = [...this.failed]
      this.currentStatus.assertionFailures = [...this.failures]
      this.evidence = await this.sink!.finish({ ...this.currentStatus })
    })()
    await this.finishPromise
  }

  private evaluateAssertions(): void {
    const history = this.bus!.history()
    for (let index = 0; index < this.scenario!.assertions.length; index++) {
      const assertion = this.scenario!.assertions[index]
      const failure = evaluate(assertion, history, this.completed, this.runInput?.generation ?? 0)
      const ok = !failure
      this.publish({ name: 'assertion.result', generation: this.bus!.currentGeneration, result: ok ? 'ok' : 'error', attributes: { index, assertion: assertion.type, outcome: ok ? 'pass' : 'fail', ...(failure ? { failure } : {}) } })
      if (failure) this.failures.push(failure)
    }
  }

  private requireScenario(): BenchScenarioV1 { if (!this.scenario) throw new Error('load a scenario before use'); return this.scenario }
}

/** API shared by Electron IPC, a future UI panel, and the headless CLI. */
export class BenchController extends ScenarioRunner {}

function matchesStep(step: BenchStep, event: BenchEvent, currentGeneration: number, startGeneration: number): boolean {
  if (step.when.event !== event.name) return false
  if (step.when.generation === 'current' && event.generation !== currentGeneration) return false
  if (step.when.generation === 'next' && event.generation !== startGeneration + 1) return false
  if (typeof step.when.generation === 'number' && event.generation !== step.when.generation) return false
  for (const [key, expected] of Object.entries(step.when.match ?? {})) {
    const actual = key === 'generation' ? event.generation : key === 'name' ? event.name : (event.attributes as Record<string, unknown> | undefined)?.[key] ?? (event as unknown as Record<string, unknown>)[key]
    if (actual !== expected) return false
  }
  return true
}

function evaluate(assertion: BenchAssertion, events: BenchEvent[], completed: Set<string>, startGeneration: number): string | undefined {
  if (assertion.type === 'stepCompleted') return completed.has(assertion.stepId) ? undefined : `step '${assertion.stepId}' did not complete`
  const generation = assertion.generation === 'current' || assertion.generation === undefined ? startGeneration : assertion.generation === 'next' ? startGeneration + 1 : assertion.generation
  const relevant = (assertion.type === 'eventOrder' || assertion.type === 'eventCount') && assertion.generation === 'any' ? events : events.filter(event => event.generation === generation)
  if (assertion.type === 'eventCount') {
    const count = relevant.filter(event => event.name === assertion.event).length
    if (assertion.min !== undefined && count < assertion.min) return `${assertion.event} count ${count} is below ${assertion.min}`
    if (assertion.max !== undefined && count > assertion.max) return `${assertion.event} count ${count} exceeds ${assertion.max}`
    return undefined
  }
  if (assertion.type === 'eventAbsent') {
    const within = assertion.withinMs ?? Number.POSITIVE_INFINITY
    const found = relevant.find(event => event.name === assertion.event && event.atMs <= within)
    return found ? `${assertion.event} occurred at ${found.atMs}ms within forbidden ${within}ms window` : undefined
  }
  let cursor = -1
  let firstAt = -1
  let lastAt = -1
  for (const name of assertion.events) {
    const index = relevant.findIndex((event, eventIndex) => eventIndex > cursor && event.name === name)
    if (index < 0) return `event order missing '${name}' after index ${cursor}`
    if (firstAt < 0) firstAt = relevant[index].atMs
    lastAt = relevant[index].atMs; cursor = index
  }
  if (assertion.withinMs !== undefined && lastAt - firstAt > assertion.withinMs) return `event order took ${lastAt - firstAt}ms; limit is ${assertion.withinMs}ms`
  return undefined
}

function emptyStatus(): BenchRunStatus { return { runId: null, scenarioId: null, state: 'idle', elapsedMs: 0, eventCount: 0, completedSteps: [], failedSteps: [], assertionFailures: [], timedOut: false } }
function safeError(error: unknown): string { return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]/g, ' ').slice(0, 256) }
async function flushMicrotasks(): Promise<void> { for (let index = 0; index < 6; index++) await Promise.resolve() }
