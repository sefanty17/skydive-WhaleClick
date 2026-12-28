import type { Mood } from "./character";
import type { AwarenessController, AwarenessView } from "./awareness";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { createVoiceInput, type DictationState } from "./dictation";
import { performContact } from "./body";
import { createAnimationPlayer, type AnimationRequest } from "./animation-player";
import type { ExpressionGesture } from "./action-gesture";
import { performStation } from "./station-player";
import { fitComposer } from './composer-layout';
import "./ai-chat.css";

interface ChatCallbacks {
  pose(mood: Mood, x: number, y: number): void;
  onLayout(): void;
  onClose(): void;
  onSubmit(): Promise<unknown>;
  onStateChange?(): void;
  awareness: AwarenessController;
}

// Probe once. A failed probe must not silently enable the legacy capture path.
let nativeMode: Promise<boolean> | undefined;
export function getNativeMode(): Promise<boolean> {
  return nativeMode ??= isTauri()
    ? invoke<boolean>("session_is_native").then(value => value === true, () => true)
    : Promise.resolve(false);
}

type SessionEventKind = "native_ready" | "live_state" | "notice" | "accepted" | "say" | "say_preview" | "done" | "stopped" | "error"
  | "listening" | "speech_start" | "speech_end" | "partial" | "transcript"
  | "turn_done" | "turn_stopped" | "turn_error";

interface TextSessionEvent {
  kind: SessionEventKind;
  id?: number;
  on?: boolean;
  text: string;
  source?: "text" | "voice";
  final?: boolean;
  empty?: boolean;
  task_active?: boolean;
  failed?: boolean;
  task_id?: string;
}

type InkPayload = { shape: string; auto?: boolean; params: unknown };
type SessionEvent = TextSessionEvent | (AnimationRequest & { kind: "animation" })
  | { kind: "released"; id: number; token: number; task_id?: string }
  | { kind: "expression"; gesture: ExpressionGesture }
  | { kind: "ink"; ink: InkPayload };

interface ChatSession {
  readonly draft: string;
  readonly kind: "text" | "voice";
  owner: object;
  turnActive: boolean;
  lastToken: number;
  pendingText?: { draft: string; text: string; revision: number };
  taskId?: string;
  revision?: number;
  accepted?: boolean;
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return "未知错误";
}

