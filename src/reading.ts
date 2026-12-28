import { invoke, isTauri } from "@tauri-apps/api/core";
import { ReadingDirector, READY_CUE, type ReadingCue, type ReadingFragment, type ReadingMood } from "./director.ts";
import "./reading.css";

const exampleFragments: readonly ReadingFragment[] = [
  {
    id: "stay", text: "stay",
    explanation: "这里的 stay 表示继续留在原处，主语是你的笔记。",
    followup: "换成 remain，意思相近，语气更正式。",
  },
  {
    id: "device", text: "on this device",
    explanation: "在这台设备上，指的是当前这部手机或电脑。",
    followup: "这里强调笔记的存放位置，也就是你正在用的这台设备。",
  },
  {
    id: "unless", text: "unless",
    explanation: "除非。只有在你选择分享时，笔记才可能离开本机。",
    followup: "如果你没有选择分享，笔记就会继续留在本机。",
  },
];

interface ReadingCallbacks {
  pose: (mood: ReadingMood, x: number, y: number) => void;
  onClose: () => void;
  onLayout: () => void;
}

export interface ReadingCardInput {
  subject: string;
  explanation: string;
  followup?: string;
}

function segmentSelection(text: string): ReadingFragment[] {
  const sentences = text.trim().match(/[^.!?。！？]+[.!?。！？]*|[.!?。！？]+/gu) ?? [];
  const pieces: string[] = [];
  for (const sentence of sentences) {
    const words = Array.from(sentence);
    for (let start = 0; start < words.length; start += 90) {
      const piece = words.slice(start, start + 90).join("");
      if (piece.trim()) pieces.push(piece);
    }
  }
  return pieces.map((piece, index) => ({ id: `selection-${index}`, text: piece }));
}

