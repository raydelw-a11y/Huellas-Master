// Which audio of a documentary's 02_Audio folder is its narration. The folder also keeps the songs, and since the
// trailers (12/10/2026) their song and voice ("Canción_Tráiler_3_Video_35.mp3", "Voz_Tráiler_…"): the editor took
// the first file that was not a numbered song, and on 12/19/2026 the Video 35 played the Tráiler 3 song instead of
// its voice. The export already picked by name (server.ts pickDocVoiceFileIn); the editor now does the same.

/** Never the documentary's narration: songs, trailers, other languages' tracks. */
const NOT_NARRATION_RE = /(?:canci[oó_]n|song|suno|flowmusic|flow_music|musica|música|pista|track|tr[aá_]iler|teaser|gancho|hook)/i;
/** Names a narration file carries. */
const NARRATION_RE = /(?:voz[_\-\s]*narrativa|voz[_\-\s]*en[_\-\s]*off|narraci[oó_]n|voiceover|voice[_\-\s]*over|voz_master|elevenlabs)/i;

/**
 * The narration among the audio files the Mac listed (in its order): a file named as one first, else the first
 * that is not a song or a trailer. '' when there is none.
 */
export function pickFolderVoiceFile<T extends { fileName?: string }>(files: T[] | null | undefined): T | null {
  const list = (Array.isArray(files) ? files : []).filter((f) => f && String(f.fileName || '').trim());
  const name = (f: T) => String(f.fileName || '').normalize('NFC');
  const usable = list.filter((f) => !NOT_NARRATION_RE.test(name(f)));
  return usable.find((f) => NARRATION_RE.test(name(f))) || usable[0] || null;
}
