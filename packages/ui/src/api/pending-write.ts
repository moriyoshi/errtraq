// This lives outside the route components: in-app router navigation does not abort fetches, and
// the guard must remain active even if the component that started a write has unmounted.
let pending = 0;
function warn(event: BeforeUnloadEvent) {
  event.preventDefault();
  // Older browsers require the legacy value; the browser supplies its own generic message.
  event.returnValue = true;
}

/** Keep the unload guard until every outstanding operation (including bulk batches) settles. */
export async function pendingWrite<T>(operation: () => Promise<T>): Promise<T> {
  if (pending++ === 0 && typeof window !== "undefined")
    window.addEventListener("beforeunload", warn);
  try {
    return await operation();
  } finally {
    if (--pending === 0 && typeof window !== "undefined")
      window.removeEventListener("beforeunload", warn);
  }
}
