/**
 * Runs `fn` after every earlier `fn` queued under the same key in `locks`,
 * so the calls for one key run one at a time. The returned promise has
 * `fn`'s result; the queue goes on after a failure.
 */
export function withKeyLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const result = (locks.get(key) ?? Promise.resolve()).then(fn);
  const next = result.then(
    () => {},
    () => {},
  );
  locks.set(key, next);
  void next.then(() => {
    if (locks.get(key) === next) locks.delete(key);
  });
  return result;
}
