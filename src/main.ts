import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow, PhysicalPosition } from "@tauri-apps/api/window";
import { mountCharacter, type Mood } from "./character";
import { clipRegion, isDragDistance, type HitRegion } from "./interaction";
import { mountReading } from "./reading";
import { mountAiChat, getNativeMode } from "./ai-chat";
import { chatVisibleArea, placeComposer, placeBubble } from "./chat-placement";
import { fitComposer } from "./composer-layout";
import { createAwareness } from "./awareness";
import { AgentControl } from "./control";
import { getCharacter } from "./characters/registry";
import "./styles.css";

const stage = document.querySelector<HTMLElement>("#stage")!;
const character = document.querySelector<HTMLButtonElement>("#character")!;
const characterHost = document.querySelector<HTMLElement>("#character-host")!;
const speech = document.querySelector<HTMLElement>("#speech")!;
const menu = document.querySelector<HTMLElement>("#pet-menu")!;
const chatButton = document.querySelector<HTMLButtonElement>("#action-chat")!;
const sightButton = document.querySelector<HTMLButtonElement>("#action-sight")!;
const restButton = document.querySelector<HTMLButtonElement>("#action-rest")!;
const topmostButton = document.querySelector<HTMLButtonElement>("#action-topmost")!;
const homeButton = document.querySelector<HTMLButtonElement>("#action-home")!;
const restoreButton = document.querySelector<HTMLButtonElement>("#preview-restore")!;

const desktopWindow = isTauri() ? getCurrentWindow() : undefined;
let nativeRuntime = Boolean(desktopWindow);
const runtimeFlags = window as Window & { __perchSmokeTest?: boolean };
const smokeTest = runtimeFlags.__perchSmokeTest === true;
if (!desktopWindow) document.documentElement.classList.add("browser-preview");

stage.dataset.characterModel = getCharacter()!.id;
const actor = mountCharacter(characterHost);
let resting = false;
let mood: Mood = "idle";
let moodTimer = 0;
let speechTimer = 0;
let alwaysOnTop = true;
let pendingWindowActions = 0;
let externalCardComplete: (() => boolean) | undefined;
let focusSync: Promise<unknown> = Promise.resolve();
let wantsInputFocus = false;
let exiting = false;
let entranceFrame = 0;
let cancelEntrance: (() => void) | undefined;

function stopEntrance(): void {
  if (entranceFrame) {
    window.cancelAnimationFrame(entranceFrame);
    entranceFrame = 0;
  }
  const cancel = cancelEntrance;
  cancelEntrance = undefined;
  if (cancel && stage.dataset.silk !== "swing") cancel();
}

interface Gesture {
  pointerId: number;
  x: number;
  y: number;
  screenX: number;
  screenY: number;
  dragging: boolean;
  timeout: number;
  frame: number;
  movePending: boolean;
  origin?: { x: number; y: number; screenX: number; screenY: number; scale: number };
  lastPosition?: { x: number; y: number };
  rebasing: boolean;
  rebaseVersion: number;
  newAnchor: boolean;
}

let gesture: Gesture | undefined;

// Keep the host window's transparent margins click-through.
let regionFrame = 0;
let regionSignature = "";
let regionSync: Promise<unknown> = Promise.resolve();

function elementRegion(element: HTMLElement, inset = 0, bottomInset = inset): HitRegion {
  const bounds = element.getBoundingClientRect();
  return {
    x: bounds.x - inset,
    y: bounds.y - inset,
    width: bounds.width + inset * 2,
    height: bounds.height + inset + bottomInset,
  };
}

function visibleRegion(element: HTMLElement): boolean {
  const bounds = element.getBoundingClientRect();
  return !element.hidden && bounds.width > 0 && bounds.height > 0 && getComputedStyle(element).visibility === "visible";
}