export function mountReading(stage: HTMLElement, callbacks: ReadingCallbacks): {
  open(): void;
  close(): void;
  presentCard(input: ReadingCardInput): void;
  element: HTMLElement;
  readonly active: boolean;
} {
  const element = document.createElement("section");
  element.className = "reading-card";
  element.hidden = true;
  element.setAttribute("aria-label", "和伙伴一起读");
  element.innerHTML = `
    <header class="reading-header">
      <div class="reading-heading">一起读 <span class="reading-source">英文示例</span></div>
      <div class="reading-header-actions">
        <button type="button" class="reading-sample" hidden>示例</button>
        <button type="button" class="reading-selection">读选区</button>
        <button type="button" class="reading-close">收起</button>
      </div>
    </header>
    <div class="reading-passage" aria-label="共读原文"></div>
    <div class="reading-response" role="status" aria-live="polite"></div>
    <footer class="reading-actions">
      <button type="button" class="reading-explain">解释</button>
      <button type="button" class="reading-followup">追问</button>
      <button type="button" class="reading-pause" disabled>暂停</button>
      <span class="reading-phase" aria-hidden="true"></span>
    </footer>`;
  stage.append(element);

  const passage = element.querySelector<HTMLElement>(".reading-passage")!;
  const source = element.querySelector<HTMLElement>(".reading-source")!;
  const response = element.querySelector<HTMLElement>(".reading-response")!;
  const phase = element.querySelector<HTMLElement>(".reading-phase")!;
  const explain = element.querySelector<HTMLButtonElement>(".reading-explain")!;
  const followup = element.querySelector<HTMLButtonElement>(".reading-followup")!;
  const pause = element.querySelector<HTMLButtonElement>(".reading-pause")!;
  const sample = element.querySelector<HTMLButtonElement>(".reading-sample")!;
  const readSelection = element.querySelector<HTMLButtonElement>(".reading-selection")!;
  const closeButton = element.querySelector<HTMLButtonElement>(".reading-close")!;
  const anchors = new Map<string, HTMLButtonElement>();

  let active = false;
  let mode: "example" | "selection" | "external" = "example";
  let cue = READY_CUE;
  let notice = "";
  let selectionRequest = 0;

  function render(next: ReadingCue): void {
    cue = next;
    element.dataset.phase = cue.phase;
    for (const [id, anchor] of anchors) {
      anchor.setAttribute("aria-pressed", String(id === cue.fragmentId));
    }
    response.textContent = notice || cue.text;
    followup.disabled = !cue.fragmentId;
    explain.disabled = anchors.size === 0;
    pause.disabled = !["thinking", "speaking", "paused"].includes(cue.phase);
    pause.textContent = cue.phase === "paused" ? "继续" : "暂停";
    phase.textContent = ({ ready: "", thinking: "在看这里", speaking: "指给你看", settled: "读完啦", paused: "已暂停" })[cue.phase];

    if (!active) return;
    const anchor = cue.fragmentId && anchors.get(cue.fragmentId);
    const bounds = stage.getBoundingClientRect();
    const anchorBounds = anchor ? anchor.getBoundingClientRect() : null;
    const x = anchorBounds && bounds.width
      ? Math.max(-1, Math.min(1, ((anchorBounds.left + anchorBounds.width / 2 - bounds.left) / bounds.width - .5) * 2))
      : 0;
    callbacks.pose(cue.mood, cue.mood === "point" || cue.mood === "think" ? x : 0,
      cue.mood === "point" || cue.mood === "think" ? -1 : 0);
    callbacks.onLayout();
  }

  const director = new ReadingDirector(render);

  function invalidateSelectionRequest(): void {
    selectionRequest += 1;
    readSelection.disabled = false;
  }

  function execute(kind: "explain" | "followup" | "mark", fragmentId: string): void {
    invalidateSelectionRequest();
    notice = "";
    director.dispatch({ kind, fragmentId });
  }

  function createAnchor(fragment: ReadingFragment): HTMLButtonElement {
    const anchor = document.createElement("button");
    anchor.type = "button";
    anchor.className = "reading-anchor";
    anchor.textContent = fragment.text;
    anchor.dataset.fragment = fragment.id;
    anchor.setAttribute("aria-pressed", "false");
    anchor.addEventListener("click", () => execute(mode === "selection" ? "mark" : "explain", fragment.id));
    anchors.set(fragment.id, anchor);
    return anchor;
  }

  function changeSource(nextMode: "example" | "selection" | "external", fragments: readonly ReadingFragment[]): void {
    mode = nextMode;
    element.dataset.source = mode;
    source.textContent = ({ example: "英文示例", selection: "你的选区", external: "外部指令" })[mode];
    sample.hidden = mode === "example";
    followup.hidden = !fragments.some((fragment) => fragment.followup);
    explain.textContent = mode === "selection" ? "标记" : "解释";
    passage.replaceChildren();
    anchors.clear();
    notice = mode === "selection" ? "点选任一文本片段进行标记。" : "";
    if (mode === "example") {
      passage.append("Your notes ", createAnchor(fragments[0]), " ", createAnchor(fragments[1]), " ",
        createAnchor(fragments[2]), " you choose to share them.");
    } else {
      for (const fragment of fragments) passage.append(createAnchor(fragment));
    }
    passage.scrollTop = 0;
    director.setFragments(fragments);
  }

  function showExample(): void {
    invalidateSelectionRequest();
    changeSource("example", exampleFragments);
  }

  function open(): void {
    if (active) return;
    active = true;
    element.hidden = false;
    showExample();
  }

  function close(): void {
    if (!active) return;
    active = false;
    invalidateSelectionRequest();
    notice = "";
    director.setFragments([]);
    passage.replaceChildren();
    anchors.clear();
    element.hidden = true;
    callbacks.onClose();
    callbacks.onLayout();
  }

  function presentCard(input: ReadingCardInput): void {
    active = true;
    element.hidden = false;
    invalidateSelectionRequest();
    const fragment = { id: "external", text: input.subject, explanation: input.explanation, followup: input.followup };
    changeSource("external", [fragment]);
    execute("explain", fragment.id);
  }

  explain.addEventListener("click", () => {
    const id = cue.fragmentId ?? (mode === "example" ? "unless" : anchors.keys().next().value);
    if (id) execute(mode === "selection" ? "mark" : "explain", id);
  });
  followup.addEventListener("click", () => {
    if (cue.fragmentId) execute("followup", cue.fragmentId);
  });
  pause.addEventListener("click", () => {
    invalidateSelectionRequest();
    notice = "";
    if (cue.phase === "paused") director.resume();
    else director.pause();
  });
  closeButton.addEventListener("click", close);
  sample.addEventListener("click", showExample);

  readSelection.addEventListener("click", async () => {
    const request = ++selectionRequest;
    readSelection.disabled = true;
    notice = "正在读取选区……";
    render(cue);
    try {
      if (!isTauri()) {
        notice = "桌面版可以读选区。仍可继续当前共读。";
        return;
      }
      const selected = await invoke<string>("read_selection");
      if (!active || request !== selectionRequest) return;
      const fragments = segmentSelection(selected);
      if (fragments.length) changeSource("selection", fragments);
      else notice = "没有读到选区。仍可继续当前共读。";
    } catch (error) {
      if (!active || request !== selectionRequest) return;
      notice = typeof error === "string" && error ? error : "暂时读不到选区。仍可继续当前共读。";
    } finally {
      if (active && request === selectionRequest) {
        readSelection.disabled = false;
        render(cue);
      }
    }
  });

  return { open, close, presentCard, element, get active() { return active; } };
}
