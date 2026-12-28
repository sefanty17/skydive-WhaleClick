export type StationGesture = {
  kind: 'type' | 'press' | 'hotkey' | 'open_app' | 'open_url';
  length?: number;
};

export type ExpressionGesture = {
  kind: 'say' | 'done' | 'wait' | 'escalate' | 'noop' | 'pen' | 'marker' | 'label' | 'caption' | 'clear';
};
