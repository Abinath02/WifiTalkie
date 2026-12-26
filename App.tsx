import React, { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { startLinkServices } from './src/services/linkSyncInstance';
import { startMapServices } from './src/services/mapService';
import { startPhoneConsole } from './src/services/phoneConsoleInstance';
import { startAccounts, useAccountStore } from './src/state/useAccountStore';
import { startEngineEvents } from './src/state/useEngineStore';
import { useFieldStore } from './src/state/useFieldStore';
import { EvacuationAlert } from './src/ui/components/EvacuationCards';
import { AppNavigator } from './src/ui/navigation/AppNavigator';
import { AdminScreen } from './src/ui/screens/AdminScreen';
import { LoginScreen } from './src/ui/screens/LoginScreen';
import { SetupScreen } from './src/ui/screens/SetupScreen';
import { theme } from './src/ui/theme';

let servicesStarted = false;

/**
 * Once per process and never stopped: when the app is swiped away, Android takes the screen, but
 * the engine and this code stay online (ADR-072). The next screen finds them running.
 */
function startServices(): void {
  if (servicesStarted) return;
  servicesStarted = true;
  startEngineEvents();
  startLinkServices();
  startMapServices();
  startPhoneConsole();
  startAccounts();
}

export default function App() {
  const loaded = useFieldStore((s) => s.loaded);
  const asking = useFieldStore((s) => s.asking);
  const firstRun = useFieldStore((s) => s.firstRun);
  const load = useFieldStore((s) => s.load);
  const gate = useAccountStore((s) => s.gate);
  const loadLogin = useAccountStore((s) => s.load);
  const adminOpen = useAccountStore((s) => s.adminOpen);

  // Links, sync, key delivery and SOS alarms run for the whole app, also on the login page.
  useEffect(startServices, []);
  useEffect(() => void load(), [load]);
  useEffect(() => void loadLogin(), [loadLogin]);

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {!loaded || gate === 'loading' ? (
        <View style={{ flex: 1, backgroundColor: theme.colors.background }} />
      ) : gate === 'login' ? (
        <LoginScreen />
      ) : (
        <>
          {firstRun ? null : (
            // A screen reader must not read the app behind an open page.
            <View
              style={{ flex: 1 }}
              accessibilityElementsHidden={adminOpen || asking}
              importantForAccessibility={adminOpen || asking ? 'no-hide-descendants' : 'auto'}
            >
              <AppNavigator />
            </View>
          )}
          {adminOpen ? (
            <View style={StyleSheet.absoluteFill}>
              <AdminScreen />
            </View>
          ) : null}
          {asking ? (
            // Over the app, so that closing it leads back to the same screen.
            <View style={StyleSheet.absoluteFill}>
              <SetupScreen />
            </View>
          ) : null}
        </>
      )}
      {/* Also over the login page, where SOS works too. */}
      {loaded && gate !== 'loading' ? <EvacuationAlert /> : null}
    </SafeAreaProvider>
  );
}
