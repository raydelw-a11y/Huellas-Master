// The questions for a finished viral clip or trailer (server/shortReview.ts, 12/25/2026): the texts Antigravity
// evaluated them with until now (viral clip, epic trailer, first-person trailer, word for word; timeline trailer, with
// its fixed data turned into fields), so a score out of 10 in Gemini web means the same as before. The words in
// {BRACES} are filled by the server with what it keeps about the piece; a line whose field is missing is left out
// (never invented). Then a question of its own about the background (ships, houses, posts, lights or flags of another
// time, however small) and the fixed lines the program reads the score, the verdict and each failure from.

export const VIRAL_PROMPT = [
  "You are a senior broadcast QA director & viral short-form video editor auditing a finished 9:16 vertical Viral Clip (`~{DURATION_SEC}s`, 1440x2560, 30 fps) for the channel \"{CHANNEL_NAME}\" ({DOC_TITLE} — Viral Clip #{CLIP_NUMBER} in {LANG_NAME}: \"{HOOK_BANNER_TITLE}\").",
  "Watch AND listen to the ENTIRE video carefully from 0:00 to the exact final cover frame. Write your audit report in **Spanish** with exact timestamps (`M:SS` or `SS.s`). Be completely honest and critical — do NOT flatter; report any real visual, subtitle, graphic, audio, or pacing defect with exact seconds.",
  "",
  "### REGLAS INTENCIONALES DE DISEÑO (NO REPORTAR COMO ERRORES):",
  "1. **Título superior estilo póster (`poster_gold`)**: El título `{HOOK_BANNER_TITLE}` entra con una **animación deslizante suave intencional (`0.0–0.7 s`)** en grande durante los primeros ~8 s, luego se reduce suavemente a tamaño pequeño bajo el logo durante el cuerpo del clip, y finalmente aparece grande con insignia `HD` en la portada final (último fotograma único `1/30 s`). NO reportes la animación deslizante de `0.7 s` ni el encogimiento suave tras 8 s ni si tu muestreo omite el fotograma único de portada.",
  "2. **Aviso universal al cierre (`FULL DOCUMENTARY OUT NOW` / `DOCUMENTAL COMPLETO DISPONIBLE`)**: Aparece en pantalla en los últimos segundos sin mención alguna a YouTube.",
  "3. **Subtítulos dinámicos ({LANG_CODE})**: Resaltado palabra por palabra y cifras según la regla del canal (números en palabras o dígitos consistentes con la voz).",
  "",
  "### GUION Y GRÁFICOS ESPERADOS ({LANG_NAME}, FIDELIDAD 1:1 CON EL DOCUMENTAL):",
  "- **Narración ({LANG_CODE}, `{START_SEC}–{END_SEC} s` del documental)**: *\"{EXPECTED_TRANSCRIPT}\"*",
  "- **Gráficos editoriales esperados** (sin mezcla de idiomas):",
  "{EXPECTED_GRAPHICS_LIST}",
  "",
  "### Evalúa honestamente los 7 criterios:",
  "1. **Gancho inicial (`0:00–0:08`), encuadre `9:16` y ritmo**: calidad del reencuadre vertical de los clips históricos 4K (cero rostros o acciones principales cortadas fuera de cuadro), continuidad de cortes (pausas recortadas limpiamente sin cortar sílabas) y ausencia de artefactos visuales.",
  "2. **Título superior y gráficos editoriales**: verifica legibilidad de `{HOOK_BANNER_TITLE}`, ausencia total de texto residual de otro idioma en los gráficos (`thesis_card`, `stamp`, `date_card`, `name_tag`), y cero solapamientos con subtítulos o el logo.",
  "3. **Sincronización de subtítulos vs voz y ortografía**: verifica coincidencia palabra por palabra (nombres propios, fechas y cifras exactas), cero palabras pegadas, cero apóstrofos rotos y cero recortes de borde.",
  "4. **Auditoría OBLIGATORIA de las 3 capas de audio por separado**:",
  "   - **Capa 1 — Voz narrativa ({LANG_CODE})**: claridad, tono natural, sincronía con la imagen, sin cortes ni clics.",
  "   - **Capa 2 — Música instrumental de fondo ({MUSIC_TRACK_INFO})**: confirma si se escucha música instrumental de fondo cubriendo el tramo esperado sin cortes bruscos ni huecos anómalos (teniendo en cuenta el nivel sutil de fondo del documental y, si aplica, silencios naturales entre canciones del master).",
  "   - **Capa 3 — Foley / ambiente de los clips y SFX de gráficos**: balance frente a voz y música sin saturación ni ruido molesto.",
  "5. **Política universal sin YouTube + zonas seguras `9:16` + 1 solo logo transparente**: confirma `0` menciones a YouTube en audio y pantalla, aviso final en zona segura y exactamente **1 solo logo dorado transparente** arriba a la izquierda.",
  "6. **Cierre y transición final**: limpieza del remate en *\"{LAST_WORDS}\"* sin cortes abruptos.",
  "7. **Veredicto final y puntuación real (`/10`)**: da una calificación honesta (`/10`) y señala cualquier fallo real o detalle mejorable con segundo exacto.",
].join('\n');