function syncChatPlacement(): void {
  if (!chat.active || stage.dataset.bodyContact === "true") return;
  const bounds = stage.getBoundingClientRect();
  const screen = window.screen as Screen & { availLeft?: number; availTop?: number };
  // Chromium exposes both window origin and screen work area in CSS pixels.
  // Reading them here avoids native position/scale IPC on animation frames.
  const area = chatVisibleArea(window.screenX + bounds.x, window.screenY + bounds.y, bounds.width, bounds.height, {
    x: screen.availLeft ?? 0, y: screen.availTop ?? 0, width: screen.availWidth, height: screen.availHeight,
  });
  // Also place full-size windows: a taller draft can meet the reply bubble.
  stage.toggleAttribute("data-chat-edge", true);
  if (area.width <= 0 || area.height <= 0) return;
  const set = (name: string, value: number) => stage.style.setProperty(name, `${value}px`);
  set("--chat-available-width", Math.max(0, area.width - 16));
  set("--chat-role-lift", 0);
  const composerElement = stage.querySelector<HTMLElement>(".ai-composer")!;
  fitComposer(composerElement, stage.querySelector<HTMLTextAreaElement>("#ai-input")!);
  const composer = placeComposer(area, bounds.width, bounds.height, character.getBoundingClientRect().top - bounds.top,
    Number.parseFloat(composerElement.style.getPropertyValue("--composer-width")) || 178,
    Number.parseFloat(composerElement.style.getPropertyValue("--composer-height")) || 54);
  set("--chat-left", composer.x);
  set("--chat-top", composer.y);
  const clipped = area.x > 0 || area.y > 0 || area.width < bounds.width || area.height < bounds.height;
  const characterRegions = getCharacter(stage.dataset.characterModel)?.regions(stage, character, mood) ?? [];
  const overlapsRole = characterRegions.some(region => region.x - bounds.x < composer.x + composer.width
    && region.x - bounds.x + region.width > composer.x && region.y - bounds.y < composer.y + composer.height
    && region.y - bounds.y + region.height > composer.y);
  const roleLift = !clipped && !gesture && mood === "idle" && stage.dataset.characterActing !== "true"
    && stage.dataset.silk !== "swing" && stage.dataset.silk !== "entrance" && overlapsRole
    ? Math.max(0, composer.height - 54) : 0;
  set("--chat-role-lift", roleLift);
  set("--chat-panel-width", Math.max(0, Math.min(310, area.width - 16)));
  // Measure after horizontal reflow; the reply may now wrap to more lines.
  set("--chat-bubble-height", 112);
  set("--chat-bubble-padding", 8);
  const panel = stage.querySelector<HTMLElement>(".ai-panel")!;
  if (panel.hidden) return;
  const panelBounds = panel.getBoundingClientRect();
  const bubble = placeBubble(area, composer, panelBounds.width, panelBounds.height,
    (bounds.width - panelBounds.width) / 2,
    bounds.height - (getCharacter(stage.dataset.characterModel)?.chatBottom ?? 210) - panelBounds.height - roleLift);
  set("--chat-panel-left", bubble.x);
  set("--chat-panel-top", bubble.y);
  const bubblePadding = bubble.height < 39 ? 1 : 8;
  set("--chat-bubble-padding", bubblePadding);
  set("--chat-bubble-height", Math.max(0, bubble.height - bubblePadding * 2 - 2));
}

function syncHitRegions(): void {
  if (!menu.hidden) syncCharacterMenu();
  if (regionFrame) return;
  regionFrame = window.requestAnimationFrame(() => {
    regionFrame = 0;
    syncChatPlacement();
    if (!desktopWindow) return;
    const raw: HitRegion[] = [];
    const silkActive = stage.dataset.silk === "entrance" || stage.dataset.silk === "swing";
    if (silkActive) {
      // The moving role and its thread need the same visible window region.
      const bounds = stage.getBoundingClientRect();
      raw.push({ x: bounds.x, y: bounds.y, width: bounds.width, height: Math.min(312, bounds.height) });
    }
    if (!silkActive && !character.disabled) {
      const definition = getCharacter(stage.dataset.characterModel);
      if (definition) {
        raw.push(...definition.regions(stage, character, mood));
      }
    }
    if (reading.active) raw.push(elementRegion(reading.element, 8, 13));
    if (chat.active) {
      for (const region of chat.regions()) {
        if (visibleRegion(region)) raw.push(elementRegion(region, 6, 8));
      }
    }
    if (!speech.hidden) raw.push(elementRegion(speech, 8, 15));
    if (!menu.hidden) raw.push(elementRegion(menu, 13, 16));
    const regions = raw.flatMap((region) => {
      const clipped = clipRegion(region, window.innerWidth, window.innerHeight);
      return clipped ? [clipped] : [];
    });
    const signature = JSON.stringify(regions);
    if (signature === regionSignature) return;
    regionSignature = signature;
    regionSync = regionSync.then(() => invoke("set_hit_regions", { regions })).catch((error) => {
      if (signature === regionSignature) regionSignature = "";
      console.error("无法更新桌宠窗口命中区域", error);
    });
  });
}

