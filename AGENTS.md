# Huellas Master — reglas del proyecto, las mismas para cualquier IA

Es el único archivo de reglas del proyecto (Raydel, 12/26/2026: «que no hayan diferencias entre una inteligencia artificial y otra»). `CLAUDE.md` y `GEMINI.md` solo traen aquí. Las reglas comunes a todos los proyectos y las de cada Mac se escriben en `~/claude/reglas/` y cada aplicación ya las carga. No guardes aquí una copia: dentro del proyecto mandaría sobre las buenas.

## 1. Varias sesiones sobre la misma carpeta
1. **Lee antes de editar** las líneas exactas del archivo, sobre todo en `src/App.tsx`, `src/components/CapCutEditor.tsx`, `src/components/CapCutTimelineEditor.tsx`, `server.ts` y `src/utils/cloudSync.ts`.
2. **Cambia solo tu bloque.** No se sobrescriben archivos de código enteros. Están prohibidos `git checkout -- <archivo>`, `git restore`, `git reset --hard` y `git stash`. La única excepción es devolver `data/documentaries.json` o `docs/data/documentaries.json` a `HEAD` cumpliendo el punto 6 de la sección 4.
3. **El código se cambia en un worktree aparte.** La carpeta principal se pone al día solo con `npm run docs -- update-main --owner "<tu sesión>"`.
4. **Avisa a Huellas Master** (en el puente, «Sincronización») antes de tocar `server/docStore/`, `src/sync/`, `scripts/docs.ts` o `scripts/update-main.mjs`.

## 2. Turno, publicación y reinicio
1. **Antes de editar código de la página** (`src/`, `server.ts`, `chrome-extension/`, `scripts/`, `vite.config.ts`), compilar, hacer `commit` o `push`, o reiniciar, toma el turno: `~/claude/tools/claude-lock take "<tu sesión>" "<qué cambias>"`. Suéltalo con `release` después del push y del reinicio, o si lo dejas. El archivo del turno no se escribe ni se borra a mano.
2. **Mira también `git status --short`**: si hay código modificado que no tocaste, otra sesión está a medias aunque el turno esté libre. Los archivos que reescribe la propia app (`data/*.json`, `docs/data/*.json`, `docs/index.html`, `docs/tts-files/`) no cuentan.
3. **Si está ocupado, espera** y vuelve a mirar cada minuto. Mientras tanto puedes leer y preparar.
4. **La hora de la página**: cada cambio visible actualiza `LAST_UPDATED_TEXT` en `src/App.tsx`; `vite.config.ts` inyecta `__BUILD_TIMESTAMP__`. Al terminar, léela de `docs/index.html`, comprueba que `git show origin/main:docs/index.html` lleva la misma y espera a que la página la muestre.
5. **Reiniciar el servidor**: solo si cambió código del servidor, con el «adelante» de los Despachadores y sin nada en marcha (`/api/editor/render-status`, `/api/viral-clips/render-jobs`, `/api/gemini-prod/status`). Se hace con `launchctl kickstart -k gui/$(id -u)/com.raydelsantana.huellas-master`. Nunca con `Iniciar_Huellas_Master.command`: lo mata sin dejarle guardar. **Solo corre en la Mac nueva.**

## 3. Antes de dar por terminado un cambio de código
Revisa también las zonas unidas a lo que tocaste:

