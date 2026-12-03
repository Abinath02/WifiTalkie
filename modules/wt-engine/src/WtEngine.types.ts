export interface EngineEventPayload {
  type: string;
  message: string;
  platform: string;
  timestampMs: number;
}

export type WtEngineModuleEvents = {
  onEngineEvent: (payload: EngineEventPayload) => void;
};
