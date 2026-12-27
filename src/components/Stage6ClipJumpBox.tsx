import React, { useRef, useState } from 'react';
import { Search } from 'lucide-react';

interface Stage6ClipJumpBoxProps {
  /** Must be unique in the DOM per instance (e.g. `stage6-clip-jump-input` vs `stage6-clip-jump-input-14`). */
  inputId: string;
  /** Stable callback (e.g. via `useCallback`) so ~387 memoized clip cards do not re-render while typing. */
  onJump: (rawVal: string) => void;
  compact?: boolean;
}

/**
 * Isolated numeric clip jumper ("Ir a Clip #:").
 * Keeps its typed value and blur-guard ref strictly local so typing in one clip card
 * never mirrors across cards or triggers full Stage 6 list re-renders.
 */
const Stage6ClipJumpBox = React.memo(function Stage6ClipJumpBox({
  inputId,
  onJump,
  compact = false,
}: Stage6ClipJumpBoxProps) {
  const [value, setValue] = useState<string>('');
  const skipNextBlurRef = useRef<boolean>(false);

  return (
    <div
      className={
        compact
          ? 'flex items-center gap-1 bg-slate-900/95 border border-amber-500/50 focus-within:border-amber-400 focus-within:ring-2 focus-within:ring-amber-400/30 rounded-lg px-2 py-0.5 shadow-sm transition shrink-0'
          : 'flex items-center gap-1.5 bg-slate-950/90 border border-amber-500/50 focus-within:border-amber-400 focus-within:ring-2 focus-within:ring-amber-400/30 rounded-xl px-2.5 py-1 shadow-sm transition'
      }
    >
      <Search className={compact ? 'w-3 h-3 text-amber-400 shrink-0' : 'w-3.5 h-3.5 text-amber-400 shrink-0'} />
      <label
        htmlFor={inputId}
        className={
          compact
            ? 'text-[10px] font-bold text-amber-300 select-none whitespace-nowrap'
            : 'text-[11px] font-bold text-amber-300 select-none whitespace-nowrap'
        }
      >
        Ir a Clip #:
      </label>
      <input
        id={inputId}
        type="text"
        inputMode="numeric"
        pattern="[0-9]*"
        maxLength={4}
        placeholder="Ej: 14"
        value={value}
        onChange={(e) => setValue(e.target.value.replace(/\D+/g, ''))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            skipNextBlurRef.current = true;
            const raw = value;
            setValue('');
            if (raw.trim()) onJump(raw);
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            skipNextBlurRef.current = true;
            setValue('');
            e.currentTarget.blur();
          }
        }}
        onBlur={() => {
          if (skipNextBlurRef.current) {
            skipNextBlurRef.current = false;
            return;
          }
          const raw = value;
          setValue('');
          if (raw.trim()) onJump(raw);
        }}
        className={
          compact
            ? 'w-14 bg-transparent text-slate-100 text-[11px] font-mono font-bold focus:outline-none placeholder:text-slate-500 text-center'
            : 'w-16 bg-transparent text-slate-100 text-xs font-mono font-bold focus:outline-none placeholder:text-slate-500 text-center'
        }
      />
    </div>
  );
});

export default Stage6ClipJumpBox;
