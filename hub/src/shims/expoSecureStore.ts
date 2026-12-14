// Node stand-in for expo-secure-store. The hub never uses the app's singleton identity service
// (it builds its own over hub/src/secretFile.ts); these exist so src/services modules load.
function unavailable(): never {
  throw new Error('expo-secure-store is not available in the hub');
}

export async function getItemAsync(): Promise<string | null> {
  return unavailable();
}

export async function setItemAsync(): Promise<void> {
  unavailable();
}

export async function deleteItemAsync(): Promise<void> {
  unavailable();
}
