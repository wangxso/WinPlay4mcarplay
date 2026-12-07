import fs from 'node:fs'
import path from 'node:path'

export interface VehicleDisplayProfile {
  id: string
  role: 'main' | 'cluster'
  streamType: number
  widthPixels: number
  heightPixels: number
  widthPhysicalMm?: number
  heightPhysicalMm?: number
  fps?: number
  primaryInputDevice?: number
  featureFlags?: number
  viewAreas?: Array<{ top: number; bottom: number; left: number; right: number }>
  initialViewArea?: number
  safeArea?: { top: number; bottom: number; left: number; right: number }
  safeAreaDrawOutside?: boolean
  initialUrl?: string
}

export interface VehicleHidDeviceProfile {
  uuid: string
  name: string
  displayId?: string
  kind: 'multitouch' | 'single-touch' | 'rotary' | 'media' | 'telephony' | 'custom'
  maxContacts?: number
  descriptorHex?: string
}

export interface VehicleProfile {
  schema: 'winplay-vehicle-profile/v1'
  id: string
  label: string
  evidence: { status: 'project-regression' | 'synthetic-template' | 'captured'; reference?: string; notes?: string }
  capabilitySet: string
  deviceIdentity: { name: string; model: string; manufacturer: string; sourceVersion: string; accessoryVersion?: string }
  infoIdentity?: { model?: string; manufacturer?: string; sourceVersion?: string }
  displays: VehicleDisplayProfile[]
  inputDevices: VehicleHidDeviceProfile[]
  audio: {
    enabled: boolean
    sampleRate: 44100 | 48000
    formatPreset?: string
    formats?: Array<Record<string, string | number>>
    latencies?: Array<Record<string, string | number>>
    streamLabels?: string[]
    keepAliveSendStatsAsBody?: boolean
  }
  behavior?: Record<string, unknown>
  strict?: { idrWindowMs?: number; feedbackJitterMs?: number; resourceStopTimeoutMs?: number; maxAvSyncOffsetMs?: number }
  sourceCanvas?: { width: number; height: number }
  airplayVideo?: { width: number; height: number; fps?: number; widthPhysicalMm?: number; heightPhysicalMm?: number }
  receiverCanvas?: { width: number; height: number; stretch: boolean }
  capabilities: {
    features: number
    audioFeatureFlags: number
    modes: Record<string, unknown>
    audioFormats: Array<Record<string, string | number>>
    audioLatencies: Array<Record<string, string | number>>
  }
}

export interface VehicleProfileSummary {
  id: string
  label: string
  evidenceStatus: VehicleProfile['evidence']['status']
  reference?: string
  displays: Array<{ id: string; role: string; width: number; height: number; fps: number; dpi?: number; viewAreas?: Array<{ top: number; bottom: number; left: number; right: number }> }>
  inputs: string[]
  audio: string[]
  notes?: string
}

const profileIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const descriptorKinds = new Set(['multitouch', 'single-touch', 'rotary', 'media', 'telephony', 'custom'])

function profileDirectory(): string {
  return path.resolve(__dirname, '../../vehicle-profiles')
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function requireObject(value: unknown, name: string): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`)
  return value as Record<string, any>
}

function requireText(value: unknown, name: string, max = 128): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${name} must be a non-empty string up to ${max} characters`)
  return value
}

function positiveInteger(value: unknown, name: string, max = 16384): number {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > max) throw new Error(`${name} must be an integer in 1..${max}`)
  return Number(value)
}

function validateInsets(value: unknown, name: string, display: VehicleDisplayProfile): void {
  const insets = requireObject(value, name)
  const edges = ['top', 'bottom', 'left', 'right'] as const
  for (const edge of edges) {
    if (!Number.isInteger(insets[edge]) || insets[edge] < 0) throw new Error(`${name}.${edge} must be a non-negative integer`)
  }
  if (insets.top + insets.bottom >= display.heightPixels || insets.left + insets.right >= display.widthPixels) {
    throw new Error(`${name} leaves no drawable pixels`)
  }
}

