import React from 'react';
import { StyleSheet, View } from 'react-native';

import { EmptyState } from '../components/EmptyState';
import { theme } from '../theme';

export function SettingsScreen() {
  return (
    <View style={styles.screen}>
      <EmptyState
        icon="settings-outline"
        badgeLabel="Device & Identity"
        title="Settings Not Configured"
        description="Callsign, device identity keys, audio codec preferences, and diagnostics controls will be added in upcoming milestones."
        accent="cyan"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.background,
    justifyContent: 'center',
  },
});
