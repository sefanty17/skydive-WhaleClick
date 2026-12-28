export interface VoiceAudio {
  data: Uint8Array;
  mimeType: string;
}

export interface VoiceUtterance {
  turnId: number;
  beatIndex: number;
  text: string;
}

export type RecognitionEvent =
  | { type: "speechStart" }
  | { type: "partial" | "final"; text: string };

export interface CloudRecognitionStream {
  write(frame: VoiceAudio): Promise<void>;
}

export interface CloudVoiceProvider {
  synthesize?(utterance: VoiceUtterance, signal: AbortSignal): Promise<VoiceAudio>;
  // The provider must close its recognition transport on abort, including while connecting.
  startRecognition?(request: {
    sessionId: number;
    onEvent(event: RecognitionEvent): void;
  }, signal: AbortSignal): Promise<CloudRecognitionStream>;
}

export interface AudioOutputSink {
  // Resolves when playback ends. Abort must also prevent any pending decode from starting playback.
  play(audio: VoiceAudio, utterance: VoiceUtterance, signal: AbortSignal): Promise<void>;
  // Mutes and stops local playback synchronously, including pending playback of this turn.
  stop(turnId: number): void;
}

export interface RecognitionOptions {
  confirmed: boolean;
  onEvent(event: RecognitionEvent): void;
}

export interface VoiceRecognition {
  id: number;
  write(frame: VoiceAudio): Promise<boolean>;
  stop(): void;
}

interface PlaybackTurn {
  id: number;
  lastIndex: number;
  controller: AbortController;
  queue: Promise<void>;
}

interface RecognitionSession {
  id: number;
  controller: AbortController;
}

export function createVoiceHooks(provider?: CloudVoiceProvider, sink?: AudioOutputSink) {
  const synthesize = provider?.synthesize?.bind(provider);
  const playbackEnabled = synthesize !== undefined && sink !== undefined;
  const recognitionEnabled = provider?.startRecognition !== undefined;
  let latestTurnId = -1;
  let playback: PlaybackTurn | undefined;
  let nextSessionId = 0;
  let recognition: RecognitionSession | undefined;

  function onInterrupt(id: number): void {
    if (!playbackEnabled || id < latestTurnId) return;
    latestTurnId = id;
    const previous = playback;
    playback = undefined;
    if (!previous) return;
    // Stop immediately on this device, then cancel asynchronous synthesis and playback.
    try { sink?.stop(previous.id); } catch { /* A sink failure cannot prevent cancellation. */ }
    previous.controller.abort();
  }

  function onBeat(id: number, index: number, beat: { text: string }): void {
    if (!synthesize || !sink || id < latestTurnId) return;
    if (id > latestTurnId) {
      onInterrupt(id);
      playback = { id, lastIndex: 0, controller: new AbortController(), queue: Promise.resolve() };
    }

    const turn = playback;
    if (!turn || turn.id !== id || index <= turn.lastIndex) return;
    turn.lastIndex = index;
    const utterance: VoiceUtterance = { turnId: id, beatIndex: index, text: beat.text };
    const signal = turn.controller.signal;
    turn.queue = turn.queue.then(async () => {
      if (playback !== turn || signal.aborted) return;
      const audio = await synthesize(utterance, signal);
      if (playback !== turn || signal.aborted) return;
      await sink.play(audio, utterance, signal);
    }).catch(() => { /* A failed beat does not stop later beats or the visual director. */ });
  }

  function stopRecognition(): void {
    const previous = recognition;
    recognition = undefined;
    previous?.controller.abort();
  }

  async function startRecognition(options: RecognitionOptions): Promise<VoiceRecognition | undefined> {
    if (!options.confirmed || !provider?.startRecognition) return;
    stopRecognition();
    const session = { id: ++nextSessionId, controller: new AbortController() };
    recognition = session;
    const signal = session.controller.signal;

    try {
      const stream = await provider.startRecognition({
        sessionId: session.id,
        onEvent(event) {
          if (recognition !== session || signal.aborted) return;
          if (event.type === "speechStart" && playback) onInterrupt(playback.id);
          // Speech start lets the consumer interrupt its director as well. Partial/final are observations.
          options.onEvent(event);
        },
      }, signal);
      if (recognition !== session || signal.aborted) return;

      return {
        id: session.id,
        async write(frame) {
          if (recognition !== session || signal.aborted) return false;
          try {
            await stream.write(frame);
            return recognition === session && !signal.aborted;
          } catch (error) {
            if (recognition !== session || signal.aborted) return false;
            stopRecognition();
            throw error;
          }
        },
        stop() {
          if (recognition === session) stopRecognition();
        },
      };
    } catch (error) {
      if (recognition !== session || signal.aborted) return;
      stopRecognition();
      throw error;
    }
  }

  return { enabled: playbackEnabled || recognitionEnabled, playbackEnabled, recognitionEnabled,
    onBeat, onInterrupt, startRecognition, stopRecognition };
}