export function validateVehicleProfile(value: unknown, capabilitySets?: Record<string, any>): VehicleProfile {
  const profile = requireObject(value, 'profile')
  if (profile.schema !== 'winplay-vehicle-profile/v1') throw new Error('unsupported vehicle profile schema')
  if (typeof profile.id !== 'string' || !profileIdPattern.test(profile.id)) throw new Error('profile.id is invalid')
  requireText(profile.label, `profile '${profile.id}' label`)
  const evidence = requireObject(profile.evidence, `profile '${profile.id}' evidence`)
  if (!['project-regression', 'synthetic-template', 'captured'].includes(evidence.status)) throw new Error(`profile '${profile.id}' has an invalid evidence status`)
  const identity = requireObject(profile.deviceIdentity, `profile '${profile.id}' deviceIdentity`)
  for (const field of ['name', 'model', 'manufacturer', 'sourceVersion']) requireText(identity[field], `profile '${profile.id}' deviceIdentity.${field}`)
  if (identity.accessoryVersion !== undefined) requireText(identity.accessoryVersion, `profile '${profile.id}' deviceIdentity.accessoryVersion`)
  if (profile.infoIdentity !== undefined) {
    const infoIdentity = requireObject(profile.infoIdentity, `profile '${profile.id}' infoIdentity`)
    for (const field of ['model', 'manufacturer', 'sourceVersion']) if (infoIdentity[field] !== undefined) requireText(infoIdentity[field], `profile '${profile.id}' infoIdentity.${field}`)
  }

  const displays = profile.displays
  if (!Array.isArray(displays) || displays.length < 1 || displays.length > 2) throw new Error(`profile '${profile.id}' must declare one or two displays`)
  const displayIds = new Set<string>()
  let mainCount = 0
  for (let index = 0; index < displays.length; index++) {
    const display = requireObject(displays[index], `profile '${profile.id}' displays[${index}]`) as VehicleDisplayProfile
    if (!profileIdPattern.test(display.id) || displayIds.has(display.id)) throw new Error(`profile '${profile.id}' has an invalid or duplicate display id`)
    displayIds.add(display.id)
    if (display.role !== 'main' && display.role !== 'cluster') throw new Error(`display '${display.id}' role must be main or cluster`)
    if (display.role === 'main') mainCount++
    positiveInteger(display.widthPixels, `display '${display.id}' widthPixels`)
    positiveInteger(display.heightPixels, `display '${display.id}' heightPixels`)
    if (!Number.isInteger(display.streamType) || display.streamType < 100 || display.streamType > 255) throw new Error(`display '${display.id}' streamType is invalid`)
    if (display.fps !== undefined) positiveInteger(display.fps, `display '${display.id}' fps`, 240)
    if (display.widthPhysicalMm !== undefined && (!Number.isFinite(display.widthPhysicalMm) || display.widthPhysicalMm <= 0)) throw new Error(`display '${display.id}' widthPhysicalMm must be positive`)
    if (display.heightPhysicalMm !== undefined && (!Number.isFinite(display.heightPhysicalMm) || display.heightPhysicalMm <= 0)) throw new Error(`display '${display.id}' heightPhysicalMm must be positive`)
    if (display.viewAreas !== undefined) {
      if (!Array.isArray(display.viewAreas) || display.viewAreas.length > 16) throw new Error(`display '${display.id}' viewAreas must contain at most 16 entries`)
      display.viewAreas.forEach((area, areaIndex) => validateInsets(area, `display '${display.id}' viewAreas[${areaIndex}]`, display))
      if (display.viewAreas.length && (!Number.isInteger(display.initialViewArea ?? 0) || (display.initialViewArea ?? 0) < 0 || (display.initialViewArea ?? 0) >= display.viewAreas.length)) throw new Error(`display '${display.id}' initialViewArea is outside viewAreas`)
    }
    if (display.safeArea !== undefined) validateInsets(display.safeArea, `display '${display.id}' safeArea`, display)
  }
  if (mainCount !== 1) throw new Error(`profile '${profile.id}' must declare exactly one main display`)

  if (!Array.isArray(profile.inputDevices) || profile.inputDevices.length > 32) throw new Error(`profile '${profile.id}' inputDevices must be an array with at most 32 entries`)
  const inputIds = new Set<string>()
  for (const [index, value] of profile.inputDevices.entries()) {
    const device = requireObject(value, `profile '${profile.id}' inputDevices[${index}]`) as VehicleHidDeviceProfile
    if (!/^[0-9a-fA-F]{1,16}$/.test(device.uuid) || inputIds.has(device.uuid.toLowerCase())) throw new Error(`profile '${profile.id}' has an invalid or duplicate HID UUID`)
    inputIds.add(device.uuid.toLowerCase())
    requireText(device.name, `HID '${device.uuid}' name`)
    if (!descriptorKinds.has(device.kind)) throw new Error(`HID '${device.uuid}' has an unsupported descriptor kind`)
    if (device.displayId !== undefined && !displayIds.has(device.displayId)) throw new Error(`HID '${device.uuid}' references an unknown display`)
    if (device.maxContacts !== undefined && (!Number.isInteger(device.maxContacts) || device.maxContacts < 1 || device.maxContacts > 10)) throw new Error(`HID '${device.uuid}' maxContacts must be in 1..10`)
    if (device.kind === 'custom' && (typeof device.descriptorHex !== 'string' || !/^(?:[0-9a-fA-F]{2}){1,8192}$/.test(device.descriptorHex))) throw new Error(`HID '${device.uuid}' custom descriptorHex is invalid`)
  }

  const audio = requireObject(profile.audio, `profile '${profile.id}' audio`)
  if (typeof audio.enabled !== 'boolean') throw new Error(`profile '${profile.id}' audio.enabled must be a boolean`)
  if (![44100, 48000].includes(audio.sampleRate)) throw new Error(`profile '${profile.id}' audio.sampleRate must be 44100 or 48000`)
  const sets = capabilitySets ?? readJson(path.join(profileDirectory(), 'capability-sets.json'))
  const capabilities = sets[profile.capabilitySet]
  if (!capabilities) throw new Error(`profile '${profile.id}' references unknown capabilitySet '${profile.capabilitySet}'`)
  let audioFormats = capabilities.audioFormats
  let audioLatencies = capabilities.audioLatencies
  if (audio.formatPreset) {
    const preset = capabilities.audioPresets?.[audio.formatPreset]
    if (!preset) throw new Error(`profile '${profile.id}' references unknown audio preset '${audio.formatPreset}'`)
    audioFormats = preset.formats
    audioLatencies = preset.latencies ?? audioLatencies
  }
  if (audio.formats !== undefined) audioFormats = audio.formats
  if (audio.latencies !== undefined) audioLatencies = audio.latencies
  if (audio.enabled && (!Array.isArray(audioFormats) || audioFormats.length === 0)) throw new Error(`profile '${profile.id}' has no audio formats`)
  if (!Array.isArray(audioLatencies)) throw new Error(`profile '${profile.id}' has invalid audio latencies`)

  return {
    ...profile,
    capabilities: {
      features: positiveInteger(capabilities.features, `capabilitySet '${profile.capabilitySet}' features`, Number.MAX_SAFE_INTEGER),
      audioFeatureFlags: positiveInteger(capabilities.audioFeatureFlags, `capabilitySet '${profile.capabilitySet}' audioFeatureFlags`, Number.MAX_SAFE_INTEGER),
      modes: capabilities.modes,
      audioFormats: audioFormats ?? [],
      audioLatencies: audioLatencies ?? []
    }
  } as VehicleProfile
}

