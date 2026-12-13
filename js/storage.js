/**
 * MIA Lecture Fusion v4 — IndexedDB persistence for paid pipeline work.
 * Stores ONE in-progress lecture state (slides text, transcript, fused
 * slides, MCQs) so a page refresh never forces re-paying for transcription
 * or fusion. API keys and the original PDF/audio files are never stored here.
 */
window.LectureStore = (() => {
  const DB_NAME = "mia-lecture-fusion";
  const STORE_NAME = "pipeline-state";
  const STATE_KEY = "current-lecture";

  function openDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error("IndexedDB غير متاح في هذا المتصفح."));
        return;
      }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("تعذر فتح قاعدة الحفظ المحلية."));
      req.onblocked = () => reject(new Error("قاعدة الحفظ المحلية محجوبة من تبويب آخر."));
    });
  }

  async function withStore(mode, run) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, mode);
        const store = tx.objectStore(STORE_NAME);
        let request;
        try {
          request = run(store);
        } catch (err) {
          reject(err);
          return;
        }
        tx.oncomplete = () => resolve(request ? request.result : undefined);
        tx.onerror = () => reject(tx.error || new Error("فشلت عملية الحفظ المحلية."));
        tx.onabort = () => reject(tx.error || new Error("أُلغيت عملية الحفظ المحلية."));
      });
    } finally {
      db.close();
    }
  }

  return {
    load() {
      return withStore("readonly", (store) => store.get(STATE_KEY))
        .then((state) => state || null);
    },
    save(state) {
      return withStore("readwrite", (store) => store.put(state, STATE_KEY));
    },
    clear() {
      return withStore("readwrite", (store) => store.delete(STATE_KEY));
    }
  };
})();