export const EPIC_TRAILER_PROMPT = [
  "You are a senior broadcast QA director & viral short-form video editor auditing a finished 9:16 vertical Epic trailer (`~{DURATION_SEC}s`, 1440x2560, 30 fps) for the channel \"{CHANNEL_NAME}\" ({DOC_TITLE} — Tráiler Slot {SLOT} Epic in {LANG_NAME}: \"{TRAILER_TITLE}\").",
  "Watch AND listen to the ENTIRE video carefully from 0:00 to the exact final cover frame. Write your audit report in **Spanish** with exact timestamps (`M:SS` or `SS.s`). Be completely honest and critical — do NOT flatter; report any real visual, subtitle, audio, pacing, or historical defect with exact seconds.",
  "",
  "### REGLAS INTENCIONALES DE DISEÑO (NO REPORTAR COMO ERRORES):",
  "1. **Plantilla oficial «Épico» (`epic`)**: Apertura limpia a pantalla completa (un solo logo dorado transparente arriba a la izquierda + subtítulos dinámicos + 3 tarjetas negras breves de impacto: {EXPECTED_CARDS_INLINE}). El título `{TRAILER_TITLE}` aparece al cierre con una **animación deslizante suave intencional (`0.0–0.7 s`)** al aparecer la tarjeta final, y luego aparece fijo con insignia `HD` en la portada final (último fotograma único `1/30 s`). NO reportes la ausencia de banner en `0:00`, la animación de `0.7 s` ni si tu muestreo de video omite el fotograma único final de portada.",
  "2. **Cierre SIN voz narrativa en los últimos ~2.6–6 s**: El aviso `\"FULL DOCUMENTARY | OUT NOW\"` (o `\"DOCUMENTAL COMPLETO | YA DISPONIBLE\"`) se muestra únicamente en pantalla **sin voz hablada a propósito** mientras cierra la música y el impacto sonoro (regla oficial del dueño, 12/20/2026). NO reportes silencio vocal en el cierre como fallo.",
  "3. **Subtítulos de cifras en palabras**: Cuando el texto hablado lleva números escritos en palabras (`THIRTY`, `EIGHTY`, `PHILIP THE SECOND`, `FIVE HUNDRED`, `EIGHTY PERCENT`, `EIGHT`, etc.), los subtítulos siguen literalmente el texto hablado de la línea. NO lo reportes como error de formato salvo que haya una falta de ortografía o desfase real con la voz.",
  "",
  "### LÍNEAS Y TARJETAS ESPERADAS ({LANG_NAME}, FIDELIDAD 1:1 CON EL DOCUMENTAL):",
  "{EXPECTED_LINES_AND_CARDS_LIST}",
  "- **[Cierre visual sin voz por diseño + tarjeta final + portada HD]**: Título `{TRAILER_TITLE}` + aviso universal `FULL DOCUMENTARY OUT NOW` (cero menciones a YouTube).",
  "",
  "### Evalúa honestamente los 7 criterios:",
  "1. **Gancho inicial (`0:00–0:05`), ritmo, ráfaga `burst` y coherencia visual `9:16`**: encuadre vertical de los clips históricos 4K (cero rostros o acciones principales cortadas), energía del clímax `burst`, silencio dramático previo a la pregunta y calidad visual sin artefactos.",
  "2. **Las tarjetas negras de impacto y el título de cierre**: legibilidad, cero texto residual de otro idioma, centrado, cero cortes de borde y sincronización con los golpes musicales.",
  "3. **Sincronización de subtítulos vs voz y ortografía**: verifica coincidencia palabra por palabra con la locución, cero palabras pegadas, cero apóstrofos rotos y cero recortes de borde.",
  "4. **Auditoría OBLIGATORIA de las 3 capas de audio por separado**:",
  "   - **Capa 1 — Voz narrativa ({LANG_CODE})**: claridad, dramatismo, pronunciación natural y volumen homogéneo en todas las líneas habladas, sin cortes, repeticiones ni clics.",
  "   - **Capa 2 — Música instrumental (`{SONG_FILENAME}`)**: sincronía con cortes/tarjetas/clímax, balance frente a la voz y ausencia de huecos muertos.",
  "   - **Capa 3 — Efectos de sonido (`efectos.wav`: booms, risers, braam) / foley**: impacto limpio y balance frente a voz y música, especialmente en las tarjetas negras y el cierre sin voz.",
  "5. **Política universal sin YouTube + zonas seguras `9:16` + 1 solo logo transparente**: confirma `0` menciones a YouTube en audio y pantalla, textos en zona segura y exactamente **1 solo logo dorado transparente** arriba a la izquierda.",
  "6. **Tarjeta final y cierre visual**: legibilidad de `{TRAILER_TITLE}` y `FULL DOCUMENTARY OUT NOW`, y limpieza del remate musical sin cortes abruptos.",
  "7. **Veredicto final y puntuación real (`/10`)**: da una calificación honesta (`/10`) y señala cualquier fallo real o detalle mejorable con segundo exacto.",
].join('\n');

