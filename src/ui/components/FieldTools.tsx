import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  HEAT_INDEX_MAX_C,
  STORM_WAIT_MS,
  THUNDER_MAX_SEC,
  WIND_SIGNS,
  formatClock,
  frostbiteAdvice,
  heatAdvice,
  heatIndexC,
  lightningKm,
  orderedTools,
  sunTimes,
  turnBackMs,
  windChillC,
  type Advice,
  type RiskLevel,
  type ToolId,
} from '../../core/fields';
import { useChatStore } from '../../state/useChatStore';
import { useFieldProfile } from '../../state/useFieldStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { useMapStore } from '../../state/useMapStore';
import { useStormStore } from '../../state/useStormStore';
import { theme } from '../theme';
import { formatDuration } from './fieldView';
import { Stepper } from './Stepper';

const { colors, spacing, radii, typography } = theme;

const LEVEL_COLOR: Record<RiskLevel, string> = {
  0: colors.accentEmerald,
  1: colors.accentCyan,
  2: colors.warningAmber,
  3: colors.dangerSos,
  4: colors.dangerSos,
};

const CARDS: Record<ToolId, () => React.JSX.Element> = {
  storm: StormCard,
  daylight: DaylightCard,
  heat: HeatCard,
  cold: ColdCard,
};

/** Small aids that need no network (ADR-063); the ones of the field come first. */
export function FieldTools() {
  const field = useFieldProfile().id;
  return (
    <>
      {orderedTools(field).map((id) => {
        const Card = CARDS[id];
        return <Card key={id} />;
      })}
      <Text style={styles.note}>
        These are rules of thumb for healthy adults, not a forecast. When you are not sure, take the
        safer way.
      </Text>
    </>
  );
}

const degrees = (c: number) => `${Math.round(c)} °C (${Math.round(c * 1.8 + 32)} °F)`;

const clock = (ms: number, nowMs: number) => formatClock(ms / 1000, nowMs / 1000);

function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

function AdviceBox({ advice, felt, testID }: { advice: Advice; felt: string; testID: string }) {
  return (
    <View style={[styles.advice, { borderColor: LEVEL_COLOR[advice.level] }]} testID={testID}>
      <Text style={styles.felt}>{felt}</Text>
      <Text style={[styles.adviceTitle, { color: LEVEL_COLOR[advice.level] }]}>{advice.title}</Text>
      <Text style={styles.text}>{advice.text}</Text>
    </View>
  );
}

/** Sends a line to the team; hidden without a team. */
function ShareButton({ text, testID }: { text: string; testID: string }) {
  const sendText = useChatStore((s) => s.sendText);
  const hasTeam = useIdentityStore(
    (s) => s.publicState !== null && s.publicState.status !== 'none'
  );
  const [sent, setSent] = useState<{ text: string; ok: boolean } | null>(null);
  if (!hasTeam) return null;
  const done = sent !== null && sent.text === text ? sent : null;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={done?.ok === true}
      onPress={() => void sendText(text).then((ok) => setSent({ text, ok }))}
      style={({ pressed }) => [styles.share, pressed && styles.pressed]}
      testID={testID}
    >
      <Text style={styles.shareText}>
        {done === null ? 'Send to the team' : done.ok ? 'Sent to the chat' : 'Not sent. Try again'}
      </Text>
    </Pressable>
  );
}

