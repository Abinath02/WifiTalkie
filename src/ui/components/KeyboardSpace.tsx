import React, { useEffect, useRef, useState } from 'react';
import { Dimensions, Keyboard, Platform, View, type ViewStyle } from 'react-native';

/**
 * Ends above the keyboard. Edge-to-edge Android no longer resizes the window, so a scroll view
 * inside would let the keyboard cover its fields; when this view shrinks, Android scrolls the
 * focused field into sight. On iOS the scroll view does it (automaticallyAdjustKeyboardInsets).
 */
export function KeyboardSpace(props: { children: React.ReactNode; style?: ViewStyle }) {
  const ref = useRef<React.ComponentRef<typeof View>>(null);
  const [covered, setCovered] = useState(0);

  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    const show = Keyboard.addListener('keyboardDidShow', (e) => {
      // The reported height can leave out toolbars and the navigation bar.
      const screen = Dimensions.get('screen').height;
      const top = Math.min(e.endCoordinates.screenY, screen - e.endCoordinates.height);
      ref.current?.measureInWindow((_x, y, _w, h) => setCovered(Math.max(0, y + h - top)));
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => setCovered(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  return (
    <View ref={ref} style={[{ flex: 1 }, props.style, { paddingBottom: covered }]}>
      {props.children}
    </View>
  );
}
