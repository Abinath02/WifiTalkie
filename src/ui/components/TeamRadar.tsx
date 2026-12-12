import React, { useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useEngineStore } from '../../state/useEngineStore';
import { useMembersStore } from '../../state/useMembersStore';
import { useSosStore } from '../../state/useSosStore';
import { colors, radii, spacing, typography } from '../theme';
import {
  blipPosition,
  radarBlips,
  radarSummary,
  RING_LABELS,
  RING_RADIUS,
  type RadarBlip,
  type RadarRing,
} from './radarView';

const MAX_SIZE = 280;
const BLIP = 14;
const LABEL_W = 84;

const RING_COLOR: Record<RadarRing, string> = {
  0: colors.accentEmerald,
  1: colors.warningAmber,
  2: colors.textMuted,
};

function blipColor(b: RadarBlip): string {
  if (b.sos) return colors.dangerSos;
  if (b.talking) return colors.accentCyan;
  return RING_COLOR[b.ring];
}

/**
 * Team radar (ADR-043): who is reachable right now. Rings show link state, not distance.
 * A talking teammate is cyan, one with an active SOS red.
 */
export function TeamRadar() {
  const members = useMembersStore((s) => s.members);
  const peers = useEngineStore((s) => s.netSnapshot.peers);
  const floors = useEngineStore((s) => s.netSnapshot.floors);
  const online = useEngineStore((s) => s.state === 'RUNNING');
  const alerts = useSosStore((s) => s.alerts);
  const [width, setWidth] = useState(0);

  const blips = useMemo(
    () =>
      radarBlips({
        members,
        peers: online ? peers : [],
        floors: online ? floors : [],
        sosPeerIds: new Set(alerts.map((a) => a.authorPeerId.toLowerCase())),
      }),
    [members, peers, floors, online, alerts]
  );

  const size = Math.min(MAX_SIZE, Math.max(0, width));

  return (
    <View style={styles.card} testID="radar-card">
      <View style={styles.header}>
        <Text style={styles.title}>Team radar</Text>
        <Text style={styles.summary} testID="radar-summary">
          {online ? radarSummary(blips) : 'Go online to see your team'}
        </Text>
      </View>

      <View style={styles.stage} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
        {size > 0 ? (
          <View style={{ width: size, height: size }}>
            {([2, 1, 0] as RadarRing[]).map((ring) => {
              const d = size * RING_RADIUS[ring];
              return (
                <View
                  key={ring}
                  style={[
                    styles.ring,
                    {
                      width: d,
                      height: d,
                      left: (size - d) / 2,
                      top: (size - d) / 2,
                      borderRadius: d / 2,
                    },
                  ]}
                />
              );
            })}
            <View
              style={[styles.self, { left: size / 2 - BLIP / 2, top: size / 2 - BLIP / 2 }]}
              accessibilityLabel="You"
            />
            {blips.map((b) => {
              const { x, y } = blipPosition(b, size);
              const color = blipColor(b);
              return (
                <View
                  key={b.peerIdHex}
                  style={[styles.blipWrap, { left: x - LABEL_W / 2, top: y - BLIP / 2 }]}
                  accessibilityLabel={`${b.name}: ${RING_LABELS[b.ring]}${b.talking ? ', talking' : ''}${b.sos ? ', SOS' : ''}`}
                  testID={`radar-blip-${b.peerIdHex.slice(0, 8)}`}
                >
                  <View
                    style={[
                      styles.blip,
                      { backgroundColor: color },
                      (b.talking || b.sos) && { borderColor: color, ...styles.blipHalo },
                    ]}
                  />
                  <Text style={styles.blipLabel} numberOfLines={1}>
                    {b.name}
                  </Text>
                </View>
              );
            })}
          </View>
        ) : null}
      </View>

      <View style={styles.legend}>
        {([0, 1, 2] as RadarRing[]).map((ring) => (
          <View key={ring} style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: RING_COLOR[ring] }]} />
            <Text style={styles.legendText}>{RING_LABELS[ring]}</Text>
          </View>
        ))}
        <View style={styles.legendItem}>
          <View style={[styles.legendDot, { backgroundColor: colors.accentCyan }]} />
          <Text style={styles.legendText}>Talking</Text>
        </View>
      </View>
      <Text style={styles.note}>Rings show the link, not distance.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md,
    marginBottom: spacing.lg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing.sm,
    marginBottom: spacing.sm,
  },
  title: {
    ...typography.heading,
    fontSize: 16,
    color: colors.textPrimary,
  },
  summary: {
    ...typography.body,
    fontSize: 12,
    color: colors.textSecondary,
    flexShrink: 1,
    textAlign: 'right',
  },
  stage: {
    alignSelf: 'stretch',
    alignItems: 'center',
  },
  ring: {
    position: 'absolute',
    borderWidth: 1,
    borderColor: colors.border,
  },
  self: {
    position: 'absolute',
    width: BLIP,
    height: BLIP,
    borderRadius: BLIP / 2,
    backgroundColor: colors.accentCyan,
  },
  blipWrap: {
    position: 'absolute',
    width: LABEL_W,
    alignItems: 'center',
  },
  blip: {
    width: BLIP,
    height: BLIP,
    borderRadius: BLIP / 2,
  },
  blipHalo: {
    borderWidth: 3,
    width: BLIP + 6,
    height: BLIP + 6,
    borderRadius: (BLIP + 6) / 2,
    marginTop: -3,
  },
  blipLabel: {
    ...typography.body,
    fontSize: 11,
    color: colors.textSecondary,
    marginTop: 2,
    maxWidth: LABEL_W,
  },
  legend: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  legendDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  legendText: {
    ...typography.body,
    fontSize: 11,
    color: colors.textMuted,
  },
  note: {
    ...typography.body,
    fontSize: 11,
    color: colors.textMuted,
    textAlign: 'center',
    marginTop: spacing.xxs,
  },
});
