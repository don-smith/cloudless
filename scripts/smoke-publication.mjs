/** Observe the selected operation through existing UI controls; never publish or retry it. */
export async function waitForPublication({ contents, checkPublication, waitFor }, label) {
  let lastStatus = "not yet visible";
  try {
    return await waitFor(async () => {
      const visible = await contents();
      if (!visible) return false;
      const actionError = visible.match(/Couldn't finish that \(([a-z0-9_.-]+)\)/u)?.[0];
      const retrying = visible.match(/Sharing is retrying \(([a-z0-9_.-]+)\)/u)?.[0];
      if (retrying) lastStatus = retrying;
      else if (visible.includes("Sharing…")) lastStatus = "sharing";
      if (actionError || retrying || visible.includes("Sharing cancelled.")) {
        throw new Error(`${label}: ${actionError ?? retrying ?? "Sharing cancelled."}`);
      }
      if (visible.includes("Shared. It reaches teammates as they sync.")) return true;
      // The adapter checks enabled state in the same UI turn as the click. Busy or absent
      // controls simply await the next observation under the existing smoke deadline.
      if (visible.includes("Sharing…")) await checkPublication();
      return false;
    }, label);
  } catch (error) {
    error.message += `; last publication status: ${lastStatus} (admission may remain unresolved)`;
    throw error;
  }
}
