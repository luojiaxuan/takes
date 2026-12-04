// IndexedDB for takes that are waiting to upload and for the statistics later checks compare to.

const STORES = ["queue", "stats"];

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("takes", 1);
    req.onupgradeneeded = () => STORES.forEach((s) => req.result.createObjectStore(s, { keyPath: "key" }));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const dbp = open();

function run(store, mode, fn) {
  return dbp.then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req && req.result);
        tx.onerror = () => reject(tx.error);
      }),
  );
}

export const store = {
  put: (s, value) => run(s, "readwrite", (os) => os.put(value)),
  del: (s, key) => run(s, "readwrite", (os) => os.delete(key)),
  all: (s) => run(s, "readonly", (os) => os.getAll()),
};
