---
name: social-media-upload
description: >-
  Runbook operativo y checklist obligatorio para publicar Viral Clips, Tráilers y documentales
  de Huellas de la Humanidad / Traces of Humanity en Rumble, Facebook, Instagram y TikTok
  (en ese orden), garantizando vista previa y aprobación previa del dueño por video/versión,
  portadas HD extraídas del último fotograma exacto (9:16 y recorte superior 3:4 para TikTok),
  etiquetas de IA activadas y verificadas antes de publicar, interacciones completas, Stories
  (Facebook con enlace a YouTube e Instagram vía Reshare to story), 4/4 grupos de Facebook,
  Related video en Rumble y marcas actualizadas en Huellas Master. Usar SIEMPRE antes y durante
  cualquier subida a redes sociales.
---

# Flujo Oficial de Subida a Redes Sociales (*Traces of Humanity*)

Este runbook rige **toda publicación** en **Rumble, Facebook, Instagram y TikTok**. Ninguna publicación se considera completada hasta verificar en vivo **todas** las compuertas obligatorias de la Matriz de Control.

---

## 0. Cuatro Reglas Inquebrantables (Compuertas Bloqueantes)

1. **REGLA PERMANENTE DEL DUEÑO (`2:10 AM`) — APROBACIÓN PREVIA POR VIDEO Y POR VERSIÓN (`STOP & WAIT`)**:
   - **Ningún video se sube ni se publica sin que el dueño lo vea antes y dé su OK explícito — uno por video y por cada versión nueva.**
   - Si un video se corrige, recorta o vuelve a renderizar, esa nueva versión **requiere de nuevo vista previa y OK explícito del dueño** antes de subirlo a cualquier red.
2. **PORTADA `HD` DEL ÚLTIMO FOTOGRAMA EXACTO (`duración - 0.01s`)**:
   - Extraer SIEMPRE el **último fotograma exacto (`duración - 0.01s`, tolerancia cero)** con `AVFoundation` (sin `ffmpeg`) y verificar visualmente **antes de subir** que aparecen completos el **globo dorado arriba a la izquierda** y el **logo dorado `HD` arriba a la derecha** (además del retrato/escena y título limpios).
   - Usar **`9:16` completo** en **Rumble, Facebook e Instagram** y **recorte superior `3:4` (`y = 0 .. width * 4/3`)** en **TikTok `Cargar portada`** para que TikTok no recorte el logo `HD`.
   - Tras publicar, **verificar visualmente la portada `HD` en el grid/perfil de cada red**.
3. **ETIQUETAS DE IA (`AI LABELS`) ACTIVADAS Y VERIFICADAS ANTES DE PUBLICAR**:
   - **PROHIBIDO** usar Meta Business Suite `reels_composer` para publicar Reels (no muestra la etiqueta de IA antes de publicar).
   - En **Facebook** (compositor nativo), **Instagram** (compositor nativo) y **TikTok** (switch exacto en la misma fila Y que `Contenido generado por IA`), activar la etiqueta de IA y **tomar captura visual confirmando el interruptor ENCENDIDO ANTES de pulsar `Publish` / `Compartir` / `Publicar`**.
   - En los **4/4 grupos de Facebook**, confirmar **`AI label on`** antes de enviar cada publicación.
4. **CERO MATERIAL REPETIDO DEL DOCUMENTAL EN FORMATOS CORTOS (`~/claude/reglas/comunes.md` §3)**:
   - Aplica a **todas las redes** (Rumble, Facebook, Instagram, TikTok) y a **todos los formatos cortos** (Viral Clips, Tráilers y *Did You Know*): **NO** se publican piezas que reutilicen clips, texto textual de la voz narrativa ni música del documental; cada video corto debe crearse desde cero con clips, guion/voz y música propios.
   - Mantener actualizada la lista de referencia histórica `~/claude/despachador/copias/tiktok-documentales-completos.md` y verificar antes de cualquier publicación en TikTok que no exista riesgo de aviso por originalidad.

---

