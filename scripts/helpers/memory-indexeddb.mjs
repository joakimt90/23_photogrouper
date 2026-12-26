// Copies like structured clone, but keeps File references because Node cannot clone File.
const snapshot = (value) => {
  if (value instanceof Blob || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(snapshot);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, snapshot(entry)]));
};

/** Installs the small part of IndexedDB that bundles use and returns its backing store. */
export function installMemoryIndexedDB() {
  const store = new Map();
  const transaction = () => {
    const tx = { error: null };
    const finish = () => queueMicrotask(() => tx.oncomplete());
    tx.objectStore = () => ({
      put(value) { store.set(value.id, snapshot(value)); finish(); },
      get(id) {
        const request = { result: snapshot(store.get(id)) };
        queueMicrotask(() => { request.onsuccess(); finish(); });
        return request;
      },
      openCursor() {
        const values = [...store.values()].map(snapshot);
        const request = {};
        const step = () => {
          const value = values.shift();
          request.result = value ? { value, continue: () => queueMicrotask(step) } : null;
          request.onsuccess();
          if (!value) finish();
        };
        queueMicrotask(step);
        return request;
      },
    });
    return tx;
  };
  globalThis.indexedDB = {
    open() {
      const request = { result: { close() {}, transaction } };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  return store;
}
