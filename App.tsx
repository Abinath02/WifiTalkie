import React, { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { startLinkServices } from './src/services/linkSyncInstance';
import { startMapServices } from './src/services/mapService';
import { startPhoneConsole } from './src/services/phoneConsoleInstance';
import { useFieldStore } from './src/state/useFieldStore';
import { AppNavigator } from './src/ui/navigation/AppNavigator';
import { SetupScreen } from './src/ui/screens/SetupScreen';
import { theme } from './src/ui/theme';

export default function App() {
  const loaded = useFieldStore((s) => s.loaded);
  const asking = useFieldStore((s) => s.asking);
  const firstRun = useFieldStore((s) => s.firstRun);
  const load = useFieldStore((s) => s.load);

  // Sync, key delivery and SOS alarms run for the whole app, also during the first questions.
  useEffect(() => startLinkServices(), []);
  useEffect(() => startMapServices(), []);
  useEffect(() => startPhoneConsole(), []);
  useEffect(() => void load(), [load]);

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {!loaded ? (
        <View style={{ flex: 1, backgroundColor: theme.colors.background }} />
      ) : (
        <>
          {firstRun ? null : <AppNavigator />}
          {asking ? (
            // Over the app, so that closing it leads back to the same screen.
            <View style={StyleSheet.absoluteFill}>
              <SetupScreen />
            </View>
          ) : null}
        </>
      )}
    </SafeAreaProvider>
  );
}
