import { NativeModule, requireOptionalNativeModule } from 'expo-modules-core';

import type {
  DevCryptoCasesRequest,
  DevCryptoCasesResponse,
  EngineStartOptions,
  EngineStartResult,
  EngineStatus,
  EngineStopResult,
  WtEngineModuleEvents,
} from './WtEngine.types';

declare class WtEngineNativeModule extends NativeModule<WtEngineModuleEvents> {
  ping(): string;
  getStatus(): EngineStatus;
  start(options: EngineStartOptions | null): Promise<EngineStartResult>;
  stop(): Promise<EngineStopResult>;
  openBatterySettings(): boolean;
  devRunCryptoCases(request: DevCryptoCasesRequest): Promise<DevCryptoCasesResponse>;
}

export default requireOptionalNativeModule<WtEngineNativeModule>('WtEngine');
