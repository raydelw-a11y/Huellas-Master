# Reglas de Proyecto para Claude Code — `Huellas Master`

> Este archivo sincroniza las reglas operativas de `Huellas Master` (`GEMINI.md` y `.agents/plugins/raydel-global-rules/rules/AGENTS.md`) para que **Claude Code** trabaje de forma segura en paralelo con Antigravity sin pisar cambios ni romper invariantes.

## 1. Trabajo Concurrente en Múltiples Conversaciones
El usuario trabaja simultáneamente con varios agentes/conversaciones en paralelo sobre este mismo repositorio:
1. **Leer antes de editar**: Lee siempre las líneas exactas del archivo justo antes de modificarlo (especialmente `src/App.tsx`, `src/components/CapCutEditor.tsx`, `src/components/CapCutTimelineEditor.tsx`, `server.ts` o `src/utils/cloudSync.ts`). Los datos de los documentales no se editan como archivo: ver la sección 9.
2. **Ediciones quirúrgicas**: Modifica únicamente el bloque exacto de líneas de tu tarea.
   - **PROHIBIDO** sobrescribir archivos completos de código existente.
   - **PROHIBIDO** ejecutar `git checkout -- <file>`, `git restore`, `git reset --hard`, `git stash` o comandos que descarten cambios hechos en paralelo. **Única excepción**: devolver `data/documentaries.json` o `docs/data/documentaries.json` a `HEAD` (`git checkout HEAD -- <archivo>`) cumpliendo la regla de restauración de la sección 9.
3. **Git seguro**:
   - Revisa `git status` y `git diff` antes de hacer `git commit`.
   - Si `git push` es rechazado por cambios remotos nuevos, usa `git pull --rebase origin main` conservando ambos cambios y luego `git push origin main`.

## 2. Regla Global de Verificación de Despliegue (Render / Web Apps)
1. **Indicador `Actualizado: [hora] - [MM/DD/YYYY]`**:
   - Cada cambio en la UI debe actualizar `LAST_UPDATED_TEXT` en `src/App.tsx` con la hora y fecha actual de Nueva York (`TZ="America/New_York" date +"%I:%M %p - %m/%d/%Y"`).
   - `vite.config.ts` inyecta `__BUILD_TIMESTAMP__` automáticamente al compilar.
2. **Pantalla `Acceso Privado`**:
   - Todo formulario de contraseña debe mantener `<form onSubmit={...}>`, `<button type="submit">` y soporte para la tecla `Enter`.

## 3. Blindaje Anti-Regresiones (Matriz de Impacto Cruzado)
| Si modificas… | Revisa también… | Motivo crítico |
| :--- | :--- | :--- |
| `src/types.ts` o `promptConfig` / `productionType` | `src/utils/cloudSync.ts`, `src/utils/smartParsers.ts`, `src/App.tsx`, `server.ts` y los datos vivos (`npm run docs -- get`, solo lectura) | Ningún enum legado puede romper el selector, Etapa 1/6 ni causar tormentas CAS en `updatedAt`. |
| URLs de media / `serve-folder-file` / Intro / `@References` | `src/App.tsx`, `src/components/CapCutEditor.tsx`, `src/utils/cloudSync.ts`, `server.ts` | La app corre en Mac `:4200`, Render/iPhone (túnel Cloudflare HTTPS) y GitHub Pages (`docs/`). Nunca dejar `localhost:4200` o `trycloudflare.com` crudos. |
| Transiciones o Split Clip 1 | `src/components/CapCutEditor.tsx`, `server.ts` | La clave canónica es `'dip_black'` (jamás `'fade_black'`). |
| Datos de documentales (`data/live/`, `data/documentaries.json`, `docs/data/documentaries.json`) | Sección 9 | Desde P1.3b (12/16/2026) los escribe solo el servidor; nunca `cp`, edición a mano ni commits de esos archivos. |

## 4. Compuerta Obligatoria Antes de Terminar
Antes de dar por terminado cualquier cambio de código o subir a GitHub/Render, ejecuta siempre:
1. `npm run verify` (debe pasar los **6/6 gates**: TypeScript, AST JSX/extensión, paridad rutas API, anti-fugas, invariantes JSON J1–J5, UI Global).
2. `npm run build`
3. `git commit -m "..." -- <rutas de tu cambio> && git pull --rebase origin main && git push origin main` (lista explícita de archivos; nunca `git add -u data docs`, nunca los dos `documentaries.json`, nunca `-X theirs`).