stage.addEventListener('characterlayout', syncHitRegions);
window.addEventListener("resize", syncHitRegions);
const silkObserver = new MutationObserver(() => {
  if (stage.dataset.silk !== "entrance") cancelEntrance = undefined;
  syncHitRegions();
});
silkObserver.observe(stage, { attributes: true, attributeFilter: ["data-silk"] });
function handleSilkIntervention(): void {
  stopEntrance();
  if (!nativeRuntime && stage.dataset.silk === "swing" && chat.busy) chat.stop();
}
stage.addEventListener("pointerdown", handleSilkIntervention, true);
stage.addEventListener("keydown", handleSilkIntervention, true);
stage.addEventListener("click", handleSilkIntervention, true);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopEntrance();
});

function presentMood(next: Mood, duration = 0): void {
  if (next !== "idle") stopEntrance();
  window.clearTimeout(moodTimer);
  mood = next;
  stage.dataset.mood = next;
  actor.setMood(next);
  syncHitRegions();
  if (duration) {
    moodTimer = window.setTimeout(() => presentMood(resting ? "sleep" : "idle"), duration);
  }
}

function hideSpeech(): void {
  window.clearTimeout(speechTimer);
  speech.hidden = true;
  speech.textContent = "";
  syncHitRegions();
}

function speak(message: string, duration = 2200, onEnd?: () => void): void {
  if (character.disabled || reading.active || chat.busy) return;
  window.clearTimeout(speechTimer);
  speech.textContent = message;
  speech.hidden = false;
  syncHitRegions();
  speechTimer = window.setTimeout(() => {
    hideSpeech();
    onEnd?.();
  }, duration);
}

function setResting(next: boolean): void {
  resting = next;
  restButton.textContent = resting ? "唤醒伙伴" : "休息一下";
  if (resting) {
    actor.lookAt(0, 0);
    presentMood("sleep");
    speak("闭会儿眼睛……");
  } else {
    presentMood("happy", 1450);
    speak("醒啦！");
  }
}

function pet(): void {
  agentControl.cancel();
  reading.close();
  if (resting) {
    setResting(false);
    return;
  }
  if (chat.active) {
    chat.interact();
    return;
  }
  presentMood("pet", 1200);
  speak("好舒服呀。", 1800);
}

function closeMenu(): void {
  menu.hidden = true;
  syncHitRegions();
}

async function refreshAlwaysOnTop(): Promise<void> {
  if (!desktopWindow || topmostButton.disabled) return;
  try {
    const enabled = await invoke<boolean>("get_pet_topmost");
    if (!topmostButton.disabled) {
      alwaysOnTop = enabled;
      topmostButton.setAttribute("aria-pressed", String(alwaysOnTop));
    }
  } catch (error) {
    console.error("无法查询窗口置顶状态", error);
  }
}

function openMenu(): void {
  if (character.disabled) return;
  stopEntrance();
  setChatFocus(false);
  hideSpeech();
  menu.hidden = false;
  syncCharacterMenu();
  chatButton.hidden = chat.active;
  syncHitRegions();
  void refreshAlwaysOnTop();
}

document.querySelector("#menu-close")!.addEventListener("click", closeMenu);
stage.addEventListener("contextmenu", (event) => {
  if (chat.active && event.target instanceof HTMLElement && event.target.closest("input, textarea")) return;
  event.preventDefault();
  if (character.contains(event.target as Node)) openMenu();
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
    if (!nativeRuntime && !chat.listening) chat.stop();
    agentControl.cancel();
    closeMenu();
    reading.close();
    setChatFocus(false);
  }
});
stage.addEventListener("pointerdown", (event) => {
  if (!menu.hidden && !menu.contains(event.target as Node)) {
    closeMenu();
  }
});