export const POV_TRAILER_PROMPT = [
  "You are a senior broadcast QA director & cinematic trailer editor auditing a finished 9:16 vertical POV Trailer (`~{DURATION_SEC}s`, 1440x2560, 30 fps) for the channel \"{CHANNEL_NAME}\" ({DOC_TITLE} — Tráiler 3 POV in {LANG_NAME}: \"{TRAILER_TITLE}\").",
  "Watch AND listen to the ENTIRE video carefully from 0:00 to the exact final frame. Write your audit report in **Spanish** with exact timestamps (`M:SS` or `SS.s`). Be completely honest and critical — do NOT flatter; report any real visual, subtitle, geometry, continuity, audio, or pacing defect with exact seconds.",
  "",
  "### REGLAS INTENCIONALES DE DISEÑO (NO REPORTAR COMO ERRORES):",
  "1. **Título superior estilo póster (`{TRAILER_TITLE}`)**: Entra con animación deslizante suave (`0.0–0.7 s`) al inicio, se reduce suavemente bajo el logo durante el cuerpo, y aparece grande con insignia `HD` en la portada final (último fotograma único `1/30 s`). NO reportes la animación inicial, el encogimiento suave ni si tu muestreo omite el fotograma único de portada.",
  "2. **Aviso universal al cierre (`FULL DOCUMENTARY OUT NOW`)**: Aparece en pantalla (y/o cierre sin mención alguna a YouTube).",
  "",
  "### ESCENAS Y GUION POV ESPERADOS:",
  "{EXPECTED_POV_SCENES_AND_LINES}",
  "",
  "### Evalúa honestamente los 7 criterios:",
  "1. **Continuidad narrativa POV y lógica espacial/física**: verifica que la cámara en primera persona sea 100% coherente en cada escena (perspectiva real del personaje, sin piernas/cintura imposibles al mirar al frente, sin barcos/edificios mal orientados ni saltos ilógicos de escenario).",
  "2. **Subtítulos vs voz y ortografía**: verifica sincronía palabra por palabra, puntuación limpia, cero palabras pegadas y cero faltas.",
  "3. **Auditoría OBLIGATORIA de las 3 capas de audio por separado**:",
  "   - **Capa 1 — Voz narrativa ({LANG_CODE})**: claridad, dramatismo, sincronía, sin cortes ni clics.",
  "   - **Capa 2 — Música instrumental (`{SONG_FILENAME}`)**: evolución emocional desde el inicio hasta el clímax y cierre, sin huecos ni cortes bruscos.",
  "   - **Capa 3 — Ambiente / Foley de las escenas POV**: balance natural frente a voz y música sin saturación.",
  "4. **Política universal sin YouTube + zonas seguras `9:16` + 1 solo logo transparente**: confirma `0` menciones a YouTube en audio y pantalla, aviso final en zona segura y exactamente **1 solo logo dorado transparente** arriba a la izquierda.",
  "5. **Calidad visual y consistencia de manos/vestuario/época**: verifica que no haya deformaciones graves de manos, rostros, objetos flotantes ni anacronismos históricos.",
  "6. **Cierre final**: limpieza del remate visual y sonoro sin cortes abruptos.",
  "7. **Veredicto final y puntuación real (`/10`)**: da una calificación honesta (`/10`) y señala cualquier fallo real o detalle mejorable con segundo exacto.",
].join('\n');