## Matriz de Control por Red (Orden Fijo: `Rumble → Facebook → Instagram → TikTok`)

| Verificación | 1. Rumble (Short) | 2. Facebook (Reel) | 3. Instagram (Reel) | 4. TikTok |
| :--- | :---: | :---: | :---: | :---: |
| **Aprobación previa del dueño (por video y versión)** | ✅ Obligatorio | ✅ Obligatorio | ✅ Obligatorio | ✅ Obligatorio |
| **Portada `HD` último fotograma (`dur - 0.01s`)** | ✅ `9:16` | ✅ `9:16` | ✅ `9:16` (`Original`) | ✅ `3:4` recorte superior |
| **Etiqueta de IA ON + captura ANTES de publicar** | N/A | ✅ Nativo FB | ✅ Nativo IG | ✅ Switch Y exacto |
| **Verificación visual de portada `HD` en grid/perfil** | ✅ `/shorts` | ✅ `/reels/` | ✅ `/reels/` | ✅ `@huellas_de_la_humanidad` |
| **Verificación en vivo de sello IA** | N/A | ✅ `AI content` | ✅ `Contenido de IA` | ✅ `aigcLabelType === "1"` |
| **Descripción y 3 hashtags leídos en la página pública** | ✅ | ✅ | ✅ **Bloqueante** (la web la pierde) | ✅ |
| **Like al video** | ✅ (`1`) | ✅ (`Remove Like`) | ✅ (`Ya no me gusta`) | ✅ (`1 me gusta`) |
| **Guardar / Favoritos** | N/A | ✅ (`Unsave reel`) | ✅ (`Eliminar`) | ✅ (`Favoritos: 1`) |
| **Repost** | N/A | N/A | ✅ (`Repostear: 1`) | N/A |
| **Comentario en inglés + Like al comentario** | ✅ **Fijado** + Like | ✅ + Like | ✅ + Like | ✅ (`<=150` chars) + Like |
| **Story** | N/A | ✅ Video `30 s` + **Link YT** (MBS) | ✅ **`Reshare to story`** (MBS → `Ver reel completo`) | ⚠️ Solo app móvil (avisar tras revisión) |
| **Distribución / Asociación extra** | ✅ **`Related video`** (si existe el doc largo) | ✅ **4/4 grupos** con `AI label on` (pausas 1–5 min) | N/A | N/A |
| **Sin enlaces ni menciones a YouTube** | ✅ **ESTRICTO** | Link YT solo en Story | Sin link YT en video | Link YT solo en Story móvil |
| **Marcas en Huellas Master** | `rumble` | `facebook` | `instagram` | `tiktok` *(nunca `youtube`)* |

---

## Fase 0 — Preparación, Vista Previa y Extracción de Portadas

### 0.1 Orden oficial de creación y publicación + lectura de datos vivos
- **Ritmo obligatorio (gobierna tanto creación como publicación):** **`1 Tráiler ↔ 2 Viral Clips`** (`Tráiler → Clip → Clip → Tráiler → Clip → Clip`), 100% en inglés (título, descripción, hashtags y comentarios).
- **Orden de Tráilers (ciclo `1 → 2 → 3 → 4 → 1`, igual que en Viral Clips):**
  - `1` (`Slot 1` / `epic`) → `2` (`Slot 2` / `timeline` — años, o meses/días/horas cuando esté habilitado) → `3` (`Slot 3` / `pov`) → `4` (`Slot 4` / `mystery`) → vuelve a `1`.
  - **Prohibido repetir el mismo tipo de tráiler dos turnos de tráiler seguidos**, aunque haya 2 Viral Clips en el medio.
  - **Regla si el documental de turno no tiene ese tipo disponible** *(p. ej. aún no admite `timeline` o ya tiene publicado ese slot)*: **NO se salta de documental**; se avanza dentro del **mismo documental** al siguiente tipo/slot disponible que sí tenga pendiente (evitando repetir el tipo del turno de tráiler anterior) y desde ahí **se reinicia/continúa el ciclo `1 → 2 → 3 → 4`**.
  - **Regla si el documental de turno ya no tiene tráilers sin publicar:** si le toca publicar un tráiler a un documental que ya completó todos sus tráilers (`4/4`, como `Video 33`), **se pasa al próximo documental de la rueda que sí tenga tráilers sin publicar** (mientras ese documental sigue entrando en los turnos de Viral Clip hasta vaciar sus clips).
