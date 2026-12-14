// Minimal react-native stand-in so shared modules that touch it at import time can load in Node.
export const Platform = { OS: 'node', select: <T>(o: { default?: T }) => o.default };

export const AppState = {
  currentState: 'active',
  addEventListener: () => ({ remove: () => undefined }),
};

export const PermissionsAndroid = {
  PERMISSIONS: {},
  RESULTS: {},
  check: async () => false,
  request: async () => 'denied',
};