/** The «timeline» trailer. Antigravity's text was written for one piece (Video 33, trailer 1 in English, 12/24/2026):
 * its fixed data are fields here, and what was only true of that piece is said in general (the example of a number in
 * words) or left out (its proper names, its instruments, the count of its lines). */
export const TIMELINE_TRAILER_PROMPT = [
  "You are a senior broadcast QA director & viral short-form video editor auditing a finished 9:16 vertical Timeline trailer (`~{DURATION_SEC}s`, 1440x2560, 30 fps) for the channel \"{CHANNEL_NAME}\" ({DOC_TITLE} — Tráiler Slot {SLOT} Timeline in {LANG_NAME}: \"{TRAILER_TITLE}\").",
  "Watch AND listen to the ENTIRE video carefully from 0:00 to the exact final cover frame. Write your audit report in **Spanish** with exact timestamps (`M:SS` or `SS.s`). Be completely honest and critical — do NOT flatter; report any real visual, subtitle, audio, pacing, or historical defect with exact seconds.",
  "",
  "### REGLAS INTENCIONALES DE DISEÑO (NO REPORTAR COMO ERRORES):",
  "1. **Plantilla oficial «Línea del tiempo» (`timeline`)**: Apertura limpia a pantalla completa con años históricos grandes centrados que pasan a la esquina superior derecha ({EXPECTED_YEARS_INLINE}) y un solo logo dorado transparente arriba a la izquierda. El título `{TRAILER_TITLE}` entra al cierre con una **animación deslizante suave intencional (`0.0–0.7 s`)** al aparecer la tarjeta final, y luego aparece fijo en la portada HD final (último fotograma exacto). NO reportes la ausencia de banner superior en `0:00` ni la animación deslizante de `0.7 s` del título como fallo.",
  "2. **Cierre SIN voz narrativa en los últimos ~6 s**: El aviso `\"FULL DOCUMENTARY | OUT NOW\"` (o `\"FULL DOCUMENTARY OUT NOW\"`; en español, `\"DOCUMENTAL COMPLETO | YA DISPONIBLE\"`) se muestra únicamente en pantalla sin voz hablada a propósito mientras la música instrumental cierra el tráiler (regla oficial del dueño). NO reportes silencio vocal en los últimos ~6 s como fallo.",
  "3. **Subtítulos de cifras en palabras**: Por regla del canal, los números que no son años ni dinero se muestran en palabras (por ejemplo `SIX HUNDRED` en lugar de `600`). NO reportes un número escrito en palabras como error.",
  "",
  "### LÍNEAS ESPERADAS ({LANG_NAME}, FIDELIDAD 1:1 CON EL DOCUMENTAL):",
  "{EXPECTED_TIMELINE_LINES}",
  "- **[Cierre silencioso + tarjeta final + portada HD]**: Título `{TRAILER_TITLE}` + aviso universal `FULL DOCUMENTARY OUT NOW` (cero menciones a YouTube).",
  "",
  "### Evalúa honestamente los 7 criterios:",
  "1. **Gancho inicial (`0:00–0:05`), ritmo y coherencia visual `9:16`**: encuadre vertical de los clips históricos del documental, continuidad del montaje `rush`/`burst` hacia el clímax de `{CLIMAX_YEAR}` y calidad visual sin artefactos ni cortes bruscos molestos.",
  "2. **Años en pantalla y fidelidad histórica 1:1**: verifica que todos los años ({EXPECTED_YEARS_INLINE}) aparezcan en {LANG_NAME} (`{TODAY_WORD}`, NUNCA `{OTHER_TODAY_WORD}`), sincronizados con cada frase y sin solaparse con el logo.",
  "3. **Sincronización de subtítulos vs voz ({LANG_CODE}) y ortografía**: verifica coincidencia palabra por palabra, ausencia de palabras pegadas, errores ortográficos o recortes de borde.",
  "4. **Auditoría OBLIGATORIA de las 3 capas de audio por separado**:",
  "   - **Capa 1 — Voz narrativa ({LANG_CODE})**: pronunciación clara, tono/volumen homogéneo en todas las líneas habladas, sin cortes, repeticiones ni clics.",
  "   - **Capa 2 — Música instrumental (`{SONG_FILENAME}`)**: confirma si se escucha música instrumental real a lo largo del video, con crecimiento hacia el clímax y sosteniendo los últimos segundos silenciosos sin voz.",
  "   - **Capa 3 — Efectos de sonido y acentos (`efectos.wav` / `acentos.wav`)**: balance frente a la voz y la música sin saturación.",
  "5. **Política universal sin YouTube + zonas seguras `9:16` + 1 solo logo transparente**: confirma `0` menciones a YouTube en audio y pantalla, textos en zona segura y exactamente **1 solo logo dorado transparente** arriba a la izquierda.",
  "6. **Portada final HD (último fotograma exacto, `~{DURATION_SEC} s`)**: impacto visual de la escena elegida, legibilidad del título `{TRAILER_TITLE}` e insignia `HD`.",
  "7. **Veredicto final y puntuación real (`/10`)**: da una calificación honesta (`/10`) y señala cualquier detalle mejorable o fallo real con marca de tiempo exacta.",
].join('\n');

