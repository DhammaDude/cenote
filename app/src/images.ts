import { useEffect, useState } from "react";

import { getBlob } from "./blobs";
import { imageTooLarge, imageType } from "./profile";

// Browser-only helpers for the showcase pictures.

/** Largest picture kept after resizing. Well under the store's 4 MB file limit. */
export const IMAGE_MAX_BYTES = 1_500_000;

/**
 * Re-draw a picture the business picked at a sensible size. Re-encoding also drops
 * everything but the pixels, such as the GPS position a phone camera writes into a photo.
 */
export async function prepareImage(file: File, maxSide: number, keepAlpha = false): Promise<Uint8Array> {
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
    throw new Error(`${file.name}: use a PNG, JPEG, WebP or GIF picture`);
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${file.name}: this picture could not be read`);
  }
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const encode = (type: string, quality?: number) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  for (const quality of [0.86, 0.72, 0.6]) {
    let blob = await encode("image/webp", quality);
    // A browser that cannot write WebP hands back a PNG; use JPEG (or PNG for a logo) instead.
    if (!blob || blob.type !== "image/webp") blob = await encode(keepAlpha ? "image/png" : "image/jpeg", quality);
    if (blob && blob.size <= IMAGE_MAX_BYTES) return new Uint8Array(await blob.arrayBuffer());
  }
  throw new Error(`${file.name}: this picture is too large even after resizing`);
}

const cache = new Map<string, Promise<string | null>>();

/**
 * A showcase picture by its hash, as an object URL. The bytes come through getBlob,
 * which checks them against the hash, so the store cannot swap a raise's pictures.
 */
export function useBlobImage(hash: string | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!hash) return setUrl(null);
    let live = true;
    let pending = cache.get(hash);
    if (!pending) {
      pending = getBlob(hash)
        .then((bytes) => {
          const type = bytes && imageType(bytes);
          // Not a supported picture, or too big to show safely: show nothing.
          return bytes && type && !imageTooLarge(bytes) ? URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type })) : null;
        })
        .catch(() => null);
      cache.set(hash, pending);
    }
    pending.then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [hash]);
  return url;
}
