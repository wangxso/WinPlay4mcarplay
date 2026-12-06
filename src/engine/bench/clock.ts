export interface BenchClock {
  now(): number
  schedule(delayMs: number, callback: () => void): () => void
  sleep(delayMs: number): Promise<void>
  advance?(deltaMs: number): Promise<void>
}

export class RealBenchClock implements BenchClock {
  private readonly origin = process.hrtime.bigint()
  now(): number { return Number(process.hrtime.bigint() - this.origin) / 1e6 }
  schedule(delayMs: number, callback: () => void): () => void {
    const timer = setTimeout(callback, Math.max(0, delayMs)); timer.unref?.()
    return () => clearTimeout(timer)
  }
  sleep(delayMs: number): Promise<void> { return new Promise(resolve => this.schedule(delayMs, resolve)) }
}

type Scheduled = { due: number; sequence: number; callback: () => void; canceled: boolean }

/** Logical clock for deterministic replay. Events at the same time preserve insertion order. */
export class VirtualBenchClock implements BenchClock {
  private time = 0
  private sequence = 0
  private queue: Scheduled[] = []
  now(): number { return this.time }
  schedule(delayMs: number, callback: () => void): () => void {
    const item: Scheduled = { due: this.time + Math.max(0, delayMs), sequence: this.sequence++, callback, canceled: false }
    this.queue.push(item)
    return () => { item.canceled = true }
  }
  sleep(delayMs: number): Promise<void> { return new Promise(resolve => this.schedule(delayMs, resolve)) }
  async advance(deltaMs: number): Promise<void> {
    const target = this.time + Math.max(0, deltaMs)
    while (true) {
      this.queue.sort((a, b) => a.due - b.due || a.sequence - b.sequence)
      const next = this.queue.find(item => !item.canceled && item.due <= target)
      if (!next) break
      this.queue.splice(this.queue.indexOf(next), 1); this.time = next.due; next.callback()
      await Promise.resolve()
    }
    this.time = target
  }
  async advanceTo(timeMs: number): Promise<void> { await this.advance(Math.max(0, timeMs - this.time)) }
  pendingTimers(): number { return this.queue.filter(item => !item.canceled).length }
}