function StormCard() {
  const { flashMs, lastThunderMs, seconds, flash, thunder, dropFlash, clear } = useStormStore();
  const nowMs = useNow(flashMs !== null ? 200 : 5000);
  const counting = flashMs === null ? null : Math.max(0, (nowMs - flashMs) / 1000);
  const tooLong = counting !== null && counting > THUNDER_MAX_SEC;
  useEffect(() => {
    if (tooLong) dropFlash();
  }, [tooLong, dropFlash]);

  const clearAt = lastThunderMs === null ? null : lastThunderMs + STORM_WAIT_MS;
  const km = seconds === null ? null : lightningKm(seconds);
  const where =
    km === null ? '' : km < 1 ? ', less than 1 km away' : `, about ${Math.round(km)} km away`;

  return (
    <View style={styles.card} testID="tool-storm">
      <Text style={styles.title}>Lightning</Text>
      <Text style={styles.text}>
        Tap when you see the flash, and again when you hear the thunder.
      </Text>
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="I saw a flash"
          onPress={() => flash(Date.now())}
          style={({ pressed }) => [styles.big, pressed && styles.pressed]}
          testID="storm-flash"
        >
          <Text style={styles.bigText}>
            {counting === null ? 'Flash' : `${Math.floor(counting)} s`}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="I heard thunder"
          onPress={() => thunder(Date.now())}
          style={({ pressed }) => [styles.big, styles.bigOn, pressed && styles.pressed]}
          testID="storm-thunder"
        >
          <Text style={[styles.bigText, styles.bigTextOn]}>Thunder</Text>
        </Pressable>
      </View>
      {clearAt !== null && nowMs < clearAt ? (
        <>
          <AdviceBox
            advice={{
              level: 4,
              title: 'Go into a solid building or a closed car now',
              text: `Stay until ${clock(clearAt, nowMs)}. Every new thunder starts the 30 minutes again: tap Thunder.`,
            }}
            felt={km === null ? 'Thunder' : `Lightning${where}`}
            testID="storm-result"
          />
          <ShareButton
            text={`⛈ Lightning${where}. Go into a building or a closed car. Stay until ${clock(clearAt, nowMs)}.`}
            testID="storm-share"
          />
        </>
      ) : clearAt !== null ? (
        <AdviceBox
          advice={{
            level: 1,
            title: '30 minutes without thunder',
            text: 'Look at the sky before you go out again.',
          }}
          felt={`Last thunder at ${clock(clearAt - STORM_WAIT_MS, nowMs)}`}
          testID="storm-over"
        />
      ) : null}
      {clearAt !== null ? (
        <Pressable
          accessibilityRole="button"
          onPress={clear}
          hitSlop={8}
          style={styles.reset}
          testID="storm-reset"
        >
          <Text style={styles.link}>Reset</Text>
        </Pressable>
      ) : null}
      <Text style={styles.note}>
        If you can hear thunder, lightning can reach you. Rule: US National Weather Service.
      </Text>
    </View>
  );
}

function DaylightCard() {
  const nowMs = useNow(30_000);
  const own = useMapStore((s) => s.own);
  const team = useMapStore((s) => s.team);
  const at = own ?? team[0] ?? null;
  return (
    <View style={styles.card} testID="tool-daylight">
      <Text style={styles.title}>Daylight</Text>
      {at === null ? (
        <Text style={styles.text} testID="daylight-none">
          Turn on position sharing in the Map tab, so that this phone knows where it is.
        </Text>
      ) : (
        <Daylight lat={at.lat} lon={at.lon} nowMs={nowMs} />
      )}
      <Text style={styles.note}>
        Good to a few minutes on flat land. In a valley or thick forest it is dark earlier.
      </Text>
    </View>
  );
}

function Daylight({ lat, lon, nowMs }: { lat: number; lon: number; nowMs: number }) {
  const sun = sunTimes(lat, lon, nowMs);
  if (sun.kind !== 'day') {
    return (
      <Text style={styles.felt} testID="daylight-result">
        {sun.kind === 'alwaysUp' ? 'The sun does not set today' : 'The sun does not rise today'}
      </Text>
    );
  }
  const rise = clock(sun.riseMs, nowMs);
  const set = clock(sun.setMs, nowMs);
  if (nowMs < sun.riseMs || nowMs >= sun.setMs) {
    return (
      <View testID="daylight-result">
        <Text style={styles.felt}>The sun is down</Text>
        <Text style={styles.text}>
          {nowMs < sun.riseMs ? `Sunrise at ${rise}, sunset at ${set}.` : `Sunset was at ${set}.`}
        </Text>
      </View>
    );
  }
  const turn = turnBackMs(sun.setMs, nowMs);
  return (
    <View testID="daylight-result">
      <Text style={styles.felt}>
        {`${formatDuration((sun.setMs - nowMs) / 60_000)} until sunset at ${set}`}
      </Text>
      <Text style={styles.text}>
        {turn === null
          ? 'Too late to start. Turn round now, or prepare to stay.'
          : `If you start now and come back the same way, turn round at ${clock(turn, nowMs)} at the latest. That leaves 30 minutes.`}
      </Text>
      {turn !== null ? (
        <ShareButton
          text={`🌅 Sunset at ${set}. Turn round at ${clock(turn, nowMs)} at the latest.`}
          testID="daylight-share"
        />
      ) : null}
    </View>
  );
}

