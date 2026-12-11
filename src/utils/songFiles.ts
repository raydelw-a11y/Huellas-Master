/**
 * The number of a documentary's song from its file name (12/11/2026, one rule for the exporter, the viral
 * stretches and the CapCut remix): "Canción_02_…", "Song_1_…", "PISTA 1_ …", "Suno 3", and also a plain
 * "1_The Awakening Monolith.mp3" (Reel 65), as long as it is not the narration. NaN when it is not a song.
 */
const SONG_WORD_RE = /(?:canci[oó_]n|song|suno|flowmusic|flow_music|musica|pista|track)[_\-\s]*0*(\d+)/i;
const VOICE_WORD_RE = /(?:voz|narraci[oó]n|narracion|voiceover|elevenlabs|tts)/i;
export function songNumberOfFile(fileName: string): number {
  const f = String(fileName || '').normalize('NFC');
  if (!/\.(mp3|m4a|wav)$/i.test(f) || f.startsWith('.')) return NaN;
  const m = f.match(SONG_WORD_RE);
  if (m) return parseInt(m[1], 10);
  const lead = f.match(/^0*(\d{1,2})[_\-\s.]+\S/);
  if (lead && !VOICE_WORD_RE.test(f)) return parseInt(lead[1], 10);
  return NaN;
}
/** 2 for a name that says it is a song ("Canción_02…"), 1 for a bare "2_…", 0 when it is not a song: a named
 * song always wins over a bare number for the same track. */
export function songNameStrength(fileName: string): number {
  if (!Number.isFinite(songNumberOfFile(fileName))) return 0;
  return SONG_WORD_RE.test(String(fileName || '').normalize('NFC')) ? 2 : 1;
}
/** The folder's names with the named songs first (the first file found for a number is the one used). */
export function songFilesFirst(names: string[]): string[] {
  return [...names].sort((a, b) => songNameStrength(b) - songNameStrength(a));
}
