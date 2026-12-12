import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { theme } from '../theme';
import { qrMatrix, rowRuns } from './qrView';

const QUIET_ZONE = 4;

/** Black-on-white QR for an onboarding code, drawn with plain views (no SVG dependency). */
export function QrCode({ text, size, testID }: { text: string; size: number; testID: string }) {
  const matrix = useMemo(() => qrMatrix(text), [text]);
  if (matrix === null) {
    return (
      <Text style={styles.tooLong} testID={`${testID}-too-long`}>
        This code is too long for a QR. Use Copy or Share.
      </Text>
    );
  }
  const module = Math.max(1, Math.floor(size / (matrix.size + QUIET_ZONE * 2)));
  return (
    <View
      style={[styles.box, { padding: module * QUIET_ZONE }]}
      accessibilityLabel="QR code"
      testID={testID}
    >
      {matrix.rows.map((row, y) => (
        <View key={y} style={[styles.row, { height: module }]}>
          {rowRuns(row).map((run, i) => (
            <View
              key={i}
              style={{
                width: run.length * module,
                height: module,
                backgroundColor: run.dark ? '#000000' : '#FFFFFF',
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    alignSelf: 'center',
    backgroundColor: '#FFFFFF',
    marginTop: theme.spacing.sm,
  },
  row: {
    flexDirection: 'row',
  },
  tooLong: {
    ...theme.typography.caption,
    color: theme.colors.warningAmber,
    marginTop: theme.spacing.xs,
  },
});
