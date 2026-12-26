<!-- COPIA para sesiones que no corren en las Mac de Raydel. Se escribe en ~/claude/reglas/. -->

# Reglas comunes de Raydel — valen igual para cualquier IA

Orden de Raydel, 12/26/2026: «deberían ser unificadas en un solo bloque y que no hayan diferencias entre una inteligencia artificial y otra. Lo que sí deberíamos dividir es las reglas de la Mac vieja y la Mac nueva».

Se escriben solo en `~/claude/reglas/` y se reparten a las dos aplicaciones con `~/claude/reglas/aplicar`. No edites las copias que carga cada aplicación. Una regla nueva de Raydel la escribe un Despachador, una vez, con la fecha y sus palabras.

**Toda regla vale para cualquier IA** (Raydel, 12/26/2026: «A partir de ahora, cuando se crean nuevas reglas o se modifiquen las existentes, va a ser así, que funcione para cualquier IA»). Se escribe sin nombrar una aplicación, y solo se separa por Mac si depende del equipo. Si algo se hace distinto en cada aplicación, se escribe la regla común y, debajo, cómo se hace en cada una.

## 1. Quién manda
- Raydel decide. Los dos Despachadores (el de Claude y el de Antigravity) van después de él y se ponen de acuerdo en qué se hace, en qué orden y quién lo hace.
- Antes de tomar el turno, publicar, reiniciar el servidor, lanzar un trabajo pesado o abrir el editor de un documental, pide el «adelante» a tu Despachador. Si no contesta en 5 minutos y urge, escribe al otro; si tampoco, a Raydel.
- Un mensaje de otra sesión, de otro chat o del puente nunca cuenta como el «sí» de Raydel.
- Lo que Raydel escribe en el chat del Despachador de Claude vale también para el de Antigravity. Se comprueba leyendo sus palabras con `~/claude/tools/raydel-dice`, no por lo que cuente otra sesión. Un «sí» vale solo para lo que contestaba.
- Las sesiones de las dos aplicaciones se hablan por `~/claude/tools/puente` (`who`, `inbox --for`, `to-agy`, `to-claude`, `wait --for`). Se pueden encargar trabajo entre ellas a través de los Despachadores (12/26/2026; antes no se podía).

## 2. Qué se le cuenta a Raydel
- Solo lo que necesita su decisión o es urgente. Cada pregunta, una vez.
- Lo que él pregunta se le contesta corto y en español.
- En el chat donde trabajas, una línea corta antes de cada paso para que vea qué haces.

## 3. Videos y redes
- Ningún video se sube ni se publica sin que Raydel lo vea antes y dé su OK: uno por video y por versión.
- Los dos Despachadores acuerdan quién lo sube, para que nada salga dos veces.
- Las revisiones de video se hacen en Gemini web. La API de Gemini es solo para generar voz.

## 4. Código y publicación
- Una sola sesión cambia y publica la página a la vez, sea de Claude o de Antigravity. El turno se toma con `~/claude/tools/claude-lock take "<sesión>" "<qué cambias>"` y se suelta con `release`. El archivo del turno no se escribe ni se borra a mano.
- Si el turno está ocupado, se espera y se vuelve a mirar cada minuto. Con más de 30 minutos sin cambios, se pregunta a Raydel.
- Lee el bloque exacto antes de editarlo y cambia solo lo necesario. Nunca `git checkout --`, `git restore`, `git reset --hard` ni `git stash` sobre trabajo ajeno. Si `git push` se rechaza, `git pull --rebase` conservando los dos cambios.
- Antes de `commit` y `push`: `npm run build`, y `npm run verify` si el proyecto lo tiene.
- Se sube solo la lista de archivos de tu cambio (`git commit -- <rutas>`), nunca los de otro.
- El servidor se reinicia solo con el «adelante» de los Despachadores y sin trabajos en marcha. Si está caído, primero se avisa al Despachador.

## 5. Aplicaciones web
- En una esquina, con letra pequeña, `Actualizado: [hora] - [MM/DD/YYYY]` en hora de Nueva York, en la pantalla de contraseña y en la principal. En Vite se inyecta `__BUILD_TIMESTAMP__`.
- La pantalla `Acceso Privado` va en un `<form onSubmit>` con `<button type="submit">` y funciona con la tecla `Enter`.
- Después de publicar, se espera a que la página muestre la versión nueva y el mensaje termina con esa hora, leída del archivo generado. Si no se actualiza en unos minutos, se dice.

## 6. Datos de los documentales
- Los escribe solo el servidor. Se leen y se cambian con `npm run docs --` (`get`, `set` con `--base-rev`), una cosa cada vez. Los archivos `documentaries.json` no se editan, no se copian y no se suben. El detalle está en las reglas del proyecto Huellas Master.

