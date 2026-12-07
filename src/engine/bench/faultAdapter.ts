import { createHash } from 'node:crypto'
import type { BenchAction, BenchDirection, BenchResource, BenchTransport } from './types'
import type { BenchClock } from './clock'

export interface BenchPacketContext {
  transport: BenchTransport
  direction: BenchDirection
  generation: number
  messageId?: string | number
  path?: string
  protocolMessage?: boolean
}

export interface BenchFaultHooks {
  action?: (actionId: string, action: BenchAction, generation: number) => void | Promise<void>
  close?: (transport: BenchTransport, mode: 'fin' | 'eof' | 'rst' | 'blackhole', generation: number) => void | Promise<void>
  replaceIdentity?: (target: 'probe' | 'control' | 'discovery', identityId: string, generation: number) => void | Promise<void>
  rotateNetwork?: (profileId: string, generation: number) => void | Promise<void>
  resetReceiver?: (generation: number, afterRecordMs?: number) => void | Promise<void>
  release?: (resource: BenchResource, generation: number) => void | Promise<void>
  releaseAction?: (actionId:string,resource:BenchResource,generation:number)=>void|Promise<void>
  event?: (name: 'fault.applied' | 'fault.released', generation: number, attributes: Record<string, string | number | boolean | null>) => void
}

type Rule = {
  actionId: string
  action: BenchAction
  generation: number
  remaining: number
  applied: number
  held: Array<{ context: BenchPacketContext; payload: Buffer; forward: (payload: Buffer) => void | Promise<void> }>
}

/** Generation-scoped transport fault policy. It is instantiated only for an enabled bench run. */
export class FaultAdapter {
  private rules: Rule[] = []
  private heldResources = new Map<string, BenchResource>()
  private closedTransports = new Set<string>()
  private cancellations: Array<() => void> = []
  private readonly salt = createHash('sha256').update(String(process.pid)).digest('hex').slice(0, 16)

  constructor(private readonly hooks: BenchFaultHooks = {}, private readonly clock?: BenchClock) {}

  async install(actionId: string, action: BenchAction, generation: number): Promise<void> {
    const targetGeneration = action.generation === 'next' ? generation + 1 : action.generation === 'current' || action.generation === undefined ? generation : action.generation
    const attributes = { actionId, action: action.type, generation: targetGeneration }
    if (['delay', 'jitter', 'drop', 'hold', 'repeat', 'suppressAck'].includes(action.type)) {
      const count = action.type === 'drop' || action.type === 'suppressAck' ? action.count : action.type === 'jitter' ? action.count ?? Number.MAX_SAFE_INTEGER : action.type === 'repeat' ? 1 : Number.MAX_SAFE_INTEGER
      const rule: Rule = { actionId, action, generation: targetGeneration, remaining: count, applied: 0, held: [] }
      this.rules.push(rule)
      if (action.type === 'hold') this.heldResources.set(`${targetGeneration}:${action.resource}`, action.resource)
    } else if (action.type === 'close') {
      const close = async () => {this.closedTransports.add(`${targetGeneration}:${action.transport}`);await this.hooks.close?.(action.transport, action.mode, targetGeneration)}
      if (action.afterMs !== undefined) this.cancellations.push(this.schedule(action.afterMs, () => void close()))
      else await close()
    } else if (action.type === 'replaceIdentity') await this.hooks.replaceIdentity?.(action.target, action.identityId, targetGeneration)
    else if (action.type === 'rotateNetwork') await this.hooks.rotateNetwork?.(action.profileId, targetGeneration)
    else if (action.type === 'resetReceiver') {
      await this.hooks.resetReceiver?.(targetGeneration, action.afterRecordMs)
    }
    await this.hooks.action?.(actionId, action, targetGeneration)
    this.hooks.event?.('fault.applied', targetGeneration, attributes)
  }

