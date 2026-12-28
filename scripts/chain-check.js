(() => {
  const phases = { moving: "moving", reaching: "moving", touching: "touching", recovering: "recovering", returning: "recovering" };
  const MAX_DYNAMIC = 297, INTERVAL = 70, STARTUP = 300, POLL = 35;
  let pending = false, frames = 0, last = -Infinity, readyAt = null, ready = false;

  function call(args) {
    pending = true;
    let request;
    try { request = window.__TAURI_INTERNALS__.invoke("chain_snapshot", args); }
    catch (error) { request = Promise.reject(error); }
    Promise.resolve(request).then(
      () => { pending = false; },
      error => { pending = false; console.warn("[chain-check] chain_snapshot failed", error); },
    );
  }

  function capture(phase, now) {
    if (!phase || frames >= MAX_DYNAMIC) return;
    frames += 1;
    last = now;
    call({ phase });
  }

  function tick() {
    if (pending) return;
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (document.readyState !== "complete" || typeof invoke !== "function") return;
    const now = performance.now();
    if (readyAt === null) readyAt = now;
    const stage = document.querySelector("#stage");
    const silk = stage?.dataset.silk;
    if (silk === "entrance") {
      if (now - last >= INTERVAL) capture("entrance", now);
      return;
    }
    if (!ready) {
      if (now - readyAt < STARTUP) return;
      ready = true;
      call({ phase: "ready" });
      return;
    }
    if (frames >= MAX_DYNAMIC) { clearInterval(timer); return; }
    const phase = silk === "swing" ? "swing"
      : stage?.dataset.bodyContact === "true"
        ? phases[stage.dataset.motionPhase] ?? "recovering"
        : "";
    if (phase && now - last >= INTERVAL) capture(phase, now);
  }

  const timer = setInterval(tick, POLL);
})();
