import { CameraView, useCameraPermissions } from 'expo-camera';
import React, { useRef, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { theme } from '../theme';
import { checkScannedCode, type QrCodeKind } from './qrView';

/**
 * Full-screen QR scanner for onboarding codes (ADR-040). Only the expected kind of code is
 * accepted; the code is then verified by the same path as a pasted one.
 */
export function QrScanner(props: {
  visible: boolean;
  expected: QrCodeKind;
  title: string;
  onScanned: (text: string) => void;
  onClose: () => void;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const [message, setMessage] = useState<string | null>(null);
  const doneRef = useRef(false);

  const onShow = () => {
    doneRef.current = false;
    setMessage(null);
    if (permission === null || (!permission.granted && permission.canAskAgain)) {
      void requestPermission();
    }
  };

  const onBarcode = (data: string) => {
    if (doneRef.current) return;
    const res = checkScannedCode(data, props.expected);
    if (res.ok) {
      doneRef.current = true;
      props.onScanned(res.text);
      props.onClose();
    } else {
      setMessage(res.message);
    }
  };

  const granted = permission?.granted === true;

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      onShow={onShow}
      onRequestClose={props.onClose}
    >
      <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
        <View style={styles.bar}>
          <Text style={styles.title}>{props.title}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={props.onClose}
            style={styles.close}
            testID="qr-scan-close"
          >
            <Text style={styles.closeText}>Close</Text>
          </Pressable>
        </View>
        {granted ? (
          <View style={styles.cameraWrap}>
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onBarcodeScanned={(r) => onBarcode(r.data)}
              testID="qr-scan-camera"
            />
            <View style={styles.frame} pointerEvents="none" />
          </View>
        ) : (
          <View style={styles.center}>
            <Text style={styles.text}>
              {permission !== null && !permission.canAskAgain
                ? 'Camera access is off for WifiTalkie. Turn it on in the phone settings, or paste the code instead.'
                : 'WifiTalkie needs the camera to scan the code.'}
            </Text>
            {permission === null || permission.canAskAgain ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void requestPermission()}
                style={styles.allow}
                testID="qr-scan-allow"
              >
                <Text style={styles.allowText}>Allow camera</Text>
              </Pressable>
            ) : null}
          </View>
        )}
        <Text style={styles.hint} testID="qr-scan-message">
          {message ?? 'Point the camera at the QR on the other phone.'}
        </Text>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.colors.background },
  bar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    borderBottomColor: theme.colors.border,
    borderBottomWidth: 1,
  },
  title: { ...theme.typography.heading, color: theme.colors.textPrimary },
  close: { paddingHorizontal: theme.spacing.sm, paddingVertical: theme.spacing.xxs },
  closeText: { ...theme.typography.body, color: theme.colors.accentCyan },
  cameraWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  frame: {
    width: '75%',
    aspectRatio: 1,
    borderColor: theme.colors.accentCyan,
    borderWidth: 3,
    borderRadius: theme.radii.lg,
  },
  center: { flex: 1, justifyContent: 'center', padding: theme.spacing.lg, gap: theme.spacing.md },
  text: { ...theme.typography.body, color: theme.colors.textSecondary, textAlign: 'center' },
  allow: {
    alignSelf: 'center',
    backgroundColor: theme.colors.accentCyan,
    borderRadius: theme.radii.pill,
    paddingVertical: theme.spacing.sm,
    paddingHorizontal: theme.spacing.xl,
  },
  allowText: { ...theme.typography.heading, color: theme.colors.textInverse },
  hint: {
    ...theme.typography.body,
    color: theme.colors.textSecondary,
    textAlign: 'center',
    padding: theme.spacing.md,
  },
});
