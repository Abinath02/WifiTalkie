// Node stand-in for expo-modules-core: there are no native modules in the hub.
export class NativeModule {}

export function requireOptionalNativeModule(): null {
  return null;
}

export function requireNativeModule(name: string): never {
  throw new Error(`Native module ${name} is not available in the hub`);
}
