import type { ViduEditing } from './vidu-live';

/** Used when a reference image is set: become the uploaded character. */
export const REFERENCE_PROMPT = 'Become the character in the reference image';
/** Used before any image is chosen: S3 needs a non-empty prompt. */
export const PASSTHROUGH_PROMPT = 'Keep the scene and the person exactly as they are';

/** Full replacement editing state (Vidu does not merge updates). */
export function editingFor(imageUri: string | null): ViduEditing {
  return imageUri
    ? { prompt: REFERENCE_PROMPT, images: [imageUri], enhance: true }
    : { prompt: PASSTHROUGH_PROMPT, images: [], enhance: true };
}

export async function fileToDataUrl(file: Blob): Promise<{ dataUrl: string; width: number; height: number }> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(Object.assign(new Error(), { code: 'IMAGE_UNAVAILABLE' }));
    reader.readAsDataURL(file);
  });
  const bitmap = await createImageBitmap(file).catch(() => {
    throw Object.assign(new Error(), { code: 'REFERENCE_IMAGE_INVALID' });
  });
  try {
    return { dataUrl, width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}
