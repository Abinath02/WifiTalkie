import React, { useEffect } from 'react';
import {
  DarkTheme,
  NavigationContainer,
  type Theme as NavigationTheme,
} from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { Ionicons } from '@expo/vector-icons';

import { startLinkServices } from '../../services/linkSyncInstance';
import { startMapServices } from '../../services/mapService';
import { startPhoneConsole } from '../../services/phoneConsoleInstance';
import { ChannelsScreen } from '../screens/ChannelsScreen';
import { ChatScreen } from '../screens/ChatScreen';
import { MapScreen } from '../screens/MapScreen';
import { MembersScreen } from '../screens/MembersScreen';
import { SettingsScreen } from '../screens/SettingsScreen';
import { theme } from '../theme';

export type RootTabParamList = {
  Channels: undefined;
  Chat: undefined;
  /** Optional point to centre on, e.g. a pin tapped in chat. */
  Map: { focusLat: number; focusLon: number } | undefined;
  Members: undefined;
  Settings: undefined;
};

const Tab = createBottomTabNavigator<RootTabParamList>();

const navigationTheme: NavigationTheme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    primary: theme.colors.accentCyan,
    background: theme.colors.background,
    card: theme.colors.surface,
    text: theme.colors.textPrimary,
    border: theme.colors.border,
    notification: theme.colors.dangerSos,
  },
};

type IoniconName = React.ComponentProps<typeof Ionicons>['name'];

const TAB_ICONS: Record<keyof RootTabParamList, { active: IoniconName; inactive: IoniconName }> = {
  Channels: { active: 'radio', inactive: 'radio-outline' },
  Chat: { active: 'chatbubbles', inactive: 'chatbubbles-outline' },
  Map: { active: 'map', inactive: 'map-outline' },
  Members: { active: 'people', inactive: 'people-outline' },
  Settings: { active: 'settings', inactive: 'settings-outline' },
};

export function AppNavigator() {
  // Sync and key delivery run for the whole app, not only while a DEV panel is open.
  useEffect(() => startLinkServices(), []);
  useEffect(() => startMapServices(), []);
  useEffect(() => startPhoneConsole(), []);

  return (
    <NavigationContainer theme={navigationTheme}>
      <Tab.Navigator
        screenOptions={({ route }) => ({
          headerStyle: {
            backgroundColor: theme.colors.surface,
            borderBottomColor: theme.colors.border,
            borderBottomWidth: 1,
          },
          headerTintColor: theme.colors.textPrimary,
          headerTitleStyle: {
            ...theme.typography.heading,
          },
          tabBarStyle: {
            backgroundColor: theme.colors.surface,
            borderTopColor: theme.colors.border,
            borderTopWidth: 1,
          },
          tabBarActiveTintColor: theme.colors.accentCyan,
          tabBarInactiveTintColor: theme.colors.textMuted,
          tabBarIcon: ({ focused, color, size }) => {
            const icon = TAB_ICONS[route.name];
            return (
              <Ionicons name={focused ? icon.active : icon.inactive} size={size} color={color} />
            );
          },
        })}
      >
        <Tab.Screen name="Channels" component={ChannelsScreen} />
        <Tab.Screen name="Chat" component={ChatScreen} />
        <Tab.Screen name="Map" component={MapScreen} />
        <Tab.Screen name="Members" component={MembersScreen} />
        <Tab.Screen name="Settings" component={SettingsScreen} />
      </Tab.Navigator>
    </NavigationContainer>
  );
}