restButton.addEventListener("click", () => {
  closeMenu();
  setResting(!resting);
});

const reading = mountReading(stage, {
  pose(next, x, y) {
    presentMood(next);
    actor.lookAt(x, y);
  },
  onClose() {
    externalCardComplete?.();
    externalCardComplete = undefined;
    delete stage.dataset.reading;
    presentMood(resting ? "sleep" : "idle");
    actor.lookAt(0, 0);
    showDefaultChat();
    syncHitRegions();
  },
  onLayout: syncHitRegions,
});

const awareness = createAwareness({ onLayout: syncHitRegions, available: Boolean(desktopWindow) && !smokeTest });

function setChatFocus(enabled: boolean): Promise<unknown> {
  if (!enabled && document.activeElement?.id === "ai-input") (document.activeElement as HTMLElement).blur();
  if (!desktopWindow || wantsInputFocus === enabled) return focusSync;
  wantsInputFocus = enabled;
  focusSync = focusSync.then(() => {
    if (enabled !== wantsInputFocus) return;
    return invoke("set_chat_focus", { enabled });
  }).catch((error) => {
    if (enabled && wantsInputFocus) wantsInputFocus = false;
    console.error("无法切换桌宠聊天输入焦点", error);
  });
  return focusSync;
}

function focusChatInput(): void {
  const input = stage.querySelector<HTMLTextAreaElement>("#ai-input");
  if (!input || input.disabled || !chat.active || stage.dataset.bodyContact === "true") return;
  if (!desktopWindow) {
    input.focus({ preventScroll: true });
    return;
  }
  void setChatFocus(true).then(() => {
    if (wantsInputFocus && chat.active && input.isConnected && !input.disabled) input.focus({ preventScroll: true });
  });
}

const chat = mountAiChat(stage, {
  awareness,
  onSubmit: () => setChatFocus(false),
  onStateChange: () => queueMicrotask(() => { if (!menu.hidden) syncCharacterMenu(); }),
  pose(next, x, y) {
    presentMood(next);
    actor.lookAt(x, y);
  },
  onClose() {
    stopEntrance();
    delete stage.dataset.chat;
    presentMood("idle");
    actor.lookAt(0, 0);
    setChatFocus(false);
    syncHitRegions();
  },
  onLayout() {
    if (stage.dataset.bodyContact === "true") {
      if (gesture) finishGesture(false);
      setChatFocus(false);
    }
    syncHitRegions();
  },
});

function showDefaultChat(): void {
  if (exiting || character.disabled || reading.active || chat.active) return;
  stage.dataset.chat = "true";
  chat.open();
  syncHitRegions();
}

stage.addEventListener("pointerdown", event => {
  if (!(event.target instanceof HTMLElement)) return;
  if (event.target.id === "ai-input") focusChatInput();
  else if (!event.target.closest(".ai-composer")) setChatFocus(false);
});
stage.addEventListener("focusout", event => {
  if ((event.target as HTMLElement | null)?.id !== "ai-input") return;
  if (!(event.relatedTarget instanceof HTMLElement) || !event.relatedTarget.closest(".ai-composer")) setChatFocus(false);
});
// Cancel a pending native focus request as soon as the user leaves this window.
// A later session/layout update must never activate the pet over another app.
window.addEventListener("blur", () => { void setChatFocus(false); });

const agentControl = new AgentControl({
  canStart(active) {
    if (character.disabled || gesture || resting || chat.busy || wantsInputFocus || !menu.hidden || pendingWindowActions) return false;
    if (reading.active) return active === "card";
    return Boolean(active) || mood === "idle";
  },
  start(task, complete) {
    stopEntrance();
    hideSpeech();
    if (task.op === "card") {
      chat.close();
      externalCardComplete = complete;
      stage.dataset.reading = "true";
      reading.presentCard({ subject: task.subject, explanation: task.explanation, followup: task.followup });
      syncHitRegions();
    } else {
      presentMood(task.mood ?? "idle");
      speak(task.text, 5000, () => {
        if (complete()) presentMood("idle");
      });
    }
  },
  stop(kind) {
    if (kind === "card") {
      externalCardComplete = undefined;
      if (reading.active) reading.close();
      else {
        delete stage.dataset.reading;
        presentMood("idle");
        syncHitRegions();
      }
    } else {
      hideSpeech();
      presentMood("idle");
    }
  },
});

