---
name: google-flow-production
description: >-
  Runbook operativo verificado para producir @Referencias (6 Views), imágenes iniciales (Inicial_N),
  B-Rolls estáticos (Broll_N) y clips de video (Clip_N) de documentales de Huellas Master
  directamente en Google Flow (flow.google.com) mediante Chrome DevTools MCP, SIN usar la extensión
  de Chrome sobre Flow. Usar siempre que una sesión deba crear o continuar producción audiovisual
  en Google Flow para cualquier documental.
---

# Producción Automática en Google Flow (Sin Extensión de Chrome)

Este procedimiento permite a cualquier sesión (Antigravity o Claude Code) operar **Google Flow** (`https://flow.google.com/`) directamente dentro del Chrome ya iniciado del usuario mediante **Chrome DevTools MCP**, manteniendo `chrome-extension/` completamente al margen de Flow.

## 1. Reglas Inquebrantables de Operación

1. **Cero extensión en Google Flow**: `chrome-extension/manifest.json` NO tiene permisos ni content scripts para `flow.google.com` ni `labs.google`. Nunca agregues inyección de extensión sobre Flow.
2. **Sin robar foco**: abre Flow con `new_page({ url: "https://labs.google/fx/tools/flow", background: true })` (redirige a `https://flow.google.com/`). Trabaja sobre su `pageId` explícito sin traer ventanas al frente.
3. **Guardia estricta anti-CAPTCHA / login**: si Google Flow muestra un CAPTCHA, verificación anti-bot o pantalla de inicio de sesión, **detente de inmediato y avisa al usuario** para que lo resuelva manualmente en Chrome. Nunca intentes resolver, esperar ni evadir un reto anti-bot.
4. **Regla oficial de modelos en Google Flow (Obligatoria)**:
   - **Todas las imágenes** (`@Referencias` 6-Views de personajes/lugares/objetos hero `@Prop_`, placas maestras single-frame `@Hero_`, imágenes iniciales `Inicial_N`, fotogramas finales `Final_N`, placas Lab 2.0 `PlacaA_N` / `PlacaB_N`, y `Broll_N` estáticos) → **Nano Banana 3** (`16:9` en documentales largos / `9:16` en verticales, `1` imagen por prompt, `0` créditos en cuenta Ultra).
   - **Clips de video SIN personas** (paisajes, barcos vacíos, arquitectura, interiores vacíos, mapas, objetos) → **Veo 3.1 - Lite [Lower Priority]** (`0` créditos).
   - **Clips de video CON personas** (cualquier rostro, personaje, multitud o `@Persona`) → **Omni 1.2 Flash** (consume créditos; usar siempre su `Inicial_N` como fotograma inicial).
   - **Planos «Portal» complejos (`[Engine: LAB2_VFX]`, `GLASS_PASS` / `MIRROR_PASS` / `EYE_PORTAL` / `WATER_BREACH` / `KEYHOLE_PASS`)** → **ZERO video en Flow**: generar ÚNICAMENTE sus 2 placas `PlacaA_N` y `PlacaB_N` en **Nano Banana 3** (`0` créditos, `[IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]`) y descargarlas para render físico 3D en **Lab 2.0 + Blender Cycles** (*nota de hardware*: en **esta Mac** Blender corre **solo Cycles en CPU** por regla del dueño tras el cuelgue del 12/14; **Cycles Metal** aplica únicamente en la futura **Mac M6**, otra máquina).
   - **Cuándo activar `CINEMA_DIRECTION_V2` en un documental**: encender el interruptor V2 solo cuando todas las pestañas abiertas (Mac, iPhone, GitHub Pages) muestren el sello de publicación nuevo, para evitar que una pestaña vieja en caché sobrescriba los campos V2 (`vfxEngine`, `portalType`, `endImagePrompt`, `vfxNote`).
   - **Escenas portal en la producción automática (desde el 12/24/2026)**: el motor «Flow (automático)» del servidor pide sus dos placas, las revisa con Gemini y monta el paso en la Mac (`server/portalClip.ts`, 1080p 60 fps), en un paso propio después de los lotes. Los otros motores se las saltan y lo dicen. A mano: `npx tsx scripts/portal-clip.ts`.
   - **Giros de cámara alrededor de alguien o de algo (cuarto, media o vuelta completa)** → **siempre con DOS imágenes**: `Inicial_N` (el sujeto justo de frente) y `Final_N` (la misma acción un momento después, vista desde donde acaba el giro), las dos en **Nano Banana 3**, y la segunda pedida con la primera como referencia. El clip va de una a otra con **Veo 3.1 - Lite [Lower Priority]** también con personas (`[First Frame: @Inicial_N…] [Last Frame: @Final_N…]`, 8 s, `0` créditos). Con una sola imagen la cámara casi no se mueve y es la persona la que se da la vuelta (probado el 12/24/2026).
     * **La persona siempre hace algo y es la cámara la que gira** (el dueño rechazó los giros alrededor de alguien quieto, 12/24/2026): algo de **su día a día** (afila un cuchillo, remienda una red, siembra, lleva agua, camina) desde el primer segundo hasta el último, siempre mirando hacia el mismo sitio, y nunca una acción que se acaba o cambia algo (abrir un cofre, llenar un cesto). En la inicial va a mitad de paso, o en un extremo del gesto; en la final, a mitad de otro paso, o en el extremo contrario. **Nunca se escribe «la misma pose»**: Flow lo entiende como «quieta». Nada en su camino: ni escalones, ni umbrales, ni muebles; nadie atraviesa nada.
     * **Más gente si el lugar la tiene** (el dueño, 12/24/2026): grupos pequeños, lejos y cada uno en su sitio con gestos pequeños de su tarea; nunca junto al protagonista, ni entre él y la cámara, ni una multitud.
     * **Media vuelta (casi siempre) y vuelta completa (siempre): la persona no se mueve del sitio.** Lo mejor, **sentada** con las rodillas separadas en algo bajo y fijo (un tronco, una piedra plana, un cajón, un noray) que cruza el cuadro con los dos extremos a la vista, trabajando con las manos (afila, remienda una red, cose una vela, escribe en una tabla): sentada no puede girarse, y lo que tiene debajo enseña que la que gira es la cámara (el bucanero del tronco, la mejor media vuelta del 12/24/2026). O de pie, con **lo que lleva en las manos**, en un gesto grande que se repite (agita el sombrero, balancea un farol, toca un tambor), en terreno abierto y **sin nada más fijo delante ni alrededor**: con una parrilla delante, Flow lo movió a él alrededor de la parrilla o fundió (12/24/2026). **La final la enseña en el OTRO extremo del gesto** (el brazo que estaba arriba, abajo): con el mismo instante en las dos imágenes, un pregonero se quedó 8 segundos con la campana en alto; con el otro extremo, la agitó cuatro veces. El gesto va hacia lo que hay **detrás de la cámara** en la inicial; eso se dice en la inicial y es lo que se ve en la final. Si no se dice, la final sale como la inicial en un espejo.
     * **Caminar, en el cuarto de vuelta, y siempre hacia el lado ABIERTO** (12/24/2026): despacio, por un camino ancho, recto y llano, con el **campo abierto a la DERECHA** del cuadro (trigales, un valle, el mar) y a la izquierda solo algo **bajo** y apartado (un muro bajo, un seto), que en el cuarto de vuelta queda detrás de la cámara y ya no se ve; nunca una casa ni un muro alto. La cámara va hacia **su izquierda** («to the camera's left») y a él se le ve desde su lado **derecho**, andando hacia la **derecha** del cuadro, con el campo abierto detrás, de lado a lado y nivelado. Flow gira solo hacia ese lado: pidiéndole acabar con el muro detrás disolvió una imagen en otra las tres veces; hacia el campo salió a la primera. Con los dos lados iguales (una avenida de palmeras) o sin lados (un césped) se gira él. **Media vuelta de quien camina: por ahora no se pide**, porque sus dos tomas de 8 segundos comparten los 8 de la escena y la persona anda al doble de velocidad (medido con el fraile, 12/24/2026). Si un texto la trae, van **TRES imágenes**, `Inicial_N`, `Perfil_N` (de perfil, desde su lado derecho) y `Final_N` (de espaldas), y dos videos de un cuarto de vuelta, `Clip_N` (de frente a perfil) y `ClipB_N` (de perfil a espaldas), que la Mac une. Vuelta completa caminando: no.
     * **La luz es lo que hace girar la cámara** (medido con 18 parejas reales, 12/24/2026): `Inicial_N` con un **sol bajo desde la derecha**, un poco por detrás del sujeto, y su sombra larga hacia la izquierda; en el cuarto de vuelta el sol acaba detrás de él, con la sombra larga hacia la cámara, y en `Final_N` de la media y la completa van **izquierda y derecha cambiadas**: el sol desde la izquierda, la sombra hacia la derecha y lo que lleva en la mano derecha ahora a la derecha del cuadro. Lo que lleve, en la mano **derecha** o en las dos, nunca solo en la izquierda: con una guadaña en la izquierda giró al revés las tres veces. Sin eso Nano Banana calca el suelo piedra a piedra, Flow entiende que la cámara está quieta y gira a la persona o funde una imagen con la otra.
     * **El lugar**: al aire libre, con suelo llano de piedra, tablas o tierra con hierba, sin nada alrededor, y **un solo** edificio o monumento lejos, detrás de él, que en `Final_N` ya no se ve (se ve otra cosa: mar, río, campos). Sirven un cabo pelado, un muelle ancho, lo alto de una loma llana, lo alto de una playa, un rastrojo. No sirven: un sitio cercado por un muro, interiores con muebles, calles, plazas o foros con edificios distintos, nieve o arena lisas, noche ni cielo cubierto.
     * **La Mac mide lo que sale** (`server/turnJoin.mjs` y `scripts/body-turn.swift`), y todas salen en el registro con 📐: si el suelo de las dos imágenes es el mismo (0,40 o más de 1), o la final es la inicial vista en un espejo (0,60 o más), rehace la final antes de pedir el video; si en el clip el fondo corre menos de 0,60 veces el ancho de la imagen hacia el lado pedido, no es un giro (la media vuelta de una sola toma vale hacia los dos lados); si se ven dos imágenes a la vez, es un **fundido** (en su peor momento conserva 0,67 de la nitidez de los bordes o menos, o hay 0,15 de mezcla o más); si las manos y los pies de la persona suben y bajan menos de 0,20 veces el largo de su tronco por segundo, está **quieta como una estatua** (quietas: 0,03–0,17; las que caminan o hacen algo: de 0,26 a 1,18) y se repite hasta 2 veces; y si los hombros y las caderas de la persona van **70° o más por delante** del fondo (50° en un cuarto de vuelta), es ella la que se gira y no la cámara (las malas dieron 73–160°; las buenas, 9–52°). Lo que no pasa se pide otra vez, a 0 créditos, hasta 4 veces por video; entre las que giran se guarda la que menos funde. Si en todas se gira la persona, se guarda la menos mala con ❌. Si al «Rehacer» un giro bueno ninguna toma nueva gira, se queda el clip que había, con ⚠️ para decidir.
     * Cuarto de vuelta: `Final_N` lo ve de perfil, desde su lado derecho, mirando hacia la derecha del cuadro (un clip antiguo que dice «to the camera's right» sigue yendo al otro lado: manda su texto). Media vuelta: desde el lado contrario, de espaldas.
     * También vale algo estrecho y vertical (una estatua, una columna, un farol). Alrededor de un barco, Flow no giró: fundió la proa con la popa (12/24/2026). Tampoco un vehículo, un edificio ni un animal.
     * Vuelta completa: un segundo clip `ClipB_N` que sigue desde `Final_N` hasta `Inicial_N` en el mismo sentido, y los dos se unen en la Mac a una sola velocidad (`server/turnJoin.mjs`).
     * El motor «Flow (automático)» del servidor lo hace solo (`server/turnScenes.ts`), en un paso propio al final y sin aceptar nunca un aviso de créditos. Reconoce el giro por las palabras del prompt de video («orbits a quarter of a circle, 90 degrees», «half a circle, 180 degrees», «a full circle, 360 degrees»), así que no hay que quitarlas. Un giro que llega sin su imagen final («Image NN_END») no se manda con una sola imagen: queda en la lista con su aviso hasta que la tenga. Los motores Gemini y Vids se saltan los giros y lo dicen. En un documental con giros (o que los va a tener) los créditos se aprueban pedido a pedido, nunca «Always approve in project»: Flow dejaría de preguntar en ese proyecto para siempre.
     * Interruptor: con un archivo vacío llamado `giros-apagados` en `~/Library/Application Support/HuellasMaster/gemini-production/`, los giros que traen sus dos imágenes se hacen como una escena corriente (solo con la inicial), sin reiniciar; los que no traen la final siguen esperando. Si una vuelta completa, o la media de quien camina, quedó a medias, borrar antes en Flow sus dos mitades (`Clip_N` y `ClipB_N`): la primera pasaría por el clip entero.
     * En la revisión, que el fondo cambie entero es lo correcto: solo se compara al sujeto, su ropa y lo que lleva. Es ❌ que la persona esté quieta como una estatua cuando el prompt pide una acción, o que atraviese un muro, un escalón o un objeto.
   - **Escenas obligatorias (regla del dueño, 12/24/2026)**: cada documental nuevo con Dirección V2 lleva **un portal, un giro y un super acercamiento a un objeto cada 8 minutos** (se cambia en los selectores «Escenas portal», «Giros de cámara» y «Super acercamientos a objetos» de la Etapa 6), y como mínimo un portal, un cuarto de vuelta, una media vuelta, una vuelta completa y un super acercamiento. La Etapa 8 los pide y la Etapa 6 avisa de los que faltan.
   - **Super acercamiento a un objeto** (`[CloseUp: OBJECT]`): `Inicial_N` enseña **un solo objeto, entero y solo**, sobre una superficie sencilla que no sea una mesa; `Final_N`, **un detalle suyo que llena el cuadro**; la cámara solo va recta hacia él y nada más se mueve. Sin personas, manos, animales, papeles ni texto. La página, la extensión y el servidor lo reconocen por sus palabras («the camera travels straight toward … until that detail fills the whole frame, nothing moves except the camera» en el clip y «an exact magnified crop of the first frame» en la final), así que no hay que quitarlas.
5. **Regla de evaluación previa en Gemini antes de generar clips (igual que Vids)**:
   - **Antes de lanzar videos** (especialmente **Omni 1.2 Flash**, que consume créditos), evaluar las **`@Referencias`** y cada **`Inicial_N`** con la misma rúbrica de `imageReviewPrompt` / `parseImageReview` de `server/geminiProduction.ts`:
     * *Debe verse*: todos los elementos y el número exacto de personas del prompt de imagen.
     * *No debe verse*: cero objetos prohibidos o acciones adelantadas del prompt de video; cero personas/animales en lugares vacíos.
     * *Calidad y continuidad*: cero texto/letras/números/marcas de agua no pedidos, cero anacronismos de época, parecido fiel a las `@Referencias`, manos/rostros naturales, cuadrícula 3×2 limpia en `@Referencias`.
   - Máximo **2 intentos** por imagen (`0 cr` con Nano Banana 3): si la evaluación marca `❌`, pedir al Agente de Flow que **borre (move to trash) la versión defectuosa/vieja** y genere el `redo` con el mismo nombre exacto antes de gastar créditos de video. **Regla obligatoria de limpieza en Flow**: cada vez que se rehace una referencia, imagen inicial o clip por error, pedirle siempre al Agente de Flow que **borre la copia vieja/defectuosa** para que nunca queden duplicados que confundan a Flow. Usar copias temporales en caché/scratch para la evaluación sin ensuciar `04_Referencias/` ni `05_Clips_Video/`.
6. **Regla de descargas (qué se queda en Flow vs. qué se descarga)**:
   - **`@Referencias` (6 Views)** → **NO se descargan permanentemente** a `04_Referencias/`. Se quedan en `All media` del proyecto en Flow con su nombre `@Tag_Exacto`, porque Flow las referencia desde ahí mismo (solo se inspeccionan/evalúan temporalmente).
   - **Imágenes iniciales (`Inicial_N`)** → **NO se descargan permanentemente** a `05_Clips_Video/`. Se quedan en Flow para generar su `Clip_N` correspondiente (solo se evalúan temporalmente antes de lanzar el video).
   - **Solo se descargan al documental (`05_Clips_Video/`)**: los **videos finales (`Clip_N`)**, los **B-Rolls estáticos (`Broll_N`)**, y las **2 placas base (`PlacaA_N` y `PlacaB_N`)** de los planos etiquetados `[Engine: LAB2_VFX]` que se renderizan en **Lab 2.0 + Blender Cycles** (CPU en esta Mac; Metal solo en la futura Mac M6).
   - **Pares `Start → End` opcionales en Flow (`[Frames: START_END]`)**: cuando un plano dinámico de Flow incluye `Image N_END` (`Final_N`), generar tanto `Inicial_N` como `Final_N` en Nano Banana 3 (`0 cr`, se quedan en Flow) y usar ambos fotogramas en `Frames to Video` al crear `Clip_N`. En un acercamiento a un detalle, la final tiene que ser una **ampliación exacta** de la inicial, desde el mismo ángulo: la Mac mira cuánto encaja una dentro de la otra (0,74 o más de 1) y pide otra si no, porque el objeto se movería solo; y si el clip funde las dos imágenes, se rehace hasta dos veces.
7. **Tamaño óptimo de lotes**: enviar **hasta 10 prompts por turno** al chat del Agente de Flow (`1–10` por mensaje; nunca volcar 20+ prompts de golpe para evitar recortes o saltos de tarjetas).

---

## 2. Paso a Paso: Proyecto y `@Referencias` (Etapa 4)

### Paso 1 — Preparar y auditar los prompts en Huellas Master
1. En Etapa 4 de Huellas Master (`http://localhost:4200/`), ejecutar **`✨ Generar Prompts en Gemini`** para generar las tarjetas `6-Views` alineadas con el guion final (`voiceoverScript`).
2. Auditar vía `GET http://localhost:4200/api/documentaries/<docId>` que todas las referencias cumplan:
   - **0 nombres propios reales** en `@Tags` ni en prompts (solo roles anónimos históricos, p. ej. `@Female_Pirate_Boarder_A_1720`).
   - **0 palabras bloqueables** por filtros de seguridad (`kill`, `murder`, `blood`, `dead`, `hanging`, `gallows`, `child`, `teen`, `nude`, `skull`, etc.).
   - Formato `6-view` (3×2 grid) para `persona`, `lugar` y `objeto` (`@Prop_`), o placa maestra `single-frame 16:9` (sin grid) para `entorno_hero` (`@Hero_`), con `strictly empty environment with zero people` en todos los lugares, objetos y entornos hero.

### Paso 2 — Abrir o crear el proyecto en Google Flow
1. Abrir `https://labs.google/fx/tools/flow` con `new_page({ url: "https://labs.google/fx/tools/flow", background: true })`.
2. Pulsar `Projects` (`button` con texto `Projects`) y revisar si ya existe un proyecto con el título exacto del documental (p. ej. `Video 36 Anne Bonny and Mary Read`).
3. Si no existe, pulsar `New project` (abre `/project/<uuid>/chat/new`).
4. Renombrar el proyecto en `input[aria-label="Editable text"]` usando el setter nativo de `HTMLInputElement.prototype.value`, seguido de eventos `input`, `change`, `keydown(Enter)` y `blur`.
5. Pulsar `button[aria-label="Settings trigger"]`, seleccionar el aspecto del documental (`16:9` o `9:16`) y cerrar el menú con `Escape`.

### Paso 3 — Enviar lotes de hasta 10 `@Referencias` al Agente de Flow
Encabezado recomendado para cada lote (`N <= 10`):

```text
Act as a historian and documentary director of photography.
Use Nano Banana 3 (16:9 horizontal, 1 image per prompt, 0 credits) to generate ALL <N> of these reference model images.
Every image MUST contain all 6 views inside a single 16:9 image (6-view reference sheet in a 3x2 grid with 100% visual continuity).
Mandatory: rename every generated image strictly to the exact @identifier with underscores specified in each prompt (@Tag_1, @Tag_2, ...).
Generate ALL <N> images in this turn without skipping any.

Image @Tag_1 [Image Name: @Tag_1]: <prompt completo 6-view ...> fix the name to @Tag_1
```

### Paso 4 — Pegado y envío confiable en Angular/Material (Truco Crítico)
1. **Pegado limpio en `[role="textbox"][contenteditable="true"]`**:
   - Enfocar el editor, seleccionar todo su contenido y despachar `ClipboardEvent("paste")` con `DataTransfer.setData("text/plain", promptText)` (con fallback `document.execCommand("insertText", false, promptText)` si `innerText.length < 200`).
   - Verificar siempre que `insertedLen === expectedLen`.
2. **Envío con clic nativo CDP (obligatorio)**:
   - Un `.click()` sintético de JS sobre `button[aria-label="Start generation"]` a menudo **no** dispara el envío en el editor Angular Material de Flow.
   - Ejecutar **`take_snapshot({ pageId })`**, localizar `button "Start generation"` (`uid=...`) y pulsar con **`click({ pageId, uid })`**.
   - Confirmar que la URL pasa de `/chat/new` a `/chat/<chatId>` (en el primer lote) o que el agente comienza a trabajar.
3. **Espera sin `sleep` de shell**:
   - Usar la herramienta **`schedule`** (`30–45 s` por lote de `6–10` imágenes; nunca `sleep` en bash).
   - Al despertar, verificar en `pageId` que el agente terminó (`Summary · N images · 0 cr`) y listó los `N` nombres `@Tag` exactos antes de pegar el siguiente lote.

### Paso 5 — Verificación visual en `All media`
1. Hacer clic en `All media` dentro del proyecto en Flow.
2. Si aparece un aviso modal de novedades (`Get started` o tour `Skip`), descartarlo.
3. Tomar `take_screenshot({ pageId, format: "jpeg", quality: 80 })` e inspeccionar con `read_file` para comprobar continuidad 3×2, cero texto incrustado, calidad fotográfica y nombres `@Tag`.

---

## 3. Paso a Paso: Producción por Lotes Cerrados de 10 (Etapa 6)

**Regla de flujo cerrado por cada lote de hasta 10 clips** (nunca avanzar al siguiente lote hasta cerrar y aprobar en 1080p el lote actual):

1. **Paso A — Enviar los 10 prompts de imágenes iniciales (`Inicial_N` / `Broll_N`) a Flow**:
   - Usar **Nano Banana 3** (`16:9` u orientación del documental, `1` imagen por prompt, `0 cr`).
   - Referenciar los personajes y lugares de `All media` por su `@Tag` exacto.
   - Imágenes iniciales: renombrar a `Inicial_<N>_create_an_image_in_16_9` (no se guardan permanentemente en disco).
   - B-Rolls estáticos: incluir `[IMAGE ONLY — DO NOT GENERATE VIDEO CLIP]` y renombrar a `Broll_<N>_create_an_image_in_16_9`.
2. **Paso B — Revisión en Gemini (`imageCheck`) + `redo` hasta que las 10 queden ✅**:
   - Pasar las 10 imágenes recién creadas a **Gemini** con la rúbrica `imageReviewPrompt` / `parseImageReview` de `server/geminiProduction.ts` (misma evaluación que Vids).
   - Para cualquiera que salga con problemas (`❌`), mandar **`redo`** en Flow (Nano Banana 3, `0 cr`, máx. 2 intentos) y volver a evaluar hasta que las **10/10 estén ✅**.
   - Los `Broll_N` aprobados se descargan ya a `05_Clips_Video/` (no llevan video).
3. **Paso C — Generar los videos de ese mismo lote en Flow (solo cuando las imágenes están ✅)**:
   - Separar explícitamente por modelo para que Flow no mezcle motores:
     - **Clips SIN personas** → **`Veo 3.1 - Lite [Lower Priority]`** (`0 credits`, `16:9`, duración solicitada, usando `@Inicial_<N>_create_an_image_in_16_9` como fotograma inicial) y renombrar a `Clip_<N>_generate_a_video_in_16_9`.
     - **Clips CON personas** → **`Omni 1.2 Flash`** (`16:9`, duración solicitada, usando `@Inicial_<N>_create_an_image_in_16_9` como fotograma inicial) y renombrar a `Clip_<N>_generate_a_video_in_16_9`.
   - Mantener siempre en cada prompt de video: `single continuous shot, strictly no shot changes, no text, no spoken voice, no human speech, no music`.
4. **Paso D — Revisión de videos en Gemini + `redo` + descarga en 1080p (silenciosa y solapada)**:
   - **Silencio obligatorio en la Mac**: antes de pasar el cursor o abrir tarjetas de video en Flow, inyectar el guard de silencio en el DOM (`HTMLMediaElement.prototype.muted = true` y `volume = 0`, más `--mute-audio` en el Chrome dedicado `9223`) para que nunca se reproduzca audio de vistas previas por los altavoces de la Mac.
   - **El Chrome dedicado (`9223`) puede estar cerrado**: el servidor lo cierra solo tras 30 minutos sin usarse y lo abre cuando una producción lo necesita. Para abrirlo a mano: botón «Abrir Chrome dedicado Flow (9223)» de la Etapa 6 o `POST /api/gemini-prod/flow-chrome/launch`. Mientras otro programa siga conectado al puerto, su ventana esté en uso o tenga una pestaña que no sea de Flow, no se cierra. Quien lo maneje a ratos con scripts cortos debe dejar una conexión abierta o quitar la casilla de la Etapa 6, que lo deja siempre abierto.
   - **Ruta exacta de `1080p` (`0 cr`)**: usar **`More options → Download → 1080p Upscaled`** (el botón rápido `Download` de la tarjeta baja `720p`; evitar `4K · 50 cr`). Iniciar **solo 1 upscaling `1080p` a la vez** (Flow advierte no correr múltiples upscalings simultáneos).
   - **Solapamiento inteligente durante el upscaling**: mientras Flow escala 1 clip a `1080p` (~40–50 s), **sí se pueden seguir mandando imágenes (`Inicial_N` en Nano Banana 3 · `0 cr`) y/o clips de video en el chat de Flow**, y correr en paralelo la auditoría del clip recién descargado.
   - Para cualquier clip con problemas (`❌`), pedir al Agente de Flow que **borre (move to trash) la copia fallida** y haga **`redo`** (si la causa fue la imagen inicial, rehacer primero la `Inicial_N` en Nano Banana 3 y después el video) y volver a revisar hasta que **todos los clips del lote queden ✅** y guardados en **1080p** en `05_Clips_Video/`.
5. **Paso E — Avanzar al siguiente lote de 10**:
   - Únicamente cuando los 10 clips del lote actual están aprobados y guardados en **1080p** en `05_Clips_Video/`, pasar al siguiente lote de 10 (`Clips 11–20`, `21–30`, etc.).
   - Recordatorio: **nunca** guardar permanentemente `@Referencias` ni `Inicial_N` en `04_Referencias/` o `05_Clips_Video/`; solo `Clip_N` (en **1080p**) y `Broll_N`.
