import React from 'react';
import { StyleSheet, View } from 'react-native';

import { EmptyState } from '../components/EmptyState';
import { theme } from '../theme';

export function MembersScreen() {
  return (
    <View style={styles.screen}>
      <EmptyState
        icon="people-outline"
        badgeLabel="LAN Discovery"
        title="No Peers Discovered"
        description="Teammates on the same local Wi-Fi network or hotspot will appear here automatically with live talk-status indicators."
        accent="amber"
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
