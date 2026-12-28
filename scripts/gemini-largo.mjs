#!/usr/bin/env node
// Preguntas largas a Gemini web (código largo, investigaciones), cada una en su pestaña y en su conversación.
// La respuesta queda en un archivo y también se imprime aquí. Lo hace server/geminiLongAsks.ts con la extensión de Chrome.
import fs from 'node:fs';
import path from 'node:path';

const API = `${process.env.HUELLAS_API || 'http://localhost:4200'}/api/gemini-web`;
// (con su ruta entera: quien lo copia puede estar en otra carpeta)
const YO = `node "${process.argv[1]}"`;
const AYUDA = `Preguntas largas a Gemini web, cada una en su pestaña. La respuesta queda en un archivo.

  node scripts/gemini-largo.mjs neon "texto"            pregunta a Neon (si falla tres veces, pasa solo a Helium)
  node scripts/gemini-largo.mjs helium "texto"          pregunta a Helium
  node scripts/gemini-largo.mjs investigar "texto"      investigación con Deep Research (hasta unas dos horas)
  node scripts/gemini-largo.mjs neon "Revisa esto" @archivo.ts @otro.ts    el texto y los archivos, en un solo pedido
  node scripts/gemini-largo.mjs ver <id> [--wait]       cómo va, o la respuesta (--wait: esperar a que termine)
  node scripts/gemini-largo.mjs lista                   los pedidos de los últimos 14 días
  node scripts/gemini-largo.mjs cancelar <id>

  --from "<sesión>"   quién lo pide        --title "<título>"   para reconocerlo en la lista
  --level high|low    nivel de pensamiento (por defecto: low en texto, high en investigar)
  --no-wait           no esperar: devuelve el id y se mira después con «ver»

Puede tardar mucho: lánzalo en segundo plano o con --no-wait. Nunca se le pasan claves, contraseñas ni datos privados:
el servidor rechaza el pedido si las reconoce. Lo que contesta Gemini lo revisa después quien lo pidió.
Códigos de salida: 0 contestado, 1 falló, 2 mal pedido o servidor sin esta ruta, 3 cancelado, 4 llevaba una clave,
5 todavía no ha terminado (solo «ver» sin --wait).`;

const ESTADOS = { queued: 'en cola', running: 'en marcha', waiting: 'esperando', done: 'listo', failed: 'falló', cancelled: 'cancelado' };
const MODELOS = { neon: 'NEON', helium: 'HELIUM', investigar: 'DEEP_RESEARCH' };

const partes = [];
const opciones = { from: '', title: '', level: '', wait: null };
let sawLevel = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--from' || a === '--title') opciones[a.slice(2)] = args[++i] || '';
  else if (a === '--level') {
    sawLevel = true;
    opciones.level = args[++i] || '';
  } else if (a.startsWith('--level=')) {
    sawLevel = true;
    opciones.level = a.slice('--level='.length);
  } else if (a === '--no-wait') opciones.wait = false;
  else if (a === '--wait') opciones.wait = true;
  else if (a === '-h' || a === '--help') partes.unshift('ayuda');
  else partes.push(a);
}
const [orden = 'ayuda', ...resto] = partes;

const salir = (codigo, linea) => {
  if (linea) console.error(linea);
  process.exit(codigo);
};
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

