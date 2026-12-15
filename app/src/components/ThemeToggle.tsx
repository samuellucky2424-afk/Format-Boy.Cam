import { useTheme } from 'next-themes';
import { Moon, Sun } from 'lucide-react';
import { cn } from '@/lib/utils';

interface ThemeToggleProps {
  className?: string;
  size?: 'sm' | 'md';
}

/** Round light/dark mode switch. */
export function ThemeToggle({ className, size = 'md' }: ThemeToggleProps) {
  const { resolvedTheme, setTheme } = useTheme();
  // Client-only app: next-themes resolves the stored theme synchronously.
  const isDark = resolvedTheme !== 'light';
  const label = isDark ? 'Switch to light mode' : 'Switch to dark mode';
  const dims = size === 'sm' ? 'h-8 w-8' : 'h-9 w-9';
  const icon = size === 'sm' ? 'h-4 w-4' : 'h-[18px] w-[18px]';

  return (
    <button
      type="button"
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      title={label}
      aria-label={label}
      className={cn(
        'btn-white app-region-no-drag relative flex shrink-0 items-center justify-center rounded-full',
        dims,
        className
      )}
    >
      <Sun
        className={cn(
          icon,
          'absolute text-amber-500 transition-all duration-300',
          isDark ? 'rotate-90 scale-0 opacity-0' : 'rotate-0 scale-100 opacity-100'
        )}
      />
      <Moon
        className={cn(
          icon,
          'absolute text-indigo-600 transition-all duration-300',
          isDark ? 'rotate-0 scale-100 opacity-100' : '-rotate-90 scale-0 opacity-0'
        )}
      />
    </button>
  );
}

export default ThemeToggle;
