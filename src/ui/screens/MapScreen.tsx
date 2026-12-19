import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusEffect, useRoute, type RouteProp } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import {
  Camera,
  Map,
  Marker,
  type CameraRef,
  type MapRef,
  type PressEvent,
  type StyleSpecification,
} from '@maplibre/maplibre-react-native';
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type NativeSyntheticEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as DocumentPicker from 'expo-document-picker';

import {
  ONLINE_STYLE_URL,
  collectPins,
  distanceMeters,
  encodePinText,
  formatAge,
  formatDistance,
  formatLatLon,
  importedMapStyle,
  type MapPin,
} from '../../core/geo';
import { formatBytes } from '../../core/files';
import { chatService } from '../../services/chat';
import {
  deleteArea,
  deleteMapFile,
  downloadArea,
  importMapFile,
  LOCATION_OFF_MESSAGE,
  locationServicesOn,
  planDownload,
  setBaseMap,
  setShareLocation,
} from '../../services/mapService';
import { useSelectedChannel } from '../../state/useChannelStore';
import { useMapStore } from '../../state/useMapStore';
import { useMembersStore } from '../../state/useMembersStore';
import { useAfterSheet } from '../components/useAfterSheet';
import type { RootTabParamList } from '../navigation/AppNavigator';
import { theme } from '../theme';

const PIN_HISTORY = 200;

/**
 * Offline team map (ADR-046): base map (online, a downloaded area, or an imported file), team
 * positions from teammates who share, and pins kept in the channel's chat log.
 */
