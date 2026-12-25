---
name: documentary-review
description: >-
  Revisión del documental entero antes de exportar (12/24/2026): repaso técnico de la Mac (archivos,
  iCloud, congelados y negros, voz, interruptores), copia ligera 720p con la exportación y Gemini web
  por trozos de 5 minutos más una pasada de texto. Usar para entender, probar o arreglar el botón
  «Revisar el documental entero» del editor y las rutas /api/doc-review/*.
---

# Revisión del documental entero antes de exportar

*Escrito el 12/24/2026 por la sesión «Clips editor (foley-music-volume-low)». Es el relevo por si después del 12/26 no hay sesiones de Claude.*

## Qué es

Lo pidió el usuario el 12/24 (vía el Despachador): «mandar a chequear el documental entero con Gemini antes de exportar». Hasta entonces Gemini revisaba cada clip suelto mientras se hacía, pero nadie miraba el documental montado.

En el editor, en la ventana de **Exportar**, está el botón **«🔎 Revisar el documental entero»**. Abre un panel con tres pasos y una lista:

1. **Repaso técnico (Mac, sin Gemini)**: `server/docReview.ts`.
   - Para cada clip busca el archivo que tomaría la exportación (el mismo orden que `render-ffmpeg`) y avisa si:
     - el clip no tiene archivo, o el editor muestra un archivo distinto del que usaría la exportación;
     - el archivo está solo en iCloud (no se descarga: se apunta y se salta);
     - el tramo usado pasa del final del archivo;
     - el mismo video sale dos veces seguidas, o hay números de clip repetidos;
     - hay imagen congelada o en negro dentro del tramo usado (ffmpeg `freezedetect` y `blackdetect`, con la decodificación por hardware de la Mac). Va en prioridad de fondo, o en `utility` (unas 5 veces más rápido) mientras la Mac no tenga otro trabajo pesado; se decide antes de cada clip.
   - También revisa la voz que tomaría la exportación (que exista, que no sea una canción y que acabe 2 s antes del final), los interruptores (subtítulos, Intro, Outro) y lo que el editor dice que falta para exportar.
   - Lo ya medido se guarda en `doc-review/scan-cache.json` (por archivo, tamaño, fecha y tramo): la segunda vez solo se miden los clips que cambiaron.
2. **Copia ligera (720p)**: es la misma exportación del editor en modo `review-copy`, que llega al servidor con `reviewCopy: true`.
   - Sale a 720p y 3 Mbps, con voz, música, textos, logo y gancho.
   - Se guarda en `~/Library/Application Support/HuellasMaster/doc-review/<docId>.copia.mp4`.
   - Al lado queda su mapa, `<docId>.copia.json`: dónde cae cada clip, el gancho, la voz y los gráficos en el reloj de la copia.
   - No escribe nada en la carpeta del documental: ni `06_Video_Final`, ni `.srt`, ni la base de otros idiomas.
3. **Gemini por trozos de 5 minutos como mucho**: `server/docReviewGemini.ts`.
   - Los cortes caen entre clips. Cada trozo va a Gemini web por la cola de la extensión, igual que los análisis de video de la Etapa 1: `stage 975`, pestaña nueva, Helium y Thinking High, con el archivo adjunto desde el disco.
   - Con el trozo va lo que dice la voz, lo que pedía cada clip y los textos que deben verse.
   - Antes de mandarlo, el trozo se corta de la copia **sin recodificar** (`-c copy`, uno o dos segundos). Un corte así empieza en el fotograma clave anterior al segundo pedido, así que el trozo puede empezar unas décimas antes: se mide dónde empieza de verdad (sale más largo justo eso; `copiedPieceStart`), se guarda como `pieceShift` y los segundos de Gemini se cuentan desde ahí. No hace falta que empiece en un clip. En la exportación Rumble del Video 33 cada clip empieza con su fotograma clave, pero 0,10-0,12 s después del segundo del mapa: con la regla anterior (exigir que cayera en el clip) solo valían 95 de 244 cortes. Solo un corte inservible (más corto de lo pedido, o que empieza más de medio segundo antes) se recodifica, con el chip de video y, si este falla, por software.
   - A Gemini se le dice que el principio y el final de cada trozo son cortes a mitad del documental (salvo en el primero y el último), para que no los cuente como fallo.
   - Gemini contesta con líneas `HALLAZGO | m:ss | tipo | gravedad | lo que se ve | lo que debería ser`. La Mac convierte su minuto en número de clip y segundo del editor, y saca la foto de ese segundo.
   - Gemini da segundos enteros, y los tiempos de clip del pedido van redondeados. Por eso un segundo entero que cae hasta 0,55 s antes de un corte cuenta para el clip que empieza ahí, y la foto se saca justo después del corte (`findingCopySec`).
   - Al terminar todos los trozos hay una **pasada de texto por el documental entero** (Neon, por la vía larga `server/geminiLongAsks.ts`): lee lo descrito en cada trozo y el guion completo, y busca lo que solo se ve juntando trozos.
   - Un trozo que no cambió (mismos clips, archivos, palabras y textos) conserva su respuesta: «Revisar otra vez» solo manda los que cambiaron.

**La lista** (`src/components/DocReviewPanel.tsx`) junta todo por minuto, con la gravedad (grave, aviso o nota), el botón «Ir» (mueve la aguja del editor) y los botones «Arreglar» y «Dejar así». Las marcas se guardan en `doc-review/<docId>.marcas.json`. **Nada se cambia solo.**

**Al exportar en 16:9**, si el documental no se ha revisado o quedan graves sin «Dejar así», sale una pregunta («¿Exportar de todos modos?»). Nunca bloquea: si la Mac no contesta en 4 s, no dice nada.

## Rutas (servidor)

- `POST /api/doc-review/tech {docId, clips?, voiceStartSec?, missing?}`. Sin `clips`, usa el montaje guardado en la Mac. `GET /api/doc-review/tech?docId=` da la marcha y el último informe. `POST /api/doc-review/tech/cancel` lo para.
- `GET /api/doc-review/copy?docId=` informa de la copia ligera. La copia se hace con `POST /api/editor/render-ffmpeg` y `reviewCopy: true`.
- `POST /api/doc-review/gemini {docId}` empieza la revisión con Gemini, `GET /api/doc-review/gemini?docId=[&full=1]` la sigue y `POST /api/doc-review/gemini/cancel` la para.
- `GET /api/doc-review/frame?docId=&name=tNNN.jpg` da la foto de un hallazgo.
- `GET /api/doc-review/marks?docId=` lee las marcas; `POST /api/doc-review/mark {docId, id, mark: 'arreglar'|'dejar'|''}` las pone o las quita.
- `GET /api/doc-review/summary?docId=` resume el estado para el aviso al exportar.

## Límites y cuidados

- Gemini web sin suscripción acepta videos de 5 minutos como mucho: por eso los trozos. Van **2 pestañas a la vez**.
- Si hay una producción usando Gemini (`geminiProduction.busyReason()`), la revisión no empieza; si ya empezó, espera.
- Con el primer «demasiadas solicitudes», o con un trozo sin respuesta en 24 min, **la revisión se para** y lo dice. La extensión no avisa del límite en la `stage 975`, así que un silencio cuenta como límite. Los trozos ya revisados se guardan.
- ffmpeg con `taskpolicy -b`, o con `taskpolicy -c utility` solo mientras la Mac esté libre: sin exportación, sin producción y con carga menor de 16 (`docReviewMacFree` en `server.ts`, consultado antes de cada clip y de cada trozo). Los trozos se cortan de uno en uno.
- El repaso técnico nunca lee un archivo que está solo en iCloud: leerlo lo descargaría.
- El mapa de la copia sigue el reloj de la exportación: gancho delante (`hookSec`), Intro y Outro apagados fuera (`hiddenBrandRanges`, como `remapSrtToFinalVideo`).

## Pruebas

- `tests/docReview.test.ts` y `tests/docReviewGemini.test.ts` (24 pruebas).
- Primera prueba real (12/24): el repaso técnico del Video 33 (243 clips) y Gemini con sus primeros 5 minutos, por el camino del botón. Tardó 14:42, de ellos 10:52 en recodificar el trozo (por eso hoy se corta sin recodificar) y 3:43 de Gemini. Dio 27 avisos, casi todos ciertos.
- Prueba del exportador (12/24, 23:47; carpeta desechable con 20 clips de «Prueba», 3:20, voz y música): exportación normal 1080p en 4:22; copia ligera 720p en 3:47 (unos 68 s por minuto de documental: la mayor parte es leer los clips, no escribir el 720p). La copia suena igual (el sonido sale idéntico, mismo MD5, −14,4 LUFS) y se ve igual (SSIM 0,96; fecha, tesis, nombre y logo en su sitio). Partirla: 3,9 s sin recodificar; con el chip, 2:44; por software en prioridad de fondo, más de 7 min. Las dos exportaciones subieron la carga de la Mac a más de 100 mientras duraron.
- El informe de esa prueba, con lo cierto y lo inventado, está en `~/claude/despachador/copias/revision-documental/video-33/INFORME.md`.