function handleUserIntervention(event: Event): void {
  if (sightButton.contains(event.target as Node)) return;
  if (!agentControl.active) return;
  if (agentControl.active === "card" && reading.element.contains(event.target as Node)) {
    // Interacting with the card hands ownership to the user. The card remains
    // usable, and external stop no longer closes their local reading session.
    agentControl.takeOverCard();
    externalCardComplete = undefined;
  } else {
    agentControl.cancel();
  }
}

stage.addEventListener("pointerdown", handleUserIntervention, true);
stage.addEventListener("click", handleUserIntervention, true);
stage.addEventListener("keydown", handleUserIntervention, true);

chatButton.addEventListener("click", () => {
  if (character.disabled) return;
  agentControl.cancel();
  finishGesture(false);
  reading.close();
  closeMenu();
  hideSpeech();
  resting = false;
  restButton.textContent = "休息一下";
  presentMood("idle");
  showDefaultChat();
  syncHitRegions();
});
sightButton.addEventListener("click", () => {
  closeMenu();
  chat.toggleAwareness();
});
document.querySelector("#action-clear-chat")!.addEventListener("click", () => {
  closeMenu();
  chat.clear();
});
document.querySelector("#action-read")!.addEventListener("click", () => {
  if (nativeRuntime) return;
  closeMenu();
  hideSpeech();
  resting = false;
  restButton.textContent = "休息一下";
  chat.close();
  stage.dataset.reading = "true";
  reading.open();
  syncHitRegions();
});
document.querySelector("#action-wave")!.addEventListener("click", () => {
  closeMenu();
  resting = false;
  restButton.textContent = "休息一下";
  presentMood("wave", 2000);
  speak("你好～");
});
topmostButton.addEventListener("click", async () => {
  if (topmostButton.disabled) return;
  topmostButton.disabled = true;
  pendingWindowActions += 1;
  try {
    const current = desktopWindow ? await invoke<boolean>("get_pet_topmost") : alwaysOnTop;
    if (desktopWindow) await invoke("set_pet_topmost", { enabled: !current });
    alwaysOnTop = !current;
    topmostButton.setAttribute("aria-pressed", String(alwaysOnTop));
    closeMenu();
    speak(desktopWindow ? (alwaysOnTop ? "窗口已置顶。" : "已取消置顶。") : (alwaysOnTop ? "置顶预览已开启。" : "置顶预览已关闭。"));
  } catch (error) {
    closeMenu();
    speak("没能更改置顶状态。", 3200);
    console.error(error);
  } finally {
    topmostButton.disabled = false;
    pendingWindowActions -= 1;
  }
});
homeButton.addEventListener("click", async () => {
  if (character.disabled || characterBodyBusy()) { syncCharacterMenu(); return; }
  pendingWindowActions += 1;
  closeMenu();
  try {
    if (!desktopWindow) {
      speak("桌面预览在这里。");
      return;
    }
    await invoke("return_home");
    syncHitRegions();
    speak("回到角落啦。");
  } catch (error) {
    console.error(error);
    speak("暂时无法回到角落。", 3000);
  } finally {
    pendingWindowActions -= 1;
    syncHitRegions();
  }
});

function finishGesture(allowPet: boolean): void {
  const finished = gesture;
  if (!finished) return;
  gesture = undefined;
  window.clearTimeout(finished.timeout);
  window.cancelAnimationFrame(finished.frame);
  if (character.hasPointerCapture(finished.pointerId)) character.releasePointerCapture(finished.pointerId);
  if (finished.dragging) {
    presentMood("land", 850);
    speak("稳稳落地。", 1500);
  } else if (allowPet) {
    pet();
  }
}

function beginDrag(active: Gesture): void {
  active.dragging = true;
  if (!nativeRuntime) chat.stop();
  setChatFocus(false);
  reading.close();
  resting = false;
  restButton.textContent = "休息一下";
  closeMenu();
  presentMood("drag");
  speak("慢一点呀～", 1800);

  if (!desktopWindow) return;
  resetDragTimeout(active);
  void establishDragOrigin(active, active.screenX, active.screenY);
}

