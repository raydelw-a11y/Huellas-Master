import React from 'react';
import type { MusicEngine } from '../types';
import { musicEngineName } from '../utils/musicEngine';

const ENGINES: MusicEngine[] = ['FLOWMUSIC', 'SUNO'];

/** Who makes the song of a trailer or a gancho: Flow Music, already picked, or Suno as the second option. */
export function MusicEnginePicker(props: { value: MusicEngine; onChange: (engine: MusicEngine) => void; disabled?: boolean }) {
  return (
    <span
      role="radiogroup"
      aria-label="Quién crea la canción"
      className="inline-flex items-center rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-[11px] font-bold"
      title="Quién crea la canción: Flow Music o, como segunda opción, Suno"
    >
      {ENGINES.map((engine) => (
        <button
          key={engine}
          type="button"
          role="radio"
          aria-checked={props.value === engine}
          disabled={props.disabled}
          onClick={() => props.onChange(engine)}
          className={`px-2 py-1 rounded-md disabled:opacity-50 ${
            props.value === engine ? 'bg-emerald-500 text-slate-950' : 'text-slate-300 hover:bg-slate-800'
          }`}
        >
          {musicEngineName(engine)}
        </button>
      ))}
    </span>
  );
}