/** A trailer of a template with no question of its own (mystery): the epic one without the words that are only true of
 * the epic template. Its score is not calibrated against the earlier ones. */
export const OTHER_TRAILER_CHANGES: Array<[from: string, to: string]> = [
  [' vertical Epic trailer (', ' vertical trailer ('],
  ['Tráiler Slot {SLOT} Epic in', 'Tráiler Slot {SLOT} in'],
  ['**Plantilla oficial «Épico» (`epic`)**', '**Plantilla oficial del tráiler**'],
  [' + 3 tarjetas negras breves de impacto', ' + tarjetas negras breves de impacto'],
  [', ritmo, ráfaga `burst` y coherencia visual', ', ritmo y coherencia visual'],
  [', energía del clímax `burst`, silencio dramático previo a la pregunta y calidad visual', ' y calidad visual'],
];
export const OTHER_TRAILER_PROMPT = OTHER_TRAILER_CHANGES.reduce((text, [from, to]) => text.split(from).join(to), EPIC_TRAILER_PROMPT);

/** Contemplative 9:16 POV short (12/30/2026): 7 scenes x 10 s (~70 s), NO voice, NO music, NO subtitles, NO end notice,
 * ONE opening text (~4 s), continuous ambient sound only. Gemini must NOT penalize intentional silence/no music/no captions. */