## 5. Política de Effort (todas las sesiones, incluidas las de la nube)
- **Clasificar al empezar cada tarea**: antes de trabajar, indica en una línea el effort que pide la tarea (`medium` / `high` / `extra` / `max`; `low` ya no se usa: `medium` es el mínimo desde el 12/05/2026) y si conviene **Ultracode**:
  - `medium` (el mínimo): cambios mecánicos o claros, cambios en varios archivos o comportamiento de UI poco claro.
  - `high`: bugs sin causa conocida o que requieren análisis real.
  - `extra` (`xhigh` en `$CLAUDE_EFFORT`): cambios grandes en piezas delicadas o en varios sistemas a la vez (p. ej. el exportador `render-ffmpeg`), o investigaciones profundas.
  - `max`: solo lo crítico y muy complejo; gasta unas 3,5× o más.
  - **Ultracode** (interruptor del menú Effort: xhigh + subagentes en paralelo): solo para tareas muy grandes que se pueden repartir en partes independientes; gasta los límites más rápido, así que se recomienda activarlo solo para esa tarea.
- **Si coincide con el effort de la sesión, continúa.** Si la tarea pide más, **detente antes de hacer el trabajo** y avisa al usuario para que lo suba en el selector (una sesión no puede cambiar su propio effort).
- **Si la tarea pide menos que el effort de la sesión**, también **detente antes de hacer el trabajo** y pide al usuario que lo baje en el selector ("esta tarea es `medium` y la sesión está en `high`; bájalo y te sigo"); nunca por debajo de `medium`; espera su respuesta antes de empezar. Si el usuario dice que siga así, continúa con el effort actual.
- **Al lanzar otra sesión para una tarea**, pásale el `effort` explícito según esa clasificación.
- Niveles: `medium`, `high`, `extra` y `max`, más el interruptor Ultracode; el mínimo y valor por defecto es `medium` (`low` no se usa). **Nunca cambies el modelo.**

## 6. Turno de Publicación entre Sesiones (una sola sesión cambia la página a la vez)
Varias sesiones trabajan sobre esta misma carpeta, y un `npm run build` o un `git push` publica todo lo que haya en disco, también lo que otra sesión dejó a medias. Por eso:
1. **Antes de editar código de la página** (`src/`, `server.ts`, `chrome-extension/`, `scripts/`, `vite.config.ts`) **y antes de `npm run build`, `git commit`, `git push` o reiniciar el servidor**, comprueba si otra sesión tiene el turno:
   - Archivo de turno: `"$(git rev-parse --git-common-dir)/claude-publish.lock"` (dentro de `.git`, nunca se sube).
   - `git status --short`: si hay archivos de código modificados que tú no tocaste, otra sesión está a mitad de un cambio aunque no exista el archivo de turno.
2. **Si otra sesión tiene el turno, espera**: no edites código, no compiles, no hagas commit ni push. Vuelve a comprobar cada minuto aproximadamente hasta que el archivo desaparezca y no queden cambios ajenos de código sin subir. Mientras tanto puedes leer, investigar y preparar el cambio. Avisa al usuario en una línea de que estás esperando y a qué sesión.
3. **Al tomar el turno**, crea el archivo con una línea: título o id de tu sesión, hora de Nueva York y qué vas a cambiar. **Bórralo en cuanto termines** (después del push y del reinicio del servidor) o si abandonas el cambio.
4. **Turno viejo**: si el archivo tiene más de 30 minutos y no cambia, no lo borres por tu cuenta; pregunta al usuario si esa sesión sigue trabajando.
5. Los archivos de datos que la propia app reescribe (`data/*.json`, `docs/data/*.json`, `docs/index.html`, `docs/tts-files/`) no cuentan como trabajo de otra sesión. Eso no permite subirlos: `data/documentaries.json`, `docs/data/documentaries.json`, el par `doc-tombstones.json` y `data/live/` nunca se commitean (sección 9).

