import React, { useState } from 'react';
import {
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';

import { copyTextToClipboard, readTextFromClipboard } from '../../services/clipboard';
import { monoFont, theme } from '../theme';
import { QrCode } from './QrCode';
import { QrScanner } from './QrScanner';
import type { QrCodeKind } from './qrView';

const { colors, spacing, radii, typography } = theme;

/** Fields, buttons and code boxes shared by the team, login and admin forms. */
export function CodeBox({ label, code, testID }: { label: string; code: string; testID: string }) {
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(true);
  const { width } = useWindowDimensions();
  // Card + box padding on both sides; a bigger QR is easier for the other camera to read.
  const qrSize = Math.min(width - spacing.md * 6, 420);
  return (
    <View style={styles.codeBox} testID={testID}>
      <Text style={styles.label}>{label}</Text>
      {showQr ? (
        <>
          <Text style={styles.hint}>Let the other phone scan this, or copy / share the text.</Text>
          <QrCode text={code} size={qrSize} testID={`${testID}-qr`} />
        </>
      ) : null}
      <Text style={styles.code} numberOfLines={3} selectable>
        {code}
      </Text>
      <View style={styles.row}>
        <SmallButton
          label={showQr ? 'Hide QR' : 'Show QR'}
          onPress={() => setShowQr((v) => !v)}
          testID={`${testID}-qr-toggle`}
        />
        <SmallButton
          label={copied ? 'Copied' : 'Copy'}
          onPress={() => void copyTextToClipboard(code).then(() => setCopied(true))}
          testID={`${testID}-copy`}
        />
        <SmallButton
          label="Share"
          onPress={() => void Share.share({ message: code })}
          testID={`${testID}-share`}
        />
      </View>
    </View>
  );
}

export function PasteField(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  testID: string;
  /** Offers a QR scanner for this kind of code (ADR-040). */
  scanKind?: QrCodeKind;
}) {
  const [scanning, setScanning] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{props.label}</Text>
      <View style={styles.row}>
        <TextInput
          value={props.value}
          onChangeText={props.onChange}
          placeholder="WT…"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={[styles.input, styles.flex]}
          testID={props.testID}
        />
        <SmallButton
          label="Paste"
          onPress={() => void readTextFromClipboard().then((t) => props.onChange(t.trim()))}
          testID={`${props.testID}-paste`}
        />
        {props.scanKind ? (
          <SmallButton
            label="Scan"
            onPress={() => setScanning(true)}
            testID={`${props.testID}-scan`}
          />
        ) : null}
      </View>
      {props.scanKind ? (
        <QrScanner
          visible={scanning}
          expected={props.scanKind}
          title={`Scan ${props.label.toLowerCase()}`}
          onScanned={props.onChange}
          onClose={() => setScanning(false)}
        />
      ) : null}
    </View>
  );
}

export function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  testID: string;
  /** A username: no capitals or corrections from the keyboard. */
  plain?: boolean;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{props.label}</Text>
      <TextInput
        value={props.value}
        onChangeText={props.onChange}
        maxLength={32}
        autoCapitalize={props.plain ? 'none' : undefined}
        autoCorrect={props.plain ? false : undefined}
        placeholderTextColor={colors.textMuted}
        style={styles.input}
        testID={props.testID}
      />
    </View>
  );
}

export function PasswordField(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  testID: string;
  onSubmit?: () => void;
  /** Starts readable, for a password the admin has to pass on. */
  shown?: boolean;
}) {
  const [shown, setShown] = useState(props.shown === true);
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{props.label}</Text>
      <View style={styles.row}>
        <TextInput
          value={props.value}
          onChangeText={props.onChange}
          onSubmitEditing={props.onSubmit}
          secureTextEntry={!shown}
          maxLength={64}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          style={[styles.input, styles.flex, shown && styles.passwordShown]}
          testID={props.testID}
        />
        <SmallButton
          label={shown ? 'Hide' : 'Show'}
          onPress={() => setShown(!shown)}
          testID={`${props.testID}-show`}
        />
      </View>
    </View>
  );
}

export function PrimaryButton(props: {
  label: string;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.primary,
        props.disabled && styles.disabled,
        pressed && styles.pressed,
      ]}
      testID={props.testID}
    >
      <Text style={styles.primaryText}>{props.label}</Text>
    </Pressable>
  );
}

export function SmallButton(props: { label: string; onPress: () => void; testID: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => [styles.small, pressed && styles.pressed]}
      testID={props.testID}
    >
      <Text style={styles.smallText}>{props.label}</Text>
    </Pressable>
  );
}

export function SegmentButton(props: {
  label: string;
  active: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      style={[styles.segmentBtn, props.active && styles.segmentActive]}
      testID={props.testID}
    >
      <Text style={[styles.segmentText, props.active && styles.segmentTextActive]}>
        {props.label}
      </Text>
    </Pressable>
  );
}

export function LinkButton(props: { label: string; onPress: () => void; testID?: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={styles.link}
      testID={props.testID}
    >
      <Text style={styles.linkText}>{props.label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  label: { ...typography.body, fontSize: 13, color: colors.textSecondary, marginTop: spacing.xs },
  hint: { ...typography.body, fontSize: 13, color: colors.textMuted, marginTop: spacing.xs },
  code: {
    fontFamily: monoFont,
    fontSize: 12,
    color: colors.textSecondary,
    marginTop: spacing.xxs,
  },
  codeBox: {
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: spacing.xs },
  flex: { flex: 1 },
  field: { marginTop: spacing.xs },
  input: {
    ...typography.body,
    color: colors.textPrimary,
    backgroundColor: colors.background,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    marginTop: spacing.xxs,
  },
  primary: {
    backgroundColor: colors.accentCyan,
    borderRadius: radii.md,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  primaryText: { ...typography.heading, fontSize: 15, color: colors.textInverse },
  disabled: { opacity: 0.4 },
  pressed: { opacity: 0.8 },
  small: {
    borderColor: colors.accentCyan,
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  smallText: { color: colors.accentCyan, fontWeight: '600' },
  segmentBtn: {
    flex: 1,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingVertical: spacing.xs,
    alignItems: 'center',
  },
  segmentActive: { borderColor: colors.accentCyan, backgroundColor: colors.accentCyanDim },
  segmentText: { color: colors.textSecondary, fontWeight: '600' },
  segmentTextActive: { color: colors.textPrimary },
  link: { marginTop: spacing.md, alignSelf: 'flex-start' },
  linkText: { color: colors.accentCyan, textDecorationLine: 'underline' },
  passwordShown: { fontFamily: monoFont },
});