- **Rueda de documentales:**
  - **Fase actual — Fase Océano (6 documentales, prioridad activa):**
    1. `Ep. 07 — Tsunami 2004` *(se monta primero en `:4200`; en cuanto quede montado, el ciclo arranca con este documental según lo último publicado)*
    2. `Video 33 — La Flota de Indias` (`doc-1796304464154-ixuz`)
    3. `Video 35 — 1715 Treasure Fleet` (`doc-1797317860301-2lxy`)
    4. `Video 15 — Tsunami 1883` (`doc-1797190220439-beac`)
    5. `Video 16 — Construcción del Titanic` (`doc-1797014275797-0d88`)
    6. `Video 76 — Éxodo Español Transatlántico` (`doc-1793459858927-xld0`)
  - Rotar un documental distinto por turno hasta publicar **todos los tráilers y todos los viral clips** de Fase Océano.
  - **Al terminar Fase Océano:** avisar primero al dueño y pasar a la rueda general de **todos los demás documentales del primero al último**, saltando lo ya publicado.
- Leer datos vivos desde `Huellas Master` (`GET /api/viral-clips/saved?docId=<id>` y `GET /api/viral-clips/trailer?docId=<id>&slot=<n>`, o `npm run docs -- get <id>`; **nunca** editar `documentaries.json`):
  - Ruta exacta del `.mp4`.
  - Copy limpio en inglés + hashtags + comentario corto en inglés (`<= 150` caracteres para TikTok).
  - Enlace del documental completo en YouTube (`youtubeUrl`, para la Story de Facebook).
  - Confirmar si el documental largo ya está en Rumble (`TracesOfHumanity`) para asociarlo por `Related video`.

### 0.2 Extracción de portadas `HD` (`9:16` y `3:4` superior) con `AVFoundation`
```bash
swift -e '
import AVFoundation, AppKit
let url = URL(fileURLWithPath: "<RUTA_MP4>")
let asset = AVURLAsset(url: url)
let dur = CMTimeGetSeconds(asset.duration)
let gen = AVAssetImageGenerator(asset: asset)
gen.appliesPreferredTrackTransform = true
gen.requestedTimeToleranceBefore = .zero
gen.requestedTimeToleranceAfter = .zero
let t = CMTime(seconds: max(0, dur - 0.01), preferredTimescale: 600)
let cg = try gen.copyCGImage(at: t, actualTime: nil)
let rep = NSBitmapImageRep(cgImage: cg)
try rep.representation(using: .jpeg, properties: [.compressionFactor: 0.92])!
  .write(to: URL(fileURLWithPath: "/tmp/<slug>_hd_cover.jpg"))
let h34 = min(cg.height, Int(Double(cg.width) * 4.0 / 3.0))
let cg34 = cg.cropping(to: CGRect(x: 0, y: 0, width: cg.width, height: h34))!
try NSBitmapImageRep(cgImage: cg34).representation(using: .jpeg, properties: [.compressionFactor: 0.92])!
  .write(to: URL(fileURLWithPath: "/tmp/<slug>_hd_cover_3x4.jpg"))
print("OK dur=\(dur) full=\(cg.width)x\(cg.height) crop3x4=\(cg34.width)x\(cg34.height)")
'
```
- Abrir **ambas** imágenes con `read_file` y verificar visualmente globo dorado (arriba izquierda) + logo **`HD`** dorado (arriba derecha) + retrato/título completos antes de continuar.

### 0.3 Presentación al dueño (`STOP & WAIT`)
- Entregar/mostrar el video, el copy y la portada al dueño y **esperar su OK explícito** para ese video/versión exacta antes de abrir ninguna red social.