export function loadVehicleProfiles(directory = profileDirectory()): VehicleProfile[] {
  const capabilitySets = readJson(path.join(directory, 'capability-sets.json'))
  return fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'capability-sets.json')
    .map(entry => validateVehicleProfile(readJson(path.join(directory, entry.name)), capabilitySets))
    .sort((a, b) => a.id.localeCompare(b.id))
}

let cachedProfiles: VehicleProfile[] | undefined
export function getVehicleProfile(id: string): VehicleProfile {
  const profiles = cachedProfiles ??= loadVehicleProfiles()
  const profile = profiles.find(item => item.id === id)
  if (!profile) throw new Error(`unknown vehicle profile '${id}'`)
  return profile
}

export function listVehicleProfiles(): VehicleProfileSummary[] {
  return (cachedProfiles ??= loadVehicleProfiles()).map(profile => ({
    id: profile.id,
    label: profile.label,
    evidenceStatus: profile.evidence.status,
    reference: profile.evidence.reference,
    displays: profile.displays.map(display => ({
      id: display.id,
      role: display.role,
      width: display.widthPixels,
      height: display.heightPixels,
      fps: display.fps ?? 60,
      dpi: display.widthPhysicalMm ? Math.round(display.widthPixels / display.widthPhysicalMm * 25.4) : undefined,
      viewAreas: display.viewAreas
    })),
    inputs: profile.inputDevices.map(device => device.kind),
    audio: profile.audio.enabled ? [`${profile.audio.sampleRate / 1000} kHz`, ...(profile.audio.streamLabels ?? ['audio'])] : ['disabled'],
    notes: profile.evidence.notes
  }))
}
