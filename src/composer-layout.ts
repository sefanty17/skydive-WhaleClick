const contexts = new WeakMap<Document, CanvasRenderingContext2D | null>();
const fitted = new WeakMap<HTMLTextAreaElement, { text: string; available: number; font: string }>();

// Measure real glyph widths so Chinese, Latin text and voice drafts grow alike.
export function fitComposer(composer: HTMLElement, input: HTMLTextAreaElement): void {
  const doc = composer.ownerDocument;
  // Protocol tests use a deliberately small DOM; layout belongs to the browser.
  if (!doc?.defaultView || composer.hidden) return;
  const style = doc.defaultView.getComputedStyle(input);
  const font = style.font || `${style.fontSize} ${style.fontFamily}`;
  const text = input.value || input.dataset.voiceDraft || "";
  const stage = composer.parentElement;
  const available = Number.parseFloat(stage?.style.getPropertyValue("--chat-available-width") ?? "") || 356;
  const previous = fitted.get(input);
  if (previous?.text === text && previous.available === available && previous.font === font) return;
  let textWidth = 0;
  if (text) {
    if (!contexts.has(doc)) contexts.set(doc, doc.createElement("canvas").getContext("2d"));
    const context = contexts.get(doc);
    if (!context) return;
    context.font = font;
    for (const line of text.split("\n")) textWidth = Math.max(textWidth, context.measureText(line).width);
  }
  const width = Math.min(available, 356, Math.max(178, Math.ceil(textWidth) + 108));
  composer.style.setProperty("--composer-width", `${width}px`);
  // Read after width reflow. Native textarea wrapping also measures voice drafts
  // shown as placeholders; ordinary idle status hints keep the compact height.
  input.style.height = "22px";
  const textHeight = text ? Math.min(66, Math.max(22, input.scrollHeight)) : 22;
  input.style.height = `${textHeight}px`;
  input.style.overflowY = text && input.scrollHeight > 66 ? "auto" : "hidden";
  composer.style.setProperty("--composer-height", `${Math.max(54, textHeight + 16)}px`);
  fitted.set(input, { text, available, font });
}
