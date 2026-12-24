// Ayudante para hacer las imágenes iniciales y los clips en Gemini web (Create image / Create video) en vez de en Flow.
// Pedido del 12/15/2026 (Video 35). No toca Flow ni escribe nada en Gemini: solo adjunta archivos y guarda resultados.
// Se abre como chrome-extension://<id>/gemini-clip.html?action=…&path=…  (con osascript `open location`, igual que
// yt-upload.html; ninguna página web puede pedirlo). Parámetros:
//   action=attach      path=<ruta absoluta> (se puede repetir: imagen inicial + imágenes de @Referencias)
//                      Entrega las imágenes (.jpg/.jpeg/.png/.webp de 05_Clips_Video o 04_Referencias) a la caja de
//                      adjuntos del chat de Gemini, sin pasar por el conector ni por Descargas.
//   action=save-video  path=<carpeta>/05_Clips_Video/NN_<texto>.mp4
//                      Guarda el último video del chat por /api/flow/save-asset-to-folder, igual que un clip de Flow:
//                      el nombre queda NN_<texto>_4K.mp4, se borran los otros videos del clip NN y se saca su fotograma.
//                      Si ya existe NN_Imagen_Inicial_<texto>.jpg (la imagen buena de Create image), se conserva.
//   action=save-image  path=<carpeta>/05_Clips_Video/NN_Imagen_Inicial_<texto>.jpg  (o .png; o en 04_Referencias)
//                      Guarda la última imagen generada del chat a tamaño completo (convertida a JPG si hace falta).
//   tab=<id de pestaña> opcional (el id que da tabs_context del conector); chat=<id del chat /app/…> opcional.
//                      Sin ninguno de los dos se usa la pestaña de Gemini mirada más recientemente que sirva.
//   keep=1             no cerrar la pestaña del ayudante al terminar bien.
// Resultado: el título de la pestaña empieza por «HUELLAS_GEMINI_CLIP OK:» o «HUELLAS_GEMINI_CLIP ERROR:» (con error
// la pestaña se queda abierta), y una línea clip-helper:* en $TMPDIR/huellas-extension-debug.log.
(async () => {
  const SERVER = 'http://localhost:4200';
  const out = document.getElementById('out');
  const params = new URLSearchParams(location.search);
  const action = String(params.get('action') || '').trim();
  const paths = params.getAll('path').map((s) => String(s || '').trim()).filter(Boolean);
  const wantTab = Number(params.get('tab')) || 0;
  const wantChat = String(params.get('chat') || '').replace(/^.*\/app\//, '').replace(/[^a-zA-Z0-9_-]/g, '');
  const keepOpen = params.get('keep') === '1';
  let usedTabId = 0;

  const debugLog = (event, data) =>
    fetch(`${SERVER}/api/extension/debug-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: Date.now(), event: `clip-helper:${event}`, data }),
    }).catch(() => {});
  const say = (state, text, extra) => {
    out.textContent = text;
    document.title = `HUELLAS_GEMINI_CLIP ${state}: ${text}`.slice(0, 300);
    if (state !== 'WORKING') {
      debugLog(state === 'OK' ? `${action}-ok` : `${action || 'action'}-error`, { action, paths, tab: usedTabId, text, ...(extra || {}) });
    }
  };
  const closeSelf = () => {
    if (keepOpen) return;
    setTimeout(() => {
      chrome.tabs.getCurrent((self) => {
        if (self && self.id) chrome.tabs.remove(self.id).catch(() => {});
        else window.close();
      });
    }, 1500);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- rules for the paths ----
  const badPath = (p) => !p.startsWith('/') || /(^|\/)\.\.?(\/|$)/.test(p);
  // (an .mp4 / .mov clip of 05_Clips_Video too, for its review: the connector's upload cuts files over ~6 MB)
  const IMG_IN_RE = /^\/.+\/(?:(?:05_Clips_Video|04_Referencias)\/[^/]+\.(jpe?g|png|webp)|05_Clips_Video\/[^/]+\.(mp4|mov))$/i;
  const VIDEO_OUT_RE = /^\/.+\/05_Clips_Video\/0*\d+_[^/]+\.mp4$/i;
  const IMG_OUT_RE = /^\/.+\/(?:05_Clips_Video\/0*\d+_[^/]+|04_Referencias\/[^/]+)\.(jpe?g|png)$/i;
  const dirOf = (p) => p.slice(0, p.lastIndexOf('/'));
  const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
  // Same cleaning as /api/flow/save-asset-to-folder, so the names computed here match the ones it writes
  const serverSafeName = (n) => String(n).normalize('NFC').replace(/[^\p{L}\p{N}._@-]/gu, '_');

  // ---- bytes <-> base64 ----
  const bytesToBase64 = (u8) => {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const base64ToBytes = (b64) => {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  };

  // ---- server ----
  const readFolderFile = async (filePath) => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const r = await fetch(`${SERVER}/api/flow/serve-folder-file?filePath=${encodeURIComponent(filePath)}&v=${Date.now()}`, {
        cache: 'no-store',
      }).catch(() => null);
      if (r && r.status === 503) {
        await sleep(3000);
        continue;
      }
      if (!r || !r.ok) return null;
      return { bytes: new Uint8Array(await r.arrayBuffer()), type: String(r.headers.get('content-type') || '') };
    }
    return null;
  };
  const saveToFolder = async (targetPath, mime, bytes) => {
    const dir = dirOf(targetPath);
    const r = await fetch(`${SERVER}/api/flow/save-asset-to-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folderPath: dirOf(dir),
        subFolder: baseOf(dir),
        fileName: baseOf(targetPath),
        dataUrl: `data:${mime};base64,${bytesToBase64(bytes)}`,
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || `el servidor respondió ${r.status}`);
    if (j.skippedLegacySuno || j.skippedPreviewOverThumbnail) throw new Error('el servidor no guardó el archivo (nombre reservado)');
    return j;
  };

  // ---- the Gemini tab ----
  const candidateTabs = async () => {
    const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    let list = tabs;
    if (wantTab) list = tabs.filter((t) => t.id === wantTab);
    else if (wantChat) list = tabs.filter((t) => String(t.url || '').includes(`/app/${wantChat}`));
    else {
      // (never the chat of a long question: long-asks.js)
      const st = await chrome.storage.local.get('huellasLongAsks').catch(() => null);
      const long = new Set(((st && st.huellasLongAsks) || []).map((r) => r && r.tabId));
      list = tabs.filter((t) => !long.has(t.id));
    }
    return list.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  };

  // Runs in the Gemini page: the composer's file box that takes pictures (Gemini also has one for documents only)
  function findImageFileInput() {
    const found = [];
    const walk = (root) => {
      root.querySelectorAll('input[type=file]').forEach((i) => found.push(i));
      root.querySelectorAll('*').forEach((e) => {
        if (e.shadowRoot) walk(e.shadowRoot);
      });
    };
    walk(document);
    const forImages = found.filter((i) => /image\/|video\//i.test(i.accept || ''));
    return forImages.length ? forImages[forImages.length - 1] : null;
  }
  const FIND_INPUT_EXPR = `(${findImageFileInput.toString()})()`;

  // Runs in the Gemini page: pictures shown in the composer (to report that the attachment took)
  function countComposerPictures() {
    return Array.from(document.querySelectorAll('img')).filter((i) => {
      const src = String(i.currentSrc || i.src || '');
      return /^(blob:|data:)/.test(src) && !i.closest('model-response, user-query, bard-sidenav, side-navigation');
    }).length;
  }

  // Runs in the Gemini page (fallback without the debugger): builds the files and gives them to the file box
  function giveFilesToInput(files) {
    // (the same search as findImageFileInput: a function sent to the page cannot call another one)
    const found = [];
    const walk = (root) => {
      root.querySelectorAll('input[type=file]').forEach((i) => found.push(i));
      root.querySelectorAll('*').forEach((e) => {
        if (e.shadowRoot) walk(e.shadowRoot);
      });
    };
    walk(document);
    const forImages = found.filter((i) => /image\/|video\//i.test(i.accept || ''));
    const input = forImages.length ? forImages[forImages.length - 1] : null;
    if (!input) return { ok: false, why: 'no-input' };
    const dt = new DataTransfer();
    for (const f of files) {
      const bin = atob(f.b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      dt.items.add(new File([u8], f.name, { type: f.type }));
    }
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, count: dt.files.length };
  }

  // Runs in the Gemini page (MAIN world, so blob: URLs of the page can be read): holds the bytes of the newest
  // finished video / generated picture and says how big they are
  async function holdNewestMedia(kind) {
    // Only Gemini's answers (or its full-screen viewer): never the pictures attached in the prompt box or in the
    // user's own messages
    const inAnswer = (el) => Boolean(el.closest('model-response')) && !el.closest('user-query');
    const inViewer = (el) => Boolean(el.closest('.cdk-overlay-container'));
    const newest = (list) => {
      const answers = list.filter(inAnswer);
      const pool = answers.length ? answers : list.filter(inViewer);
      return pool.length ? pool[pool.length - 1] : null;
    };
    let el = null;
    if (kind === 'video') {
      el = newest(Array.from(document.querySelectorAll('video')).filter((v) => v.currentSrc || v.src));
      if (!el) return { ok: false, why: 'no-video' };
    } else {
      el = newest(
        Array.from(document.querySelectorAll('img')).filter((i) => i.complete && i.naturalWidth >= 900 && i.naturalHeight >= 500)
      );
      if (!el) return { ok: false, why: 'no-image' };
    }
    const src = String(el.currentSrc || el.src || '');
    const info = {
      src: src.slice(0, 90),
      w: kind === 'video' ? el.videoWidth : el.naturalWidth,
      h: kind === 'video' ? el.videoHeight : el.naturalHeight,
      duration: kind === 'video' ? Number(el.duration) || 0 : 0,
    };
    try {
      const r = await fetch(src, /^(blob:|data:)/.test(src) ? {} : { credentials: 'include' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const blob = await r.blob();
      window.__huellasClipHeld = new Uint8Array(await blob.arrayBuffer());
      return { ok: true, size: window.__huellasClipHeld.length, type: blob.type || '', ...info };
    } catch (e) {
      // A web address the page may not read (CORS): the helper page reads it with the extension's permission
      if (!/^(blob:|data:)/.test(src)) return { ok: true, external: true, url: src, ...info };
      return { ok: false, why: `fetch: ${String((e && e.message) || e)}`, ...info };
    }
  }
  function readHeldChunk(offset, len) {
    const u8 = window.__huellasClipHeld;
    if (!u8) return null;
    const part = u8.subarray(offset, offset + len);
    let s = '';
    for (let i = 0; i < part.length; i += 0x8000) s += String.fromCharCode.apply(null, part.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function dropHeld() {
    window.__huellasClipHeld = null;
    return true;
  }

  const runInTab = async (tabId, func, args, world = 'ISOLATED') => {
    const res = await chrome.scripting.executeScript({ target: { tabId }, world, func, args: args || [] });
    return res && res[0] ? res[0].result : undefined;
  };

  const grabNewestMedia = async (tabId, kind) => {
    // The page's own world reads its blob: addresses; if the page's rules refuse it, the extension's world tries
    let world = 'MAIN';
    let held = await runInTab(tabId, holdNewestMedia, [kind], world);
    if (held && !held.ok && /^fetch:/.test(String(held.why || ''))) {
      world = 'ISOLATED';
      held = await runInTab(tabId, holdNewestMedia, [kind], world);
    }
    if (!held || !held.ok) return { ok: false, why: (held && held.why) || 'sin respuesta de la pestaña', info: held };
    if (held.external) {
      const r = await fetch(held.url, { credentials: 'include' }).catch(() => null);
      if (!r || !r.ok) return { ok: false, why: `no se pudo leer ${held.url.slice(0, 60)}`, info: held };
      const blob = await r.blob();
      return { ok: true, bytes: new Uint8Array(await blob.arrayBuffer()), type: blob.type || '', info: held };
    }
    const CHUNK = 3 * 1024 * 1024; // a multiple of 3: the base64 pieces join without padding in between
    const pieces = [];
    try {
      for (let offset = 0; offset < held.size; offset += CHUNK) {
        const b64 = await runInTab(tabId, readHeldChunk, [offset, CHUNK], world);
        if (typeof b64 !== 'string') return { ok: false, why: 'la pestaña perdió el archivo a mitad de lectura', info: held };
        pieces.push(base64ToBytes(b64));
      }
    } finally {
      await runInTab(tabId, dropHeld, [], world).catch(() => {});
    }
    const bytes = new Uint8Array(held.size);
    let at = 0;
    for (const p of pieces) {
      bytes.set(p, at);
      at += p.length;
    }
    return { ok: true, bytes, type: held.type, info: held };
  };

  const toImageFormat = async (bytes, type, wantMime) => {
    if (type === wantMime) return bytes;
    const bitmap = await createImageBitmap(new Blob([bytes], { type: type || 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const blob = await canvas.convertToBlob(wantMime === 'image/jpeg' ? { type: wantMime, quality: 0.95 } : { type: wantMime });
    return new Uint8Array(await blob.arrayBuffer());
  };

  try {
    if (!['attach', 'save-video', 'save-image'].includes(action)) {
      say('ERROR', 'falta action=attach, save-video o save-image');
      return;
    }
    if (!paths.length || paths.some(badPath)) {
      say('ERROR', 'falta path=<ruta absoluta> (o la ruta no es válida)');
      return;
    }
    const tabs = await candidateTabs();
    if (!tabs.length) {
      say('ERROR', wantTab || wantChat ? 'no encuentro esa pestaña de Gemini' : 'no hay ninguna pestaña de Gemini abierta');
      return;
    }

    if (action === 'attach') {
      const wrong = paths.filter((p) => !IMG_IN_RE.test(p));
      if (wrong.length) {
        say('ERROR', `ruta no permitida (solo imágenes de 05_Clips_Video o 04_Referencias, o un .mp4 de 05_Clips_Video): ${wrong[0]}`);
        return;
      }
      say('WORKING', 'entregando las imágenes a Gemini…');
      for (const tab of tabs) {
        usedTabId = tab.id;
        const before = await runInTab(tab.id, countComposerPictures).catch(() => 0);
        let method = '';
        // 1) the debugger hands the files straight from the disk (any size); 2) if another debugger holds the
        // tab (the Claude in Chrome connector, or the extension keeping it awake), the bytes go through the page
        const target = { tabId: tab.id };
        let attached = false;
        try {
          await chrome.debugger.attach(target, '1.3');
          attached = true;
        } catch {}
        if (attached) {
          try {
            const found = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', { expression: FIND_INPUT_EXPR });
            const objectId = found && found.result && found.result.objectId;
            if (objectId) {
              await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', { files: paths, objectId });
              method = 'debugger';
            }
          } finally {
            await chrome.debugger.detach(target).catch(() => {});
          }
        }
        if (!method) {
          const files = [];
          for (const p of paths) {
            const got = await readFolderFile(p);
            if (!got || got.bytes.length < 500) {
              say('ERROR', `no se pudo leer ${baseOf(p)} en la carpeta`);
              return;
            }
            const ext = (p.match(/\.(\w+)$/) || [])[1] || 'jpg';
            const type = /mp4/i.test(ext) ? 'video/mp4' : /mov/i.test(ext) ? 'video/quicktime' : /png/i.test(ext) ? 'image/png' : /webp/i.test(ext) ? 'image/webp' : 'image/jpeg';
            files.push({ name: baseOf(p), type, b64: bytesToBase64(got.bytes) });
          }
          const res = await runInTab(tab.id, giveFilesToInput, [files]).catch((e) => ({
            ok: false,
            why: String((e && e.message) || e),
          }));
          if (!res || !res.ok) continue; // this tab has no file box: try the next one
          method = 'page';
        }
        let after = before;
        for (let i = 0; i < 16 && after <= before; i++) {
          await sleep(500);
          after = await runInTab(tab.id, countComposerPictures).catch(() => before);
        }
        say('OK', `${paths.length} imagen(es) entregada(s) a Gemini (pestaña ${tab.id}, ${method}; vistas en la caja: ${before} → ${after})`, {
          method,
          previewsBefore: before,
          previewsAfter: after,
          url: String(tab.url || '').slice(0, 80),
        });
        closeSelf();
        return;
      }
      say('ERROR', 'ninguna pestaña de Gemini tiene la caja para adjuntar imágenes abierta');
      return;
    }

    // ---- save-video / save-image ----
    const target = paths[0];
    const isVideo = action === 'save-video';
    if (isVideo ? !VIDEO_OUT_RE.test(target) : !IMG_OUT_RE.test(target)) {
      say(
        'ERROR',
        isVideo
          ? 'ruta no permitida (solo <carpeta>/05_Clips_Video/NN_<texto>.mp4)'
          : 'ruta no permitida (solo <carpeta>/05_Clips_Video/NN_<texto>.jpg|.png o una imagen en 04_Referencias)'
      );
      return;
    }
    say('WORKING', isVideo ? 'leyendo el video de Gemini…' : 'leyendo la imagen de Gemini…');
    let grabbed = null;
    let lastWhy = '';
    for (const tab of tabs) {
      usedTabId = tab.id;
      const g = await grabNewestMedia(tab.id, isVideo ? 'video' : 'image').catch((e) => ({ ok: false, why: String((e && e.message) || e) }));
      if (g && g.ok) {
        grabbed = { ...g, tab };
        break;
      }
      lastWhy = (g && g.why) || lastWhy;
    }
    if (!grabbed) {
      say('ERROR', isVideo ? `no hay ningún video terminado en Gemini (${lastWhy})` : `no hay ninguna imagen generada en Gemini (${lastWhy})`);
      return;
    }
    usedTabId = grabbed.tab.id;
    const info = grabbed.info || {};

    if (isVideo) {
      const bytes = grabbed.bytes;
      const looksMp4 = bytes.length > 12 && String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === 'ftyp';
      if (bytes.length < 200 * 1024 || !looksMp4) {
        say('ERROR', `lo que muestra Gemini no es un video MP4 completo (${bytes.length} bytes, ${grabbed.type || 'sin tipo'})`, { info });
        return;
      }
      // The save writes the video's first frame as NN_Imagen_Inicial_<texto>.jpg: keep the full-size picture
      // from Create image if it is already there (computed exactly as the server names the frame)
      let safe = serverSafeName(baseOf(target));
      if (!/[_\-]4k\.(mp4|mov|webm)$/i.test(safe)) safe = safe.replace(/\.(mp4|mov|webm)$/i, '_4K.mp4');
      const clipNum = parseInt((safe.match(/^0*(\d+)[_\-\s.(]/) || [])[1] || '0', 10);
      const suffix = safe
        .replace(/\.(mp4|mov|webm)$/i, '')
        .replace(/[_\-](?:broll[_\-])?4k$/i, '')
        .replace(/^0*\d+_/, '');
      const framePath = `${dirOf(target)}/${String(clipNum).padStart(2, '0')}_Imagen_Inicial_${suffix || 'Clip'}.jpg`;
      const keptPicture = await readFolderFile(framePath);
      const keepIt = Boolean(keptPicture && /^image\//i.test(keptPicture.type) && keptPicture.bytes.length > 5000);
      say('WORKING', `guardando el video (${(bytes.length / 1048576).toFixed(1)} MB)…`);
      const saved = await saveToFolder(target, 'video/mp4', bytes);
      let pictureKept = false;
      if (keepIt) {
        await saveToFolder(framePath, 'image/jpeg', keptPicture.bytes);
        pictureKept = true;
      }
      say(
        'OK',
        `video guardado: ${saved.savedPath || saved.fileName} (${(bytes.length / 1048576).toFixed(1)} MB, ${info.w}×${info.h}, ${(info.duration || 0).toFixed(1)} s)${
          pictureKept ? `; se conservó ${baseOf(framePath)}` : ''
        }`,
        { savedPath: saved.savedPath, bytes: bytes.length, w: info.w, h: info.h, duration: info.duration, pictureKept }
      );
      closeSelf();
      return;
    }

    const wantMime = /\.png$/i.test(target) ? 'image/png' : 'image/jpeg';
    const imgBytes = await toImageFormat(grabbed.bytes, grabbed.type, wantMime);
    if (imgBytes.length < 5000) {
      say('ERROR', `la imagen de Gemini salió vacía (${imgBytes.length} bytes)`, { info });
      return;
    }
    const saved = await saveToFolder(target, wantMime, imgBytes);
    say('OK', `imagen guardada: ${saved.savedPath || saved.fileName} (${info.w}×${info.h}, ${(imgBytes.length / 1024).toFixed(0)} KB)`, {
      savedPath: saved.savedPath,
      bytes: imgBytes.length,
      w: info.w,
      h: info.h,
    });
    closeSelf();
  } catch (err) {
    say('ERROR', String((err && err.message) || err));
  }
})();
