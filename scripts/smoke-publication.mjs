// The sidebar legend always shows "Shared" and "Sharing…", so only the pending notice, the success
// message or the selected revision's header state count as publication evidence.
const PENDING = "Sharing… This continues";
const SHARED_MESSAGE = "Shared. It reaches teammates as they sync.";
// The header reads "Revision <n> · Shared"; Accessibility may list the state as a separate entry.
const SHARED_HEADER = /Revision \d+ · (?:(?!Revision |Sharing|Only on this device|Removed)[^])*?Shared(?! by)/u;

/** Observe the selected operation through existing UI controls; never publish or retry it. */
export async function waitForPublication({ contents, checkPublication, waitFor }, label) {
  let lastStatus = "not yet visible";
  try {
    return await waitFor(async () => {
      const visible = await contents();
      if (!visible) return false;
      const actionError = visible.match(/Couldn't finish that \(([a-z0-9_.-]+)\)/u)?.[0];
      const retrying = visible.match(/Sharing is retrying \(([a-z0-9_.-]+)\)/u)?.[0];
      const pending = visible.includes(PENDING);
      if (retrying) lastStatus = retrying;
      else if (pending) lastStatus = "sharing";
      if (actionError || retrying || visible.includes("Sharing cancelled.")) {
        throw new Error(`${label}: ${actionError ?? retrying ?? "Sharing cancelled."}`);
      }
      // A completion found by a passive re-read clears the notice without the message.
      if (visible.includes(SHARED_MESSAGE) || (!pending && SHARED_HEADER.test(visible))) return true;
      // The adapter checks enabled state in the same UI turn as the click. Busy or absent
      // controls simply await the next observation under the existing smoke deadline.
      if (pending) await checkPublication();
      return false;
    }, label);
  } catch (error) {
    error.message += `; last publication status: ${lastStatus} (admission may remain unresolved)`;
    throw error;
  }
}
