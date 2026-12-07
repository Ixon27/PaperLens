export function createDebouncedWrite<T>(write: (value: T) => Promise<unknown>, onError: (error: unknown) => void) {
  type Snapshot = { value: T };
  let pending: Snapshot | undefined;
  let inFlight: { snapshot: Snapshot; saved: Promise<void> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function send(next: typeof pending) {
    while (inFlight) {
      const { snapshot, saved } = inFlight;
      try { await saved; }
      catch (error) {
        // A newer snapshot can still be saved if the older request failed.
        if (!next || next === snapshot) throw error;
      }
    }
    if (!next || pending !== next) return;
    pending = undefined;
    const saved = write(next.value).then(
      () => {},
      (error: unknown) => {
        pending ??= next;
        throw error;
      },
    ).finally(() => { inFlight = undefined; });
    inFlight = { snapshot: next, saved };
    await saved;
  }

  function queue(value: T) {
    clearTimeout(timer);
    return (pending = { value });
  }

  async function flush() {
    do {
      clearTimeout(timer);
      await send(pending);
    } while (pending);
  }

  return {
    schedule(value: T) {
      const next = queue(value);
      timer = setTimeout(() => void send(next).catch(onError), 500);
    },
    replace(value: T) {
      queue(value);
      return flush();
    },
    hasWork: () => pending !== undefined || inFlight !== undefined,
    flush,
  };
}