export function mountAiChat(stage: HTMLElement, callbacks: ChatCallbacks): {
  open(): void;
  close(): void;
  stop(): void;
  clear(): void;
  toggleAwareness(): void;
  dispose(): void;
  readonly active: boolean;
  readonly busy: boolean;
  readonly cleaning: boolean;
  readonly listening: boolean;
  regions(): HTMLElement[];
  interact(): void;
} {
  const panel = document.createElement("section");
  panel.id = "ai-panel";
  panel.className = "ai-panel";
  panel.hidden = true;
  panel.setAttribute("aria-label", "大肥鱼的回应");
  panel.innerHTML = `<div class="ai-bubble-text" role="status" aria-live="polite"><div id="ai-reply"></div></div>`;

  const composer = document.createElement("form");
  composer.className = "ai-composer";
  composer.hidden = true;
  composer.setAttribute("aria-label", "跟大肥鱼聊天");
  composer.autocomplete = "off";
  composer.innerHTML = `
    <textarea id="ai-input" rows="1" autocomplete="off" spellcheck="false" aria-label="想问的话" placeholder="问点什么…"></textarea>
    <button type="button" id="ai-voice" aria-label="开启连续语音" aria-pressed="false" title="开启连续语音，直接说话即可执行">
      <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="9" y="3" width="6" height="12" rx="3" />
        <path d="M5 11.5v.8a7 7 0 0 0 14 0v-.8M12 19.3V22" />
      </svg>
    </button>
    <button type="button" id="ai-send" aria-label="发送" title="发送">
      <svg id="ai-send-arrow" viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 19V5M6 11l6-6 6 6" />
      </svg>
      <svg id="ai-stop" viewBox="0 0 24 24" width="23" height="23" fill="currentColor" aria-hidden="true" hidden>
        <rect x="6.5" y="6.5" width="11" height="11" rx="1.8" />
      </svg>
    </button>`;

  stage.append(panel, composer);
  const reply = panel.querySelector<HTMLElement>("#ai-reply")!;
  const bubbleText = panel.querySelector<HTMLElement>(".ai-bubble-text")!;
  const input = composer.querySelector<HTMLTextAreaElement>("#ai-input")!;
  const voiceButton = composer.querySelector<HTMLButtonElement>("#ai-voice")!;
  const send = composer.querySelector<HTMLButtonElement>("#ai-send")!;
  const arrow = composer.querySelector<SVGElement>("#ai-send-arrow")!;
  const stopIcon = composer.querySelector<SVGElement>("#ai-stop")!;

  let native = isTauri();
  let nativeReady = false;
  let nativeAttaching: Promise<void> | undefined;
  let nativeChannel: Channel<SessionEvent> | undefined;
  let nativeTask = false;
  let nativeTaskId: string | undefined;
  let nativeBody = false;
  let disposed = false;
  const nativeOwner = {};
  let nativePending: { draft: string; text: string; revision: number } | undefined;
  let active = false;
  let composing = false;
  let draftRevision = 0;
  let voiceDraft = "";
  let voiceStatus = "";
  let speaking = false;
  let awaitingVoiceAcceptance = false;
  let touchTimer = 0;
  let bubbleTimer = 0;
  let voiceState: DictationState = "idle";
  let session: ChatSession | null = null;
  let ipcQueue: Promise<void> = Promise.resolve();
  let inkDisplay: Promise<void> = Promise.resolve();
  let stopNotice = 0;
  const animation = createAnimationPlayer({
    perform: (request, signal, onContact, flow) => "x" in request
      ? performContact(stage, { x: request.x, y: request.y }, signal, callbacks.onLayout, onContact, "swing", undefined, flow, request.drag, request.gesture)
      : performStation(stage, request.gesture, signal, callbacks.onLayout, { onContact, flow }),
    express: (gesture, signal) => performStation(stage, gesture, signal, callbacks.onLayout),
    onMotion(detail) { stage.dispatchEvent(new CustomEvent('perch-motion', { detail })); },
    report: async ({ id, token }, reached) => {
      try { return await invoke<{ x: number; y: number } | null>("session_contact", { id, token, reached }); }
      catch (error) {
        if (native && describeError(error) === "触达信号已失效") {
          const cancelled = new Error("触达信号已失效");
          cancelled.name = "AbortError";
          throw cancelled;
        }
        throw error;
      }
    },
    onError(error) { if (active) showBubble(`角色动作失败：${describeError(error)}`, 6500); },
    onChange() { updateComposer(); },
  });

  function queueIpc<T>(run: () => Promise<T>): Promise<T> {
    const result = ipcQueue.then(run);
    ipcQueue = result.then(() => {}, () => {});
    return result;
  }

  function stopAvailable(): boolean {
    return native ? nativeTask || animation.busy : voiceState !== "idle" || session !== null;
  }

  function sendingBlocked(): string | undefined {
    if (native) return;
    const view = callbacks.awareness.view;
    if (view.paused) return "观察已暂停，恢复观察后再发送。输入内容已保留。";
    if (view.reason === "当前屏幕含有需要保护的内容。") {
      return "当前屏幕含有需要保护的内容，请切换到普通页面后再发送。输入内容已保留。";
    }
  }

  function updateComposer(): void {
    const connected = isTauri() && (!native || nativeReady);
    const stopping = stopAvailable() && !input.value.trim();
    const action = stopping ? "停止" : "发送";
    input.disabled = !active;
    input.placeholder = voiceDraft || voiceStatus || (voiceState === "starting" ? "开启中…" : voiceState === "listening" ? "正在监听…" : voiceState === "stopping" ? "关闭中…" : !native && callbacks.awareness.view.paused ? "已暂停" : connected ? "问点什么…" : "暂未连接");
    input.dataset.voiceDraft = composing ? "" : voiceDraft;
    input.setAttribute("aria-label", "想问的话");
    let hint = voiceState === "listening" ? "持续监听中，直接说话可打断当前任务；文字按 Enter 发送。单 Esc 停任务，双 Esc 关麦。"
      : voiceState === "starting" ? "正在开启连续语音，点麦克风可取消。"
      : voiceState === "stopping" ? "正在关闭麦克风，点麦克风可重试停止。"
      : !connected ? "MiniSkydive 暂未连接，消息不会发送。"
      : session !== null ? "大肥鱼正在回复；输入新指令可接替，空输入时可停止。" : "按 Enter 发送，Shift+Enter 换行。";
    hint = sendingBlocked() ?? hint;
    if (connected) hint += " 发送时将主屏画面交给 DeepSeek，Esc 停止。";
    input.title = hint;
    input.setAttribute("aria-description", hint);
    const duplicate = (native && nativePending?.draft === input.value) || (session?.kind === "text" && !session.accepted && input.value === session.draft)
      || (session?.pendingText?.draft === input.value);
    send.disabled = !active || composing || (!stopping && (!input.value.trim() || duplicate));
    send.setAttribute("aria-label", action);
    send.title = !native && stopping && voiceState !== "idle" ? "停止麦克风与当前任务" : action;
    send.dataset.action = stopping ? "stop" : "send";
    arrow.toggleAttribute("hidden", stopping);
    stopIcon.toggleAttribute("hidden", !stopping);
    voiceButton.disabled = !active || (voiceState === "idle" && ((native ? !isTauri() : !connected) || (!native && session !== null) || Boolean(sendingBlocked())));
    voiceButton.dataset.state = voiceState;
    voiceButton.setAttribute("aria-pressed", String(voiceState !== "idle"));
    voiceButton.setAttribute("aria-busy", String(voiceState === "starting" || voiceState === "stopping"));
    voiceButton.setAttribute("aria-label", voiceState === "idle" ? "开启连续语音" : native ? "关闭麦克风" : "关闭麦克风并停止当前任务");
    const voiceInfo = native
      ? "语音在本机转成文字；原生 Live 可能在说完前开始行动，开启后也可能主动看屏并请求模型。"
      : "语音在本机转成文字，整句自动提交；任务会把主屏画面发给 DeepSeek。";
    voiceButton.title = voiceInfo + (voiceState === "idle" ? "点击开启连续语音。" : voiceState === "starting" ? "正在开启麦克风，点击取消。" : voiceState === "stopping" ? "正在关闭麦克风，若失败可再点重试。" : "持续监听中，点击关闭麦克风并停止当前任务。");
    if (native) voiceButton.title = voiceButton.title.replace("关闭麦克风并停止当前任务", "关闭麦克风");
    voiceButton.title += voiceStatus;
    voiceButton.setAttribute("aria-description", voiceStatus || voiceInfo);
    fitComposer(composer, input);
    if (active) callbacks.onLayout();
    callbacks.onStateChange?.();
  }

  function hideBubble(): void {
    window.clearTimeout(bubbleTimer);
    bubbleTimer = 0;
    panel.hidden = true;
    if (active) callbacks.onLayout();
  }

  function showBubble(text: string, duration = 4500): void {
    window.clearTimeout(bubbleTimer);
    const changed = reply.textContent !== text;
    const atBottom = bubbleText.scrollHeight - bubbleText.clientHeight - bubbleText.scrollTop < 24;
    if (changed) reply.textContent = text;
    panel.hidden = !active || !text;
    if (changed && atBottom) bubbleText.scrollTop = bubbleText.scrollHeight;
    if (!panel.hidden && duration) bubbleTimer = window.setTimeout(hideBubble, duration);
    if (active) callbacks.onLayout();
  }

  function pose(): void {
    callbacks.pose("idle", 0, 0);
  }

  const voice = createVoiceInput({
    available: isTauri(),
    start: startListening,
    stop: () => native ? nativeInput("mic_off") : stopSession(),
    onState(state) { voiceState = state; updateComposer(); },
    onError(message) { if (active) showBubble(message, 6500); },
  });

  function showAwareness(next: AwarenessView): void {
    if (native) return;
    panel.dataset.sight = !next.available ? "offline" : next.paused ? "paused" : next.ready ? "ready" : "checking";
    if (sendingBlocked() && (session !== null || animation.busy || voiceState !== "idle")) {
      stop();
      if (active) showBubble(sendingBlocked()!, 6500);
    }
    updateComposer();
  }

  const unsubscribe = callbacks.awareness.subscribe(showAwareness);

  function restoreDraft(current: ChatSession): void {
    if (input.value === "" && !composing) input.value = current.draft;
  }

  function clearVoiceDraft(): void {
    voiceDraft = "";
    voiceStatus = "";
    speaking = false;
    awaitingVoiceAcceptance = false;
  }

  function failSession(current: ChatSession, message: string): void {
    if (session !== current) return;
    animation.finish(current.owner);
    session = null;
    clearVoiceDraft();
    if (current.kind === "voice") voice.finish();
    else restoreDraft(current);
    updateComposer();
    if (active) showBubble(message, 6500);
  }

  function handleSessionEvent(current: ChatSession, event: SessionEvent): void {
    if (!event) return;
    const terminal = event.kind === "done" || event.kind === "stopped" || event.kind === "error";
    if (session !== current) {
      if (current.kind === "voice" && session === null && voiceState === "stopping" && terminal) voice.finish();
      return;
    }
    if (sendingBlocked()) { stop(); return; }
    const taskId = "task_id" in event ? event.task_id : undefined;
    if (event.kind === "accepted") {
      if (taskId && current.taskId && /^\d+$/.test(taskId) && /^\d+$/.test(current.taskId)
        && BigInt(taskId) <= BigInt(current.taskId)) return;
    } else if (taskId && current.taskId && taskId !== current.taskId) return;
    const text = "text" in event && typeof event.text === "string" ? event.text : "";
    switch (event.kind) {
      case "listening":
        if (current.kind === "voice") voice.ready();
        break;
      case "speech_start":
        if (current.kind === "voice") {
          speaking = true;
          awaitingVoiceAcceptance = false;
          voiceStatus = "";
          voiceDraft = "";
          updateComposer();
        }
        break;
      case "speech_end":
        if (current.kind === "voice") {
          if (!event.final) speaking = false;
          // Final ASR notices belong to an ended utterance, never a new one
          // that has already started while the previous result was in flight.
          if (event.final && !speaking && (event.empty || event.failed)) {
            voiceDraft = "";
            awaitingVoiceAcceptance = false;
            voiceStatus = event.failed ? text.trim() || "本地语音识别失败，请再说一次。" : "";
          }
          updateComposer();
        }
        break;
      case "partial":
      case "transcript":
        if (current.kind === "voice") {
          voiceDraft = event.empty ? "" : text;
          voiceStatus = "";
          if (event.kind === "transcript") awaitingVoiceAcceptance = true;
          updateComposer();
        }
        break;
      case "animation":
        if (current.kind !== "voice" || (current.turnActive && event.token > current.lastToken)) {
          current.lastToken = event.token;
          void animation.play(current.owner, event);
        }
        break;
      case "expression":
        if (current.kind !== "voice" || current.turnActive) void animation.express(current.owner, event.gesture);
        break;
      case "ink": {
        if (current.kind === "voice" && !current.turnActive) break;
        const { ink } = event;
        const owner = current.owner;
        inkDisplay = inkDisplay.then(() => {
          if (session === current && current.owner === owner) return invoke<void>("present_ink", { ink });
        }).catch(error => {
          if (active && session === current) showBubble(`标注显示失败：${describeError(error)}`, 6500);
        });
        const kind = ink.shape;
        if (!ink.auto && (kind === "pen" || kind === "marker" || kind === "label" || kind === "caption" || kind === "clear")) {
          void animation.express(current.owner, { kind });
        }
        break;
      }
      case "accepted":
        if (taskId) current.taskId = taskId;
        current.accepted = true;
        if (current.kind !== "voice" || awaitingVoiceAcceptance) {
          voiceDraft = "";
          voiceStatus = "";
          awaitingVoiceAcceptance = false;
        }
        if (current.kind === "voice") {
          const pending = current.pendingText;
          if (event.source === "text" && pending && text === pending.text) {
            if (!composing && pending.revision === draftRevision && input.value === pending.draft) input.value = "";
            current.pendingText = undefined;
          }
          current.owner = {};
          current.turnActive = true;
          current.lastToken = -1;
          animation.begin(current.owner);
        } else if (!composing && current.revision === draftRevision && input.value === current.draft) input.value = "";
        updateComposer();
        break;
      case "say":
      case "say_preview":
        if ((current.kind !== "voice" || current.turnActive) && text.trim()) showBubble(text, 0);
        break;
      case "turn_done":
      case "turn_stopped":
      case "turn_error":
        if (current.kind !== "voice") break;
        if (event.kind === "turn_stopped") animation.cancel();
        else animation.finish(current.owner);
        current.turnActive = false;
        current.owner = {};
        updateComposer();
        if (event.kind === "turn_error") showBubble(text.trim() || "这一轮未能完成，可以继续说话。", 6500);
        break;
      case "done":
        animation.finish(current.owner);
        session = null;
        clearVoiceDraft();
        if (current.kind === "voice") voice.finish();
        updateComposer();
        break;
      case "stopped":
        animation.cancel();
        session = null;
        clearVoiceDraft();
        if (current.kind === "voice") voice.finish();
        updateComposer();
        break;
      case "error":
        failSession(current, text.trim() || "大肥鱼出错了，请稍后再试。");
        break;
    }
  }

  async function attachNative(): Promise<void> {
    if (nativeReady || disposed) return;
    if (nativeAttaching) return nativeAttaching;
    if (nativeChannel) return;
    const events = new Channel<SessionEvent>();
    nativeChannel = events;
    events.onmessage = event => {
      if (disposed || nativeChannel !== events) return;
      handleNativeEvent(event);
    };
    const task = invoke<void>("session_attach", { events }).catch(error => {
      if (nativeChannel === events) {
        nativeReady = false;
        nativeChannel = undefined;
        showBubble(`MiniSkydive 连接失败：${describeError(error)}，点击发送或麦克风可重连。`, 0);
        updateComposer();
      }
      throw error;
    }).finally(() => { if (nativeAttaching === task) nativeAttaching = undefined; });
    nativeAttaching = task;
    return task;
  }

  async function nativeInput(op: "send" | "mic_on" | "mic_off" | "stop", text?: string): Promise<void> {
    await getNativeMode();
    await attachNative();
    if (!nativeReady) throw new Error("MiniSkydive 尚未就绪，请稍后重试。");
    await invoke("session_native_input", { op, ...(text === undefined ? {} : { text }) });
  }

  function handleNativeEvent(event: SessionEvent): void {
    const text = "text" in event ? event.text || "" : "";
    switch (event.kind) {
      case "native_ready": nativeReady = true; break;
      case "live_state":
        if (event.on) { voiceState = "listening"; voice.ready(); }
        else { voice.finish(); clearVoiceDraft(); }
        break;
      case "accepted": {
        nativeTask = true;
        nativeTaskId = event.task_id;
        const pending = nativePending;
        if (pending && text === pending.text) {
          if (!composing && pending.revision === draftRevision && input.value === pending.draft) input.value = "";
          nativePending = undefined;
        }
        if (awaitingVoiceAcceptance) clearVoiceDraft();
        break;
      }
      case "speech_start": speaking = true; voiceDraft = ""; voiceStatus = ""; awaitingVoiceAcceptance = false; break;
      case "speech_end":
        if (!event.final) {
          speaking = false;
          if (!awaitingVoiceAcceptance) voiceDraft = "";
        }
        if (event.final && !speaking && (event.empty || event.failed)) {
          voiceDraft = ""; awaitingVoiceAcceptance = false;
          voiceStatus = event.failed ? text || "本地语音识别失败，请再说一次。" : "";
        }
        break;
      case "partial":
      case "transcript":
        voiceDraft = event.empty ? "" : text;
        voiceStatus = "";
        if (event.kind === "transcript") awaitingVoiceAcceptance = true;
        break;
      case "animation":
        if (!nativeBody) { animation.begin(nativeOwner); nativeBody = true; }
        void animation.play(nativeOwner, event);
        break;
      case "released":
        animation.release(event);
        break;
      case "expression":
        if (!nativeBody) { animation.begin(nativeOwner); nativeBody = true; }
        void animation.express(nativeOwner, event.gesture);
        break;
      case "ink":
        inkDisplay = inkDisplay.then(() => invoke<void>("present_ink", { ink: event.ink })).catch(error => {
          showBubble(`标注显示失败：${describeError(error)}`, 6500);
        });
        break;
      case "say":
      case "say_preview": if (text.trim()) showBubble(text, 0); break;
      case "notice":
        // A native refusal or connection notice can replace the expected receipt.
        // Keep the draft and permit a manual retry; never replay the send.
        nativePending = undefined;
        if (text.trim()) showBubble(text, 6500);
        break;
      case "turn_done":
      case "turn_stopped":
      case "turn_error":
        // Task IDs affect only the status display; native actions never depend on accepted.
        if (!nativeTaskId || !event.task_id || event.task_id === nativeTaskId) {
          nativeTask = false;
          nativeTaskId = undefined;
          if (event.kind === "turn_stopped") animation.cancel();
          else animation.finish(nativeOwner);
          nativeBody = false;
        }
        if (event.kind === "turn_error") showBubble(text || "这一轮未能完成。", 6500);
        break;
      case "error":
        nativeReady = false;
        nativeChannel = undefined;
        nativeTask = false;
        nativeTaskId = undefined;
        nativePending = undefined;
        animation.cancel(); nativeBody = false;
        voice.finish(); clearVoiceDraft();
        showBubble(`${text || "MiniSkydive 连接已断开。"} 点击发送或麦克风可重连。`, 0);
        break;
    }
    updateComposer();
  }

  void getNativeMode().then(enabled => {
    native = enabled;
    updateComposer();
    if (native && !disposed) void attachNative().catch(() => {});
  });

  function stopSession(): Promise<void> {
    if (!session && !animation.busy && voiceState === "idle") return Promise.resolve();
    animation.cancel();
    session = null;
    clearVoiceDraft();
    ++stopNotice;
    updateComposer();
    return queueIpc(() => invoke<void>("session_stop"));
  }

  async function startListening(): Promise<void> {
    native = await getNativeMode();
    if (native) {
      await callbacks.onSubmit();
      await nativeInput("mic_on");
      return;
    }
    const blocked = sendingBlocked();
    if (!active || session !== null || blocked) throw new Error(blocked ?? "请先结束当前任务再开启语音。");
    const current: ChatSession = { kind: "voice", draft: "", owner: {}, turnActive: false, lastToken: -1 };
    const events = new Channel<SessionEvent>();
    events.onmessage = event => handleSessionEvent(current, event);
    session = current;
    ++stopNotice;
    updateComposer();
    try {
      await callbacks.onSubmit();
      await queueIpc(() => {
        if (session !== current) return Promise.resolve();
        const blocked = sendingBlocked();
        if (blocked) throw new Error(blocked);
        return invoke<void>("session_listen", { events });
      });
    } catch (error) {
      if (session !== current) return;
      session = null;
      updateComposer();
      throw error;
    }
  }

  async function submit(): Promise<void> {
    if (!active || composing) return;
    const draft = input.value;
    const revision = draftRevision;
    const text = draft.trim();
    if (!text) return;
    native = await getNativeMode();
    if (!active || composing) return;
    if (native) {
      if (nativePending?.draft === draft) return;
      const pending = { draft, text, revision };
      nativePending = pending;
      updateComposer();
      try {
        await callbacks.onSubmit();
        await nativeInput("send", text);
      } catch (error) {
        if (nativePending === pending) nativePending = undefined;
        showBubble(`消息未发送：${describeError(error)}`, 6500);
      }
      updateComposer();
      return;
    }
    if (session?.kind === "text" && !session.accepted && session.draft === draft) return;

    const blocked = sendingBlocked();
    if (blocked) {
      showBubble(blocked, 4500);
      return;
    }

    if (!isTauri()) {
      showBubble("MiniSkydive 暂未连接，消息未发送。", 4500);
      return;
    }

    if (session?.kind === "voice") {
      if (voiceState !== "listening") { showBubble("语音正在启动或停止，请稍后发送文字。", 4500); return; }
      const current = session;
      if (current.pendingText?.draft === draft) return;
      const pending = { draft, text, revision: draftRevision };
      current.pendingText = pending;
      updateComposer();
      try {
        await callbacks.onSubmit();
        await queueIpc(async () => {
          if (session !== current || current.pendingText !== pending) return;
          const blocked = sendingBlocked();
          if (blocked) { stop(); return; }
          await invoke("session_live_text", { text });
        });
        updateComposer();
      } catch (error) {
        if (session === current && current.pendingText === pending) {
          current.pendingText = undefined;
          updateComposer();
          if (active) showBubble(`消息未发送：${describeError(error)}`, 6500);
        }
      }
      return;
    }

    const events = new Channel<SessionEvent>();
    const current: ChatSession = { kind: "text", draft, revision: draftRevision, owner: {}, turnActive: true, lastToken: -1 };
    events.onmessage = event => {
      handleSessionEvent(current, event);
    };

    session = current;
    animation.begin(current.owner);
    stopNotice += 1;
    updateComposer();

    try {
      await callbacks.onSubmit();
      if (session !== current) return;
      await queueIpc(() => {
        if (session !== current) return Promise.resolve();
        const blocked = sendingBlocked();
        if (blocked) {
          failSession(current, blocked);
          return Promise.resolve();
        }
        return invoke("session_send", { text, events });
      });
    } catch (error) {
      if (session !== current) return;
      failSession(current, `消息未发送：${describeError(error)}`);
    }
  }

  function stop(): void {
    if (native) {
      void nativeInput("stop").catch(error => showBubble(`停止失败：${describeError(error)}`, 6500));
      return;
    }
    if (voiceState !== "idle") void voice.stop();
    else {
      const notice = stopNotice + 1;
      void stopSession().catch(error => {
        if (active && session === null && stopNotice === notice) showBubble(`停止失败：${describeError(error)}`, 6500);
      });
    }
  }

  function open(): void {
    if (active) return;
    active = true;
    stopNotice += 1;
    composer.hidden = false;
    updateComposer();
    callbacks.onLayout();
  }

  function close(): void {
    if (!active) { if (!native) stop(); return; }
    active = false;
    stopNotice += 1;
    window.clearTimeout(touchTimer);
    composing = false;
    if (!native) stop();
    hideBubble();
    composer.hidden = true;
    callbacks.onClose();
    callbacks.onLayout();
  }

  function clear(): void {
    if (!native) stop();
    input.value = "";
    hideBubble();
    updateComposer();
  }

  function toggleAwareness(): void {
    if (native) return;
    const previous = callbacks.awareness.view.paused;
    callbacks.awareness.toggle();
    const current = callbacks.awareness.view.paused;
    if (current && !previous) stop();
  }

  // Chat controls use explicit controls, never native form submission.
  composer.addEventListener("submit", event => event.preventDefault());
  send.addEventListener("click", () => {
    if (composing) return;
    if (input.value.trim()) void submit();
    else if (stopAvailable()) stop();
    else void submit();
  });
  voiceButton.addEventListener("click", () => {
    if (native) { voice.toggle(); return; }
    if (voiceState !== "idle") stop();
    else if (session === null && !sendingBlocked()) voice.toggle();
  });
  input.addEventListener("input", () => {
    draftRevision++;
    updateComposer();
  });
  input.addEventListener("compositionstart", () => { draftRevision++; composing = true; updateComposer(); });
  input.addEventListener("compositionend", () => { composing = false; updateComposer(); });
  input.addEventListener("keydown", event => {
    if (event.isComposing || composing || event.keyCode === 229) return;
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    if (input.value.trim()) void submit();
  });

  function interact(): void {
    if (!active) return;
    if (native && (nativeTask || animation.busy)) return;
    if (session?.kind === "text" || session?.turnActive) { stop(); return; }
    window.clearTimeout(touchTimer);
    callbacks.pose("pet", 0, 0);
    touchTimer = window.setTimeout(pose, 1100);
  }

  return {
    open, close, stop, clear, toggleAwareness,
    dispose() { close(); disposed = true; unsubscribe(); if (!native) voice.dispose(); nativeChannel = undefined; animation.cancel(); },
    get active() { return active; },
    get busy() { return nativeTask || Boolean(session && (session.kind === "text" || session.turnActive || session.pendingText)) || animation.busy; },
    get listening() { return voiceState !== "idle"; },
    get cleaning() { return animation.cleaning; },
    regions() {
      if (!active) return [];
      return panel.hidden ? [composer] : [panel, composer];
    },
    interact,
  };
}
