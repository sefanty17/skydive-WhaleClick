// Compiled only into the hidden verification build. Never reads a real selection.
(() => {
  window.addEventListener("error", event => {
    document.title = "ERROR: " + (event.message || event.target?.tagName);
  }, true);
  window.addEventListener("unhandledrejection", event => {
    document.title = "REJECTED: " + String(event.reason);
  });
  window.addEventListener("load", () => { document.title = "loaded"; });
  let last = "";
  let pointed = false;
  const visible = element => !!element && !element.closest("[hidden]") && element.getBoundingClientRect().height > 0;
  const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  const waitFor = predicate => new Promise(resolve => {
    const check = () => {
      if (predicate()) resolve();
      else setTimeout(check, 25);
    };
    check();
  });
  const setInputValue = (input, value, composing) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      data: value,
      inputType: composing ? "insertCompositionText" : "insertText",
      isComposing: composing,
    }));
  };
  const pressEnter = (input, composing) => {
    const keyCode = composing ? 229 : 13;
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
      isComposing: composing,
    });
    if (event.keyCode !== keyCode) Object.defineProperty(event, "keyCode", { value: keyCode });
    if (event.which !== keyCode) Object.defineProperty(event, "which", { value: keyCode });
    input.dispatchEvent(event);
  };
  const checkSession = async () => {
    const input = document.querySelector("#ai-input");
    const send = document.querySelector("#ai-send");
    const reply = document.querySelector("#ai-reply");
    if (input?.tagName !== "INPUT" || !send || !reply) throw new Error("session UI missing");

    const composed = "中文输入测试";
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: composed }));
    setInputValue(input, composed, true);
    pressEnter(input, true);
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: composed }));
    setInputValue(input, composed, false);
    await delay(50);
    if (send.dataset.action !== "send" || input.value !== composed) {
      throw new Error("Chinese IME sent the message");
    }

    send.click();
    await waitFor(() => send.dataset.action !== "send");
    send.click();
    await waitFor(() => send.dataset.action === "send");

    setInputValue(input, "只用文字回答：十二加十九等于几？请用阿拉伯数字回答。", false);
    pressEnter(input, false);
    await waitFor(() => (reply.textContent || "").includes("31") && send.dataset.action === "send");
    document.title = "session-ok-31";
    await delay(100);
  };
  const observer = new MutationObserver(() => {
    const card = document.querySelector(".reading-card");
    const stage = document.querySelector("#stage");
    if (!card || !stage) return;
    const state = [card.dataset.source, card.dataset.phase, stage.dataset.mood].join("/");
    if (state !== last) { last = state; document.title = state; }
    if (pointed && card.hidden && stage.dataset.mood === "idle") {
      const input = document.querySelector("#ai-input");
      if (!visible(input) || input.tagName !== "INPUT" || !visible(document.querySelector("#ai-voice"))
        || !visible(document.querySelector("#ai-send")) || visible(document.querySelector("#ai-panel"))
        || visible(document.querySelector("#menu-toggle")) || visible(document.querySelector("#sight-indicator"))) return;
      observer.disconnect();
      if (window.__perchCheckSession === true) {
        checkSession().then(
          () => { document.title = "perch-check-passed"; },
          error => { document.title = "ERROR: " + (error?.message || String(error)); }
        );
      } else {
        document.title = "perch-check-passed";
      }
    } else if (!pointed && card.dataset.source === "external"
      && card.dataset.phase === "speaking" && stage.dataset.mood === "point"
      && card.querySelector(".reading-anchor")?.textContent === "unless"
      && card.querySelector(".reading-response")?.textContent === "除非") {
      pointed = true;
      card.querySelector(".reading-close").click();
    }
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
})();
