export function createWorkerWakeup(repo) {
  let revision = 0, closed = false;
  const waiters = new Set(), cooling = new Set();
  const wake = () => {
    revision++;
    for (const listener of waiters) listener();
    if (closed) for (const settle of cooling) settle();
  };
  const unsubscribe = repo.subscribeChanges(wake, { all: true });
  return {
    cursor: () => revision,
    wait(cursor, delay, minimum = 0) {
      const floor = Math.max(0, Math.min(minimum, delay, 30000));
      if (closed || (!floor && cursor !== revision)) return Promise.resolve();
      return new Promise(resolve => {
        const readyAt = Date.now() + floor;
        const settle = () => { clearTimeout(timer); waiters.delete(onChange); cooling.delete(settle); resolve(); };
        const onChange = () => {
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
        if (closed || cursor !== revision) onChange();
      });
    },
    close() { if (closed) return; closed = true; unsubscribe(); wake(); },
  };
}
