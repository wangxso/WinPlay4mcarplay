import { createHash } from 'node:crypto'
import type { BenchClock } from './clock'
import { BENCH_EVENT_NAMES, type BenchEvent, type BenchEventInput } from './types'

export type BenchListener = (event: BenchEvent) => void

export class BenchEventBus {
  private sequence = 0
  private events: BenchEvent[] = []
  private listeners = new Set<BenchListener>()
  private activeGeneration = 0
  // A 30-minute 205 live soak can approach 300,000 events when the receiver
  // negotiates PCM audio. Keep headroom for recovery bursts.
  constructor(private readonly clock: BenchClock, private readonly maxEvents = 500000) {}

  publish(input: BenchEventInput): BenchEvent {
    if (!(BENCH_EVENT_NAMES as readonly string[]).includes(input.name)) throw new Error(`unsupported bench event '${input.name}'`)
    const generation = input.generation ?? this.activeGeneration
    if (!Number.isInteger(generation) || generation < 0) throw new Error('event generation must be a non-negative integer')
    this.activeGeneration = Math.max(this.activeGeneration, generation)
    const attributes: BenchEvent['attributes'] = {}
    for (const [key, value] of Object.entries(input.attributes ?? {}).slice(0, 32)) {
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) continue
      if (['string', 'number', 'boolean'].includes(typeof value) || value === null) attributes[key] = typeof value === 'string' ? value.slice(0, 256) : value
    }
    const event: BenchEvent = {
      sequence: ++this.sequence,
      atMs: Math.round(this.clock.now() * 1000) / 1000,
      generation,
      name: input.name,
      ...(input.transport ? { transport: input.transport } : {}),
      ...(input.direction ? { direction: input.direction } : {}),
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.bytes !== undefined ? { bytes: Math.max(0, Math.trunc(input.bytes)) } : {}),
      ...(input.digest ? { digest: /^[a-f0-9]{64}$/i.test(input.digest) ? input.digest.toLowerCase() : createHash('sha256').update(input.digest).digest('hex') } : {}),
      ...(input.result ? { result: input.result } : {}),
      ...(Object.keys(attributes).length ? { attributes } : {})
    }
    if (this.events.length >= this.maxEvents) throw new Error('bench event limit exceeded')
    this.events.push(event)
    for (const listener of [...this.listeners]) listener(event)
    return event
  }
  subscribe(listener: BenchListener): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  history(): BenchEvent[] { return this.events.slice() }
  clear(): void { this.sequence = 0; this.events = []; this.activeGeneration = 0 }
  get currentGeneration(): number { return this.activeGeneration }
}
