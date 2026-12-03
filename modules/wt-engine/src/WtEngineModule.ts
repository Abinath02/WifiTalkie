import { NativeModule, requireOptionalNativeModule } from 'expo-modules-core';

import type { WtEngineModuleEvents } from './WtEngine.types';

declare class WtEngineNativeModule extends NativeModule<WtEngineModuleEvents> {
  ping(): string;
}

export default requireOptionalNativeModule<WtEngineNativeModule>('WtEngine');