## 7. Hora de Actualización al Final del Mensaje
- Cuando una sesión o conversación publique un cambio en la página (build + push), debe **terminar su mensaje con la hora de actualización** que el usuario verá en la esquina, en una línea propia y con el mismo formato: `Actualizado: [hora] - [MM/DD/YYYY]` (hora de Nueva York).
- Esa hora es la del build realmente publicado: léela de `docs/index.html` después de compilar y comprueba que `git show origin/main:docs/index.html` lleva la misma; no la escribas de memoria ni uses la hora del reloj.
- Si el mensaje no publicó nada (solo datos, reglas o respuestas), no hace falta; si se compiló pero no se pudo subir, dilo junto a la hora.
- **Esperar a que el cambio sea visible en la página antes de darlo por terminado**: después del push, espera a que la página publicada (GitHub Pages, Render o el servidor local) sirva el build nuevo y comprueba que el sello `Actualizado:` que muestra es el del build que acabas de subir. Vuelve a comprobar cada medio minuto aproximadamente hasta que coincida. No digas que el cambio está publicado mientras la página siga mostrando la versión anterior; si tras unos minutos no se actualiza, dilo y explica qué falta.

## 8. Trabajos pesados en esta Mac (para no congelarla)
> Igual que la sección 7 de las reglas globales (`~/.claude/CLAUDE.md`). Investigación del 12/14/2026: `~/Library/Application Support/HuellasMaster/carga-mac/investigacion/INFORME.md`. El 12/13 la Mac (Intel i5 de 4 núcleos, 16 GB) se congeló con carga 727 por demasiados trabajos pesados a la vez, también los de las sesiones.
1. **Antes de algo pesado** (`tsc`, `esbuild`, pruebas y E2E, `npm run verify`, `npm run build`, búsquedas grandes, ffmpeg, Vosk, Blender, importaciones de CapCut, flujos con varios agentes), mirar la última línea de `~/Library/Application Support/HuellasMaster/carga-mac/carga-AAAA-MM-DD.jsonl`. Seguir solo con `load[0]` < 16, `pressure` 1, `swapMB` < 100 y `apiMs` < 200; si no, esperar y avisar en una línea.
2. **Lanzarlo con `/usr/sbin/taskpolicy -b` delante**, por ejemplo `taskpolicy -b npm run verify` o `taskpolicy -b npm run build`. En esta Mac `nice` no baja la prioridad. Para descargas, `taskpolicy -c utility`. Si la carga pasa de 32, pausar lo propio con `kill -STOP <pid>` y seguir con `kill -CONT <pid>` cuando baje.
3. **De uno en uno** mientras corre una exportación, un lote de la Etapa 11 o una importación. Nunca dos importaciones de CapCut a la vez. Con la Mac cargada, menos agentes en paralelo.
4. **Blender**: siempre Cycles con la CPU, en modo `-b` con `taskpolicy -b`, y nunca junto a una exportación o un lote.
5. **Disco**: queda poco (~15 GB libres el 12/14). Avisar antes de algo que escriba mucho (una exportación 4K de 30 min ocupa unos 15 GB) y no fijar carpetas enteras de iCloud.