| Si modificas… | Debes revisar obligatoriamente también… | Motivo crítico |
| :--- | :--- | :--- |
| **`src/types.ts` o `promptConfig` / `productionType`** | `src/utils/cloudSync.ts`, `src/utils/smartParsers.ts`, `src/App.tsx`, `server.ts` y los datos vivos (`npm run docs -- get`, solo lectura) | Ningún enum legado (`SHORT_9X16`, `REELS_9X16`, `clipVoiceMode`) puede romper el selector, Etapa 1, Etapa 6 ni mutar `updatedAt` causando tormentas CAS. |
| **Urls de media / `serve-folder-file` / Intro / `@References`** | `src/App.tsx` (`getMacMediaBridgeBases`, `resolveRemoteFolderMediaUrl`), `src/components/CapCutEditor.tsx` (`getEditorMediaBridgeBases`, `buildOfficialIntroOutroUrls`), `src/utils/cloudSync.ts` (`stripHeavyMediaForStorage`) y `server.ts` (`writeDocumentaries`, `Range`) | La app corre en **3 entornos simultáneos**: Mac `:4200`, Render/iPhone vía túnel Cloudflare HTTPS y GitHub Pages (`docs/`). Nunca dejar `http://localhost:4200` ni `trycloudflare.com` crudos. |
| **Cuarentena / rechazo / Stage 7 / Stage 8 / `merge`** | `src/utils/cloudSync.ts` (`mergeTwoDocumentaryObjects`), `server.ts` (`mergeServerClipArrays`) y los cargadores de clips en `src/App.tsx` | Impedir resurrección de `videoReady: true` tras rechazo y preservar la cola de clips (`> max clipNumber`) en merges parciales. |
| **Transiciones o Split Clip 1 en Editor** | `src/components/CapCutEditor.tsx` (`ClipTransitionType`, `normalizeEditorClipTransition`, `isFirstClipAfterIntro`) y `server.ts` (builder FFmpeg `isFirstClipAfterIntro`) | La clave canónica es `'dip_black'` (jamás `'fade_black'`). La Parte B de un Clip 1 dividido no debe repetir fade-in ni sobrescribir `'direct'`. |
| **Datos de documentales (`data/live/`, `data/documentaries.json`, `docs/data/documentaries.json`)** | Sección 4 | Desde P1.3b (12/16/2026) los escribe solo el servidor; nunca `cp`, edición a mano, `fs.writeFileSync` ni commits de esos archivos. |
| **Puentes Web (`chatgpt-content.js` / `gemini-content.js` / `claude-content.js` / `grok-content.js`)** | `node --check chrome-extension/*.js` y prueba real en `:4200` | No cortar respuestas válidas cortas ni dejar pasar texto intermedio de razonamiento. |
| **Cualquier cambio antes de compilar o subir** | Ejecutar `npm run verify` y `npm run build` (actualizando también fallback `LAST_UPDATED_TEXT` / `__BUILD_TIMESTAMP__`) | Compuerta bloqueante de 6 gates (`tsc --noEmit`, AST JSX/extensión, paridad rutas API, anti-fugas, invariantes JSON J1–J5, UI Global `Actualizado:` + `Acceso Privado`). |

Después, siempre y en este orden:
1. `npm run verify`: tienen que pasar las 6 comprobaciones.
2. `npm run build`.
3. `git commit -m "…" -- <rutas de tu cambio>`, `git pull --rebase origin main` y `git push origin main`. Nunca `git add -u data docs`, nunca los dos `documentaries.json` y nunca `-X theirs`.

## 4. Datos de los documentales (desde el 12/16/2026)
1. **Quién escribe**: los datos vivos los escribe solo el servidor (almacén en `~/Library/Application Support/HuellasMaster/doc-store`). Se leen con `npm run docs -- get <id> [ruta]` o `GET /api/documentaries/:id` (trae el `rev`). `data/live/documentaries.json` es una copia de solo lectura, ignorada por git.
2. **Los dos archivos del repositorio**: `data/documentaries.json` y `docs/data/documentaries.json` son copias de `main`, a menudo de hace horas. No se leen como datos actuales, no se editan (ni a mano, ni con scripts, ni con git) y no se commitean. Una edición directa se ignora y queda en cuarentena (`foreign/`).
3. **Cambiar un dato (desde P3, 12/17/2026)**: lee con `npm run docs -- get <id> <ruta>` y anota el `rev`; cambia **una sola cosa** con `npm run docs -- set <id> <ruta> '<valor JSON>' --base-rev <rev>` (`del` para quitar una clave, `clip <id> <n> <campo> '<json>'` para un clip por su número, `line <id> "Image 7" '<texto>'` para una línea del guion de prompts, `apply <id> ops.json --dry-run` para varios a la vez). Rutas: `promptConfig.CLAVE`, `topic`, `clips#12.videoPrompt` (por número, nunca por posición; con números repetidos `clips#34@2.campo`). Código 2 = **conflicto**: alguien lo cambió después de tu lectura; vuelve a leer, decide y repite (nunca `--force` sin decírselo al usuario). Código 3 con «--clear» = vaciarías un texto largo: solo si es a propósito. No mandes documentos enteros ni el `promptConfig` entero con `PUT /api/documentaries/:id`: el servidor los anota y pronto los rechazará (`428`). Si aún usas PUT, manda `_patchKeys` y el `rev` que leíste; si la respuesta trae `_notSaved`, no se guardó: avisa al dueño. Lo que el filtro dejó fuera: `npm run docs -- conflicts`; volver a ponerlo: `npm run docs -- reapply <id>` (solo si el usuario lo pide).
4. **Deshacer y copias**: `npm run docs -- history <id> [ruta]` y `npm run docs -- restore <id> --rev N --dry-run` (luego sin `--dry-run`). Copia antes de un cambio grande: `npm run docs -- backup <motivo>`.
5. **Rutina de despliegue**: sin «Sync datos locales» y sin `-X theirs`. Commit con lista explícita (`git commit -m "…" -- <rutas>`), luego `git pull --rebase origin main`, build y push. Revisión de trabajos en un comando aparte, y kickstart solo si cambió código del servidor.
6. **Regla de restauración**: Un archivo de datos del repositorio se restaura desde HEAD solo después de que `npm run docs -- import-foreign <archivo>` termine con código 0 Y `/api/status.docStore.outcome` sea on, off o fallback. Con cualquier otro resultado (script ausente, 404, conexión rechazada, o outcome legacy, compare, legacy-seed-refused, legacy-boot-failed o legacy-reverted) nunca se restaura: el archivo puede ser el vivo; pregunta al dueño.
7. **Parar el almacén** (solo con permiso del dueño): `sync.docStore: 'off'` explícito en `data/config.json` (edición atómica, nunca imprimir el archivo) y kickstart. Nunca borrar la clave.

