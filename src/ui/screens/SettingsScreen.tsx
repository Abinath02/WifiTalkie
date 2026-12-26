import React, { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AccountCard } from '../components/AccountCard';
import { BlackboxSettings } from '../components/BlackboxSettings';
import { EtiquetteGuide } from '../components/EtiquetteGuide';
import { HubBridgeSettings } from '../components/HubBridgeSettings';
import { KeyboardSpace } from '../components/KeyboardSpace';
import { PhoneConsoleSettings } from '../components/PhoneConsoleSettings';
import { PowerSaverSettings } from '../components/PowerSaverSettings';
import { FileStorageSettings } from '../components/FileStorageSettings';
import { PttSoundSettings } from '../components/PttSoundSettings';
import { VoiceSettings } from '../components/VoiceSettings';
import { SafetySettings } from '../components/SafetySettings';
import { TeamSetupCard } from '../components/TeamSetupCard';
import { useFieldStore } from '../../state/useFieldStore';
import { theme } from '../theme';
import { ChatDebugScreen } from './ChatDebugScreen';
import { IdentityDebugScreen } from './IdentityDebugScreen';
import { SelfTestPanel } from './SelfTestPanel';

export function SettingsScreen() {
  const applied = useFieldStore((s) => s.applied);
  const [debugOpen, setDebugOpen] = useState(false);
  const [chatDebugOpen, setChatDebugOpen] = useState(false);
  const [releaseSelfTestOpen, setReleaseSelfTestOpen] = useState(false);

  return (
    <KeyboardSpace style={styles.screen}>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <AccountCard />
        <TeamSetupCard />
        <VoiceSettings />
        <PttSoundSettings />
        <SafetySettings key={`safety-${applied}`} />
        <BlackboxSettings />
        <FileStorageSettings />
        <PowerSaverSettings key={`power-${applied}`} />
        <HubBridgeSettings />
        <PhoneConsoleSettings />
        <EtiquetteGuide />

        {__DEV__ ? (
          <View style={styles.card}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardTitle}>Identity Debug & Self-Test</Text>
              <Text style={styles.devBadge}>DEV ONLY</Text>
            </View>
            <Text style={styles.cardDesc}>
              Manual copy/paste onboarding (create team, invite, join request, welcome, backup,
              wipe) and on-device Hermes crypto self-test.
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setDebugOpen(true)}
              style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>Open Identity Debug Screen</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setChatDebugOpen(true)}
              style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.secondaryBtnText}>Open Chat & Persistence Debug</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.card}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardTitle}>Crypto Self-Test</Text>
              <Text style={styles.releaseBadge}>DIAGNOSTICS</Text>
            </View>
            <Text style={styles.cardDesc}>
              Read-only verification of protocol/crypto vectors and Hermes timing benchmarks.
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setReleaseSelfTestOpen(true)}
              style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>Open Self-Test Benchmark</Text>
            </Pressable>
          </View>
        )}
      </ScrollView>

      {__DEV__ && (
        <Modal visible={debugOpen} animationType="slide" onRequestClose={() => setDebugOpen(false)}>
          <IdentityDebugScreen onClose={() => setDebugOpen(false)} />
        </Modal>
      )}

      {__DEV__ && (
        <Modal
          visible={chatDebugOpen}
          animationType="slide"
          onRequestClose={() => setChatDebugOpen(false)}
        >
          <ChatDebugScreen onClose={() => setChatDebugOpen(false)} />
        </Modal>
      )}

      {!__DEV__ && (
        <Modal
          visible={releaseSelfTestOpen}
          animationType="slide"
          onRequestClose={() => setReleaseSelfTestOpen(false)}
        >
          <SafeAreaView style={styles.modalRoot} edges={['top', 'bottom']}>
            <View style={styles.modalTopBar}>
              <Text style={styles.modalTitle}>Crypto Self-Test (Release)</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => setReleaseSelfTestOpen(false)}
                style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
              >
                <Text style={styles.closeBtnText}>Close</Text>
              </Pressable>
            </View>
            <ScrollView contentContainerStyle={styles.modalScroll}>
              <SelfTestPanel />
            </ScrollView>
          </SafeAreaView>
        </Modal>
      )}
    </KeyboardSpace>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.lg,
    gap: theme.spacing.lg,
  },
  card: {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.lg,
    padding: theme.spacing.md,
    gap: theme.spacing.sm,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  cardTitle: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
  },
  devBadge: {
    ...theme.typography.mono,
    color: theme.colors.warningAmber,
    backgroundColor: theme.colors.warningAmberDim,
    paddingHorizontal: theme.spacing.xs,
    paddingVertical: 2,
    borderRadius: theme.radii.sm,
  },
  releaseBadge: {
    ...theme.typography.mono,
    color: theme.colors.accentCyan,
    backgroundColor: theme.colors.accentCyanDim,
    paddingHorizontal: theme.spacing.xs,
    paddingVertical: 2,
    borderRadius: theme.radii.sm,
  },
  cardDesc: {
    ...theme.typography.caption,
    color: theme.colors.textSecondary,
  },
  primaryBtn: {
    backgroundColor: theme.colors.accentCyan,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.sm,
    alignItems: 'center',
  },
  primaryBtnText: {
    ...theme.typography.caption,
    color: theme.colors.textInverse,
    fontWeight: '700',
  },
  secondaryBtn: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.sm,
    alignItems: 'center',
  },
  secondaryBtnText: {
    ...theme.typography.caption,
    color: theme.colors.accentCyan,
    fontWeight: '700',
  },
  pressed: {
    opacity: 0.8,
  },
  modalRoot: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  modalTopBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: theme.colors.surface,
    borderBottomColor: theme.colors.border,
    borderBottomWidth: 1,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
  },
  modalTitle: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
  },
  closeBtn: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.sm,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 6,
  },
  closeBtnText: {
    ...theme.typography.caption,
    color: theme.colors.accentCyan,
    fontWeight: '700',
  },
  modalScroll: {
    padding: theme.spacing.md,
  },
});