function HeatCard() {
  const [temp, setTemp] = useState(32);
  const [humidity, setHumidity] = useState(60);
  const felt = heatIndexC(temp, humidity);
  const text =
    felt >= HEAT_INDEX_MAX_C
      ? `Hotter than ${degrees(HEAT_INDEX_MAX_C)}`
      : `Feels like ${degrees(felt)}`;
  return (
    <View style={styles.card} testID="tool-heat">
      <Text style={styles.title}>Heat</Text>
      <Stepper
        label="Air temperature in the shade"
        value={temp}
        unit=" °C"
        min={20}
        max={50}
        steps={[1, 5]}
        onChange={setTemp}
        testID="heat-temp"
      />
      <Stepper
        label="Humidity"
        value={humidity}
        unit=" %"
        min={0}
        max={100}
        steps={[5, 20]}
        onChange={setHumidity}
        testID="heat-humidity"
      />
      <AdviceBox advice={heatAdvice(felt)} felt={text} testID="heat-result" />
      <Text style={styles.note}>
        In full sun, near machines or in thick clothes it is worse. Formula: US National Weather
        Service.
      </Text>
    </View>
  );
}

function ColdCard() {
  const accent = useFieldProfile().accent.fg;
  const [temp, setTemp] = useState(-10);
  const [wind, setWind] = useState(25);
  const felt = windChillC(temp, wind) ?? temp;
  return (
    <View style={styles.card} testID="tool-cold">
      <Text style={styles.title}>Cold and wind</Text>
      <Stepper
        label="Air temperature"
        value={temp}
        unit=" °C"
        min={-60}
        max={10}
        steps={[1, 5]}
        onChange={setTemp}
        testID="cold-temp"
      />
      <Text style={styles.label}>Wind</Text>
      <View style={styles.chips}>
        {WIND_SIGNS.map((w) => {
          const on = w.kmh === wind;
          return (
            <Pressable
              key={w.kmh}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              onPress={() => setWind(w.kmh)}
              style={[styles.chip, on && { backgroundColor: accent }]}
              testID={`cold-wind-${w.kmh}`}
            >
              <Text style={[styles.chipText, on && styles.chipTextOn]}>
                {w.kmh === 0 ? w.label : `${w.label} · ${w.kmh} km/h`}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <AdviceBox
        advice={frostbiteAdvice(felt)}
        felt={`Feels like ${degrees(felt)}`}
        testID="cold-result"
      />
      <Text style={styles.note}>
        For dry skin. A moving vehicle or boat makes its own wind. Formula: US National Weather
        Service. Times: Environment Canada.
      </Text>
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
  title: { ...typography.heading, color: colors.textPrimary },
  text: { ...typography.body, color: colors.textSecondary, marginTop: spacing.xxs },
  label: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  note: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  row: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  big: {
    flex: 1,
    minHeight: 64,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bigOn: { backgroundColor: colors.warningAmber },
  bigText: { ...typography.title, color: colors.textPrimary },
  bigTextOn: { color: colors.textInverse },
  advice: { marginTop: spacing.md, borderLeftWidth: 4, paddingLeft: spacing.sm },
  felt: { ...typography.title, color: colors.textPrimary, marginTop: spacing.xxs },
  adviceTitle: { ...typography.heading, marginTop: spacing.xxs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xs },
  chip: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceElevated,
    justifyContent: 'center',
  },
  chipText: { ...typography.caption, color: colors.textPrimary },
  chipTextOn: { color: colors.textInverse, fontWeight: '700' },
  share: {
    marginTop: spacing.sm,
    minHeight: 48,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  shareText: { ...typography.heading, color: colors.textPrimary },
  reset: { minHeight: 44, justifyContent: 'center' },
  link: { ...typography.heading, color: colors.accentCyan },
  pressed: { opacity: 0.7 },
});
