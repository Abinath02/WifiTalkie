import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { theme } from '../theme';

type IoniconName = React.ComponentProps<typeof Ionicons>['name'];

interface EmptyStateProps {
  icon: IoniconName;
  title: string;
  description: string;
  badgeLabel?: string;
  accent?: 'cyan' | 'emerald' | 'amber' | 'sos';
  children?: React.ReactNode;
}

const ACCENT_MAP = {
  cyan: {
    fg: theme.colors.accentCyan,
    bg: theme.colors.accentCyanDim,
  },
  emerald: {
    fg: theme.colors.accentEmerald,
    bg: theme.colors.accentEmeraldDim,
  },
  amber: {
    fg: theme.colors.warningAmber,
    bg: theme.colors.warningAmberDim,
  },
  sos: {
    fg: theme.colors.dangerSos,
    bg: theme.colors.dangerSosDim,
  },
} as const;

export function EmptyState({
  icon,
  title,
  description,
  badgeLabel,
  accent = 'cyan',
  children,
}: EmptyStateProps) {
  const palette = ACCENT_MAP[accent];

  return (
    <View style={styles.container}>
      <View style={[styles.iconWrap, { backgroundColor: palette.bg, borderColor: palette.fg }]}>
        <Ionicons name={icon} size={32} color={palette.fg} />
      </View>

      {badgeLabel ? (
        <View style={[styles.badge, { backgroundColor: palette.bg }]}>
          <Text style={[styles.badgeText, { color: palette.fg }]}>{badgeLabel}</Text>
        </View>
      ) : null}

      <Text style={styles.title}>{title}</Text>
      <Text style={styles.description}>{description}</Text>

      {children ? <View style={styles.actions}>{children}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.xl,
  },
  iconWrap: {
    width: 68,
    height: 68,
    borderRadius: theme.radii.lg,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: theme.spacing.md,
  },
  badge: {
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: theme.spacing.xxs,
    borderRadius: theme.radii.pill,
    marginBottom: theme.spacing.sm,
  },
  badgeText: {
    ...theme.typography.mono,
    textTransform: 'uppercase',
  },
  title: {
    ...theme.typography.title,
    color: theme.colors.textPrimary,
    textAlign: 'center',
    marginBottom: theme.spacing.xs,
  },
  description: {
    ...theme.typography.body,
    color: theme.colors.textSecondary,
    textAlign: 'center',
    maxWidth: 320,
  },
  actions: {
    width: '100%',
    marginTop: theme.spacing.lg,
    alignItems: 'center',
  },
});
