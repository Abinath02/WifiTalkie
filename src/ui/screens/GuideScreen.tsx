import React, { useState } from 'react';
import { Ionicons } from '@expo/vector-icons';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  COMMON_LIMITS,
  FIRST_AID_NOTE,
  checklistText,
  checklistToday,
  fieldProfile,
  localDay,
  orderedFirstAid,
  type FieldProfile,
  type FirstAidCard,
  type GuideTopic,
} from '../../core/fields';
import { useChatStore } from '../../state/useChatStore';
import { useFieldProfile, useFieldStore } from '../../state/useFieldStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { CasualtyCard } from '../components/CasualtyCard';
import { DangerCard } from '../components/DangerCard';
import { EvacuateCard } from '../components/EvacuationCards';
import { FieldTools } from '../components/FieldTools';
import { HeadcountCard } from '../components/HeadcountCard';
import { JobCard } from '../components/JobCard';
import { KeyboardSpace } from '../components/KeyboardSpace';
import { ShiftReportCard } from '../components/ShiftReportCard';
import { SiteInfoCard } from '../components/SiteInfoCard';
import { SosLight } from '../components/SosLight';
import { SupplyCard } from '../components/SupplyCard';
import { TripBoardCard } from '../components/TripBoardCard';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

type IoniconName = React.ComponentProps<typeof Ionicons>['name'];
type Section = 'today' | 'tools' | 'aid' | 'survive' | 'notes';

const SECTIONS: { id: Section; label: string }[] = [
  { id: 'today', label: 'Today' },
  { id: 'tools', label: 'Tools' },
  { id: 'aid', label: 'First aid' },
  { id: 'survive', label: 'Survive' },
  { id: 'notes', label: 'Notes' },
];

