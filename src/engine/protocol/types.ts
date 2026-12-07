import type { MfiSigner } from './mfiSigner'
import type { VehicleProfile } from '../vehicleProfiles'

export interface CpDisplayInsets {
  top: number
  bottom: number
  left: number
  right: number
}

export interface CpDisplayConfig {
  /** Encoded/streamed pixel dimensions. */
  widthPixels: number
  heightPixels: number
  /** Physical size in millimetres, if known (drives DPI on the phone). */
  widthPhysicalMm?: number
  heightPhysicalMm?: number
  fps?: number
  /** Primary input device kind (e.g. touchscreen). */
  primaryInputDevice?: number
  featureFlags?: number
  /** Drawable region inset from the display edges (CarPlay viewArea). */
  viewArea?: CpDisplayInsets
  /** Alternate drawable regions advertised by a profile for run-time switching. */
  viewAreas?: CpDisplayInsets[]
  initialViewArea?: number
  /** Region safe from occlusion inset from the display edges (CarPlay safeArea). */
  safeArea?: CpDisplayInsets
  /** Main display only: allow the phone to draw UI outside the safe area. */
  safeAreaDrawOutside?: boolean
  /** Initial CarPlay URL rendered on this display (alt/cluster screen). */
  initialUrl?: string
}

/** How one CarPlay audioType category maps onto the audio lifecycle + mic uplink. */
export interface CpAudioProfile {
  /** Audio category: 3 = media, 2 = phone, 1 = speech. */
  audioType: number
  label: string
}

/** A profile bound to one SETUP stream, carrying its negotiated playback format. */
export interface CpStreamProfile extends CpAudioProfile {
  /** Playback sample rate the decoded stream delivers. */
  sampleRate: number
  /** Playback channel count (1 = mono, 2 = stereo). */
  channels: number
}

export interface CpStackConfig {
  networkScope?: number
  audioVolume?: (audioType:number)=>number
  /** Name shown as the car on the phone. */
  deviceName: string
  /** Receiver model and manufacturer; defaults to WinPlay/Roylyl. */
  deviceModel?: string
  manufacturer?: string
  /** Advertise keepAlive statistics in the /info response body for OEM compatibility. */
  keepAliveSendStatsAsBody?: boolean
  /** Accessory identity = the WiFi AP interface MAC (BSSID). */
  deviceId: string
  /** The Bluetooth adapter MAC. */
  btMac: string
  sourceVersion: string
  /** Video codecs supported by the Windows renderer. */
  hevc: boolean
  /** Tunnel-header fallback when the SETUP carried no deviceID. */
  phoneBtMac?: () => string
  /** The sink the audio streams play out on, empty for the system default. */
  audioDevice?: () => string
  /** The source the microphone stream captures from. */
  audioInputDevice?: () => string
  h264: boolean
  /** Main (centre) screen. */
  main: CpDisplayConfig
  /** Instrument-cluster screen (classic CarPlay second stream), if enabled. */
  cluster?: CpDisplayConfig
  /** Complete capability source for profile-driven /info and HID report generation. */
  vehicleProfile?: VehicleProfile
  strictConformance?: boolean
  /** TCP control port (Bonjour-advertised). */
  port: number
  /** Entertainment (type 102) AAC-LC sample rate, from the samplingFrequency setting. */
  entertainmentSampleRate: 44100 | 48000
  /** When true the head unit does not advertise media audio sinks, so the phone plays media itself. */
  disableAudioOutput?: boolean
  /** Local accessory authentication provider (certificate and signing). */
  mfi: MfiSigner
  /** Label shown under the head-unit icon in the CarPlay dock. */
  oemLabel: string
  /** OEM app icons (PNG) the phone shows on the CarPlay homescreen. */
  icons: CpIcon[]
  /** True for a right-hand-drive car, so the phone mirrors the CarPlay dock. */
  rightHandDrive: boolean
  /** Explicit L2 receiver fault injection. Absent in normal receiver mode. */
  testBench?: {
    crashOnPostRecordIapLink?: boolean
    crashOnTunnelType130?: boolean
    omitSetupViewAreas?: boolean
  }
  /** Read-only stage observations are emitted only when a versioned bench scenario is active. */
  benchScenario?: boolean
  benchGeneration?: number
  benchFault?: (transport: string, direction: 'in' | 'out', generation: number, payload: Buffer, forward: (payload: Buffer) => void | Promise<void>, messageId?: string | number, path?: string) => Promise<boolean> | void
  /** Current host day/night appearance, advertised in /info as well as live updates. */
}

/** One CarPlay homescreen icon variant (PNG bytes at a given pixel size). */
export interface CpIcon {
  widthPixels: number
  heightPixels: number
  data: Buffer
}
