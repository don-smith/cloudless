/** Observe the selected operation through existing UI controls; never publish or retry it. */
export async function waitForPublication({ contents, checkPublication, waitFor }, label) {
  let lastStatus = "not yet visible";
  try {
    return await waitFor(async () => {
      const visible = await contents();
      if (!visible) return false;
      const actionError = visible.match(/Action not confirmed: [a-z0-9_.-]+/u)?.[0];
      const publication = visible.match(/Publication (captured|ready|admitted|committed|cancelled)( · [a-z0-9_.-]+)?/u);
      if (publication) lastStatus = publication[0];
      if (actionError || publication?.[1] === "cancelled" || publication?.[2]) {
        throw new Error(`${label}: ${actionError ?? lastStatus}`);
      }
      if (visible.includes("Committed locally")) return true;
      // The adapter checks enabled state in the same UI turn as the click. Busy or absent
      // controls simply await the next observation under the existing smoke deadline.
      if (visible.includes("Check publication")) await checkPublication();
      return false;
    }, label);
  } catch (error) {
    error.message += `; last publication status: ${lastStatus} (admission may remain unresolved)`;
    throw error;
  }
}