/** The field guide (ADR-061): works without any network. */
export function GuideScreen() {
  const profile = useFieldProfile();
  const askAgain = useFieldStore((s) => s.askAgain);
  const teamField = useFieldStore((s) => s.status.site?.site.field ?? null);
  const [section, setSection] = useState<Section>('today');
  const [light, setLight] = useState(false);
  const { fg, dim } = profile.accent;

  return (
    <KeyboardSpace style={styles.screen}>
      <View style={styles.header}>
        <View style={[styles.icon, { backgroundColor: dim }]}>
          <Ionicons name={profile.icon as IoniconName} size={26} color={fg} />
        </View>
        <View style={styles.flex}>
          <Text style={styles.name} testID="guide-field-name">
            {profile.name}
          </Text>
          <Text style={styles.tagline}>{profile.tagline}</Text>
        </View>
        <Pressable accessibilityRole="button" hitSlop={10} onPress={askAgain} testID="guide-change">
          <Text style={[styles.change, { color: fg }]}>Change</Text>
        </Pressable>
      </View>

      <View style={styles.segments}>
        {SECTIONS.map((s) => {
          const on = s.id === section;
          return (
            <Pressable
              key={s.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              onPress={() => setSection(s.id)}
              style={[styles.segment, on && { backgroundColor: fg }]}
              testID={`guide-tab-${s.id}`}
            >
              <Text
                style={[styles.segmentText, on && styles.segmentTextOn]}
                numberOfLines={1}
                adjustsFontSizeToFit
              >
                {s.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <ScrollView
        key={section}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        {section === 'today' ? (
          <>
            {teamField !== null && teamField !== profile.id ? (
              <Pressable accessibilityRole="button" onPress={askAgain} style={styles.card}>
                <Text style={styles.body}>
                  {`Your team works in: ${fieldProfile(teamField).name}. Tap to change your guide.`}
                </Text>
              </Pressable>
            ) : null}
            <CasualtyCard onlyOpen />
            <HeadcountCard />
            <EvacuateCard />
            <DangerCard />
            <JobCard />
            <SupplyCard />
            <TripBoardCard />
            <SiteInfoCard />
            <Checklist profile={profile} />
            <ShiftReportCard />
          </>
        ) : null}

        {section === 'tools' ? <FieldTools /> : null}

        {section === 'aid' ? (
          <>
            <CasualtyCard />
            <FirstAidList />
          </>
        ) : null}

        {section === 'survive' ? (
          <>
            <Pressable
              accessibilityRole="button"
              onPress={() => setLight(true)}
              style={({ pressed }) => [styles.lightBtn, pressed && styles.pressed]}
              testID="guide-sos-light"
            >
              <Ionicons name="flash" size={22} color={colors.textInverse} />
              <Text style={styles.lightText}>SOS light</Text>
            </Pressable>
            <Text style={styles.note}>
              The screen flashes SOS. Set the screen to its brightest. It uses a lot of battery.
            </Text>
            {profile.survival.map((t) => (
              <Topic key={t.id} topic={t} accent={fg} />
            ))}
          </>
        ) : null}

        {section === 'notes' ? (
          <>
            {profile.notes.map((t) => (
              <Topic key={t.id} topic={t} accent={fg} />
            ))}
            <Topic
              topic={{
                id: 'wifi',
                title: 'What Wi-Fi can do here',
                points: [...profile.wifi, ...COMMON_LIMITS],
              }}
              accent={fg}
            />
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Who does what</Text>
              {profile.actors.map((a) => (
                <View key={a.id} style={styles.actor}>
                  <Text style={styles.body}>
                    <Text style={styles.strong}>{a.name}</Text>
                    {`: ${a.does}`}
                  </Text>
                  <Text style={styles.meta}>{`Team role: ${a.role}`}</Text>
                </View>
              ))}
            </View>
          </>
        ) : null}
      </ScrollView>
      <SosLight visible={light} onClose={() => setLight(false)} />
    </KeyboardSpace>
  );
}

/** The first aid cards in the order of the field; the login page shows them too. */
export function FirstAidList() {
  const profile = useFieldProfile();
  return (
    <View style={styles.list}>
      <Text style={styles.note}>{FIRST_AID_NOTE}</Text>
      {orderedFirstAid(profile.firstAid).map((c) => (
        <AidCard key={c.id} card={c} accent={profile.accent.fg} />
      ))}
    </View>
  );
}

function Topic({ topic, accent }: { topic: GuideTopic; accent: string }) {
  return (
    <View style={styles.card} testID={`topic-${topic.id}`}>
      <Text style={styles.cardTitle}>{topic.title}</Text>
      {topic.points.map((p) => (
        <Bullet key={p} text={p} color={accent} />
      ))}
    </View>
  );
}

function Bullet({ text, color, mark = '•' }: { text: string; color: string; mark?: string }) {
  return (
    <View style={styles.bullet}>
      <Text style={[styles.mark, { color }]}>{mark}</Text>
      <Text style={[styles.body, styles.flex]}>{text}</Text>
    </View>
  );
}

function AidCard({ card, accent }: { card: FirstAidCard; accent: string }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.card}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={styles.aidHead}
        testID={`aid-${card.id}`}
      >
        <Text style={[styles.cardTitle, styles.flex]}>{card.title}</Text>
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={22} color={accent} />
      </Pressable>
      {open ? (
        <View>
          <Text style={styles.meta}>How you see it</Text>
          {card.signs.map((s) => (
            <Bullet key={s} text={s} color={colors.textMuted} />
          ))}
          <Text style={[styles.meta, styles.gap]}>What to do</Text>
          {card.steps.map((s, i) => (
            <Bullet key={s} text={s} color={accent} mark={`${i + 1}.`} />
          ))}
          <Text style={[styles.meta, styles.gap]}>Careful</Text>
          {card.donts.map((s) => (
            <Bullet key={s} text={s} color={colors.dangerSos} mark="✕" />
          ))}
          <Pressable
            accessibilityRole="link"
            onPress={() => void Linking.openURL(card.url).catch(() => undefined)}
          >
            <Text style={styles.source}>{`Source: ${card.source}`}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function Checklist({ profile }: { profile: FieldProfile }) {
  const raw = useFieldStore((s) => s.checklist);
  const toggle = useFieldStore((s) => s.toggleCheck);
  const clear = useFieldStore((s) => s.clearChecklist);
  const sendText = useChatStore((s) => s.sendText);
  const hasTeam = useIdentityStore(
    (s) => s.publicState !== null && s.publicState.status !== 'none'
  );
  const [sent, setSent] = useState<string | null>(null);
  const [day] = useState(() => localDay(Date.now()));
  const { done } = checklistToday(raw, profile.id, day);

  const share = async () => {
    setSent((await sendText(checklistText(profile, done))) ? 'Sent to the chat.' : 'Not sent.');
  };

  return (
    <View style={styles.card} testID="checklist-card">
      <View style={styles.aidHead}>
        <Text style={[styles.cardTitle, styles.flex]}>
          {`Before you start: ${done.length} of ${profile.checklist.length}`}
        </Text>
        {done.length > 0 ? (
          <Pressable accessibilityRole="button" hitSlop={10} onPress={clear}>
            <Text style={styles.meta}>Clear</Text>
          </Pressable>
        ) : null}
      </View>
      {profile.checklist.map((c) => {
        const on = done.includes(c.id);
        return (
          <Pressable
            key={c.id}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: on }}
            onPress={() => {
              setSent(null);
              toggle(c.id);
            }}
            style={styles.check}
            testID={`check-${c.id}`}
          >
            <Ionicons
              name={on ? 'checkbox' : 'square-outline'}
              size={24}
              color={on ? profile.accent.fg : colors.textMuted}
            />
            <Text style={[styles.body, styles.flex]}>{c.text}</Text>
          </Pressable>
        );
      })}
      {hasTeam ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => void share()}
          style={({ pressed }) => [styles.share, pressed && styles.pressed]}
          testID="checklist-share"
        >
          <Text style={styles.shareText}>Send to the team</Text>
        </Pressable>
      ) : null}
      {sent ? <Text style={styles.meta}>{sent}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
  },
  icon: {
    width: 48,
    height: 48,
    borderRadius: radii.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  name: { ...typography.title, color: colors.textPrimary },
  tagline: { ...typography.caption, color: colors.textSecondary },
  change: { ...typography.heading },
  segments: {
    flexDirection: 'row',
    margin: spacing.md,
    marginBottom: 0,
    padding: spacing.xxs,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceElevated,
  },
  segment: { flex: 1, paddingVertical: spacing.xs, borderRadius: radii.pill, alignItems: 'center' },
  segmentText: { ...typography.caption, color: colors.textSecondary },
  segmentTextOn: { color: colors.textInverse, fontWeight: '700' },
  content: { padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.md },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md,
  },
  list: { gap: spacing.md },
  cardTitle: { ...typography.heading, color: colors.textPrimary },
  body: { ...typography.body, color: colors.textPrimary },
  strong: { fontWeight: '700' },
  meta: { ...typography.caption, color: colors.textMuted },
  gap: { marginTop: spacing.md },
  note: { ...typography.caption, color: colors.textSecondary },
  bullet: { flexDirection: 'row', gap: spacing.xs, marginTop: spacing.xs },
  mark: { ...typography.body, fontWeight: '700', minWidth: 18 },
  aidHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 32 },
  source: {
    ...typography.caption,
    color: colors.textMuted,
    marginTop: spacing.md,
    textDecorationLine: 'underline',
  },
  actor: { marginTop: spacing.sm },
  check: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 48,
  },
  share: {
    marginTop: spacing.xs,
    minHeight: 48,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shareText: { ...typography.heading, color: colors.textPrimary },
  lightBtn: {
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: 56,
    borderRadius: radii.lg,
    backgroundColor: colors.textPrimary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  lightText: { ...typography.heading, color: colors.textInverse },
  pressed: { opacity: 0.8 },
});
