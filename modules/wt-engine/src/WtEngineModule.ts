import { NativeModule, requireOptionalNativeModule } from 'expo-modules-core';

import type {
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
}

export default requireOptionalNativeModule<WtEngineNativeModule>('WtEngine');