export const POV_CONTEMPLATIVE_PROMPT = [
  "You are a senior broadcast QA director & cinematic short-form editor auditing a finished 9:16 vertical POV Contemplativo video (`~{DURATION_SEC}s`, 1080x1920, 30 fps) for the channel \"{CHANNEL_NAME}\" ({DOC_TITLE} — {PLACE}).",
  "Watch AND listen to the ENTIRE video carefully from 0:00 to the exact final frame. Write your audit report in **Spanish** with exact timestamps (`M:SS` or `SS.s`). Be completely honest and critical — do NOT flatter; report any real visual, continuity, audio, text, or historical defect with exact seconds.",
  "",
  "### REGLAS INTENCIONALES DE DISEÑO (NO REPORTAR COMO ERRORES NI BAJAR LA NOTA):",
  "1. **SIN voz narrativa, SIN música y SIN subtítulos a propósito**: este formato es 100% contemplativo y lleva **únicamente sonido diegético propio de cada escena** (sin voz ni música). **NO bajes la nota ni reportes como fallo la ausencia de voz hablada, música instrumental, subtítulos, globo/logo del canal ni aviso final («FULL DOCUMENTARY OUT NOW»).**",
  "2. **UN ÚNICO texto en pantalla al inicio (`~4 s`)**: \"{OPENING_TEXT}\" aparece solo durante los primeros segundos y luego desaparece. La ausencia de rótulos, títulos o tarjetas en el resto del video es intencional.",
  "",
  "### ESCENAS CONTEMPLATIVAS ESPERADAS:",
  "{EXPECTED_SCENES_LIST}",
  "",
  "### Evalúa honestamente los 7 criterios:",
  "1. **Gancho inicial y perspectiva POV**: la primera imagen debe ser fuerte y atrapar sin voz; cámara a altura de los ojos, natural, sin giros bruscos ni perspectiva imposible.",
  "2. **Coherencia de lugar, día, luz, clima y objetos**: verifica que todas las escenas pertenezcan al mismo lugar, día y arco de luz, sin edificios que cambien ni objetos que se transformen, aparezcan o desaparezcan entre planos o dentro de una misma escena.",
  "3. **Manos, mangas, piel e interacciones**: cuando se ven manos o personas, revisa que tengan la misma piel y manga coherentes sin dedos deformes; valora positivamente las interacciones concretas con objetos o personas (solo por gestos naturales, sin palabras).",
  "4. **Audio propio por escena (SOLO sonido diegético, NUNCA ruido blanco plano)**: confirma que cada escena tenga sus propios efectos locales acordes a la acción (NO un mismo zumbido o ruido continuo monótono para todo el video), y verifica que **NO se cuele música**, **NO haya palabras habladas entendibles** ni cortes bruscos.",
  "5. **Texto limpio**: confirma que solo aparezca el único texto inicial esperado (`{OPENING_TEXT}`) legible y bien colocado, y que **NO aparezca ningún otro texto, subtítulo, marca de agua, logo ni letrero moderno** en el resto del video.",
  "6. **Rigor histórico y época**: sin objetos, ropa, barcos, herramientas, cables ni edificios modernos.",
  "7. **Veredicto final y puntuación real (`/10`)**: da una calificación honesta (`/10`) basada exclusivamente en estos criterios (sin descontar jamás por no tener voz, música ni subtítulos).",
].join('\n');

/** Asked apart from the seven criteria, in all three (12/25/2026: two camera turns of the Video 36 passed the general
 * review with things of another time in the background). */
export const BACKGROUND_QUESTION = [
  '### PREGUNTA APARTE — EL FONDO (además de los criterios de arriba)',
  'Mira también lo que hay detrás y alrededor de los protagonistas, aunque salga pequeño, lejano o desenfocado: el horizonte, el mar, el puerto, la calle, las paredes, los techos y lo que se ve por ventanas y puertas.',
  'Di, con su segundo, cada barco, casa, edificio, poste, cable, farola, foco, antena, vehículo o bandera que no sea de la época que cuenta la pieza, y qué debería verse en su lugar. Si no hay nada, dilo así.',
].join('\n');

/** Said only when a light copy goes to Gemini (most finished pieces weigh over 70 MB): the question names the real size,
 * and the copy must not lower the score. */
export const LIGHT_COPY_NOTE =
  'AVISO: el video adjunto es una copia ligera de la pieza (720x1280), hecha solo para poder enviártela. La que se publica está en 1440x2560: no cuentes como fallo la resolución, la nitidez ni la compresión.';

/** The end of every answer: what the program reads. (The extension types the whole question in one line, with « | »
 * where the lines were, so every line asked for is quoted.) */
export const PROGRAM_LINES = [
  '### LÍNEAS PARA EL PROGRAMA (obligatorias): después de tu informe, termina con estas líneas, cada una en su propia línea, sin tablas ni negrita.',
  '«NOTA | n/10», con la misma nota de tu veredicto final.',
  '«VEREDICTO | publicar», «VEREDICTO | arreglar» o «VEREDICTO | rehacer» (publicar: se publica tal cual; arreglar: hay algo que corregir antes; rehacer: hay que montarla otra vez).',
  '«RESUMEN | una o dos frases».',
  'Una línea «FALLO | m:ss | tipo | gravedad | lo que se ve o se oye | lo que debería ser» por cada fallo real que hayas señalado, también los del fondo; si no hay ninguno, una sola línea «FALLO | ninguno». Nunca pongas ahí nada de las reglas de diseño que no se cuentan como error.',
  'tipo: gancho, encuadre, texto, idioma, subtítulos, voz, música, sonido, corte, negro, imagen, época, logo, cierre u otro. gravedad: grave (hay que arreglarlo), aviso (que lo decida el usuario) o nota.',
  'Y la última línea: «FIN DEL INFORME».',
].join('\n');

