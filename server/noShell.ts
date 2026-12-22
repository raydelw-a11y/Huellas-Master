/**
 * No command of the server goes through a shell with a path or a name in it (12/22/2026).
 *
 * Several commands were written as one line of text for the shell — `ffmpeg -i "<path>" …` — with the path between
 * double quotes. Inside double quotes the shell still runs `$(…)` and backticks, and two of those paths carried a
 * name sent by whoever calls the API (the uploadId of an upload in parts, the extension of an uploaded voice): the
 * name could run any command on the Mac. Now every such command is started with its arguments as a list (execFile):
 * a path is one argument, whatever it has in it, and no shell reads it.
 *
 * The argument lists that take a path from outside are built here, where they are tested with hostile names.
 */

/** ffmpeg: a .wav (or any audio) to .mp3 at 192k */
export function wavToMp3Args(wavPath: string, mp3Path: string): string[] {
  return ['-y', '-i', String(wavPath), '-codec:a', 'libmp3lame', '-b:a', '192k', asOutputPath(mp3Path)];
}

/** ffmpeg: any audio to raw 16 kHz mono 16-bit, for the transcriber */
export function toLinear16RawArgs(inputPath: string, outputPath: string): string[] {
  return ['-y', '-i', String(inputPath), '-ar', '16000', '-ac', '1', '-f', 's16le', '-c:a', 'pcm_s16le', asOutputPath(outputPath)];
}

/** ffprobe: the first video stream's length (one number) or its size («WxH») */
export function ffprobeVideoFieldArgs(field: 'duration' | 'size', filePath: string): string[] {
  const show = field === 'duration' ? ['stream=duration', '-of', 'default=noprint_wrappers=1:nokey=1'] : ['stream=width,height', '-of', 'csv=p=0:s=x'];
  // (-i: a path that starts with «-» is still the file to read, never an option)
  return ['-v', 'error', '-select_streams', 'v:0', '-show_entries', ...show, '-i', String(filePath)];
}

/** An output file is given without «-i»: one that starts with «-» would be read as an option, so it is made a path. */
function asOutputPath(p: string): string {
  const s = String(p);
  return s.startsWith('-') ? `./${s}` : s;
}
