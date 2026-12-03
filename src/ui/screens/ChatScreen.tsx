import React from 'react';
import { StyleSheet, View } from 'react-native';

import { EmptyState } from '../components/EmptyState';
import { theme } from '../theme';

export function ChatScreen() {
  return (
    <View style={styles.screen}>
      <EmptyState
        icon="chatbubbles-outline"
        badgeLabel="Peer Sync"
        title="No Messages Yet"
        description="Direct team text messages and local file transfers over Wi-Fi will appear here once room sync is implemented."
        accent="emerald"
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
