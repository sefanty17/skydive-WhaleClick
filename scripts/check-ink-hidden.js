// Injected into both WebViews only by the PERCH_CHECK_INK smoke-test build.
(() => {
  const channel = new BroadcastChannel("perch-ink-test");
  const invoke = (...args) => window.__TAURI_INTERNALS__.invoke(...args);
  async function mustReject(command) {
    if (!window.__TAURI_INTERNALS__?.invoke) throw new Error("missing Tauri bridge");
    try {
      await invoke(command);
    } catch {
      return;
    }
    throw new Error("unexpected access to " + command);
  }

  if (location.pathname.endsWith("/ink.html")) {
    let previous = "";
    new MutationObserver(async () => {
      const root = document.querySelector("#ink");
      if (!root || previous === root.textContent) return;
      previous = root.textContent;
      const state = previous || "empty";
      try {
        await Promise.all([
          mustReject("session_stop"), mustReject("get_pet_topmost"),
          mustReject("plugin:window|is_visible"),
        ]);
        channel.postMessage(document.hasFocus() ? "overlay took focus" : state);
      } catch (error) {
        channel.postMessage(String(error));
      }
    }).observe(document, { childList: true, subtree: true });
    return;
  }

  const clear = { shape: "clear", params: {}, auto: true };
  const draw = ink => invoke("present_ink", { ink });
  async function expect(ink, expected) {
    const observed = new Promise(resolve => { channel.onmessage = event => resolve(event.data); });
    await draw(ink);
    const result = await observed;
    if (result !== expected) throw new Error("expected " + expected + ", got " + result);
  }
  async function run() {
    await mustReject("ink_ready");
    await draw(clear);
    await expect({ shape: "caption", params: { text: "first" } }, "first");
    await expect(clear, "empty");
    await expect({ shape: "label", params: { nx: 0.5, ny: 0.5, text: "second" } }, "second");
    document.title = "perch-ink-check-passed";
  }
  window.addEventListener("DOMContentLoaded", () => {
    run().catch(error => { document.title = "ink-check-error " + String(error); });
  }, { once: true });
})();
