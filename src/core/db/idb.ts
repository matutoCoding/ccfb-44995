/**
 * IndexedDB 档案存储:
 *  - artworks:作品档案元数据
 *  - assets:  三种照片的 PNG Blob(按 artworkId+role)
 *  - kv:      配准状态、分割结果、用户标注蒙版、真值包等结构化状态
 */
import type { Artwork, Role } from '../types';

const DB_NAME = 'uv-oil-painting-lab';
const DB_VERSION = 1;

export interface AssetRecord {
  key: string; // `${artworkId}__${role}`
  artworkId: string;
  role: Role;
  width: number;
  height: number;
  blob: Blob;
  createdAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (): void => {
      const db = req.result;
      if (!db.objectStoreNames.contains('artworks')) {
        db.createObjectStore('artworks', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('assets')) {
        const s = db.createObjectStore('assets', { keyPath: 'key' });
        s.createIndex('artworkId', 'artworkId', { unique: false });
      }
      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv', { keyPath: 'key' });
      }
    };
    req.onsuccess = (): void => resolve(req.result);
    req.onerror = (): void => reject(req.error ?? new Error('IndexedDB 打开失败'));
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = run(t.objectStore(store));
        req.onsuccess = (): void => resolve(req.result);
        req.onerror = (): void => reject(req.error ?? new Error('IndexedDB 事务失败'));
      }),
  );
}

export const idb = {
  async listArtworks(): Promise<Artwork[]> {
    const all = await tx<Artwork[]>('artworks', 'readonly', (s) => s.getAll() as IDBRequest<Artwork[]>);
    return (all ?? []).sort((a, b) => b.createdAt - a.createdAt);
  },
  async putArtwork(a: Artwork): Promise<void> {
    await tx('artworks', 'readwrite', (s) => s.put(a));
  },
  async deleteArtwork(id: string): Promise<void> {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(['artworks', 'assets', 'kv'], 'readwrite');
      t.objectStore('artworks').delete(id);
      const assetIdx = t.objectStore('assets').index('artworkId');
      const cur = assetIdx.openCursor(IDBKeyRange.only(id));
      cur.onsuccess = (): void => {
        const c = cur.result;
        if (c) { c.delete(); c.continue(); }
      };
      t.objectStore('kv').delete(`project:${id}`);
      t.oncomplete = (): void => resolve();
      t.onerror = (): void => reject(t.error ?? new Error('删除失败'));
    });
  },
  async putAsset(rec: AssetRecord): Promise<void> {
    await tx('assets', 'readwrite', (s) => s.put(rec));
  },
  async getAsset(artworkId: string, role: Role): Promise<AssetRecord | undefined> {
    return tx<AssetRecord | undefined>('assets', 'readonly', (s) =>
      s.get(`${artworkId}__${role}`) as IDBRequest<AssetRecord | undefined>);
  },
  async kvGet<T>(key: string): Promise<T | undefined> {
    const rec = await tx<{ key: string; value: T } | undefined>('kv', 'readonly', (s) =>
      s.get(key) as IDBRequest<{ key: string; value: T } | undefined>);
    return rec?.value;
  },
  async kvSet<T>(key: string, value: T): Promise<void> {
    await tx('kv', 'readwrite', (s) => s.put({ key, value }));
  },
  async kvDelete(key: string): Promise<void> {
    await tx('kv', 'readwrite', (s) => s.delete(key));
  },
};
