// Node stand-in for expo-sqlite. The hub opens its chat database with node:sqlite
// (src/data/testing/nodeSqliteAdapter.ts); these exist so src/services/expoSql.ts loads.
function unavailable(): never {
  throw new Error('expo-sqlite is not available in the hub');
}

export async function openDatabaseAsync(): Promise<never> {
  return unavailable();
}

export async function deleteDatabaseAsync(): Promise<void> {
  unavailable();
}