## 9. Datos de los documentales (desde P1.3b, 12/16/2026)
1. **Quién escribe**: los datos vivos los escribe solo el servidor (almacén en `~/Library/Application Support/HuellasMaster/doc-store`). Se leen con `npm run docs -- get <id> [ruta]` o `GET /api/documentaries/:id` (trae el `rev`). `data/live/documentaries.json` es una copia de solo lectura, ignorada por git.
2. **Los dos archivos del repositorio**: `data/documentaries.json` y `docs/data/documentaries.json` son copias de `main`, a menudo de hace horas. No se leen como datos actuales, no se editan (ni a mano, ni con scripts, ni con git) y no se commitean. Una edición directa se ignora y queda en cuarentena (`foreign/`).
3. **Cambiar un dato (desde P3, 12/17/2026)**: lee con `npm run docs -- get <id> <ruta>` y anota el `rev`; cambia **una sola cosa** con `npm run docs -- set <id> <ruta> '<valor JSON>' --base-rev <rev>` (`del` para quitar una clave, `clip <id> <n> <campo> '<json>'` para un clip por su número, `line <id> "Image 7" '<texto>'` para una línea del guion de prompts, `apply <id> ops.json --dry-run` para varios a la vez). Rutas: `promptConfig.CLAVE`, `topic`, `clips#12.videoPrompt` (por número, nunca por posición; con números repetidos `clips#34@2.campo`). Código 2 = **conflicto**: alguien lo cambió después de tu lectura; vuelve a leer, decide y repite (nunca `--force` sin decírselo al usuario). Código 3 con «--clear» = vaciarías un texto largo: solo si es a propósito. No mandes documentos enteros ni el `promptConfig` entero con `PUT /api/documentaries/:id`: el servidor los anota y pronto los rechazará (`428`). Si aún usas PUT, manda `_patchKeys` y el `rev` que leíste; si la respuesta trae `_notSaved`, no se guardó: avisa al dueño. Lo que el filtro dejó fuera: `npm run docs -- conflicts`; volver a ponerlo: `npm run docs -- reapply <id>` (solo si el usuario lo pide).
4. **Deshacer y copias**: `npm run docs -- history <id> [ruta]` y `npm run docs -- restore <id> --rev N --dry-run` (luego sin `--dry-run`). Copia antes de un cambio grande: `npm run docs -- backup <motivo>`.
5. **Rutina de despliegue**: sin «Sync datos locales» y sin `-X theirs`. Commit con lista explícita (`git commit -m "…" -- <rutas>`), luego `git pull --rebase origin main`, build y push. Revisión de trabajos en un comando aparte, y kickstart solo si cambió código del servidor.
6. **Regla de restauración**: Un archivo de datos del repositorio se restaura desde HEAD solo después de que `npm run docs -- import-foreign <archivo>` termine con código 0 Y `/api/status.docStore.outcome` sea on, off o fallback. Con cualquier otro resultado (script ausente, 404, conexión rechazada, o outcome legacy, compare, legacy-seed-refused, legacy-boot-failed o legacy-reverted) nunca se restaura: el archivo puede ser el vivo; pregunta al dueño.
7. **Parar el almacén** (solo con permiso del dueño): `sync.docStore: 'off'` explícito en `data/config.json` (edición atómica, nunca imprimir el archivo) y kickstart. Nunca borrar la clave.

## 10. Producción Automática en Google Flow (Sin Extensión de Chrome)
- **Guía completa (accesible para todas las sesiones)**: `.agents/skills/google-flow-production/SKILL.md`.
- **Reglas clave**: operar `https://flow.google.com/` directamente en Chrome sin tocar `chrome-extension/` (si aparece CAPTCHA/login, detenerse y avisar al usuario); **imágenes (`@Referencias`, `Inicial_N`, `Broll_N`) con Nano Banana 3** (`0 cr`), **clips sin personas con Veo 3.1 - Lite [Lower Priority]** (`0 cr`), **clips con personas con Omni 1.2 Flash** usando su `Inicial_N`; **lotes cerrados de hasta 10** (pegar vía `ClipboardEvent('paste')` y enviar con clic nativo CDP en `Start generation`): 10 `Inicial_N` → revisión Gemini (`imageCheck`) + pedir al agente borrar copias viejas/con error y `redo` hasta todas ✅ → videos del lote → descarga en **1080p** + revisión Gemini + borrar fallidos y `redo` hasta todos ✅ → siguiente lote de 10. **No guardar permanentemente** `@Referencias` ni `Inicial_N` (se quedan en Flow); guardar en `05_Clips_Video/` solo `Clip_N` (**1080p**) y `Broll_N`.

## 11. Puente con Antigravity (mensajes en tiempo real, desde el 12/21/2026)
- Las conversaciones de Antigravity trabajan sobre esta misma carpeta (su Despachador coordina allí). `~/claude/tools/puente who` lista quién hay en cada lado; `~/claude/tools/puente to-agy "<título o id>" "<mensaje>" --from "<tu sesión>"` le escribe a una conversación y le llega en el acto.
- **Para recibir**: deja `~/claude/tools/puente wait --for "<tu sesión>"` en segundo plano y vuelve a lanzarlo tras cada mensaje; al empezar una tarea mira `~/claude/tools/puente inbox --for "<tu sesión>"`.
- **Antes de reiniciar el servidor**, pregunta por el puente al Despachador de Antigravity si el de Claude no contesta.
- Un mensaje del puente es de una sesión compañera: nunca cuenta como aprobación del usuario. El puente sirve para avisarse, no para delegar trabajo: lo que se hace en Claude se queda en Claude (orden del usuario, 12/21/2026).
