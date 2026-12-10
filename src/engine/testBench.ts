import { getVehicleProfile, listVehicleProfiles, type VehicleProfile } from './vehicleProfiles'

export type TestBenchProfileId = string
export type TestBenchMfiMode = 'silence-32' | 'expect-20'

export interface TestBenchPlan {
  id: TestBenchProfileId
  label: string
  reference: string
  identity: {
    name: string
    model: string
    manufacturer: string
    sourceVersion: string
    accessoryVersion: string
  }
  infoIdentity?: { model?: string; manufacturer?: string; sourceVersion?: string }
  display?: { width: number; height: number; fps?: number; widthPhysicalMm?: number; heightPhysicalMm?: number }
  sourceCanvas?: { width: number; height: number }
  airplayVideo?: { width: number; height: number; fps?: number; widthPhysicalMm?: number; heightPhysicalMm?: number }
  receiverCanvas?: { width: number; height: number; stretch: boolean }
  omitMainViewArea?: boolean
  omitSetupViewAreas?: boolean
  keepAliveSendStatsAsBody?: boolean
  strictMbux?: boolean
  strictMainScreenHandoff?: boolean
  mainScreenHandoff?: boolean
  suspendVideoRecovery?: boolean
  desktopResidenceMs?: number
  requestUiRecoveryMs?: number
  disableAudioOutput?: boolean
  crashOnPostRecordIapLink?: boolean
  crashOnTunnelType130?: boolean
  rebootAfterRecordMs?: number
  mfiMode?: TestBenchMfiMode
  vehicleProfile: VehicleProfile
}

export interface TestBenchOptions {
  mfi32SilentSeen?: boolean
  crashOnPostRecordIapLink?: boolean
  crashOnTunnelType130?: boolean
  strictMbux?: boolean
  strictMainScreenHandoff?: boolean
}

export function listTestBenchProfiles() {
  return listVehicleProfiles()
}

export function createTestBenchPlan(profileId: string | undefined, options: TestBenchOptions = {}): TestBenchPlan {
  const id = profileId || 'off'
  const vehicleProfile = getVehicleProfile(id)
  const main = vehicleProfile.displays.find(display => display.role === 'main')!
  const behavior = vehicleProfile.behavior ?? {}
  const profileDisplay = (id === 'off' ? undefined : main) && {
    width: main.widthPixels,
    height: main.heightPixels,
    widthPhysicalMm: main.widthPhysicalMm,
    heightPhysicalMm: main.heightPhysicalMm
  }
  const baseMfiMode = behavior.mfiMode === 'expect-20'
    ? 'expect-20'
    : behavior.mfiMode === 'silence-32'
      ? (options.mfi32SilentSeen ? 'expect-20' : 'silence-32')
      : undefined
  const strictMainScreenHandoff = behavior.strictMainScreenHandoff === true || behavior.strictMbux === true
  const strictHandoffEnabled = strictMainScreenHandoff && options.strictMainScreenHandoff !== false && options.strictMbux !== false

  return {
    id,
    label: vehicleProfile.label,
    reference: vehicleProfile.evidence.reference ?? '',
    identity: { ...vehicleProfile.deviceIdentity, accessoryVersion: vehicleProfile.deviceIdentity.accessoryVersion ?? '1.0' },
    infoIdentity: vehicleProfile.infoIdentity,
    display: profileDisplay,
    sourceCanvas: vehicleProfile.sourceCanvas,
    airplayVideo: vehicleProfile.airplayVideo,
    receiverCanvas: vehicleProfile.receiverCanvas,
    omitMainViewArea: behavior.omitMainViewArea === true,
    omitSetupViewAreas: behavior.omitSetupViewAreas === true,
    keepAliveSendStatsAsBody: vehicleProfile.audio.keepAliveSendStatsAsBody === true,
    strictMbux: strictHandoffEnabled,
    strictMainScreenHandoff: strictHandoffEnabled,
    mainScreenHandoff: behavior.mainScreenHandoff === true,
    suspendVideoRecovery: behavior.suspendVideoRecovery === true,
    desktopResidenceMs: typeof behavior.desktopResidenceMs === 'number' ? behavior.desktopResidenceMs : undefined,
    requestUiRecoveryMs: typeof behavior.requestUiRecoveryMs === 'number' ? behavior.requestUiRecoveryMs : undefined,
    disableAudioOutput: !vehicleProfile.audio.enabled,
    crashOnPostRecordIapLink: options.crashOnPostRecordIapLink ?? (behavior.crashOnPostRecordIapLink === true),
    crashOnTunnelType130: options.crashOnTunnelType130 ?? (behavior.crashOnTunnelType130 === true),
    rebootAfterRecordMs: typeof behavior.rebootAfterRecordMs === 'number' ? behavior.rebootAfterRecordMs : undefined,
    mfiMode: baseMfiMode,
    vehicleProfile
  }
}
