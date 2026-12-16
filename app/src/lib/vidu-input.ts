import type { ViduEditing } from './vidu-live';

/** Used when a reference image is set: become the uploaded character. */
export const REFERENCE_PROMPT = 'Become the character in <Image1>, keeping the pose, movement and expressions';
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

// ── Mixed mode ────────────────────────────────────────────────────────────────
// Several scenes combined into ONE full-replacement update. Vidu takes at most
// two reference images per update and refers to them as <Image1> / <Image2>.

export type SceneKind = 'character' | 'background' | 'tryon' | 'style' | 'local';

export const SCENE_KINDS: SceneKind[] = ['local', 'character', 'tryon', 'style', 'background'];

export const SCENES: Record<SceneKind, { label: string; placeholder: string; textRequired: boolean }> = {
  local: { label: 'Local Editing', placeholder: 'e.g. add sunglasses, make the hair blue', textRequired: true },
  character: { label: 'Character Swap', placeholder: 'Describe the character, or add a photo', textRequired: false },
  tryon: { label: 'Virtual Try-On', placeholder: 'Describe the outfit, or add a photo', textRequired: false },
  style: { label: 'Style Transfer', placeholder: 'e.g. anime, oil painting, cyberpunk', textRequired: false },
  background: { label: 'Background Swap', placeholder: 'Describe the background, or add a photo', textRequired: false },
};

export const MAX_MIXED_IMAGES = 2;
export const MAX_PROMPT_BYTES = 8192;

export interface SceneInput {
  kind: SceneKind;
  text: string;
  /** Uploaded `ssupload:` URI (or null when the scene has no image). */
  imageUri: string | null;
}

export function sceneIsComplete(scene: { kind: SceneKind; text: string; hasImage: boolean }) {
  const text = scene.text.trim();
  return SCENES[scene.kind].textRequired ? text.length > 0 : text.length > 0 || scene.hasImage;
}

function sceneSentence(kind: SceneKind, text: string, ref: string | null) {
  const detail = text ? ` (${text})` : '';
  switch (kind) {
    case 'character':
      return ref
        ? `Replace the person with the character in ${ref}${detail}, keeping their pose, movement and expressions.`
        : `Turn the person into ${text}, keeping their pose, movement and expressions.`;
    case 'background':
      return ref
        ? `Replace the background with the scene in ${ref}${detail}, keeping the person unchanged.`
        : `Replace the background with ${text}, keeping the person unchanged.`;
    case 'tryon':
      return ref
        ? `Dress the person in the outfit from ${ref}${detail}.`
        : `Dress the person in ${text}.`;
    case 'style':
      return ref
        ? `Restyle the whole video in the visual style of ${ref}${detail}.`
        : `Restyle the whole video as ${text}.`;
    case 'local':
      return ref ? `${text} (use ${ref} as reference).` : `${text.replace(/[.\s]+$/, '')}.`;
  }
}

/** Combine scenes into one prompt + image list. Throws a coded error when invalid. */
export function buildMixedEditing(scenes: SceneInput[]): ViduEditing {
  const images: string[] = [];
  const sentences: string[] = [];
  for (const scene of scenes) {
    const text = scene.text.trim().replace(/\s+/g, ' ');
    if (!sceneIsComplete({ kind: scene.kind, text, hasImage: Boolean(scene.imageUri) })) continue;
    let ref: string | null = null;
    if (scene.imageUri) {
      if (images.length >= MAX_MIXED_IMAGES) throw Object.assign(new Error(), { code: 'TOO_MANY_IMAGES' });
      images.push(scene.imageUri);
      ref = `<Image${images.length}>`;
    }
    sentences.push(sceneSentence(scene.kind, text, ref));
  }
  if (sentences.length === 0) throw Object.assign(new Error(), { code: 'NO_SCENES' });
  const prompt = sentences.length === 1
    ? sentences[0]
    : `Apply all of these edits together while keeping the person's movements: ${sentences.join(' ')}`;
  if (new TextEncoder().encode(prompt).length > MAX_PROMPT_BYTES) {
    throw Object.assign(new Error(), { code: 'PROMPT_TOO_LONG' });
  }
  return { prompt, images, enhance: true };
}
