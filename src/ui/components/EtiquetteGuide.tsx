import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { theme } from '../theme';
import { ETIQUETTE_TOPICS } from './etiquette';

const { colors, spacing, radii, typography } = theme;

/** Radio etiquette guide (ADR-041): one topic open at a time. */
export function EtiquetteGuide() {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <View style={styles.card} testID="etiquette-guide">
      <Text style={styles.title}>Radio etiquette</Text>
      <Text style={styles.desc}>How to talk on a shared channel so everyone is heard.</Text>
      {ETIQUETTE_TOPICS.map((topic) => {
        const isOpen = open === topic.id;
        return (
          <View key={topic.id} style={styles.topic}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: isOpen }}
              onPress={() => setOpen(isOpen ? null : topic.id)}
              style={styles.topicHeader}
              testID={`etiquette-${topic.id}`}
            >
              <Text style={styles.topicTitle} textBreakStrategy="simple">
                {topic.title}
              </Text>
              <Text style={styles.chevron}>{isOpen ? '−' : '+'}</Text>
            </Pressable>
            {isOpen
              ? topic.points.map((p, i) => (
                  <Text key={i} style={styles.point}>
                    {'•  '}
                    {p}
                  </Text>
                ))
              : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  title: { ...typography.heading, color: colors.textPrimary },
  desc: { ...typography.body, fontSize: 13, color: colors.textMuted, marginBottom: spacing.sm },
  topic: { borderTopColor: colors.borderSubtle, borderTopWidth: 1 },
  topicHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: spacing.sm,
  },
  topicTitle: {
    ...typography.body,
    color: colors.textPrimary,
    fontWeight: '600',
    flex: 1,
    marginRight: spacing.sm,
  },
  chevron: { ...typography.heading, color: colors.accentCyan },
  point: {
    ...typography.body,
    fontSize: 14,
    color: colors.textSecondary,
    marginBottom: spacing.xs,
    paddingLeft: spacing.xs,
  },
});
