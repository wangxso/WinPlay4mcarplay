import { createHash } from 'node:crypto'
import { BENCH_EVENT_NAMES, type BenchAction, type BenchAssertion, type BenchScenarioV1 } from './types'

const transports = new Set(['iap-rfcomm', 'iap-tunnel', 'discovery', 'rtsp-control', 'video-tcp', 'audio-udp', 'touch-hid'])
const securities = new Set(['open', 'wpa2', 'wpa3-transition', 'wpa3-sae'])
const eventNames = new Set<string>(BENCH_EVENT_NAMES)
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`)
  return value as Record<string, unknown>
}
function string(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${name} must be a non-empty string up to ${max} characters`)
  return value
}
function integer(value: unknown, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) throw new Error(`${name} must be an integer in ${min}..${max}`)
  return Number(value)
}
function eventName(value: unknown, name: string): string {
  if (typeof value !== 'string' || !eventNames.has(value)) throw new Error(`${name} is not a supported bench event`)
  return value
}
function generation(value: unknown, name: string): void {
  if (value === undefined || value === 'current' || value === 'next') return
  integer(value, name, 0, 0x7fffffff)
}
function list(value: unknown, name: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${name} must be an array with at most ${max} entries`)
  return value
}
function checkNoSecrets(value: unknown, at = 'scenario'): void {
  if (Array.isArray(value)) { value.forEach((item, index) => checkNoSecrets(item, `${at}[${index}]`)); return }
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/^(password|passphrase|privateKey|private_key|pairingSecret|pairing_secret|certificate|certificatePem|rawIdentityMaterial)$/i.test(key)) {
      throw new Error(`${at}.${key} is forbidden; use a credentialRef or identity ID`)
    }
    checkNoSecrets(child, `${at}.${key}`)
  }
}

function validateAction(actionValue: unknown, name: string): BenchAction {
  const action = record(actionValue, name)
  const type = string(action.type, `${name}.type`, 32)
  generation(action.generation, `${name}.generation`)
  switch (type) {
    case 'delay':
      if (!transports.has(String(action.transport))) throw new Error(`${name}.transport is invalid`)
      integer(action.ms, `${name}.ms`, 0, 60000)
      if (action.direction !== undefined && !['in', 'out'].includes(String(action.direction))) throw new Error(`${name}.direction is invalid`)
      return action as unknown as BenchAction
    case 'jitter':
      if (!transports.has(String(action.transport))) throw new Error(`${name}.transport is invalid`)
      integer(action.minMs, `${name}.minMs`, 0, 60000); integer(action.maxMs, `${name}.maxMs`, Number(action.minMs), 60000)
      if (action.count !== undefined) integer(action.count, `${name}.count`, 1, 10000)
      if (action.direction !== undefined && !['in', 'out'].includes(String(action.direction))) throw new Error(`${name}.direction is invalid`)
      return action as unknown as BenchAction
    case 'drop':
      if (!transports.has(String(action.transport))) throw new Error(`${name}.transport is invalid`)
      integer(action.count, `${name}.count`, 1, 10000)
      if (action.direction !== undefined && !['in', 'out'].includes(String(action.direction))) throw new Error(`${name}.direction is invalid`)
      if (action.message !== undefined) {validateMessage(action.message, `${name}.message`);validateMessageTransport(action.message,String(action.transport),`${name}.message`)}
      return action as unknown as BenchAction
    case 'hold':
      if (!['connection', 'screen', 'audio', 'touch', 'iap'].includes(String(action.resource))) throw new Error(`${name}.resource is invalid`)
      if (action.releaseAfter !== undefined) eventName(action.releaseAfter, `${name}.releaseAfter`)
      return action as unknown as BenchAction
    case 'repeat': {
      if (!transports.has(String(action.transport))) throw new Error(`${name}.transport is invalid`)
      integer(action.count, `${name}.count`, 1, 1000); integer(action.gapMs, `${name}.gapMs`, 0, 60000)
      if (action.direction !== undefined && !['in', 'out'].includes(String(action.direction))) throw new Error(`${name}.direction is invalid`)
      validateMessage(action.message, `${name}.message`)
      validateMessageTransport(action.message,String(action.transport),`${name}.message`)
      return action as unknown as BenchAction
    }
    case 'close':
      if (!transports.has(String(action.transport))) throw new Error(`${name}.transport is invalid`)
      if (!['fin', 'eof', 'rst', 'blackhole'].includes(String(action.mode))) throw new Error(`${name}.mode is invalid`)
      if (action.afterMs !== undefined) integer(action.afterMs, `${name}.afterMs`, 0, 60000)
      return action as unknown as BenchAction
    case 'suppressAck':
      integer(action.count, `${name}.count`, 1, 10000)
      if (action.transport !== undefined && !['iap-rfcomm', 'iap-tunnel'].includes(String(action.transport))) throw new Error(`${name}.transport is invalid`)
      return action as unknown as BenchAction
    case 'replaceIdentity':
      if (!['probe', 'control', 'discovery'].includes(String(action.target))) throw new Error(`${name}.target is invalid`)
      string(action.identityId, `${name}.identityId`, 64); return action as unknown as BenchAction
    case 'rotateNetwork': string(action.profileId, `${name}.profileId`, 64); return action as unknown as BenchAction
    case 'resetReceiver':
      if (action.afterRecordMs !== undefined) integer(action.afterRecordMs, `${name}.afterRecordMs`, 0, 60000)
      return action as unknown as BenchAction
    default: throw new Error(`${name}.type '${type}' is unsupported`)
  }
}

function validateMessage(value: unknown, name: string): void {
  const message = record(value, name)
  if (!['iap2-csm', 'rtsp', 'raw'].includes(String(message.protocol))) throw new Error(`${name}.protocol is invalid`)
  if (typeof message.id !== 'string' && !Number.isInteger(message.id)) throw new Error(`${name}.id is invalid`)
  if (message.payloadHex !== undefined && (typeof message.payloadHex !== 'string' || !/^(?:[0-9a-fA-F]{2}){0,32768}$/.test(message.payloadHex))) throw new Error(`${name}.payloadHex must be bounded hex`)
  if (message.path !== undefined) string(message.path, `${name}.path`, 256)
}

function validateMessageTransport(value:unknown,transport:string,name:string):void{
  const message=record(value,name)
  if(transport==='rtsp-control'){
    if(message.protocol!=='rtsp'||typeof message.id!=='string')throw new Error(`${name} on rtsp-control must name an RTSP method`)
  }else if(transport==='iap-rfcomm'||transport==='iap-tunnel'){
    if(message.protocol!=='iap2-csm'||!Number.isInteger(message.id))throw new Error(`${name} on an iAP transport must use a numeric CSM message ID`)
  }else throw new Error(`${name} message selectors are supported only for RTSP and iAP2 CSM transports`)
  if(message.path!==undefined&&transport!=='rtsp-control')throw new Error(`${name}.path is supported only on rtsp-control`)
}

function validateAssertion(assertionValue: unknown, name: string): BenchAssertion {
  const assertion = record(assertionValue, name)
  const type = string(assertion.type, `${name}.type`, 32)
  if (!(['eventOrder', 'eventCount'].includes(type) && assertion.generation === 'any')) generation(assertion.generation, `${name}.generation`)
  switch (type) {
    case 'eventCount':
      eventName(assertion.event, `${name}.event`)
      if (assertion.min !== undefined) integer(assertion.min, `${name}.min`, 0, 1000000)
      if (assertion.max !== undefined) integer(assertion.max, `${name}.max`, 0, 1000000)
      if (assertion.min !== undefined && assertion.max !== undefined && Number(assertion.min) > Number(assertion.max)) throw new Error(`${name}.min cannot exceed max`)
      return assertion as unknown as BenchAssertion
    case 'eventOrder':
      {
        const events = list(assertion.events, `${name}.events`, 64)
        if (events.length < 2) throw new Error(`${name}.events needs at least two events`)
        events.forEach((event, index) => eventName(event, `${name}.events[${index}]`))
      }
      if (assertion.withinMs !== undefined) integer(assertion.withinMs, `${name}.withinMs`, 1, 3600000)
      return assertion as unknown as BenchAssertion
    case 'eventAbsent':
      eventName(assertion.event, `${name}.event`)
      if (assertion.withinMs !== undefined) integer(assertion.withinMs, `${name}.withinMs`, 1, 3600000)
      return assertion as unknown as BenchAssertion
    case 'stepCompleted': string(assertion.stepId, `${name}.stepId`, 64); return assertion as unknown as BenchAssertion
    default: throw new Error(`${name}.type '${type}' is unsupported`)
  }
}

export function validateScenario(input: unknown): BenchScenarioV1 {
  checkNoSecrets(input)
  const scenario = record(input, 'scenario')
  if (scenario.schema !== 'winplay-bench/v1') throw new Error('scenario.schema must be winplay-bench/v1')
  const id = string(scenario.id, 'scenario.id', 64)
  if (!idPattern.test(id)) throw new Error('scenario.id must use letters, digits, dot, underscore, or dash')
  string(scenario.seed, 'scenario.seed', 128)
  integer(scenario.timeoutMs, 'scenario.timeoutMs', 100, 3600000)
  const profiles = list(scenario.networkProfiles, 'scenario.networkProfiles', 32)
  const networkIds = new Set<string>()
  for (const [index, value] of profiles.entries()) {
    const profile = record(value, `scenario.networkProfiles[${index}]`)
    const profileId = string(profile.id, `scenario.networkProfiles[${index}].id`, 64)
    if (networkIds.has(profileId)) throw new Error(`duplicate network profile '${profileId}'`)
    networkIds.add(profileId)
    if (!['ipv4', 'ipv6', 'dual'].includes(String(profile.family))) throw new Error(`network profile '${profileId}' family is invalid`)
    string(profile.ssid, `network profile '${profileId}' ssid`, 128)
    if (!securities.has(String(profile.security))) throw new Error(`network profile '${profileId}' security is invalid`)
    integer(profile.channel, `network profile '${profileId}' channel`, 0, 233)
    if (profile.credentialRef !== undefined) string(profile.credentialRef, `network profile '${profileId}' credentialRef`, 128)
    if (profile.bindingId !== undefined) string(profile.bindingId, `network profile '${profileId}' bindingId`, 128)
    if (profile.endpoints !== undefined) for (const [endpointIndex, endpointValue] of list(profile.endpoints, 'endpoints', 16).entries()) {
      const endpoint = record(endpointValue, `network profile '${profileId}' endpoint ${endpointIndex}`)
      string(endpoint.id, 'endpoint.id', 64); string(endpoint.address, 'endpoint.address', 128)
      integer(endpoint.port, 'endpoint.port', 1, 65535)
      if (endpoint.scopeId !== undefined) integer(endpoint.scopeId, 'endpoint.scopeId', 0, 0x7fffffff)
      if (endpoint.identityId !== undefined) string(endpoint.identityId, 'endpoint.identityId', 64)
    }
  }
  const identities = list(scenario.receiverIdentitySets, 'scenario.receiverIdentitySets', 32)
  const identityIds = new Set<string>()
  for (const [index, value] of identities.entries()) {
    const identity = record(value, `scenario.receiverIdentitySets[${index}]`)
    const identityId = string(identity.id, `scenario.receiverIdentitySets[${index}].id`, 64)
    if (identityIds.has(identityId)) throw new Error(`duplicate receiver identity '${identityId}'`)
    identityIds.add(identityId)
    if(identity.deviceId!==undefined&&(typeof identity.deviceId!=='string'||!/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$|^[0-9a-f]{12,64}$/i.test(identity.deviceId)))throw new Error(`identity '${identityId}' deviceId must be a receiver hex ID`)
    for (const field of ['name', 'model', 'manufacturer', 'sourceVersion']) string(identity[field], `identity '${identityId}' ${field}`, 128)
    if (identity.accessoryVersion !== undefined) string(identity.accessoryVersion, `identity '${identityId}' accessoryVersion`, 128)
    if (identity.bindingId !== undefined) string(identity.bindingId, `identity '${identityId}' bindingId`, 128)
  }
  const steps = list(scenario.steps, 'scenario.steps', 256)
  const stepIds = new Set<string>()
  for (const [index, value] of steps.entries()) {
    const step = record(value, `scenario.steps[${index}]`)
    const stepId = string(step.id, `scenario.steps[${index}].id`, 64)
    if (!idPattern.test(stepId) || stepIds.has(stepId)) throw new Error(`step id '${stepId}' is invalid or duplicated`)
    stepIds.add(stepId)
    const when = record(step.when, `step '${stepId}'.when`)
    eventName(when.event, `step '${stepId}'.when.event`); generation(when.generation, `step '${stepId}'.when.generation`)
    if (when.occurrence !== undefined) integer(when.occurrence, `step '${stepId}'.when.occurrence`, 1, 1000000)
    if (when.match !== undefined) {
      const match = record(when.match, `step '${stepId}'.when.match`)
      if (Object.keys(match).length > 32) throw new Error(`step '${stepId}' match has too many fields`)
      for (const [key, value] of Object.entries(match)) if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key) || !['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`step '${stepId}' has an invalid match field`)
    }
    if (step.manual !== undefined && typeof step.manual !== 'boolean') throw new Error(`step '${stepId}'.manual must be boolean`)
    const actions = list(step.actions, `step '${stepId}'.actions`, 32)
    actions.forEach((action, actionIndex) => validateAction(action, `step '${stepId}'.actions[${actionIndex}]`))
  }
  const assertions = list(scenario.assertions, 'scenario.assertions', 256)
  assertions.forEach((assertion, index) => validateAssertion(assertion, `scenario.assertions[${index}]`))
  for (const assertionValue of assertions) {
    const assertion = record(assertionValue, 'scenario assertion')
    if (assertion.type === 'stepCompleted' && !stepIds.has(String(assertion.stepId))) throw new Error(`assertion references unknown step '${assertion.stepId}'`)
  }
  for(const step of steps as unknown as BenchScenarioV1['steps'])for(const action of step.actions){
    if(action.type==='replaceIdentity'&&!identityIds.has(action.identityId))throw new Error(`step '${step.id}' references unknown receiver identity '${action.identityId}'`)
    if(action.type==='rotateNetwork'&&!networkIds.has(action.profileId))throw new Error(`step '${step.id}' references unknown network profile '${action.profileId}'`)
  }
  let replay: BenchScenarioV1['replay']
  if (scenario.replay !== undefined) {
    replay = list(scenario.replay, 'scenario.replay', 10000).map((value, index) => {
      const item = record(value, `scenario.replay[${index}]`)
      integer(item.afterMs, `scenario.replay[${index}].afterMs`, 0, 3600000)
      const event = record(item.event, `scenario.replay[${index}].event`)
      eventName(event.name, `scenario.replay[${index}].event.name`)
      if (event.generation !== undefined) integer(event.generation, `scenario.replay[${index}].event.generation`, 0, 0x7fffffff)
      if (event.transport !== undefined && !transports.has(String(event.transport))) throw new Error(`scenario.replay[${index}].event.transport is invalid`)
      if (event.direction !== undefined && !['in', 'out'].includes(String(event.direction))) throw new Error(`scenario.replay[${index}].event.direction is invalid`)
      if (event.bytes !== undefined) integer(event.bytes, `scenario.replay[${index}].event.bytes`, 0, 64 * 1024 * 1024)
      return { afterMs: Number(item.afterMs), event: event as unknown as NonNullable<BenchScenarioV1['replay']>[number]['event'] }
    })
    for (let i = 1; i < replay.length; i++) if (replay[i].afterMs < replay[i - 1].afterMs) throw new Error('scenario.replay must be ordered by afterMs')
  }
  return { schema: 'winplay-bench/v1', id, seed: scenario.seed as string, timeoutMs: Number(scenario.timeoutMs), networkProfiles: profiles as BenchScenarioV1['networkProfiles'], receiverIdentitySets: identities as BenchScenarioV1['receiverIdentitySets'], steps: steps as unknown as BenchScenarioV1['steps'], assertions: assertions as unknown as BenchAssertion[], ...(replay ? { replay } : {}) }
}

export function canonicalScenario(scenario: BenchScenarioV1): string {
  const sort = (value: unknown): unknown => Array.isArray(value) ? value.map(sort) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, sort((value as Record<string, unknown>)[key])])) : value
  return JSON.stringify(sort(scenario))
}

export function scenarioSha256(scenario: BenchScenarioV1): string {
  return createHash('sha256').update(canonicalScenario(scenario), 'utf8').digest('hex')
}
