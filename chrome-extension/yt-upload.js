// Pone a subir un video ya exportado en la ventana «Upload videos» de YouTube Studio.
// Solo adjunta el archivo: no escribe en ningún campo ni publica nada.
// Se abre a mano como chrome-extension://<id>/yt-upload.html?path=<ruta absoluta>
// (ninguna página web puede pedirlo). Solo acepta .mp4 dentro de una carpeta 06_Video_Final.
(async () => {
  const out = document.getElementById('out');
  const say = (state, text) => {
    out.textContent = text;
    document.title = `HUELLAS_YT_UPLOAD ${state}: ${text}`.slice(0, 300);
  };
  try {
    const filePath = new URLSearchParams(location.search).get('path') || '';
    if (!/^\/.*\/06_Video_Final\/[^/]+\.mp4$/.test(filePath) || filePath.includes('/../')) {
      say('ERROR', 'ruta no permitida (solo .mp4 dentro de 06_Video_Final)');
      return;
    }
    const tabs = await chrome.tabs.query({ url: 'https://studio.youtube.com/*' });
    if (!tabs.length) {
      say('ERROR', 'no hay ninguna pestaña de YouTube Studio abierta');
      return;
    }
    const target = { tabId: tabs[0].id };
    await chrome.debugger.attach(target, '1.3');
    try {
      const found = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
        expression:
          "document.querySelector('ytcp-uploads-file-picker input[type=file]') || document.querySelector('input[type=file]')",
      });
      const objectId = found && found.result && found.result.objectId;
      if (!objectId) {
        say('ERROR', 'la ventana «Upload videos» no está abierta en YouTube Studio');
        return;
      }
      await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', { files: [filePath], objectId });
      say('OK', `archivo entregado a YouTube Studio (pestaña ${tabs[0].id})`);
    } finally {
      await chrome.debugger.detach(target).catch(() => {});
    }
  } catch (err) {
    say('ERROR', String((err && err.message) || err));
  }
})();
