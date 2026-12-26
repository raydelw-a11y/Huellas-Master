---
name: investigacion-y-guion
description: >-
  Equipo de subagentes y Gemini web para investigar, escribir y comprobar el guion de un documental nuevo,
  desde el tema hasta el guion listo para que el usuario lo apruebe. Usar cuando el usuario pida
  «haz la investigación y el guion de X, N minutos, con el equipo» o cualquier documental nuevo con guion propio.
  Sirve igual en Claude y en Antigravity.
---

# Investigación y guion con el equipo

Decidido con el usuario el 12/25/2026, después de hacerlo con El Barco del Oro (Video 37). Los textos para copiar en cada encargo están en [ENCARGOS.md](ENCARGOS.md).

**«Nativo»** es el subagente de la herramienta donde se ejecuta: Claude en Claude, Antigravity en Antigravity. **«Gemini»** es Gemini web por la vía larga (`scripts/gemini-largo.mjs`).

## El equipo

| Paso | 20 min | 40 min | 1 hora o más | Qué sale |
|---|---|---|---|---|
| 1. Tema y duración | usuario | usuario | usuario | Los dos fijados antes de empezar |
| 2. Investigar | 3 nativos + 3 Gemini | 4 + 4 | 5 + 5 | Un informe por agente, con fuentes |
| 3. Contrastar | 1 nativo | 1 nativo | 1 nativo | Lo que no coincide, resuelto en la fuente original |
| 4. Época e imágenes | 1 nativo + 1 Gemini | 1 + 1 | 1 + 1 | Hoja de época e imágenes reales libres |
| **Parada: el gancho** | **usuario** | **usuario** | **usuario** | **Elige uno de dos ganchos** |
| 5. Escribir | sesión principal | sesión principal | sesión principal | Gancho y guion entero |
| 6. Espectador | 1 Gemini | 1 Gemini | 1 Gemini | Dónde aburre y dónde se pierde |
| 7. Comprobar | 1 nativo + 1 Gemini | 2 + 2 | 2 + 2 | Correcciones frase por frase |
| 8. Repaso final | 1 nativo | 1 nativo | 1 nativo | La fuente al lado de cada cita |
| 9. Leer y aprobar | usuario | usuario | usuario | Su sí al texto |

Las cantidades son el punto de partida: se suben si el tema tiene más partes y se bajan si tiene menos. No hay límite de subagentes.

## Paso a paso

**1. Tema y duración.** No se empieza sin los dos. Palabras = minutos × 108 en inglés (la voz de la app con sus pausas, medida en el Video 36) o × 147 en español. Se comprueba en `ttsWordsPerMinuteFor` (`src/utils/smartParsers.ts`), por si se ha vuelto a calibrar. **No calcular con otra velocidad:** en el Video 37 se usó 133 y el guion de «63 minutos» duraba 75.

**2. Investigar.** Carpeta: `research_notes/<Nombre>/investigacion/`, un archivo numerado por agente. Los dos equipos buscan cosas distintas y no se leen entre ellos.
- *Nativos:* el lugar y la vida diaria · la cronología hora por hora · las personas con sus propias palabras · las consecuencias y el dinero · los mitos y las cifras.
- *Gemini:* una visión general a ciegas · la prensa en otros idiomas · casos parecidos de la época · qué se sabe hoy y qué sigue abierto · lo que nadie ha contado.
- Con 3 y 3 se juntan temas; no se quitan ni las personas ni los mitos.

**3. Contrastar.** Un nativo que no investigó. Decide siempre la fuente original abierta, nunca la mayoría. Hace también la lista de frases peligrosas: «el primero», «nunca», «nadie», «el único».

**4. Época e imágenes.** Gemini hace el borrador de la hoja de época. El nativo lo corrige **mirando imágenes de la época** y busca imágenes reales libres, con el enlace y los derechos de cada una. En el Video 37 Gemini dio por no encontradas muchas cosas que sí existían.

**Parada: el gancho.** Dos ganchos de unas 125 palabras, de tipo mural: un solo misterio, sin contar el documental, con final suave. Se enseñan al usuario en español, con una recomendación. **No se escribe el guion hasta que elija.** Si el misterio no tiene respuesta, el gancho lo avisa.

