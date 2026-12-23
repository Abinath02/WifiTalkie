import React, { useEffect, useState } from 'react';
import { Modal, Pressable, StatusBar, StyleSheet, Text } from 'react-native';

import { sosLightSteps } from '../../core/fields';
import { theme } from '../theme';

const STEPS = sosLightSteps();

/** The whole screen flashes SOS in Morse code until it is touched (ADR-061). */
export function SosLight(props: { visible: boolean; onClose: () => void }) {
  return (
    <Modal visible={props.visible} animationType="none" onRequestClose={props.onClose}>
      {props.visible ? <Flasher onClose={props.onClose} /> : null}
    </Modal>
  );
}

function Flasher({ onClose }: { onClose: () => void }) {
  const [i, setI] = useState(0);
  const step = STEPS[i];
  useEffect(() => {
    const t = setTimeout(() => setI((i + 1) % STEPS.length), step.ms);
    return () => clearTimeout(t);
  }, [i, step.ms]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Stop the SOS light"
      onPress={onClose}
      style={[styles.root, { backgroundColor: step.on ? '#FFFFFF' : '#000000' }]}
      testID="sos-light"
    >
      <StatusBar hidden />
      <Text style={styles.text}>Touch to stop</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 48 },
  text: { ...theme.typography.heading, color: '#808080' },
});