export function MapScreen() {
  const route = useRoute<RouteProp<RootTabParamList, 'Map'>>();
  const insets = useSafeAreaInsets();
  const mapSheet = useAfterSheet();
  const { roomId } = useSelectedChannel();
  const shareLocation = useMapStore((s) => s.shareLocation);
  const baseMap = useMapStore((s) => s.baseMap);
  const own = useMapStore((s) => s.own);
  const team = useMapStore((s) => s.team);
  const files = useMapStore((s) => s.files);
  const areas = useMapStore((s) => s.areas);
  const busy = useMapStore((s) => s.busy);
  const lastError = useMapStore((s) => s.lastError);
  const setBusy = useMapStore((s) => s.setBusy);
  const members = useMembersStore((s) => s.members);
  const mapRef = useRef<MapRef>(null);
  const cameraRef = useRef<CameraRef>(null);
  const [pins, setPins] = useState<MapPin[]>([]);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [draftPin, setDraftPin] = useState<{ lat: number; lon: number } | null>(null);
  const [pinLabel, setPinLabel] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const file = files.find((f) => f.id === baseMap) ?? null;
  const mapStyle = useMemo<string | StyleSpecification>(
    () => (file === null ? ONLINE_STYLE_URL : (importedMapStyle(file) as StyleSpecification)),
    [file]
  );

  const nameFor = useCallback(
    (peerIdHex: string) =>
      members.find((m) => m.peerIdHex.toLowerCase() === peerIdHex)?.name ?? peerIdHex.slice(0, 8),
    [members]
  );

  // Pins of the selected channel, refreshed when the log changes.
  useEffect(() => {
    if (roomId === null) return undefined;
    let alive = true;
    const load = () => {
      void chatService.timeline(roomId, undefined, PIN_HISTORY).then((res) => {
        if (alive && res.ok) setPins(collectPins(res.value.messages));
      });
    };
    load();
    const unsub = chatService.subscribeTimeline(load);
    return () => {
      alive = false;
      unsub();
    };
  }, [roomId]);

  // A message in the status line clears after a few seconds.
  useEffect(() => {
    if (lastError === null) return undefined;
    const t = setTimeout(() => {
      const s = useMapStore.getState();
      if (s.lastError === lastError) s.setBusy(s.busy, null);
    }, 5000);
    return () => clearTimeout(t);
  }, [lastError]);

  // Ages ("2 min ago") tick while the screen is open.
  useFocusEffect(
    useCallback(() => {
      const t = setInterval(() => setNowMs(Date.now()), 10_000);
      return () => clearInterval(t);
    }, [])
  );

  // Centre on a point handed over from chat.
  const focusLat = route.params?.focusLat;
  const focusLon = route.params?.focusLon;
  useEffect(() => {
    if (focusLat === undefined || focusLon === undefined) return;
    cameraRef.current?.flyTo({ center: [focusLon, focusLat], zoom: 16, duration: 800 });
  }, [focusLat, focusLon]);

  const initialViewState = useMemo(() => {
    if (focusLat !== undefined && focusLon !== undefined) {
      return { center: [focusLon, focusLat] as [number, number], zoom: 16 };
    }
    if (file?.bounds) return { bounds: file.bounds };
    return { center: [0, 20] as [number, number], zoom: 1 };
    // Only the first render decides where the camera starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onLongPress = (e: NativeSyntheticEvent<PressEvent>) => {
    const [lon, lat] = e.nativeEvent.lngLat;
    setPinLabel('');
    setDraftPin({ lat, lon });
  };

  const sendPin = async () => {
    if (draftPin === null || roomId === null) return;
    const text = encodePinText({ ...draftPin, label: pinLabel });
    const res = await chatService.sendText(roomId, text);
    if (!res.ok) {
      setBusy(null, 'Could not drop the pin. Try again.');
      return;
    }
    setDraftPin(null);
  };

  const centreOnMe = () => {
    if (own === null) {
      setBusy(
        null,
        !shareLocation
          ? 'Turn on Share location first.'
          : locationServicesOn()
            ? 'Waiting for a location fix…'
            : LOCATION_OFF_MESSAGE
      );
      return;
    }
    cameraRef.current?.flyTo({ center: [own.lon, own.lat], zoom: 16, duration: 600 });
  };

  const onDownloadArea = async () => {
    const b = await mapRef.current?.getBounds().catch(() => null);
    if (!b) return;
    const bounds = { west: b[0], south: b[1], east: b[2], north: b[3] };
    const plan = planDownload(bounds);
    if (!plan.ok) {
      setBusy(null, 'Area too big. Zoom in to a town or district and try again.');
      return;
    }
    const centre = formatLatLon((b[1] + b[3]) / 2, (b[0] + b[2]) / 2);
    Alert.alert(
      'Download this area?',
      `About ${plan.tiles} tiles, street detail up to zoom ${plan.maxZoom}. Needs internet now; works offline after.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Download', onPress: () => void downloadArea(bounds, `Area ${centre}`) },
      ]
    );
  };

  const onImport = async () => {
    try {
      const res = await DocumentPicker.getDocumentAsync({
        // iOS lets only the picker read a file outside the app; the import deletes the copy.
        copyToCacheDirectory: Platform.OS === 'ios',
        multiple: false,
      });
      if (res.canceled || res.assets.length === 0) return;
      await importMapFile(res.assets[0].uri);
    } catch {
      setBusy(null, 'Could not open the picker.');
    }
  };

  const showPin = (p: MapPin) => {
    const away = own
      ? ` · ${formatDistance(distanceMeters(own.lat, own.lon, p.lat, p.lon))} away`
      : '';
    Alert.alert(p.label, `${p.author} · ${formatLatLon(p.lat, p.lon)}${away}`);
  };

  const baseLabel =
    file !== null ? file.name : areas.length > 0 ? 'Online + saved areas' : 'Online map';

  return (
    <View style={styles.screen} testID="map-screen">
      <View style={styles.bar}>
        <Pressable
          style={styles.baseChip}
          onPress={() => setSheetOpen(true)}
          testID="map-open-maps"
        >
          <Ionicons name="layers-outline" size={16} color={theme.colors.textPrimary} />
          <Text style={styles.chipText} numberOfLines={1}>
            {baseLabel}
          </Text>
        </Pressable>
        <View style={styles.shareRow}>
          <Text style={styles.muted}>Share location</Text>
          <Switch
            value={shareLocation}
            onValueChange={(v) => void setShareLocation(v)}
            trackColor={{ true: theme.colors.accentEmeraldDim, false: theme.colors.border }}
            thumbColor={shareLocation ? theme.colors.accentEmerald : theme.colors.textMuted}
            testID="map-share-switch"
          />
        </View>
      </View>

      <Map
        ref={mapRef}
        style={styles.map}
        mapStyle={mapStyle}
        logo={false}
        attribution
        attributionPosition={{ bottom: 8, left: 8 }}
        compass
        onLongPress={onLongPress}
        testID="map-view"
      >
        <Camera ref={cameraRef} initialViewState={initialViewState} />
        {pins.map((p) => (
          <Marker key={`pin-${p.id}`} id={`pin-${p.id}`} lngLat={[p.lon, p.lat]} anchor="bottom">
            <Pressable onPress={() => showPin(p)} style={styles.pinWrap}>
              <Text style={styles.pinLabel} numberOfLines={1}>
                {p.label}
              </Text>
              <Ionicons name="location" size={30} color={theme.colors.warningAmber} />
            </Pressable>
          </Marker>
        ))}
        {team.map((t) => (
          <Marker key={`tm-${t.peerIdHex}`} id={`tm-${t.peerIdHex}`} lngLat={[t.lon, t.lat]}>
            <View style={styles.personWrap}>
              <View style={[styles.dot, styles.dotTeam]} />
              <Text style={styles.personLabel} numberOfLines={1}>
                {`${nameFor(t.peerIdHex)} · ${formatAge(nowMs - t.receivedMs)}`}
              </Text>
            </View>
          </Marker>
        ))}
        {own !== null ? (
          <Marker id="own" lngLat={[own.lon, own.lat]}>
            <View style={[styles.dot, styles.dotOwn]} />
          </Marker>
        ) : null}
      </Map>

      <View style={[styles.fabs, { bottom: theme.spacing.lg }]}>
        <Pressable style={styles.fab} onPress={centreOnMe} testID="map-centre-me">
          <Ionicons name="locate" size={22} color={theme.colors.textPrimary} />
        </Pressable>
      </View>

      <View style={styles.hintBar}>
        <Text style={styles.muted} numberOfLines={2} testID="map-status">
          {lastError ??
            (busy === 'download'
              ? 'Starting download…'
              : busy === 'import'
                ? 'Importing map file…'
                : shareLocation && own === null && !locationServicesOn()
                  ? LOCATION_OFF_MESSAGE
                  : `${team.length} teammate${team.length === 1 ? '' : 's'} on map · ${pins.length} pin${pins.length === 1 ? '' : 's'} · long-press to drop a pin`)}
        </Text>
      </View>

      <Modal
        visible={draftPin !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDraftPin(null)}
      >
        <KeyboardAvoidingView
          style={styles.backdrop}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View style={styles.dialog}>
            <Text style={styles.heading}>Drop a pin</Text>
            <Text style={styles.muted}>
              {draftPin
                ? `${formatLatLon(draftPin.lat, draftPin.lon)} · Channel ${roomId ?? '-'}`
                : ''}
            </Text>
            <TextInput
              style={styles.input}
              value={pinLabel}
              onChangeText={setPinLabel}
              placeholder="Label (e.g. Gate B)"
              placeholderTextColor={theme.colors.textMuted}
              maxLength={40}
              autoFocus
              testID="map-pin-label"
            />
            <View style={styles.dialogButtons}>
              <Pressable
                style={styles.btnGhost}
                onPress={() => setDraftPin(null)}
                testID="map-pin-cancel"
              >
                <Text style={styles.btnGhostText}>Cancel</Text>
              </Pressable>
              <Pressable style={styles.btn} onPress={() => void sendPin()} testID="map-pin-send">
                <Text style={styles.btnText}>Send to team</Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={sheetOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setSheetOpen(false)}
        onDismiss={mapSheet.onDismiss}
      >
        <Pressable style={styles.backdropSheet} onPress={() => setSheetOpen(false)}>
          <Pressable
            style={[styles.sheet, { paddingBottom: theme.spacing.lg + insets.bottom }]}
            onPress={() => undefined}
            testID="map-sheet"
          >
            <ScrollView>
              <Text style={styles.heading}>Base map</Text>
              <Row
                icon="globe-outline"
                title="Online map"
                detail="OpenFreeMap. Saved areas below also work offline."
                selected={file === null}
                onPress={() => setBaseMap('online')}
                testID="map-base-online"
              />
              {areas.map((a) => (
                <Row
                  key={a.id}
                  icon="download-outline"
                  title={a.name}
                  detail={
                    a.state === 'complete'
                      ? `Saved · ${formatBytes(a.bytes)}`
                      : `${a.state === 'active' ? 'Downloading' : 'Paused'} ${Math.floor(a.percentage)}% · ${formatBytes(a.bytes)}`
                  }
                  onDelete={() => void deleteArea(a.id)}
                  testID={`map-area-${a.id}`}
                />
              ))}
              <Pressable
                style={styles.sheetAction}
                onPress={() => {
                  setSheetOpen(false);
                  void onDownloadArea();
                }}
                testID="map-download-area"
              >
                <Ionicons name="cloud-download-outline" size={18} color={theme.colors.accentCyan} />
                <Text style={styles.sheetActionText}>Download the area on screen</Text>
              </Pressable>

              <Text style={[styles.heading, styles.gap]}>Map files</Text>
              {files.length === 0 ? (
                <Text style={styles.muted}>No map files. Import a .mbtiles or .pmtiles file.</Text>
              ) : null}
              {files.map((f) => (
                <Row
                  key={f.id}
                  icon="document-outline"
                  title={f.name}
                  detail={`${f.kind} · ${f.format === 'pbf' ? 'vector' : f.format} · ${formatBytes(f.bytes)}`}
                  selected={f.id === baseMap}
                  onPress={() => setBaseMap(f.id)}
                  onDelete={() => void deleteMapFile(f.id)}
                  testID={`map-file-${f.id}`}
                />
              ))}
              <Pressable
                style={styles.sheetAction}
                onPress={() => {
                  setSheetOpen(false);
                  mapSheet.afterClose(() => void onImport());
                }}
                testID="map-import-file"
              >
                <Ionicons name="folder-open-outline" size={18} color={theme.colors.accentCyan} />
                <Text style={styles.sheetActionText}>Import map file</Text>
              </Pressable>
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

function Row(props: {
  icon: React.ComponentProps<typeof Ionicons>['name'];
  title: string;
  detail: string;
  selected?: boolean;
  onPress?: () => void;
  onDelete?: () => void;
  testID?: string;
}) {
  return (
    <Pressable
      style={styles.row}
      onPress={props.onPress}
      disabled={!props.onPress}
      testID={props.testID}
    >
      <Ionicons name={props.icon} size={20} color={theme.colors.textSecondary} />
      <View style={styles.rowText}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {props.title}
        </Text>
        <Text style={styles.muted} numberOfLines={1}>
          {props.detail}
        </Text>
      </View>
      {props.selected ? (
        <Ionicons name="checkmark-circle" size={20} color={theme.colors.accentCyan} />
      ) : null}
      {props.onDelete ? (
        <Pressable
          hitSlop={10}
          onPress={() =>
            Alert.alert('Delete?', props.title, [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Delete', style: 'destructive', onPress: props.onDelete },
            ])
          }
          testID={props.testID ? `${props.testID}-delete` : undefined}
        >
          <Ionicons name="trash-outline" size={20} color={theme.colors.textMuted} />
        </Pressable>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: theme.colors.background },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
    backgroundColor: theme.colors.surface,
    borderBottomColor: theme.colors.border,
    borderBottomWidth: 1,
    gap: theme.spacing.sm,
  },
  baseChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.xxs,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: theme.spacing.xxs + 2,
    borderRadius: theme.radii.pill,
    backgroundColor: theme.colors.surfaceElevated,
    flexShrink: 1,
  },
  chipText: { ...theme.typography.caption, color: theme.colors.textPrimary, flexShrink: 1 },
  shareRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xxs },
  map: { flex: 1 },
  muted: { ...theme.typography.caption, color: theme.colors.textSecondary },
  heading: { ...theme.typography.heading, color: theme.colors.textPrimary },
  gap: { marginTop: theme.spacing.lg },
  hintBar: {
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
    backgroundColor: theme.colors.surface,
    borderTopColor: theme.colors.border,
    borderTopWidth: 1,
  },
  fabs: { position: 'absolute', right: theme.spacing.md, marginBottom: 44 },
  fab: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
  },
  pinWrap: { alignItems: 'center' },
  pinLabel: {
    ...theme.typography.mono,
    color: theme.colors.textInverse,
    backgroundColor: theme.colors.warningAmber,
    borderRadius: theme.radii.sm,
    paddingHorizontal: theme.spacing.xxs,
    maxWidth: 140,
    overflow: 'hidden',
  },
  personWrap: { alignItems: 'center' },
  personLabel: {
    ...theme.typography.mono,
    color: theme.colors.textPrimary,
    backgroundColor: 'rgba(11,15,20,0.8)',
    borderRadius: theme.radii.sm,
    paddingHorizontal: theme.spacing.xxs,
    marginTop: 2,
    maxWidth: 160,
  },
  dot: { width: 16, height: 16, borderRadius: 8, borderWidth: 3, borderColor: '#FFFFFF' },
  dotOwn: { backgroundColor: theme.colors.accentCyan },
  dotTeam: { backgroundColor: theme.colors.accentEmerald },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    padding: theme.spacing.lg,
  },
  dialog: {
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radii.lg,
    padding: theme.spacing.lg,
    gap: theme.spacing.sm,
  },
  input: {
    ...theme.typography.body,
    color: theme.colors.textPrimary,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: theme.spacing.xs,
  },
  dialogButtons: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing.sm },
  btn: {
    backgroundColor: theme.colors.accentCyan,
    borderRadius: theme.radii.md,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
  },
  btnText: { ...theme.typography.caption, color: theme.colors.textInverse },
  btnGhost: { paddingHorizontal: theme.spacing.md, paddingVertical: theme.spacing.xs },
  btnGhostText: { ...theme.typography.caption, color: theme.colors.textSecondary },
  backdropSheet: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: theme.colors.surface,
    borderTopLeftRadius: theme.radii.lg,
    borderTopRightRadius: theme.radii.lg,
    padding: theme.spacing.lg,
    maxHeight: '80%',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.sm,
    paddingVertical: theme.spacing.sm,
    borderBottomColor: theme.colors.borderSubtle,
    borderBottomWidth: 1,
  },
  rowText: { flex: 1 },
  rowTitle: { ...theme.typography.body, color: theme.colors.textPrimary },
  sheetAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.xs,
    paddingVertical: theme.spacing.sm,
  },
  sheetActionText: { ...theme.typography.body, color: theme.colors.accentCyan },
});