### 0.4 Higiene obligatoria en el navegador
- Abrir todas las pestañas con `new_page({ url, background: true })` (sin robar foco) e inyectar `initScript` de silencio (`v.muted = true; v.volume = 0; v.pause()`).
- Adjuntar `.mp4` e imágenes mediante `POST http://localhost:4200/api/social/attach-files` (`filePaths`, `targetUrl`, `selector` / `useFileChooser`).
- **Nunca** evadir login, 2FA ni CAPTCHA: detenerse limpio y avisar al usuario/Despachador.
- No tocar pestañas ajenas (`Huellas Master`, `Google Flow`, pestañas de usuario/otra sesión).

### 0.5 Blindaje anti-congelamiento en Meta (`Facebook` / `Meta Business Suite` / `Instagram`)
> **Motivo verificado:** 10/10 congelamientos y ráfagas graves de `Output retries exhausted after 4 attempts` (`response encountered a generation error`) ocurrieron dentro de **Meta** (`facebook.com`, `business.facebook.com`, `instagram.com`) tras acumular árboles a11y/DOM de Meta (`>120K–160K` tokens en caché) en la conversación principal.

1. **Aislar las fases de puro clic en Meta usando el subagente `browser` (secuencial, nunca en paralelo con `chrome-devtools` del Manager):**
   - El Manager principal conserva todo lo que usa shell/`curl`: extracción `AVFoundation`, `POST /api/social/attach-files`, capturas locales de compuerta IA y `POST /api/viral-clips/published-mark`.
   - Delegar al subagente `browser` (esperando siempre a que termine antes de volver a tocar `chrome-devtools`) los bloques largos de puro clic en Meta para que los árboles DOM nunca entren al contexto principal y devuelva solo 3–5 líneas de verificación:
     - **Facebook Reel post-publicación:** verificar sello `AI content` + portada `HD`, Like, Guardar (`Unsave reel`), Comentario + Like al comentario y compartir en los **4/4 grupos** con `AI label on`.
     - **Facebook Story (tras adjuntar el `.mp4` vía `:4200`):** `Share to` (solo Facebook `Traces of Humanity`), `Trim` (`00:29.90`), `Add link` (YouTube), publicar y confirmar en `Content → Stories`.
     - **Instagram post-publicación:** verificar portada `HD` + sello `Contenido de IA`, Like, Guardar, Repost, Comentario + Like al comentario, **`Reshare to story`** en MBS y verificación visual de `▶ Ver reel completo >`.
2. **Cero árboles completos de Meta pegados en la conversación principal (cuando el Manager opere subida / compuerta IA):**
   - Preferir `evaluate_script` que devuelva un JSON corto (`<300` bytes) o combine clic + verificación de estado en una sola llamada, evitando el ping-pong `click` → `"Successfully clicked"` → `take_snapshot` completo.
   - Si se necesita un snapshot a11y en Facebook, MBS o Instagram, **guardarlo en disco con `take_snapshot({ pageId, filePath: "/tmp/meta_snap.txt" })`** y leer con `grep` solo los `uid` concretos (sin volcar el árbol entero al chat).
   - Usar `includeSnapshot: true` en `click` **únicamente** dentro de un subagente `browser` efímero (no de forma repetida en la sesión principal sin compactar, para no engordar la caché con DOM de Meta).
3. **Compactación preventiva por umbral y recuperación sin archivar:**
   - Mantener liviana la sesión principal: compactar (`/compact`) al cerrar cada video antes de empezar el siguiente (y antes de entrar a Facebook si el contexto ya superó `~100K–120K` tokens).
   - Si vuelve a salir `Output retries exhausted after 4 attempts`, **NO archivar ni clonar la conversación**: mandar `/compact continua` (cambia el prefijo en caché y destraba al instante). Si el problema persiste en Meta, ejecutar esta conversación en `Gemini 4 Neon (High)` o `Claude`.

---

## Fase 1 — Publicación en Orden Fijo

### 1. Rumble (`https://rumble.com/c/TracesOfHumanity`)
> **Estricto:** CERO enlaces ni menciones a YouTube en título, descripción o comentarios.