## 5. Producción en Google Flow
- **Runbook completo (Skill disponible para todos los chats)**: `.agents/skills/google-flow-production/SKILL.md` (`google-flow-production`). Léelo siempre antes de operar Google Flow en cualquier documental.
- **Resumen operativo obligatorio**:
  1. **Sin extensión**: operar `https://flow.google.com/` directamente vía Chrome DevTools MCP (`background: true`, sin robar foco y sin tocar `chrome-extension/`; si aparece CAPTCHA/login, parar y avisar al usuario).
  2. **Modelos**: **todas las imágenes** (`@Referencias`, `Inicial_N`, `Broll_N`) con **Nano Banana 3** (`0 cr`); **clips SIN personas** con **Veo 3.1 - Lite [Lower Priority]** (`0 cr`); **clips CON personas** con **Omni 1.2 Flash** usando su `Inicial_N`.
  3. **Flujo cerrado por lotes de 10 + evaluación Gemini + descarga 1080p**: por cada lote de hasta **10** (pegar vía `ClipboardEvent('paste')` y pulsar `Start generation` con `take_snapshot` + `click` nativo CDP): (a) enviar los 10 prompts de `Inicial_N`/`Broll_N` a Flow (`Nano Banana 3`, `0 cr`); (b) revisar las 10 imágenes en **Gemini (`imageCheck` de Vids)** y pedir al agente de Flow **borrar las copias con error** y hacer `redo` hasta que estén todas ✅; (c) generar los videos de esos 10 clips en Flow (`Lower Priority` sin personas / `Omni 1.2 Flash` con personas); (d) descargar los clips en **1080p**, revisarlos en **Gemini** y pedir **borrar los fallidos** + `redo` hasta cerrar el lote ✅; (e) recién entonces pasar al siguiente lote de 10. **NO guardar permanentemente** `@Referencias` ni `Inicial_N` en disco (se quedan en Flow); guardar en `05_Clips_Video/` únicamente `Clip_N` (**1080p**) y `Broll_N`.

## 6. Chrome y Gemini web
- **El Chrome de Flow (puerto 9223) no se toca** fuera de una producción del servidor: ninguna pestaña más ahí. Se abre solo al producir y se cierra tras 30 minutos sin uso. Para usarlo por otro motivo, pide permiso a los Despachadores.
- Lo demás (YouTube, redes, virales y revisiones en Gemini web) va por el Chrome principal (9222), en una pestaña propia que se cierra al terminar. No se cierran pestañas de Raydel ni de otras sesiones.
- No se usa `osascript` con `tell application "Google Chrome"`: puede dar con el Chrome equivocado.
- **CAPTCHA, reto de Cloudflare o sesión cerrada**: no se pulsa, no se resuelve y no se evita. Se para y se avisa a Raydel.
- Las consultas a webs desde la app (`/api/<gemini-web|chatgpt-web|claude-web|grok-web|copilot-web>/ask-external`) van en segundo plano (`active: false`), sin quitarle la pantalla a Raydel. Si la extensión no responde, se recarga con `POST /api/extension/reload` cuando no haya una producción en marcha.
- **La API de Gemini es solo para generar voz** (12/25/2026). Todas las revisiones de video e imagen se hacen en Gemini web.
