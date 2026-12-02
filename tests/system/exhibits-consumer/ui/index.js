// Package UI of the test-only Exhibits fixture consumer. Hand written, no build step; it never
// ships. It drives the Consumer Backend's UI operations for the packaged smoke and for manual
// checks in a dev profile: each button creates a private Draft through the real Exhibits Ports,
// and the outcome is shown as visible text that Accessibility can read.
//
// "Create private revision 2 in 30 s" returns at once and updates in the Backend after the delay, so
// there is time to show Exhibits with revision 1 open and watch it change without reselecting.
// The Shell unmounts this UI when Exhibits is shown; the Backend keeps running.
//
// "Open unsandboxed frame probe" frames this Package's own content view of the isolation probe
// in an iframe created WITHOUT a `sandbox` attribute. This UI may nest content only because the
// Consumer declares `teamarness.content-views`; the probe must still report an opaque origin,
// because the content scheme's CSP carries `sandbox allow-scripts`. The production Exhibits UI
// never creates such a frame.

const PRIVATE_DRAFTS = [
  ["Create private revision 1", { fixture: "revision-1" }],
  ["Create private revision 2", { fixture: "revision-2", exhibitId: "fixture-revision-1" }],
  ["Create private revision 2 in 30 s", { fixture: "revision-2", exhibitId: "fixture-revision-1", delayMs: 30000 }],
  ["Create private media", { fixture: "media" }],
  ["Create second private Exhibit", { fixture: "revision-1", exhibitId: "fixture-second", title: "Second Exhibit fixture" }],
  ["Create private isolation probe", { fixture: "isolation-probe" }],
];

function codeOf(error) {
  if (typeof error !== "object" || error === null) return "unknown";
  return error.packageError?.details?.code ?? error.packageError?.code ?? error.code ?? "unknown";
}

export async function mount(context) {
  const container = document.createElement("div");
  const heading = document.createElement("h1");
  heading.textContent = "Exhibits fixture consumer";
  const privacy = document.createElement("p");
  privacy.textContent = "These Ports create private Drafts only. Share a selected revision explicitly in the Person Exhibits UI; no Snapshot publication Port exists.";
  const controls = document.createElement("div");
  const log = document.createElement("ul");
  log.setAttribute("aria-label", "Fixture log");
  const frameSlot = document.createElement("div");

  const record = (text) => {
    const item = document.createElement("li");
    item.textContent = text;
    log.append(item);
  };

  const button = (label, action) => {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    element.addEventListener("click", async () => {
      element.disabled = true;
      try {
        await action();
      } catch (error) {
        record(`${label} failed: ${codeOf(error)}`);
      } finally {
        element.disabled = false;
      }
    });
    controls.append(element);
  };

  for (const [label, request] of PRIVATE_DRAFTS) {
    button(label, async () => {
      const published = await context.client.request("fixture.publish", request);
      if (published.scheduledInMs !== undefined) {
        record(`Scheduled ${published.exhibitId} in ${published.scheduledInMs} ms`);
      } else {
        record(`Created private ${published.exhibitId} revision ${published.revision} (${published.chunksSent} chunks)`);
      }
    });
  }
  button("Open unsandboxed frame probe", async () => {
    const { url } = await context.client.request("frame.probe", {});
    const frame = document.createElement("iframe");
    // Deliberately no `sandbox` attribute: this frame checks the content scheme's own guarantee.
    frame.setAttribute("title", "Unsandboxed content frame");
    frame.style.width = "100%";
    frame.style.height = "360px";
    frame.src = `${url}#unsandboxed`;
    frameSlot.replaceChildren(frame);
    record("Opened unsandboxed frame probe");
  });

  // Explicit fixture-only Agent rights proof. Snapshot creation is deliberately absent.
  let boundAgent = false;
  const agent = document.createElement("fieldset");
  const legend = document.createElement("legend");
  legend.textContent = "Agent archive proof (disposable Workspace only)";
  const snapshotId = document.createElement("input");
  snapshotId.setAttribute("aria-label", "Snapshot Record ID for Agent archive");
  snapshotId.placeholder = "64-hex Snapshot Record ID";
  agent.append(legend, snapshotId);
  button("Bind fixture Agent", async () => {
    const bound = await context.client.request("agent.bind", {});
    boundAgent = true;
    record(`Bound fixture Agent ${bound.principalId}`);
  });
  button("Enable Agent Exhibits Ports", async () => {
    if (!boundAgent) throw new Error("bind_fixture_agent_first");
    await context.client.request("ports.enable", {});
    record("Enabled Agent Exhibits Ports");
  });
  button("Unbind fixture Agent", async () => {
    await context.client.request("agent.unbind", {});
    boundAgent = false;
    record("Unbound fixture Agent");
  });
  for (const [label, archived] of [["Archive selected Snapshot as Agent", true], ["Unarchive selected Snapshot as Agent", false]]) {
    // Keep a failed/uncertain command's exact payload; no automatic replay and no new ID.
    let pending;
    button(label, async () => {
      if (!boundAgent) throw new Error("bind_fixture_agent_first");
      if (!/^[a-f0-9]{64}$/.test(snapshotId.value)) throw new Error("invalid_snapshot_id");
      if (pending && pending.snapshotId !== snapshotId.value) throw new Error("resolve_pending_archive_first");
      pending ??= { snapshotId: snapshotId.value, archived, operationId: crypto.randomUUID().replaceAll("-", "") };
      const result = await context.client.request("port.call", { operation: "snapshot.archive", kind: "command", payload: pending });
      if (!result.ok) { record(`${label} refused: ${result.code}; keep the same ID and inspect state before an explicit retry`); return; }
      record(`${label}: ${result.value.state}`);
      if (result.value.state === "complete") pending = undefined;
    });
  }
  container.append(heading, privacy, agent, controls, log, frameSlot);
  context.root.append(container);

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    container.remove();
  };
}
