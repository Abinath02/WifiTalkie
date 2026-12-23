import React, { useState } from 'react';
import { Ionicons } from '@expo/vector-icons';
import {
  Alert,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { defaultSetup, fieldProfile, type FieldSetup } from '../../core/fields';
import { useFieldStore } from '../../state/useFieldStore';
import { SETUP_STEPS, setupPage, setupSummary } from '../components/setupView';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

type IoniconName = React.ComponentProps<typeof Ionicons>['name'];

/**
 * First-time questions (ADR-061): one question per page, an answer moves on. The app then starts
 * with the guide and the settings that fit. Can be skipped, and opened again from the Guide.
 */
export function SetupScreen() {
  const stored = useFieldStore((s) => s.setup);
  const finish = useFieldStore((s) => s.finish);
  const skip = useFieldStore((s) => s.skip);
  const suggested = useFieldStore((s) => s.suggested);
  // The admin already chose the field of this account: start with the job.
  const [setup, setSetup] = useState<FieldSetup | null>(
    suggested === null ? stored : defaultSetup(suggested)
  );
  const [index, setIndex] = useState(suggested === null ? 0 : 1);
  const step = SETUP_STEPS[index];
  const profile = setup === null ? null : fieldProfile(setup.fieldId);
  const accent = profile?.accent ?? { fg: colors.accentCyan, dim: colors.accentCyanDim };

  React.useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (index === 0) {
        if (stored === null) return false;
        skip();
        return true;
      }
      setIndex(index - 1);
      return true;
    });
    return () => sub.remove();
  }, [index, stored, skip]);

  const onStart = async () => {
    if (setup === null) return;
    const failed = await finish(setup);
    if (failed.length > 0) {
      Alert.alert(
        'Not everything was saved',
        `Could not set: ${failed.join(', ')}. You can set it in Settings.`
      );
    }
  };

  return (
    <SafeAreaView style={styles.root} testID="setup-screen">
      <View style={styles.top}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          disabled={index === 0}
          hitSlop={12}
          onPress={() => setIndex(index - 1)}
          style={index === 0 ? styles.hidden : null}
          testID="setup-back"
        >
          <Ionicons name="chevron-back" size={26} color={colors.textPrimary} />
        </Pressable>
        <View style={styles.dots}>
          {SETUP_STEPS.map((s, i) => (
            <View
              key={s}
              style={[styles.dot, { backgroundColor: i <= index ? accent.fg : colors.border }]}
            />
          ))}
        </View>
        <Pressable accessibilityRole="button" hitSlop={12} onPress={skip} testID="setup-skip">
          <Text style={styles.skip}>{stored === null ? 'Skip' : 'Close'}</Text>
        </Pressable>
      </View>

      {step === 'ready' && setup !== null && profile !== null ? (
        <ScrollView contentContainerStyle={styles.content} key="ready">
          <View style={[styles.badge, { backgroundColor: accent.dim }]}>
            <Ionicons name={profile.icon as IoniconName} size={48} color={accent.fg} />
          </View>
          <Text style={styles.title}>Your WifiTalkie is ready</Text>
          {setupSummary(setup, Platform.OS === 'android').map((line) => (
            <View key={line.text} style={styles.sumRow}>
              <Ionicons
                name={line.on ? 'checkmark-circle' : 'remove-circle-outline'}
                size={20}
                color={line.on ? accent.fg : colors.textMuted}
              />
              <Text style={styles.sumText}>{line.text}</Text>
            </View>
          ))}
          <View style={styles.switchRow}>
            <Text style={styles.sumText}>Large talk button (gloves)</Text>
            <Switch
              accessibilityLabel="Large talk button"
              value={setup.bigButtons}
              onValueChange={(bigButtons) => setSetup({ ...setup, bigButtons })}
              trackColor={{ false: colors.border, true: accent.dim }}
              thumbColor={setup.bigButtons ? accent.fg : colors.textMuted}
              testID="setup-big"
            />
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => void onStart()}
            style={({ pressed }) => [
              styles.start,
              { backgroundColor: accent.fg },
              pressed && styles.pressed,
            ]}
            testID="setup-start"
          >
            <Text style={styles.startText}>Start</Text>
          </Pressable>
        </ScrollView>
      ) : (
        <Question
          key={step}
          step={step === 'ready' ? 'field' : step}
          setup={setup}
          accent={accent}
          onAnswer={(next) => {
            setSetup(next);
            setIndex(index + 1);
          }}
        />
      )}
    </SafeAreaView>
  );
}

function Question(props: {
  step: Parameters<typeof setupPage>[0];
  setup: FieldSetup | null;
  accent: { fg: string; dim: string };
  onAnswer: (next: FieldSetup) => void;
}) {
  const { step, setup, accent, onAnswer } = props;
  const page = setupPage(step, setup);
  const grid = step === 'field';
  return (
    <ScrollView contentContainerStyle={styles.content} testID={`setup-page-${step}`}>
      <Text style={styles.title}>{page.title}</Text>
      <Text style={styles.hint}>{page.hint}</Text>
      <View style={grid ? styles.grid : null}>
        {page.options.map((o) => (
          <Pressable
            key={o.id}
            accessibilityRole="button"
            accessibilityState={{ selected: o.selected }}
            onPress={() => onAnswer(o.next)}
            style={({ pressed }) => [
              grid ? styles.tile : styles.option,
              o.selected && { borderColor: accent.fg, backgroundColor: accent.dim },
              pressed && styles.pressed,
            ]}
            testID={`setup-${step}-${o.id}`}
          >
            <Ionicons
              name={o.icon as IoniconName}
              size={grid ? 30 : 26}
              color={
                grid
                  ? fieldProfile(o.next.fieldId).accent.fg
                  : o.selected
                    ? accent.fg
                    : colors.textSecondary
              }
            />
            <View style={grid ? null : styles.optionText}>
              <Text style={styles.optionTitle}>{o.title}</Text>
              <Text style={styles.optionDesc}>{o.text}</Text>
              {o.suggested ? (
                <Text style={[styles.suggested, { color: accent.fg }]}>Usual for this work</Text>
              ) : null}
            </View>
          </Pressable>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  hidden: { opacity: 0 },
  dots: { flexDirection: 'row', gap: spacing.xxs },
  dot: { width: 22, height: 4, borderRadius: radii.pill },
  skip: { ...typography.body, color: colors.textSecondary },
  content: { padding: spacing.md, paddingBottom: spacing.xxl },
  title: { ...typography.title, fontSize: 26, lineHeight: 33, color: colors.textPrimary },
  hint: {
    ...typography.body,
    color: colors.textSecondary,
    marginTop: spacing.xs,
    marginBottom: spacing.lg,
  },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  tile: {
    flexGrow: 1,
    flexBasis: '45%',
    minHeight: 128,
    gap: spacing.xs,
    padding: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 84,
    marginBottom: spacing.sm,
    padding: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  optionText: { flex: 1 },
  optionTitle: { ...typography.heading, color: colors.textPrimary },
  optionDesc: { ...typography.caption, color: colors.textSecondary, marginTop: 2 },
  suggested: { ...typography.caption, marginTop: spacing.xxs },
  badge: {
    width: 96,
    height: 96,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    marginVertical: spacing.lg,
  },
  sumRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.md },
  sumText: { ...typography.body, color: colors.textPrimary, flex: 1 },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: spacing.lg,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  start: {
    marginTop: spacing.xl,
    borderRadius: radii.pill,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  startText: { ...typography.heading, color: colors.textInverse },
  pressed: { opacity: 0.8 },
});
