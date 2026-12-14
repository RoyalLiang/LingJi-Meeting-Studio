export function createWorkerWakeup(repo) {
  let revision = 0, closed = false;
  const waiters = new Set(), cooling = new Set();
  const lanes = new Map();
  let broadcast = 0;
  const cursor = lane => lane ? Math.max(broadcast, lanes.get(lane) || 0) : revision;
  const wake = (_ids, affected) => {
    revision++;
    if (!affected) broadcast = revision;
    else for (const lane of affected) lanes.set(lane, revision);
    for (const listener of waiters) listener();
    if (closed) for (const settle of cooling) settle();
  };
  const unsubscribe = repo.subscribeChanges(wake, { all: true });
  return {
    cursor,
    wait(snapshot, delay, minimum = 0, lane) {
      const floor = Math.max(0, Math.min(minimum, delay, 30000));
      if (closed || (!floor && snapshot !== cursor(lane))) return Promise.resolve();
      return new Promise(resolve => {
        const readyAt = Date.now() + floor;
        const settle = () => { clearTimeout(timer); waiters.delete(onChange); cooling.delete(settle); resolve(); };
        const onChange = () => {
          if (!closed && snapshot === cursor(lane)) return;
          const remaining = readyAt - Date.now();
          if (closed || remaining <= 0) return settle();
          // Remember the first change and unsubscribe this lane until it can
          // work. Further commits cannot bring its next run forward.
          waiters.delete(onChange);
          cooling.add(settle);
          clearTimeout(timer);
          timer = setTimeout(settle, Math.min(floor, remaining));
        };
        let timer = setTimeout(settle, Math.max(1, Math.min(30000, delay)));
        waiters.add(onChange);
        if (closed || snapshot !== cursor(lane)) onChange();
      });
    },
    close() { if (closed) return; closed = true; unsubscribe(); wake(); },
  };
}