  /** Returns whether the original packet was forwarded; all callbacks are scoped to its generation. */
  async intercept(context: BenchPacketContext, payload: Buffer, forward: (payload: Buffer) => void | Promise<void>): Promise<boolean> {
    if(this.closedTransports.has(`${context.generation}:${context.transport}`))return false
    const resource = transportResource(context.transport)
    for (const rule of this.rules) {
      if (rule.generation !== context.generation || !matches(rule.action, context)) continue
      const action = rule.action
      if (action.type === 'delay') {
        await new Promise(resolve => setTimeout(resolve, action.ms))
        if(this.closedTransports.has(`${context.generation}:${context.transport}`))return false
        continue
      }
      if (action.type === 'jitter') {
        if (rule.remaining <= 0) continue
        rule.remaining--
        await new Promise(resolve => setTimeout(resolve, this.jitterDelay(rule)))
        if(this.closedTransports.has(`${context.generation}:${context.transport}`))return false
        continue
      }
      if (action.type === 'hold') {
        rule.held.push({ context, payload: Buffer.from(payload), forward })
        return false
      }
      if (rule.remaining <= 0) continue
      rule.remaining--
      if (action.type === 'drop' || action.type === 'suppressAck') return false
      if (action.type === 'repeat') {
        await forward(payload)
        for (let index = 0; index < action.count; index++) {
          if (action.gapMs) await new Promise(resolve => setTimeout(resolve, action.gapMs))
          if (context.generation !== rule.generation||this.closedTransports.has(`${context.generation}:${context.transport}`)) break
          await forward(Buffer.from(payload))
        }
        return false
      }
    }
    await forward(payload)
    return true
  }

  /** Non-blocking deterministic equivalent used by virtual-clock replay. */
  async interceptReplay(context: BenchPacketContext, payload: Buffer, forward: (payload: Buffer) => void | Promise<void>, clock: BenchClock): Promise<boolean> {
    if(this.closedTransports.has(`${context.generation}:${context.transport}`))return false
    const resource = transportResource(context.transport)
    let delayMs = 0
    for (const rule of this.rules) {
      if (rule.generation !== context.generation || !matches(rule.action, context)) continue
      const action = rule.action
      if (action.type === 'delay') { delayMs += action.ms; continue }
      if (action.type === 'jitter') { if(rule.remaining>0){rule.remaining--;delayMs+=this.jitterDelay(rule)};continue }
      if (action.type === 'hold') {
        const releaseForward = async (data: Buffer) => {
          if (delayMs) await new Promise<void>(resolve => clock.schedule(delayMs, resolve))
          if(!this.closedTransports.has(`${context.generation}:${context.transport}`))await forward(data)
        }
        rule.held.push({ context, payload: Buffer.from(payload), forward: releaseForward })
        return false
      }
      if (rule.remaining <= 0) continue
      if (action.type === 'drop' || action.type === 'suppressAck') { rule.remaining--; return false }
      if (action.type === 'repeat') {
        rule.remaining--
        const repeatCount = action.count
        const emit = async (data: Buffer, delay: number) => {
          const send=()=>{if(!this.closedTransports.has(`${context.generation}:${context.transport}`))void forward(data)}
          if (delay) clock.schedule(delay, send)
          else send()
        }
        await emit(Buffer.from(payload), delayMs)
        for (let index = 1; index <= repeatCount; index++) await emit(Buffer.from(payload), delayMs + index * action.gapMs)
        return false
      }
    }
    if (delayMs) clock.schedule(delayMs, () => { if(!this.closedTransports.has(`${context.generation}:${context.transport}`))void forward(Buffer.from(payload)) })
    else await forward(Buffer.from(payload))
    return false
  }

  async release(resource: BenchResource, generation: number): Promise<void> {
    const rules=this.rules.filter(rule=>rule.generation===generation&&rule.action.type==='hold'&&rule.action.resource===resource)
    for(const rule of rules)await this.releaseRule(rule,false)
    if(!rules.length){this.heldResources.delete(`${generation}:${resource}`);this.hooks.release&&await this.hooks.release(resource,generation)}
    this.hooks.event?.('fault.released', generation, { resource, generation })
  }