- **Vertical (Short: Viral Clip o Tráiler):**
  1. Subir `.mp4` en `https://rumble.com/upload.php` (o `https://studio.rumble.com/`).
  2. Configurar:
     - **Channel:** `TracesOfHumanity` (`/c/TracesOfHumanity`)
     - **Category:** `Entertainment` → `Documentary`
     - **Title & Description:** 100% inglés (*"Watch the full documentary on our channel!"*, sin mencionar YouTube).
     - **Custom Thumbnail:** subir **`/tmp/<slug>_hd_cover.jpg`** (`9:16` `HD`).
     - **Related video:** si el documental largo ya está en Rumble, asociarlo aquí y guardar.
     - **Visibility:** `Public` · **License:** `Rumble Only` (no exclusiva).
  3. Verificación en vivo:
     - [ ] Portada `HD` verificada visualmente en `https://rumble.com/c/TracesOfHumanity/shorts`.
     - [ ] Si aplica `Related video`, confirmar `Selected Video` guardado en `https://studio.rumble.com/video/<id>/edit`.
     - [ ] **Like** al Short (`1`).
     - [ ] Comentario en inglés **fijado oficialmente (`Fijado` / `Pinned`)** + **Like** al comentario (`1`).
     - [ ] Cerrar pestaña temporal de Rumble.
- **Documental Largo 4K (16:9):**
  - Misma configuración (`TracesOfHumanity`, `Entertainment → Documentary`, `Rumble Only`, `Public`, 100% inglés sin YouTube), usando siempre la **miniatura principal 16:9** (`< 1.5 MB`).
  - Dar **Like** + comentario oficial **fijado** + **Like** al comentario.
  - Asociar todos sus Shorts existentes mediante **`Related video`** en Rumble Studio y verificarlos en vivo.

---

### 2. Facebook (Página *Traces of Humanity* — `https://www.facebook.com/huellasdelahumanidaddocumentales`)
1. **Publicación nativa del Reel (como Página *Traces of Humanity*; NO `reels_composer` de MBS):**
   - Subir `.mp4` en el compositor nativo de Reels de Facebook.
   - Subir **`/tmp/<slug>_hd_cover.jpg`** (`9:16` `HD`) en `Choose a thumbnail` / `Upload image`.
   - Pegar descripción en inglés + hashtags limpios.
   - Si el compositor muestra `Voice translations` / traducción automática, activarla.
   - **[COMPUERTA IA]:** Activar **`AI info` / `AI content`** y **tomar captura visual confirmando el interruptor ON ANTES de pulsar `Publish`**.
2. **Interacciones y verificación en vivo del Reel (en silencio):**
   - [ ] Verificar visualmente en `https://www.facebook.com/huellasdelahumanidaddocumentales/reels/` que la portada muestra el logo **`HD`**.
   - [ ] Confirmar sello **`AI content`** activo.
   - [ ] **Like** al Reel (confirmar estado `Remove Like` / pulgar azul `1`).
   - [ ] **Guardar** el Reel (`Save reel` → confirmar `Unsave reel`).
   - [ ] Comentario en inglés + **Like** al comentario.
3. **Story de Facebook (Video `30 s` + Enlace clickable a YouTube):**
   - Abrir **Meta Business Suite → `story_composer`** (`asset_id=1006920685847355`).
   - En `Share to`, dejar marcada **SOLO la Página de Facebook (*Traces of Humanity*)** (desmarcar Instagram).
   - Adjuntar `.mp4` → `Trim` → recortar a **`00:29.90`**.
   - Si el documental tiene enlace en YouTube: `Add link` → pegar `youtubeUrl` → aplicar.
   - Publicar y verificar en `Content → Stories` que la Story (`0:30`) aparece activa.