**5. Escribir.** La sesión principal, no un subagente: es la única que lo ha leído todo.
- Un archivo por acto. Cada acto abre una pregunta, contesta la anterior y dura parecido.
- La gente aparece antes que el contexto. Cinco o seis personas a las que se vuelve siempre, y ninguna historia se queda sin final.
- Segundo párrafo: la presentación con «like, share and subscribe» y el eslogan. Último: la pregunta para los comentarios y el eslogan.
- Escenas de cámara: portal, giro y súper acercamiento cada 8 minutos; una regresión en el tiempo cada 20 y mínimo dos por documental. Los giros no salen de noche, en barcos ni en interiores.

**6. Espectador.** Antes de los comprobadores, porque sus críticas mueven escenas y lo que se mueve hay que volver a comprobarlo. Señala, no reescribe.

**7. Comprobar.** Cada parte la leen un nativo y un Gemini por separado; ninguno escribió ni investigó. **Lo que diga Gemini es un aviso:** el nativo abre la fuente original y decide.

**8. Repaso final.** Un nativo nuevo lee el guion ya corregido. Al recortar y mover se rompen cosas que antes estaban bien: un «él» que pasa a ser otro, una persona sin presentar, una fecha que salta atrás. En el Video 37 encontró 26. Deja además la copia con la fuente al lado de cada cita, cifra y negación.

**9. Leer y aprobar.** Se le manda al usuario el guion y una traducción fiel al español, un resumen de cinco líneas y **una sola pregunta**. Crear el documental en la app no es aprobar el guion: sin su sí al texto no se carga ni se graba voz.

## Gemini por la vía larga
```
node scripts/gemini-largo.mjs investigar "<encargo>" --from "<sesión>" --title "<título>" --no-wait
node scripts/gemini-largo.mjs helium "<encargo>" @guion.txt --from "<sesión>"
node scripts/gemini-largo.mjs lista      ·      ver <id>
```
- **Las investigaciones, siempre con Helium y el nivel High.** Con Neon en Low se quedaban en «Starting research…». Los textos que se piden con `helium` salen en Low, y así se hizo la crítica del espectador. Una tarda unos 45 minutos y puede pasar 10 en «Starting research…».
- **Aviso del 12/25/2026:** la orden `investigar` todavía las lanza con Neon en Low. El arreglo está en la rama `claude/deep-research-varios-1225` y toca la extensión de Chrome. Hasta que se publique y se recargue la extensión, las investigaciones se lanzan **a mano** en gemini.google.com: Helium, «Thinking level» High, «+» → Deep research, pegar el encargo, enviar y pulsar «Start research». Se hizo así con cuatro a la vez y terminaron las cuatro. Quien publique la rama, que borre este aviso.
- Cuántas a la vez: `investigaciones_a_la_vez` en `~/Library/Application Support/HuellasMaster/gemini-long/ajustes.json`. Se lee solo, sin reiniciar. Está en 1 y se sube a 5 cuando el arreglo esté en marcha, probando antes con 2.
- Antes de lanzarlas, comprobar que no hay producción de Flow en marcha y preguntar al Despachador.
- Nunca claves, contraseñas ni datos privados.

## Los errores que ya cometimos
1. **Una cita verdadera en el momento equivocado.** Comprobar también la hora y el lugar en que se dijo.
2. **Frases con «nunca», «nadie», «el primero», «no consta».** Son las que más fallan. Decir «no encontramos» en vez de «no existe».
3. **Personas vivas.** Solo lo que diga un tribunal o un periódico serio. Tras cada recorte, releer si el texto insinúa algo nuevo.
4. **Sonar a insinuación.** «No encontramos nada que nos atrevamos a repetir» parecía un escándalo; solo faltaba un registro.
5. **Dejar a alguien por muerto** cuando se salvó, o una historia sin cerrar.
6. **Contar solo una versión** de una pelea entre testigos.
7. **Rellenar.** Si una escena no tiene fuente, no entra, aunque falte tiempo.
8. **Cambiar la duración a mitad de camino.** Dos comprobadores revisaron un borrador que ya no servía.
9. **Decir al usuario que algo dura X** sin calcularlo con la voz de la app.

## Qué queda en la carpeta
`LEEME_PRIMERO.md` (qué es cada archivo, qué está decidido y qué falta) · `GUION_COMPLETO_EN.md` · `GUION_CON_ENLACES.md` · `GUION_LECTURA_ES.md` · estructura, hoja de época, producción, y títulos con miniaturas · `investigacion/`. Ejemplo completo: `research_notes/Barco del Oro - SS Central America 1857/`.