  releaseOn(name: string, generation: number): void {
    for (const rule of [...this.rules]) {
      if (generation >= rule.generation && rule.action.type === 'hold' && rule.action.releaseAfter === name) void this.releaseRule(rule,true)
    }
  }

  clearGeneration(generation: number): void {
    this.rules = this.rules.filter(rule => rule.generation !== generation)
    for (const key of [...this.heldResources.keys()]) if (key.startsWith(`${generation}:`)) this.heldResources.delete(key)
    for (const key of [...this.closedTransports]) if (key.startsWith(`${generation}:`)) this.closedTransports.delete(key)
  }

  clear(): void { this.rules = []; this.heldResources.clear();this.closedTransports.clear();for(const cancel of this.cancellations)cancel();this.cancellations=[] }
  fingerprint(value: Buffer | string): string { return createHash('sha256').update(this.salt).update(value).digest('hex') }

  private schedule(delayMs:number,callback:()=>void):()=>void {
    if(this.clock)return this.clock.schedule(delayMs,callback)
    const timer=setTimeout(callback,Math.max(0,delayMs));timer.unref?.();return ()=>clearTimeout(timer)
  }

  async releaseAction(actionId:string):Promise<void>{const rule=this.rules.find(item=>item.actionId===actionId&&item.action.type==='hold');if(rule)await this.releaseRule(rule,false)}

  private async releaseRule(rule:Rule,notifyAction:boolean):Promise<void>{
    if(rule.action.type!=='hold')return
    const resource=rule.action.resource,generation=rule.generation
    const pending=rule.held.splice(0)
    for(const item of pending)if(item.context.generation===generation&&!this.closedTransports.has(`${generation}:${item.context.transport}`))await item.forward(item.payload)
    this.rules=this.rules.filter(item=>item!==rule)
    const stillHeld=this.rules.some(item=>item.generation===generation&&item.action.type==='hold'&&item.action.resource===resource)
    if(!stillHeld)this.heldResources.delete(`${generation}:${resource}`)
    if(notifyAction&&this.hooks.releaseAction)await this.hooks.releaseAction(rule.actionId,resource,generation)
    else if(notifyAction&&this.hooks.release)await this.hooks.release(resource,generation)
    this.hooks.event?.('fault.released',generation,{actionId:rule.actionId,resource,generation})
  }

  private jitterDelay(rule:Rule):number {
    const action=rule.action
    if(action.type!=='jitter')return 0
    const digest=createHash('sha256').update(rule.actionId).update(':').update(String(rule.applied++)).digest()
    return action.minMs+(digest.readUInt32BE(0)%(action.maxMs-action.minMs+1))
  }
}

function matches(action: BenchAction, context: BenchPacketContext): boolean {
  const hasMessageSelector=(action.type==='repeat'||action.type==='drop')&&action.message!==undefined
  if(context.protocolMessage&&!hasMessageSelector)return false
  if (action.type === 'hold') {
    if (transportResource(context.transport) !== action.resource) return false
  } else if (action.type === 'suppressAck') {
    if (action.transport ? action.transport !== context.transport : !['iap-rfcomm', 'iap-tunnel'].includes(context.transport)) return false
    if (context.messageId !== 'ack' && context.messageId !== 'iap-ack') return false
  } else if (!('transport' in action) || action.transport !== context.transport) return false
  if ('direction' in action && action.direction && action.direction !== context.direction) return false
  if ((action.type === 'repeat' || action.type === 'drop') && action.message && (action.message.id !== context.messageId || action.message.path !== undefined && action.message.path !== context.path)) return false
  return true
}

function transportResource(transport: BenchTransport): BenchResource {
  if (transport === 'video-tcp') return 'screen'
  if (transport === 'audio-udp') return 'audio'
  if (transport === 'touch-hid') return 'touch'
  if (transport === 'iap-rfcomm' || transport === 'iap-tunnel') return 'iap'
  return 'connection'
}
