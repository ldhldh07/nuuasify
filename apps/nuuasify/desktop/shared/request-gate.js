/** Effect boundary: joins duplicate in-flight operations and releases them on every outcome. */
export function createRequestGate() {
  const pending = new Map();
  return {
    isPending: key => pending.has(key),
    run(key, task) {
      if (pending.has(key)) return pending.get(key);
      const request = Promise.resolve().then(task).finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
  };
}
