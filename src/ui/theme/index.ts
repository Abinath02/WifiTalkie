import { Platform } from 'react-native';

export const colors = {
  background: '#0B0F14',
  surface: '#121820',
  surfaceElevated: '#1A232E',
  border: '#253140',
  borderSubtle: '#1C2632',

  textPrimary: '#F1F5F9',
  textSecondary: '#94A3B8',
  textMuted: '#64748B',
  textInverse: '#061018',

  accentCyan: '#06B6D4',
  accentCyanDim: '#0E3A47',
  accentEmerald: '#10B981',
  accentEmeraldDim: '#0D3B2E',

  warningAmber: '#F59E0B',
  warningAmberDim: '#3F2D0B',

  dangerSos: '#EF4444',
  dangerSosDim: '#42161A',
} as const;

export const spacing = {
  xxs: 4,
  xs: 8,
  sm: 12,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
} as const;

export const radii = {
  sm: 6,
  md: 10,
  lg: 14,
  pill: 999,
} as const;

/** Fixed-width font for codes. iOS has no font called "monospace". */
export const monoFont = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

export const typography = {
  title: {
    fontSize: 22,
    lineHeight: 28,
    fontWeight: '700' as const,
    letterSpacing: 0.3,
  },
  heading: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600' as const,
    letterSpacing: 0.2,
  },
  body: {
    fontSize: 15,
    lineHeight: 21,
    fontWeight: '400' as const,
  },
  caption: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500' as const,
  },
  mono: {
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '500' as const,
    letterSpacing: 0.4,
  },
} as const;

export const theme = {
  colors,
  spacing,
  radii,
  typography,
} as const;

export type Theme = typeof theme;