function resetDragTimeout(active: Gesture): void {
  window.clearTimeout(active.timeout);
  active.timeout = window.setTimeout(() => {
    if (gesture === active) finishGesture(false);
  }, 8000);
}

function dragFailed(active: Gesture, error: unknown): void {
  console.error("无法拖动桌宠窗口", error);
  if (gesture === active) {
    finishGesture(false);
    speak("拖动没成功，再试一次吧。", 3000);
  }
}

async function establishDragOrigin(active: Gesture, screenX: number, screenY: number, newScale?: number): Promise<void> {
  if (!desktopWindow) return;
  active.rebasing = true;
  const version = ++active.rebaseVersion;
  try {
    const [position, scale] = await Promise.all([desktopWindow.outerPosition(), newScale ?? desktopWindow.scaleFactor()]);
    if (gesture !== active || active.rebaseVersion !== version) return;
    active.origin = { x: position.x, y: position.y, screenX, screenY, scale };
    active.lastPosition = position;
    active.rebasing = false;
    queueDragMove(active);
  } catch (error) {
    if (active.rebaseVersion === version) dragFailed(active, error);
  }
}

function queueDragMove(active: Gesture): void {
  if (!desktopWindow || gesture !== active || active.rebasing || active.newAnchor || active.movePending || active.frame || !active.origin) return;
  active.frame = window.requestAnimationFrame(() => {
    active.frame = 0;
    const origin = active.origin;
    if (!origin || active.rebasing || active.newAnchor || gesture !== active) return;
    const x = Math.round(origin.x + (active.screenX - origin.screenX) * origin.scale);
    const y = Math.round(origin.y + (active.screenY - origin.screenY) * origin.scale);
    if (active.lastPosition?.x === x && active.lastPosition.y === y) return;
    active.movePending = true;
    active.lastPosition = { x, y };
    // Keep only one native move in flight. Pointer capture and screen
    // coordinates allow movement without handing the input loop to the OS.
    void desktopWindow.setPosition(new PhysicalPosition(x, y)).then(() => {
      active.movePending = false;
      syncHitRegions();
      queueDragMove(active);
    }).catch((error) => dragFailed(active, error));
  });
}

if (desktopWindow) {
  void desktopWindow.onScaleChanged(({ payload }) => {
    const active = gesture;
    if (!active?.dragging) return;
    // The logical screen coordinate system can change at a monitor boundary.
    // Re-anchor on the next input sample using the new physical window origin.
    active.newAnchor = true;
    void establishDragOrigin(active, active.screenX, active.screenY, payload.scaleFactor);
  }).catch((error) => {
    console.error("无法拖动桌宠窗口", error);
  });
}

character.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || !event.isPrimary) return;
  if (stage.dataset.bodyContact === "true") {
    if (!nativeRuntime) chat.stop();
    event.preventDefault();
    return;
  }
  if (!nativeRuntime && chat.busy) chat.stop();
  if (gesture) finishGesture(false);
  event.preventDefault();
  gesture = {
    pointerId: event.pointerId, x: event.clientX, y: event.clientY,
    screenX: event.screenX, screenY: event.screenY,
    dragging: false, timeout: 0, frame: 0, movePending: false, rebasing: false, rebaseVersion: 0, newAnchor: false,
  };
  character.setPointerCapture(event.pointerId);
});

window.addEventListener("pointermove", (event) => {
  const active = gesture;
  if (!active || active.pointerId !== event.pointerId) return;
  if (event.pointerType === "mouse" && event.buttons === 0) {
    finishGesture(false);
    return;
  }
  if (!active.dragging) {
    if (!isDragDistance(active.x, active.y, event.clientX, event.clientY)) return;
    beginDrag(active);
  }
  active.screenX = event.screenX;
  active.screenY = event.screenY;
  if (active.newAnchor && !active.rebasing && active.origin) {
    active.origin.screenX = event.screenX;
    active.origin.screenY = event.screenY;
    active.newAnchor = false;
  }
  if (desktopWindow) resetDragTimeout(active);
  queueDragMove(active);
});
window.addEventListener("pointerup", (event) => {
  if (gesture?.pointerId === event.pointerId) finishGesture(true);
});
window.addEventListener("pointercancel", (event) => {
  if (gesture?.pointerId === event.pointerId) finishGesture(false);
});
window.addEventListener("blur", () => {
  stopEntrance();
  if (gesture) finishGesture(false);
  setChatFocus(false);
});
character.addEventListener("lostpointercapture", () => {
  if (gesture) finishGesture(false);
});
character.addEventListener("click", (event) => {
  if (event.detail === 0) pet();
});