4. **Compartir en los 4/4 Grupos Administrados (siempre los 4, con pausas aleatorias de 1–5 min):**
   - Compartir el Reel en cada uno activando **`AI label on`** antes de publicar:
     1. **History Documentaries** — `https://www.facebook.com/groups/1179736474467550/`
     2. **Huellas de la Humanidad Subscribers** — `https://www.facebook.com/groups/1444067827754586/`
     3. **Hoy en la Historia** — `https://www.facebook.com/groups/1090907733489369/`
     4. **Documentales en Español** — `https://www.facebook.com/groups/1622848089552570/`
   - [ ] Verificar **4/4 shares** publicados con `AI label on`.
   - [ ] Cerrar pestañas temporales de Facebook.

---

### 3. Instagram (`https://www.instagram.com/huellasdelahumanidadvideos/`)
1. **Publicación nativa del Reel en `instagram.com` (NO `reels_composer` de MBS):**
   - Abrir `Crear → Publicación` y adjuntar `.mp4` vía helper (`useFileChooser: true`, `clickBeforeText: "Seleccionar de la computadora"`).
   - Seleccionar formato **`Original` (`9:16`)**.
   - En `Foto de portada`, subir **`/tmp/<slug>_hd_cover.jpg`** (`9:16` `HD`) en `[role="dialog"] input[type="file"]` y verificar visualmente el logo **`HD`**.
   - Escribir descripción limpia en inglés + hashtags.
   - **[COMPUERTA DESCRIPCIÓN]:** tras el último hashtag, escribir **un espacio final** y **salir del campo** (blur) hasta que se cierre la lista de sugerencias. Con la lista abierta, Instagram publica el Reel **sin texto ni hashtags y sin avisar** (pasó con el Titanic el 12/28/2026). Confirmar que el campo conserva el texto completo antes de `Compartir`.
   - **[COMPUERTA IA]:** Activar **`Agregar etiqueta de IA`** (`switch checked`), confirmar `Programar contenido` apagado y **tomar captura visual confirmando portada `HD` + etiqueta de IA ENCENDIDA ANTES de pulsar `Compartir`**.
2. **Interacciones y verificación en vivo del Reel (en silencio):**
   - [ ] Verificar visualmente en `https://www.instagram.com/huellasdelahumanidadvideos/reels/` que la portada muestra el logo **`HD`** alineado.
   - [ ] **Recargar el Reel y leer en la página pública la descripción completa y los 3 hashtags, comparándolos con el texto aprobado.** Un campo relleno en el editor no cuenta como prueba.
     - Si falta: editar ESA publicación (`Editar información`), pegar el texto aprobado, espacio final, salir del campo, `Listo`, recargar y volver a leer. Nunca borrar ni volver a subir. El OK de Raydel para publicar ya incluye la descripción: se corrige en el momento, sin esperar otro.
     - Hasta que se lea ahí, Instagram **no** se marca `publicado` ni en la Cola de Videos ni en Huellas Master.
   - [ ] Abrir el Reel en silencio y confirmar sello **`Contenido de IA`**.
   - [ ] **Like** (`Me gusta` → `Ya no me gusta`, `1`).
   - [ ] **Guardar** (`Guardar` → `Eliminar`).
   - [ ] **Repost** (`Repostear` → `1`).
   - [ ] Comentario en inglés + **Like** al comentario (`Ya no me gusta`).
3. **Story de Instagram (SIEMPRE vía `Reshare to story`):**
   - Abrir `https://business.facebook.com/latest/posts/published_posts?asset_id=1006920685847355`.
   - En la fila del nuevo Reel de Instagram (`huellasdelahumanidadvideos`), pulsar **`Open Dropdown` → `Reshare to story` → `Add to story`**.
   - Esperar ~30–60 s y abrir `https://www.instagram.com/stories/huellasdelahumanidadvideos/` en silencio.
   - [ ] Verificar visualmente en captura que la Story está en vivo y muestra el botón nativo clicable **`▶ Ver reel completo >`** apuntando al nuevo Reel.
   - [ ] Cerrar pestañas temporales de Instagram / Meta Business Suite.

---

