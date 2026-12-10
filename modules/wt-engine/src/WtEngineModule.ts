import { NativeModule, requireOptionalNativeModule } from 'expo-modules-core';

import type {
  DevCryptoCasesRequest,
  DevCryptoCasesResponse,
  DevPttDownParams,
  DevPttUpParams,
  DevSendFloorTestParams,
  EngineNetActionResult,
  EngineNetSnapshot,
  EngineStartOptions,
  EngineStartResult,
  EngineStatus,
  EngineStopResult,
  RemoveRoomKeyParams,
  SetLocalIdentityParams,
  SetRoomKeyParams,
  WtEngineModuleEvents,
} from './WtEngine.types';

declare class WtEngineNativeModule extends NativeModule<WtEngineModuleEvents> {
  ping(): string;
  getStatus(): EngineStatus;
  getNetSnapshot(): EngineNetSnapshot;
  start(options: EngineStartOptions | null): Promise<EngineStartResult>;
  stop(): Promise<EngineStopResult>;
  setLocalIdentity(params: SetLocalIdentityParams): Promise<EngineNetActionResult>;
  setRoomKey(params: SetRoomKeyParams): Promise<EngineNetActionResult>;
  removeRoomKey(params: RemoveRoomKeyParams): Promise<{ ok: true }>;
  startDiscovery(): Promise<EngineNetActionResult>;
  stopDiscovery(): Promise<{ ok: true }>;
  devPttDown(params: DevPttDownParams): Promise<EngineNetActionResult>;
  devPttUp(params: DevPttUpParams): Promise<EngineNetActionResult>;
  devSendFloorTest(params: DevSendFloorTestParams): Promise<EngineNetActionResult>;
  openBatterySettings(): boolean;
  devRunCryptoCases(request: DevCryptoCasesRequest): Promise<DevCryptoCasesResponse>;
}

export default requireOptionalNativeModule<WtEngineNativeModule>('WtEngine');