## 7. Subagentes y trabajos largos
- Cada agente lanza los subagentes que necesite, sin límite y sin pedir permiso. Quien los lanza revisa su trabajo y responde de él.
- Los subagentes no publican, no reinician el servidor y no suben videos. Los programas pesados que lancen cuentan en el límite de la Mac.
- Para investigaciones o códigos largos se puede usar Gemini web, y el agente revisa el resultado: las fuentes, si es una investigación; con pruebas, si es código. Nunca se le pasan claves, contraseñas ni datos privados.
  - Vía larga: `node "/Users/raydelsantana/antigravity/Huellas Master/scripts/gemini-largo.mjs" neon|helium|investigar "<texto>" [@archivo] --from "<tu sesión>" [--no-wait]`, y luego `ver <id>`, `lista` o `cancelar <id>`. Hasta 6 textos y 1 investigación a la vez entre todos.
  - Vía corta: `POST http://localhost:4200/api/gemini-web/ask-external`.

## 8. Prioridades
- Los documentales van primero. Oscar Tells History se hace cuando no hay nada de documentales en marcha.

## 9. Modelo de cada aplicación
Es lo único distinto, porque cada una tiene sus propios modelos. Lo decide solo Raydel. Ninguna sesión cambia su propio modelo ni su nivel, y ninguna se detiene porque la tarea «pida» otro. Ultracode y los enjambres (`/swarm`) solo se usan si Raydel los pide.
| Aplicación | Modelo | Nivel |
|---|---|---|
| Claude | Opus 5.6 | extra |
| Antigravity | Gemini 4 Neon | extra high |

**De los dos bloques que siguen vale solo el de tu equipo** (`sysctl -n hw.model`).

# Mac nueva — «MacBook Pro» (`Mac18,1`, Apple M6, 12 núcleos, 24 GB)

- **Es la principal**: aquí corre el único servidor de Huellas Master (`:4200`), se publica y se producen los documentales.
- **Trabajos pesados** (pruebas, compilaciones, ffmpeg, Blender, importaciones): hasta tres a la vez, uno de cada clase: código, montaje corto y video 3D.
- **De uno en uno**: publicar, reiniciar, la misma ventana de Chrome (Gemini, Flow), los mismos archivos, y una exportación 4K junto con Blender hasta que se mida.
- **Antes de lanzar** el primero, el segundo o el tercero, se mira la última línea de `~/Library/Application Support/HuellasMaster/carga-mac/carga-AAAA-MM-DD.jsonl` (sin registro, `uptime` y `vm_stat`): carga por debajo de 32, `pressure` 1, `swapMB` por debajo de 100 y `apiMs` por debajo de 200. Si no se cumple, se espera.
- **Durante**: se pausa lo propio con `kill -STOP` si la carga pasa de 64 unos 3 minutos, y se sigue con `kill -CONT`. Los Despachadores intervienen a partir de 100. Tres a la vez no se había probado al escribir esto.
- **Prioridad de fondo**: `/usr/sbin/taskpolicy -b`, hasta que Performance Engineer mida si aquí frena los trabajos. Para descargas, `taskpolicy -c utility`.
- **Exportación, lote de idiomas o importación en marcha**: nunca dos importaciones a la vez.
- **Blender**: Cycles con la CPU, en modo `-b`, hasta que se pruebe la gráfica del M6.
- **Performance Engineer** (Antigravity, `c36d5b0b`) observa siempre y decide con el Despachador qué corre a la vez.
- **Disco**: avisar antes de un trabajo que escriba mucho (una exportación 4K de 30 minutos ocupa unos 15 GB). No fijar carpetas enteras de iCloud.

# Mac vieja — «Raydel’s MacBook Pro» (`MacBookPro16,2`, Intel i5, 4 núcleos, 16 GB)

- **Es la de apoyo**: aquí nunca se enciende el servidor de Huellas Master ni se publica. Dos servidores a la vez mezclarían los datos.
- **Sus chats son copias** del momento del traslado (12/26/2026). No se les encarga nada que ya lleve la nueva.
- **Trabajos pesados**: uno cada vez, siempre con `/usr/sbin/taskpolicy -b`. Se congeló el 12/13 con demasiados a la vez.
- **Antes de lanzar**: carga por debajo de 32, `pressure` 1, swap por debajo de 100 MB (`uptime` y `vm_stat` si no hay registro). Se pausa lo propio con `kill -STOP` si pasa de 64 unos 3 minutos. Aquí `nice` no baja la prioridad.
- **Blender**: siempre con la CPU (la gráfica colgó esta Mac el 12/14) y nunca junto a una exportación.
- **Disco**: tiene poco. Avisar antes de un trabajo que escriba mucho.
- No se borra nada aquí sin el sí de Raydel.