stage.addEventListener("pointermove", (event) => {
  if (character.disabled || resting || mood === "drag" || reading.active || chat.active) return;
  const bounds = character.getBoundingClientRect();
  const x = (event.clientX - bounds.x - bounds.width / 2) / (bounds.width / 2);
  const y = (event.clientY - bounds.y - bounds.height / 2) / (bounds.height / 2);
  actor.lookAt(Math.max(-1, Math.min(1, x)), Math.max(-1, Math.min(1, y)));
});
stage.addEventListener("pointerleave", () => {
  if (!reading.active && !chat.active) actor.lookAt(0, 0);
});

function showModel(): void {
  restoreButton.hidden = true;
  character.disabled = false;
  syncCharacterMenu();
  showDefaultChat();
  syncHitRegions();
}

function syncCharacterMenu(): void {
  homeButton.disabled = character.disabled || characterBodyBusy();
}
function characterBodyBusy(): boolean {
  return Boolean(gesture || pendingWindowActions || reading.active || agentControl.active
    || chat.busy || chat.cleaning || stage.dataset.bodyContact === "true" || stage.dataset.characterActing === "true");
}
stage.addEventListener("perch-motion", () => queueMicrotask(() => { if (!menu.hidden) syncCharacterMenu(); }));
async function exit(): Promise<void> {
  exiting = true;
  stopEntrance();
  awareness.dispose();
  agentControl.cancel();
  chat.close();
  reading.close();
  closeMenu();
  if (desktopWindow) {
    pendingWindowActions += 1;
    try {
      await desktopWindow.close();
    } catch (error) {
      console.error(error);
      exiting = false;
      showDefaultChat();
      speak("暂时无法退出大肥鱼。", 3200);
    } finally {
      pendingWindowActions -= 1;
    }
    return;
  }
  hideSpeech();
  character.disabled = true;
  restoreButton.hidden = false;
}

document.querySelector("#action-exit")!.addEventListener("click", () => void exit());
restoreButton.addEventListener("click", () => {
  exiting = false;
  showModel();
});
window.addEventListener("beforeunload", () => {
  stopEntrance();
  silkObserver.disconnect();
  chat.dispose();
  awareness.dispose();
  actor.destroy();
});

awareness.subscribe(view => {
  sightButton.disabled = !view.available;
  sightButton.textContent = view.paused ? "恢复观察" : "暂停观察";
  sightButton.setAttribute("aria-pressed", String(view.paused));
  syncHitRegions();
});

presentMood("idle");
void actor.ready.catch(error => {
  console.error("初始角色加载失败", error);
  speak("这个角色暂时未能加载，当前伙伴仍可使用。", 4200);
}).finally(syncHitRegions);
showDefaultChat();
syncHitRegions();
void refreshAlwaysOnTop();

if (!smokeTest && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
  entranceFrame = window.requestAnimationFrame(() => {
    entranceFrame = 0;
    const entrance = getCharacter(stage.dataset.characterModel)?.entrance;
    if (exiting || document.hidden || character.disabled || !entrance || gesture || chat.busy || reading.active || mood !== "idle") return;
    cancelEntrance = entrance(stage);
    syncHitRegions();
  });
}

void getNativeMode().then(enabled => {
  nativeRuntime = enabled;
  // Native MiniSkydive owns observation and input. Legacy preview retains its fixtures.
  sightButton.hidden = enabled;
  (document.querySelector("#action-read") as HTMLElement).hidden = enabled;
  if (!desktopWindow || enabled || exiting) return;
  awareness.start();
  const channel = new Channel<string>();
  channel.onmessage = (line) => {
    try { agentControl.receive(line); }
    catch (error) { console.error("外部指令执行失败", error); }
  };
  void invoke<boolean>("connect_agent", { channel }).catch((error) => {
    console.error("无法连接外部控制通道", error);
  });
});