/** null: el servidor no contesta (se está reiniciando) */
async function llamar(ruta, cuerpo) {
  let r;
  let texto;
  try {
    r = await fetch(`${API}/${ruta}`, {
      ...(cuerpo ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    // (aquí dentro: el servidor se puede parar a media respuesta)
    texto = await r.text();
  } catch {
    return null;
  }
  try {
    return { codigo: r.status, ...JSON.parse(texto) };
  } catch {
    // una página en vez de datos: el servidor en marcha es anterior a esta ruta
    if (r.status >= 500) return null;
    return { codigo: r.status, ok: false, error: 'El servidor en marcha no tiene todavía esta ruta: hay que reiniciarlo con la versión nueva.' };
  }
}

function leerPedido() {
  const varios = resto.length > 1;
  return resto
    .map((p) => {
      if (!p.startsWith('@') || p.length < 2) return p;
      const archivo = p.slice(1);
      let texto;
      try {
        texto = fs.readFileSync(archivo === '-' ? 0 : archivo, 'utf8');
      } catch (err) {
        salir(2, `No se pudo leer ${archivo}: ${err.message}`);
      }
      return varios && archivo !== '-' ? `===== ${path.basename(archivo)} =====\n${texto.trimEnd()}` : texto.trimEnd();
    })
    .join('\n\n');
}

function ensenar(ask, texto) {
  if (ask.status === 'done') {
    console.log(`Contestado por ${ask.answeredBy} (${ask.chars} caracteres): ${ask.file}`);
    if (ask.note) console.log(`Nota: ${ask.note}`);
    if (ask.chatUrl) console.log(`Conversación: ${ask.chatUrl}`);
    console.log(`\n${texto.trimEnd()}`);
    return 0;
  }
  console.log(`${ask.id}: ${ESTADOS[ask.status] || ask.status}. ${ask.step}`);
  if (ask.partial) console.log(`La parte que llegó a escribir: ${ask.file}`);
  if (ask.chatUrl && ask.status !== 'queued') console.log(`Conversación: ${ask.chatUrl}`);
  return { failed: 1, cancelled: 3 }[ask.status] ?? 5;
}

async function esperar(id) {
  let dicho = '';
  let callado = false;
  for (let vuelta = 0; ; vuelta++) {
    const r = await llamar(`long-ask/${id}`);
    if (!r) {
      if (!callado) console.error('El servidor no contesta (¿se está reiniciando?). El pedido no se pierde: sigo esperando.');
      callado = true;
      await dormir(5000);
      continue;
    }
    callado = false;
    if (!r.ok) salir(2, r.error);
    const { ask } = r;
    if (['done', 'failed', 'cancelled'].includes(ask.status)) return ensenar(ask, r.text || '');
    // (los números cambian en cada mirada: solo se repite la línea cuando cambia lo que está haciendo)
    const linea = String(ask.step).replace(/\d[\d.]*/g, '#');
    if (linea !== dicho) console.error(`${ESTADOS[ask.status]}: ${ask.step}`);
    dicho = linea;
    await dormir(vuelta < 10 ? 1500 : 5000);
  }
}

if (orden === 'ayuda') {
  console.log(AYUDA);
} else if (MODELOS[orden]) {
  if (!resto.length) salir(2, 'Falta el texto: node scripts/gemini-largo.mjs neon "texto" (o @archivo).');
  if (sawLevel && !/^(?:high|low)$/i.test(opciones.level.trim())) {
    salir(2, 'El nivel es high o low (--level high|low).');
  }
  const cuerpo = {
    prompt: leerPedido(),
    model: MODELOS[orden],
    ...(opciones.level ? { level: opciones.level.trim().toUpperCase() } : {}),
    title: opciones.title,
    from: opciones.from,
  };
  const r = await llamar('long-ask', cuerpo);
  if (!r) salir(2, `El servidor no contestó a tiempo: puede que el pedido haya quedado. Mira antes de repetirlo: ${YO} lista`);
  if (!r.ok) salir(r.secret ? 4 : 2, r.error);
  if (opciones.wait === false) {
    console.log(`${r.id}\nLa respuesta quedará en ${r.file}\nPara verla: ${YO} ver ${r.id}`);
  } else {
    console.error(`Pedido ${r.id}. La respuesta quedará en ${r.file}`);
    process.exitCode = await esperar(r.id);
  }
} else if (orden === 'ver' && resto[0]) {
  const r = opciones.wait ? null : await llamar(`long-ask/${resto[0]}`);
  if (!opciones.wait && !r) salir(2, 'El servidor no contesta en este momento.');
  if (r && !r.ok) salir(2, r.error);
  // (sin process.exit: cortaría una respuesta larga que todavía se está imprimiendo)
  process.exitCode = r ? ensenar(r.ask, r.text || '') : await esperar(resto[0]);
} else if (orden === 'lista') {
  const r = await llamar('long-asks');
  if (!r) salir(2, 'El servidor no contesta en este momento.');
  if (!r.ok) salir(2, r.error);
  for (const a of r.asks.slice(0, 40)) {
    const cuando = new Date(a.createdAt).toLocaleString('es-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    console.log(`${a.id}  ${cuando}  ${ESTADOS[a.status] || a.status}  ${a.model === 'DEEP_RESEARCH' ? 'investigación' : `${a.model.toLowerCase()}${a.level === 'HIGH' ? ' (high)' : ''}`}  ${a.title}${a.from ? `  (${a.from})` : ''}`);
    if (a.status !== 'done') console.log(`    ${a.step}`);
  }
  if (!r.asks.length) console.log('No hay pedidos.');
  console.log(`\nA la vez: hasta ${r.settings.textAtOnce} de texto y ${r.settings.researchAtOnce} investigación(es). Se cambia en ${r.settings.file}`);
} else if (orden === 'cancelar' && resto[0]) {
  const r = await llamar(`long-ask/${resto[0]}/cancel`, {});
  if (!r) salir(2, 'El servidor no contesta en este momento.');
  if (!r.ok) salir(2, r.error);
  console.log(r.already ? `${r.ask.id} ya había terminado: ${ESTADOS[r.ask.status]}` : `${r.ask.id}: ${r.ask.step}`);
} else {
  salir(2, AYUDA);
}