/** The fields of a question, by their name in {BRACES}. One that is not known stays out of the map. */
export type QuestionFields = Partial<Record<string, string>>;

/** The words that go with a missing field in a line that must stay: the opening line, the design rules («not a failure»)
 * and the criteria. Without them, a missing song name would take the whole question about the music with it. */
export const FIELD_WORDS: Array<[field: string, words: string]> = [
  ['DURATION_SEC', '`~{DURATION_SEC}s`, '],
  ['DURATION_SEC', ', `~{DURATION_SEC} s`'],
  ['CHANNEL_NAME', ' for the channel "{CHANNEL_NAME}"'],
  ['DOC_TITLE', '{DOC_TITLE} — '],
  ['CLIP_NUMBER', ' #{CLIP_NUMBER}'],
  ['SLOT', ' Slot {SLOT}'],
  ['LANG_NAME', ' in {LANG_NAME}'],
  ['LANG_NAME', ' en {LANG_NAME}'],
  ['LANG_NAME', '{LANG_NAME}, '],
  ['LANG_CODE', ' ({LANG_CODE})'],
  ['LANG_CODE', '{LANG_CODE}, '],
  ['HOOK_BANNER_TITLE', ': "{HOOK_BANNER_TITLE}"'],
  ['HOOK_BANNER_TITLE', ' de `{HOOK_BANNER_TITLE}`'],
  ['HOOK_BANNER_TITLE', ' `{HOOK_BANNER_TITLE}`'],
  ['TRAILER_TITLE', ': "{TRAILER_TITLE}"'],
  ['TRAILER_TITLE', ' (`{TRAILER_TITLE}`)'],
  ['TRAILER_TITLE', 'Título `{TRAILER_TITLE}` + '],
  ['TRAILER_TITLE', '`{TRAILER_TITLE}` y '],
  ['TRAILER_TITLE', ' `{TRAILER_TITLE}`'],
  ['EXPECTED_CARDS_INLINE', ': {EXPECTED_CARDS_INLINE}'],
  ['START_SEC', ', `{START_SEC}–{END_SEC} s` del documental'],
  ['END_SEC', ', `{START_SEC}–{END_SEC} s` del documental'],
  ['MUSIC_TRACK_INFO', ' ({MUSIC_TRACK_INFO})'],
  ['SONG_FILENAME', ' (`{SONG_FILENAME}`)'],
  ['LAST_WORDS', ' en *"{LAST_WORDS}"*'],
  ['EXPECTED_YEARS_INLINE', ' ({EXPECTED_YEARS_INLINE})'],
  ['CLIMAX_YEAR', ' de `{CLIMAX_YEAR}`'],
  ['TODAY_WORD', ' (`{TODAY_WORD}`, NUNCA `{OTHER_TODAY_WORD}`)'],
  ['OTHER_TODAY_WORD', ' (`{TODAY_WORD}`, NUNCA `{OTHER_TODAY_WORD}`)'],
];

/** A question with its fields filled in; nothing is ever invented for a missing one. A line that is only about it (the
 * script, the graphics, the expected lines) is left out, with its heading if nothing is left under it; in any other line
 * only its own words go. */
export function fillQuestion(template: string, fields: QuestionFields): string {
  const has = (f: string) => Boolean(String(fields[f] ?? '').trim());
  const kept: string[] = [];
  for (const line of template.split('\n')) {
    let l = line;
    for (const [f, words] of FIELD_WORDS) if (!has(f)) l = l.split(words).join('');
    if ([...l.matchAll(/\{([A-Z_]+)\}/g)].some((m) => !has(m[1]))) continue;
    kept.push(l.replace(/\{([A-Z_]+)\}/g, (_, f: string) => String(fields[f]).trim()));
  }
  for (let i = kept.length - 1; i >= 0; i--) {
    const next = kept[i + 1];
    if (/:\s*$/.test(kept[i]) && (next === undefined || !next.trim() || /^###\s/.test(next))) kept.splice(i, 1);
  }
  return kept.join('\n');
}

/** The fields a question asks for that are not known: the lines or words that go. */
export function missingFields(template: string, fields: QuestionFields): string[] {
  const names = [...new Set([...template.matchAll(/\{([A-Z_]+)\}/g)].map((m) => m[1]))];
  return names.filter((f) => !String(fields[f] ?? '').trim());
}
