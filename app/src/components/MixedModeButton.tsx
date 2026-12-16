import { useEffect, useRef, useState } from 'react';
import { ImagePlus, Layers, Loader2, Palette, Plus, Send, Shirt, Smile, Wand2, X, ImageIcon } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { MAX_MIXED_IMAGES, SCENES, SCENE_KINDS, sceneIsComplete, type SceneKind } from '@/lib/vidu-input';

export interface MixedScene {
  id: string;
  kind: SceneKind;
  text: string;
  image: File | null;
}

const SCENE_ICONS: Record<SceneKind, typeof Wand2> = {
  local: Wand2,
  character: Smile,
  tryon: Shirt,
  style: Palette,
  background: ImageIcon,
};

interface MixedModeButtonProps {
  active: boolean;
  scenes: MixedScene[];
  onScenesChange: (scenes: MixedScene[]) => void;
  /** Called after the user picks the mode (opening the popup also selects it). */
  onActivate: () => void;
  onSend: () => Promise<void>;
  /** Prepares/validates an image before it is attached (resize, format). */
  prepareImage: (file: File) => Promise<File>;
  sending: boolean;
  live: boolean;
}

function SceneList({ used, onPick }: { used: Set<SceneKind>; onPick: (kind: SceneKind) => void }) {
  return (
    <>
      {SCENE_KINDS.map((kind) => {
        const Icon = SCENE_ICONS[kind];
        return (
          <DropdownMenuItem
            key={kind}
            disabled={used.has(kind)}
            onSelect={() => onPick(kind)}
            className="gap-3 rounded-lg px-3 py-2.5 text-[14px] text-fg focus:bg-glass-2/[0.08] focus:text-fg"
          >
            <Icon className="h-4 w-4 text-fg-3" />
            {SCENES[kind].label}
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

function Thumb({ file }: { file: File }) {
  const [src, setSrc] = useState<{ file: File; url: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const reader = new FileReader();
    reader.onload = () => { if (!cancelled) setSrc({ file, url: String(reader.result) }); };
    reader.readAsDataURL(file);
    return () => { cancelled = true; reader.abort(); };
  }, [file]);
  return src?.file === file ? <img src={src.url} alt="" className="h-full w-full object-cover" /> : null;
}

const menuClass = 'glass z-[60] min-w-[220px] rounded-2xl p-1.5 text-fg';

/**
 * "Mixed mode" toolbar button. Clicking it pops up the scene list; picked
 * scenes are combined into one Vidu update when the user presses Send.
 */
export function MixedModeButton({
  active, scenes, onScenesChange, onActivate, onSend, prepareImage, sending, live,
}: MixedModeButtonProps) {
  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const pickingFor = useRef<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);

  const used = new Set(scenes.map((scene) => scene.kind));
  const imageCount = scenes.filter((scene) => scene.image).length;
  const ready = scenes.some((scene) => sceneIsComplete({ kind: scene.kind, text: scene.text, hasImage: Boolean(scene.image) }));

  const addScene = (kind: SceneKind) => {
    onActivate();
    onScenesChange([...scenes, { id: `${kind}-${Date.now()}`, kind, text: '', image: null }]);
    setOpen(true);
  };
  const update = (id: string, patch: Partial<MixedScene>) =>
    onScenesChange(scenes.map((scene) => (scene.id === id ? { ...scene, ...patch } : scene)));
  const remove = (id: string) => onScenesChange(scenes.filter((scene) => scene.id !== id));

  const onFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    const id = pickingFor.current;
    if (!file || !id) return;
    try {
      setImageError(null);
      update(id, { image: await prepareImage(file) });
    } catch {
      setImageError('That image could not be used. Try a JPEG, PNG or WebP under 10 MB.');
    }
  };

  // With no scenes yet, the button itself pops up the scene list.
  if (scenes.length === 0) {
    return (
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            title="Mixed mode: combine character, background, outfit and style edits"
            className={cn('btn-white ml-1 flex h-[34px] shrink-0 items-center gap-2 rounded-lg px-3', active && 'ring-2 ring-violet-500/70')}
          >
            <Layers className="h-3.5 w-3.5 opacity-80" />
            <span className="text-[13px] font-medium">Mixed mode</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" sideOffset={10} className={menuClass}>
          <SceneList used={used} onPick={addScene} />
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (next) onActivate(); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Edit mixed mode scenes"
          className={cn('btn-white ml-1 flex h-[34px] shrink-0 items-center gap-2 rounded-lg px-3', active && 'ring-2 ring-violet-500/70')}
        >
          <Layers className="h-3.5 w-3.5 opacity-80" />
          <span className="text-[13px] font-medium">Mixed mode</span>
          <span className="rounded-full bg-violet-600 px-1.5 text-[10px] font-bold leading-4 text-white">{scenes.length}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={10} className="glass z-[60] w-[340px] rounded-2xl p-3 text-fg">
        <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={onFile} />
        <div className="flex max-h-[46vh] flex-col gap-2 overflow-y-auto pr-0.5">
          {scenes.map((scene) => {
            const Icon = SCENE_ICONS[scene.kind];
            const canAddImage = Boolean(scene.image) || imageCount < MAX_MIXED_IMAGES;
            return (
              <div key={scene.id} className="rounded-xl border border-line/10 bg-glass-2/[0.05] p-2.5">
                <div className="mb-2 flex items-center gap-2">
                  <Icon className="h-3.5 w-3.5 text-fg-3" />
                  <span className="flex-1 text-[12px] font-semibold">{SCENES[scene.kind].label}</span>
                  <button type="button" onClick={() => remove(scene.id)} title="Remove scene" className="rounded p-0.5 text-fg-4 hover:bg-glass-2/[0.08] hover:text-fg">
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    value={scene.text}
                    maxLength={500}
                    onChange={(event) => update(scene.id, { text: event.target.value })}
                    placeholder={SCENES[scene.kind].placeholder}
                    className="h-8 min-w-0 flex-1 rounded-lg border border-line/10 bg-glass-2/[0.06] px-2.5 text-[12px] text-fg placeholder:text-fg-4 focus:border-violet-500/60 focus:outline-none"
                  />
                  {scene.image ? (
                    <button
                      type="button"
                      onClick={() => update(scene.id, { image: null })}
                      title={`Remove ${scene.image.name}`}
                      className="group relative h-8 w-8 shrink-0 overflow-hidden rounded-lg border border-line/15"
                    >
                      <Thumb file={scene.image} />
                      <span className="absolute inset-0 hidden items-center justify-center bg-black/50 group-hover:flex"><X className="h-3.5 w-3.5 text-white" /></span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!canAddImage}
                      onClick={() => { pickingFor.current = scene.id; fileRef.current?.click(); }}
                      title={canAddImage ? 'Add a reference image' : `Up to ${MAX_MIXED_IMAGES} images in mixed mode`}
                      className="btn-white flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                    >
                      <ImagePlus className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {imageError && <p className="mt-2 text-[11px] text-red-500">{imageError}</p>}
        <p className="mt-2 text-[10.5px] text-fg-4">{imageCount}/{MAX_MIXED_IMAGES} images · all scenes are applied together</p>

        <div className="mt-3 flex items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                disabled={used.size === SCENE_KINDS.length}
                className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-[13px] text-fg-2 hover:bg-glass-2/[0.08] disabled:opacity-40"
              >
                <Plus className="h-4 w-4" /> Add scene
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" sideOffset={6} className={menuClass}>
              <SceneList used={used} onPick={addScene} />
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="flex-1" />
          <button
            type="button"
            onClick={() => { onScenesChange([]); setOpen(false); }}
            className="h-8 rounded-lg px-2.5 text-[13px] text-fg-3 hover:bg-glass-2/[0.08] hover:text-fg"
          >
            Clear
          </button>
          <button
            type="button"
            disabled={!ready || sending}
            onClick={() => { void onSend().then(() => setOpen(false), () => {}); }}
            title={live ? 'Apply these scenes now' : 'Save scenes; they apply when you press Start'}
            className="btn-white flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold"
          >
            {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            {live ? 'Send' : 'Save'}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export default MixedModeButton;
