import React, { useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { SITE_LIMITS, type SiteInfo } from '../../core/fields';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { useFieldProfile, useFieldStore } from '../../state/useFieldStore';
import { theme } from '../theme';
import { telUrl } from './fieldView';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

type TextKey = 'emergencyPhone' | 'meetingPoint' | 'medical' | 'notes';

const ROWS: { key: TextKey; label: string; hint: string }[] = [
  {
    key: 'emergencyPhone',
    label: 'Emergency number',
    hint: 'For example 112, 119 or the site number',
  },
  { key: 'meetingPoint', label: 'Meeting point', hint: 'Where everyone goes after an alarm' },
  { key: 'medical', label: 'Hospital or first aider', hint: 'Name, place, phone' },
  { key: 'notes', label: 'Notes about this place', hint: 'Dangers, ways out, rules' },
];

/** What everyone on the site must know; a leader writes it, all phones keep it (ADR-061). */
export function SiteInfoCard() {
  const record = useFieldStore((s) => s.status.site);
  const profile = useFieldProfile();
  const actions = useFieldActions();
  const [draft, setDraft] = useState<SiteInfo | null>(null);
  const [minutes, setMinutes] = useState('');

  const edit = () => {
    const site = record?.site ?? {
      field: profile.id,
      emergencyPhone: '',
      meetingPoint: '',
      medical: '',
      notes: '',
      checkInMin: profile.checkInMin,
    };
    setDraft({ ...site, field: profile.id });
    setMinutes(site.checkInMin > 0 ? String(site.checkInMin) : '');
  };

  const save = async () => {
    if (draft === null) return;
    const checkInMin = /^\d+$/.test(minutes.trim()) ? Number(minutes.trim()) : 0;
    if (await actions.run(() => fieldWatcher.publishSite({ ...draft, checkInMin }))) setDraft(null);
  };

  const call = (text: string) => {
    const url = telUrl(text);
    if (url !== null) void Linking.openURL(url).catch(() => undefined);
  };

  return (
    <View style={styles.card} testID="site-card">
      <View style={styles.head}>
        <Text style={styles.title}>Site info</Text>
        {actions.canLead && draft === null ? (
          <Pressable accessibilityRole="button" hitSlop={10} onPress={edit} testID="site-edit">
            <Text style={styles.link}>{record === null ? 'Write' : 'Change'}</Text>
          </Pressable>
        ) : null}
      </View>

      {draft !== null ? (
        <View>
          {ROWS.map((r) => (
            <View key={r.key}>
              <Text style={styles.label}>{r.label}</Text>
              <TextInput
                style={[styles.input, r.key === 'notes' && styles.inputTall]}
                value={draft[r.key]}
                onChangeText={(t) => setDraft({ ...draft, [r.key]: t })}
                maxLength={SITE_LIMITS[r.key]}
                multiline={r.key === 'notes'}
                keyboardType={r.key === 'emergencyPhone' ? 'phone-pad' : 'default'}
                placeholder={r.hint}
                placeholderTextColor={colors.textMuted}
                testID={`site-input-${r.key}`}
              />
            </View>
          ))}
          <Text style={styles.label}>Check in every … minutes (empty = off)</Text>
          <TextInput
            style={styles.input}
            value={minutes}
            onChangeText={setMinutes}
            keyboardType="number-pad"
            maxLength={4}
            placeholder={profile.checkInMin > 0 ? `Usual here: ${profile.checkInMin}` : 'Off'}
            placeholderTextColor={colors.textMuted}
            testID="site-input-minutes"
          />
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setDraft(null)}
              style={styles.cancel}
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={actions.busy}
              onPress={() => void save()}
              style={({ pressed }) => [
                styles.save,
                { backgroundColor: profile.accent.fg },
                (pressed || actions.busy) && styles.pressed,
              ]}
              testID="site-save"
            >
              <Text style={styles.saveText}>Send to the team</Text>
            </Pressable>
          </View>
        </View>
      ) : record === null ? (
        <Text style={styles.text}>
          {actions.canLead
            ? 'Write the emergency number, the meeting point and the dangers here. Every teammate gets it and keeps it without a network.'
            : 'Your team leader can write the emergency number, the meeting point and the dangers here.'}
        </Text>
      ) : (
        <View>
          {ROWS.filter((r) => record.site[r.key].length > 0).map((r) => (
            <View key={r.key}>
              <Text style={styles.label}>{r.label}</Text>
              {r.key === 'emergencyPhone' && telUrl(record.site[r.key]) !== null ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => call(record.site[r.key])}
                  testID="site-call"
                >
                  <Text
                    style={[styles.value, styles.phone]}
                  >{`${record.site[r.key]}  ·  Call`}</Text>
                </Pressable>
              ) : (
                <Text style={styles.value} selectable>
                  {record.site[r.key]}
                </Text>
              )}
            </View>
          ))}
          {record.site.checkInMin > 0 ? (
            <Text style={styles.label}>{`Check in every ${record.site.checkInMin} minutes`}</Text>
          ) : null}
          <Text style={styles.by}>{`Written by ${record.by}`}</Text>
        </View>
      )}
      {actions.error ? <Text style={styles.error}>{actions.error}</Text> : null}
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
  },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { ...typography.heading, color: colors.textPrimary },
  link: { ...typography.heading, color: colors.accentCyan },
  text: { ...typography.body, color: colors.textSecondary, marginTop: spacing.xxs },
  label: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  value: { ...typography.body, color: colors.textPrimary },
  phone: { ...typography.title, color: colors.accentEmerald },
  by: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  input: {
    ...typography.body,
    color: colors.textPrimary,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    marginTop: spacing.xxs,
  },
  inputTall: { minHeight: 88, textAlignVertical: 'top' },
  actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.md },
  cancel: { padding: spacing.sm, justifyContent: 'center' },
  cancelText: { ...typography.body, color: colors.textSecondary },
  save: { flex: 1, borderRadius: radii.md, padding: spacing.sm, alignItems: 'center' },
  saveText: { ...typography.heading, color: colors.textInverse },
  pressed: { opacity: 0.7 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
});
