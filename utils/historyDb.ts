export interface VoiceHistoryRecord {
  id: string;
  createdAt: number;
  text: string;
  voiceName: string;
  modeLabel: string;
  language: string;
  audioBuffer: ArrayBuffer;
  mimeType: string;
}

export interface SaveVoiceHistoryInput {
  text: string;
  voiceName: string;
  modeLabel: string;
  language: string;
  audioBuffer: ArrayBuffer;
  mimeType?: string;
}

const DB_NAME = 'giongnoiviet_history_db';
const DB_VERSION = 1;
const STORE_NAME = 'recordings';
export const MAX_HISTORY_RECORDS = 25;

let dbPromise: Promise<IDBDatabase> | null = null;

function openHistoryDatabase(): Promise<IDBDatabase> {
  if (typeof window === 'undefined' || typeof window.indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is not supported in this browser.'));
  }

  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error('Không thể mở cơ sở dữ liệu lịch sử IndexedDB.'));
    };
  });

  return dbPromise;
}

function getAllRecordsInternal(db: IDBDatabase): Promise<VoiceHistoryRecord[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();

    req.onsuccess = () => {
      const items = (Array.isArray(req.result) ? req.result : []) as VoiceHistoryRecord[];
      items.sort((a, b) => b.createdAt - a.createdAt);
      resolve(items);
    };

    req.onerror = () => {
      reject(req.error ?? new Error('Không thể đọc lịch sử bản thu.'));
    };
  });
}

export async function listHistoryRecordings(): Promise<VoiceHistoryRecord[]> {
  try {
    const db = await openHistoryDatabase();
    const items = await getAllRecordsInternal(db);
    if (items.length <= MAX_HISTORY_RECORDS) {
      return items;
    }

    const staleItems = items.slice(MAX_HISTORY_RECORDS);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const stale of staleItems) {
        store.delete(stale.id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Không thể dọn bản thu cũ.'));
    });

    return items.slice(0, MAX_HISTORY_RECORDS);
  } catch {
    return [];
  }
}

export async function saveHistoryRecording(
  input: SaveVoiceHistoryInput
): Promise<VoiceHistoryRecord[]> {
  const db = await openHistoryDatabase();
  const newRecord: VoiceHistoryRecord = {
    id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.now(),
    text: input.text,
    voiceName: input.voiceName,
    modeLabel: input.modeLabel,
    language: input.language,
    audioBuffer: input.audioBuffer,
    mimeType: input.mimeType || 'audio/wav',
  };

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(newRecord);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Không thể lưu bản thu vào lịch sử.'));
  });

  const allItems = await getAllRecordsInternal(db);
  if (allItems.length > MAX_HISTORY_RECORDS) {
    const staleItems = allItems.slice(MAX_HISTORY_RECORDS);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const stale of staleItems) {
        store.delete(stale.id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Không thể xóa bản thu quá giới hạn.'));
    });
    return allItems.slice(0, MAX_HISTORY_RECORDS);
  }

  return allItems;
}

export async function deleteHistoryRecording(id: string): Promise<VoiceHistoryRecord[]> {
  const db = await openHistoryDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Không thể xóa bản thu.'));
  });
  return getAllRecordsInternal(db);
}

export async function clearHistoryRecordings(): Promise<void> {
  const db = await openHistoryDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Không thể xóa toàn bộ lịch sử.'));
  });
}

export function createHistoryAudioBlob(record: VoiceHistoryRecord): Blob {
  return new Blob([record.audioBuffer], { type: record.mimeType || 'audio/wav' });
}
