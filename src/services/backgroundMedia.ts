import {
  currentCustomLandingBackground, setCustomLandingBackground, setLandingBackground,
  type CustomBackgroundOptions, type CustomLandingBackground, type LandingBackground,
} from "./displayPreferences";

export type BackgroundDraft = CustomLandingBackground | (CustomBackgroundOptions & {
  kind: "video" | "image";
  name: string;
  blob: Blob;
});

// Only the opaque key goes into preferences. Wait for transaction completion:
// on quota errors a successful put request can still be rolled back.
function mediaRequest<T>(mode: IDBTransactionMode, request: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("pi_n_backgrounds", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("media");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction("media", mode);
        const result = request(tx.objectStore("media"));
        tx.oncomplete = () => resolve(result.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export async function readBackgroundMedia(id: string): Promise<Blob> {
  const blob = await mediaRequest("readonly", store => store.get(id));
  if (!(blob instanceof Blob)) throw new Error("Missing background media");
  return blob;
}

function removeMedia(id: string) {
  void mediaRequest("readwrite", store => store.delete(id)).catch(() => {});
}

function mediaKey(value: CustomLandingBackground | null) {
  return value && "mediaId" in value ? value.mediaId : null;
}

// Only publish a new key after the settings save succeeds. A rejected save
// discards just the staged file, leaving the current preference and file intact.
export async function stageBackground(draft: BackgroundDraft | null, selected: LandingBackground) {
  let next: CustomLandingBackground | null;
  let pendingId: string | null = null;
  if (draft && "blob" in draft) {
    const mediaId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
    const { blob, ...metadata } = draft;
    await mediaRequest("readwrite", store => store.add(blob, mediaId));
    pendingId = mediaId;
    next = { ...metadata, mediaId };
  } else {
    next = draft;
  }
  return {
    commit() {
      const previous = mediaKey(currentCustomLandingBackground());
      const persisted = setCustomLandingBackground(next);
      pendingId = null;
      setLandingBackground(selected);
      if (persisted && previous && previous !== mediaKey(next)) removeMedia(previous);
    },
    discard() {
      if (pendingId) removeMedia(pendingId);
      pendingId = null;
    },
  };
}
