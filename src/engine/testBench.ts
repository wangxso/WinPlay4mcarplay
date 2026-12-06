export type TestBenchProfileId = 'off' | 'carletter-mrkkoo' | 'vw3161-mfi' | 'wide-2560x1200' | 'chery-149' | 'mbux-main-screen'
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
  infoIdentity?: { model: string; manufacturer: string; sourceVersion: string }
  display?: { width: number; height: number; fps?: number; widthPhysicalMm?: number; heightPhysicalMm?: number }
  sourceCanvas?: { width: number; height: number }
  airplayVideo?: { width: number; height: number; fps: number; widthPhysicalMm?: number; heightPhysicalMm?: number }
  receiverCanvas?: { width: number; height: number; stretch: boolean }
  omitMainViewArea?: boolean
  omitSetupViewAreas?: boolean
  keepAliveSendStatsAsBody?: boolean
  strictMbux?: boolean
  disableAudioOutput?: boolean
  crashOnPostRecordIapLink?: boolean
  crashOnTunnelType130?: boolean
  rebootAfterRecordMs?: number
  mfiMode?: TestBenchMfiMode
}

export interface TestBenchOptions {
  mfi32SilentSeen?: boolean
  crashOnPostRecordIapLink?: boolean
  crashOnTunnelType130?: boolean
  strictMbux?: boolean
}

const winPlayIdentity = {
  name: 'WinPlay',
  model: 'WinPlay',
  manufacturer: 'Roylyl',
  sourceVersion: '950.7.1',
  accessoryVersion: '1.3.0'
}

export function createTestBenchPlan(
  profile: string | undefined,
  options: TestBenchOptions = {}
): TestBenchPlan {
  switch (profile) {
    case 'carletter-mrkkoo':
      return {
        id: 'carletter-mrkkoo',
        label: 'CarLetter / MRKOO',
        reference: '#223',
        identity: {
          name: 'Interface TSL_9859',
          model: 'CarPlay',
          manufacturer: 'CarLetter',
          sourceVersion: '475.8.2',
          accessoryVersion: '1.0'
        },
        display: { width: 1200, height: 1672, widthPhysicalMm: 216, heightPhysicalMm: 301 },
        disableAudioOutput: true,
        crashOnPostRecordIapLink: options.crashOnPostRecordIapLink !== false,
        crashOnTunnelType130: options.crashOnTunnelType130 !== false,
        rebootAfterRecordMs: 650
      }
    case 'vw3161-mfi':
      return {
        id: 'vw3161-mfi',
        label: 'Volkswagen ID MEB / VW3161',
        reference: '#230',
        identity: {
          name: 'Volkswagen ID',
          model: 'VW3161',
          manufacturer: 'Volkswagen',
          sourceVersion: winPlayIdentity.sourceVersion,
          accessoryVersion: winPlayIdentity.accessoryVersion
        },
        mfiMode: options.mfi32SilentSeen ? 'expect-20' : 'silence-32'
      }
    case 'wide-2560x1200':
      return {
        id: 'wide-2560x1200',
        label: 'Wide geometry 2560x1200',
        reference: '#127 / PR #129',
        identity: winPlayIdentity,
        display: { width: 2560, height: 1200 }
      }
    case 'chery-149':
      return {
        id: 'chery-149',
        label: 'Chery Tiggo',
        reference: '#149',
        // Keep the iAP2 / Bluetooth accessory identity on WinPlay. Only /info
        // receives the Chery model values below.
        identity: winPlayIdentity,
        infoIdentity: { manufacturer: 'CHERY', model: 'Tiggo', sourceVersion: '320.17.7' },
        sourceCanvas: { width: 1920, height: 720 },
        airplayVideo: {
          width: 1280,
          height: 720,
          fps: 30,
          widthPhysicalMm: 243,
          heightPhysicalMm: 91
        },
        receiverCanvas: { width: 1920, height: 720, stretch: true },
        omitMainViewArea: true,
        omitSetupViewAreas: true
      }
    case 'mbux-main-screen':
      return {
        id: 'mbux-main-screen',
        label: 'Mercedes MBUX main screen',
        reference: 'MBUX main-screen handoff / requestUI regression',
        // Keep WinPlay's iAP2 / Bluetooth accessory identity; only /info uses
        // Mercedes identity so mcarplay can select its MERCEDES_MB_E preset.
        identity: winPlayIdentity,
        infoIdentity: { manufacturer: 'Mercedes-Benz', model: 'MB_E-P-4', sourceVersion: '480.7.4' },
        keepAliveSendStatsAsBody: true,
        strictMbux: options.strictMbux !== false
      }
    default:
      return { id: 'off', label: 'Default WinPlay', reference: '', identity: winPlayIdentity }
  }
}