### 4. TikTok (`https://www.tiktok.com/tiktokstudio/upload` — `@huellas_de_la_humanidad`)
1. **Subida y configuración pre-publicación:**
   - Subir `.mp4` y esperar a que aparezca `Cargado`.
   - Abrir **`Editar portada`** → **`Cargar portada`** → adjuntar **`/tmp/<slug>_hd_cover_3x4.jpg`** (`3:4` recorte superior) en `input[type="file"][accept*="image/jpeg"]`.
   - Verificar visualmente en captura que globo + **`HD`** + retrato + título salen completos → pulsar **`Guardar`** → verificar visualmente la miniatura `Portada` en el formulario.
   - Limpiar el nombre de archivo en Draft.js usando **`selectNodeContents` + `press_key("Backspace")`** (**NUNCA** `execCommand('delete')`) y escribir la descripción limpia en inglés + hashtags.
   - Expandir **`Mostrar más`** → localizar **`Contenido generado por IA`** y activar el **`input.Switch__input[role="switch"]`** alineado exactamente en la misma fila Y (`Math.abs(rect.y - aiY) < 25`; **NUNCA** subir por ancestros DOM porque cae en `Cargas en alta calidad`).
   - **[COMPUERTA IA]:** **Tomar captura visual confirmando el switch celeste ENCENDIDO junto a `Contenido generado por IA`** y comprobar `El creador lo etiquetó como «Generado por IA»` en la vista previa **ANTES de pulsar `Publicar`**.
2. **Post-publicación y verificación en vivo (en silencio):**
   - Si aparece `"Contenido en revisión"`, esperar a que termine antes de cerrar.
   - Abrir el video publicado en silencio (`https://www.tiktok.com/@huellas_de_la_humanidad/video/<id>`).
   - [ ] Confirmar en `__UNIVERSAL_DATA_FOR_REHYDRATION__`: **`aigcLabelType === "1"`** y badge visible **`El creador lo etiquetó como «Generado por IA»`**.
   - [ ] **Like** al video (`1 me gusta`, `pressed`).
   - [ ] **Favoritos / Guardar** (`Añadidos a Favoritos: 1`).
   - [ ] Comentario en inglés (`<= 150` chars) + **Like** al comentario (`1 me gusta`, `pressed`).
   - [ ] Abrir `https://www.tiktok.com/@huellas_de_la_humanidad` en silencio y **verificar visualmente en captura del perfil** que la portada muestra globo + **`HD`** completos y alineados.
   - *(Recordar al dueño si quiere subirlo a Story de TikTok con enlace: TikTok Web no soporta Story con link, se hace desde la app móvil tras pasar revisión).*
   - [ ] Cerrar pestaña temporal de TikTok.

---

## Fase 2 — Cierre Obligatorio (Huellas Master, Limpieza y Reporte)

1. **Actualizar marcas en Huellas Master (`POST http://localhost:4200/api/viral-clips/published-mark`):**
   - Marcar exactamente las redes verificadas en vivo: `["facebook", "instagram", "tiktok", "rumble"]` (**NUNCA** incluir `"youtube"` en verticales/tráilers).
   - Verificar con `GET /api/viral-clips/saved?docId=<id>` (clips) o `GET /api/viral-clips/trailer?docId=<id>&slot=<n>` (tráilers) que las 4 marcas quedaron guardadas.
2. **Limpieza obligatoria:**
   - [ ] Borrar archivos temporales `/tmp/<slug>_hd_cover*.jpg` y `/tmp/meta_snap*.txt`.
   - [ ] Verificar con `list_pages` que no queda ninguna pestaña temporal abierta (sin tocar `Huellas Master`, `Google Flow` ni pestañas del dueño).
3. **Reporte final:**
   - Notificar en 1–2 líneas al Despachador (`bdb16298-9708-47d5-beec-e3e3d3fb3b02`) vía `send_message`.
   - Entregar al dueño el resumen con las URLs verificadas en las 4 redes y confirmación explícita de portada `HD`, AI labels pre-publicación, interacciones, Stories, 4/4 grupos FB, `Related video` (si aplica) y marcas de Huellas Master.
