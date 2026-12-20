// Pone a subir un video ya exportado en la ventana «Upload videos» de YouTube Studio.
// Solo adjunta el archivo: no escribe en ningún campo ni publica nada.
// Se abre a mano como chrome-extension://<id>/yt-upload.html?path=<ruta absoluta>
// (ninguna página web puede pedirlo). Solo acepta .mp4 dentro de una carpeta 06_Video_Final.
// Desde el 12/14/2026 también la pista de audio de un idioma (Etapa 11): un .mp3 o .wav dentro de una carpeta
// 08_Idiomas, entregado a la ventana «<Idioma> Audio» de la página Languages (input #audio-file-loader), que el
// usuario abre con «Add» en la fila Audio. El archivo pesa más de lo que el conector de Chrome puede subir.
// Desde el 12/19/2026 (2.9.106) también la miniatura principal del documental: un .png/.jpg dentro de 03_Miniaturas,
// entregado a la ranura `&slot=N` (1–3) de la ventana del A/B («Experiments») si está abierta, o si no a la
// miniatura de la página «Video details». El PNG a 8K pesa ~45 MB (YouTube admite 50).
(async () => {
  const out = document.getElementById('out');
  const say = (state, text) => {
    out.textContent = text;
    document.title = `HUELLAS_YT_UPLOAD ${state}: ${text}`.slice(0, 300);
  };
  try {
    const filePath = new URLSearchParams(location.search).get('path') || '';
    const isVideo = /^\/.*\/06_Video_Final\/[^/]+\.mp4$/.test(filePath);
    const isLangAudio = /^\/.*\/08_Idiomas\/[^/]+\/[^/]+\.(mp3|wav)$/i.test(filePath);
    // and its thumbnail at full size (12/15/2026), to the language window's picture box (input#file-loader)
    const isLangThumb = /^\/.*\/08_Idiomas\/[^/]+\/[^/]+\.(png|jpe?g)$/i.test(filePath);
    const isDocThumb = /^\/.*\/03_Miniaturas\/[^/]+\.(png|jpe?g)$/i.test(filePath);
    const slot = Math.min(3, Math.max(1, parseInt(new URLSearchParams(location.search).get('slot') || '1', 10) || 1));
    if ((!isVideo && !isLangAudio && !isLangThumb && !isDocThumb) || filePath.includes('/../')) {
      say('ERROR', 'ruta no permitida (solo .mp4 dentro de 06_Video_Final, miniatura dentro de 03_Miniaturas o audio/miniatura dentro de 08_Idiomas)');
      return;
    }
    const tabs = await chrome.tabs.query({ url: 'https://studio.youtube.com/*' });
    if (!tabs.length) {
      say('ERROR', 'no hay ninguna pestaña de YouTube Studio abierta');
      return;
    }
    // The audio picker lives inside the page's components: looked for through their shadow roots too
    // (the A/B window's file boxes are in its pairs' order; the page's own one sits in ytcp-video-thumbnail-editor)
    const deepFind = `function f(r,sel,out){for(const e of r.querySelectorAll(sel))out.push(e);for(const e of r.querySelectorAll('*')){if(e.shadowRoot)f(e.shadowRoot,sel,out);}return out;}`;
    const docThumbExpr = `(function(){${deepFind}
      const dlg=f(document,'tp-yt-paper-dialog, ytcp-dialog',[]).find(d=>d.offsetParent!==null&&/A\\/B test/.test(d.innerText||''));
      if(dlg){const ins=f(dlg,'input[type=file]',[]);return ins[${slot - 1}]||null;}
      return f(document,'ytcp-video-thumbnail-editor input[type=file]',[])[0]||null;})()`;
    const expression = isVideo
      ? "document.querySelector('ytcp-uploads-file-picker input[type=file]') || document.querySelector('input[type=file]')"
      : isDocThumb
      ? docThumbExpr
      : `(function f(r){const i=r.querySelector('${
          isLangThumb ? 'ytgn-language-dialog input#file-loader[type=file]' : 'input#audio-file-loader[type=file]'
        }');if(i)return i;for(const e of r.querySelectorAll('*')){if(e.shadowRoot){const x=f(e.shadowRoot);if(x)return x;}}return null;})(document)`;
    // The tab with the picker open (the user may have several Studio tabs)
    // (a video keeps the old rule, the first Studio tab: its fallback takes any file box of the page)
    const ordered = isVideo ? [tabs[0]] : tabs.slice().sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    for (const tab of ordered) {
      const target = { tabId: tab.id };
      try {
        await chrome.debugger.attach(target, '1.3');
      } catch {
        continue;
      }
      try {
        const found = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', { expression });
        const objectId = found && found.result && found.result.objectId;
        if (!objectId) continue;
        await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', { files: [filePath], objectId });
        say('OK', `archivo entregado a YouTube Studio (pestaña ${tab.id})`);
        // Its own tab closes once the file is handed over (12/15/2026: they piled up); an error stays open to read
        setTimeout(() => {
          chrome.tabs.getCurrent((self) => {
            if (self && self.id) chrome.tabs.remove(self.id).catch(() => {});
            else window.close();
          });
        }, 1500);
        return;
      } finally {
        await chrome.debugger.detach(target).catch(() => {});
      }
    }
    say(
      'ERROR',
      isVideo
        ? 'la ventana «Upload videos» no está abierta en YouTube Studio'
        : isDocThumb
        ? 'no está abierta la página «Video details» del video ni su ventana A/B en YouTube Studio'
        : isLangThumb
        ? 'la ventana del idioma no está abierta en YouTube Studio (Languages → el idioma)'
        : 'la ventana «Audio» del idioma no está abierta en YouTube Studio (Languages → el idioma → Audio → Add)'
    );
  } catch (err) {
    say('ERROR', String((err && err.message) || err));
  }
})();
