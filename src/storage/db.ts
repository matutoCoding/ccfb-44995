/**
 * IndexedDB 持久化:作品档案、图像 Blob、配准/分析结果(含 TypedArray)
 */
import { AnalysisRecord, ArtworkRecord, ImageKind, ImageRecord } from '../imaging/types';

const DB_NAME = 'uv-inspection-db';
const DB_VERSION = 1;

const STORE = {
  artworks: 'artworks',
  images: 'images',
  analyses: 'analyses',
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE.artworks)) {
        db.createObjectStore(STORE.artworks, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE.images)) {
        db.createObjectStore(STORE.images, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE.analyses)) {
        db.createObjectStore(STORE.analyses, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export async function putArtwork(record: ArtworkRecord): Promise<void> {
  await tx(STORE.artworks, 'readwrite', (s) => s.put(record));
}

export async function getAllArtworks(): Promise<ArtworkRecord[]> {
  return tx(STORE.artworks, 'readonly', (s) => s.getAll() as IDBRequest<ArtworkRecord[]>);
}

export async function getArtwork(id: string): Promise<ArtworkRecord | undefined> {
  return tx(STORE.artworks, 'readonly', (s) => s.get(id));
}

export async function deleteArtwork(id: string): Promise<void> {
  await tx(STORE.artworks, 'readwrite', (s) => s.delete(id));
  // 连带删除图像与分析
  const allImages = await tx(STORE.images, 'readonly', (s) => s.getAll() as IDBRequest<ImageRecord[]>);
  for (const im of allImages.filter((x) => x.artworkId === id)) {
    await tx(STORE.images, 'readwrite', (s) => s.delete(im.id));
  }
  const allAnalysis = await tx(STORE.analyses, 'readonly', (s) => s.getAll() as IDBRequest<AnalysisRecord[]>);
  for (const an of allAnalysis.filter((x) => x.artworkId === id)) {
    await tx(STORE.analyses, 'readwrite', (s) => s.delete(an.id));
  }
}

export async function putImage(record: ImageRecord, blob: Blob): Promise<void> {
  await tx(STORE.images, 'readwrite', (s) => s.put({ ...record, blob }));
}

export async function getImagesOfArtwork(artworkId: string): Promise<(ImageRecord & { blob: Blob })[]> {
  const all = await tx(STORE.images, 'readonly', (s) => s.getAll() as IDBRequest<(ImageRecord & { blob: Blob })[]>);
  return all.filter((x) => x.artworkId === artworkId);
}

export async function getImageBlob(blobId: string): Promise<Blob | undefined> {
  const rec = await tx(STORE.images, 'readonly', (s) => s.get(blobId) as IDBRequest<{ blob: Blob } | undefined>);
  return rec?.blob;
}

/** 结构化克隆可直接存储 TypedArray,分析结果整体落库 */
export async function putAnalysis(record: AnalysisRecord): Promise<void> {
  await tx(STORE.analyses, 'readwrite', (s) => s.put(record));
}

export async function getAnalysis(artworkId: string): Promise<AnalysisRecord | undefined> {
  const all = await tx(STORE.analyses, 'readonly', (s) => s.getAll() as IDBRequest<AnalysisRecord[]>);
  return all.find((x) => x.artworkId === artworkId);
}

export function newId(prefix = 'id'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type { ImageKind };
