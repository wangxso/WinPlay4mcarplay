const {app, BrowserWindow} = require('electron');
const path = require('node:path');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

app.whenReady().then(async () => {
  let window;
  let code = 1;
  try {
    window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'src', 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        autoplayPolicy: 'no-user-gesture-required'
      }
    });
    await window.loadFile(path.join(__dirname, '..', 'src', 'ui', 'audio.html'));
    const result = await window.webContents.executeJavaScript(`(async()=>{
      await winplayAudio.prepare({audioEnabled:false,inputDevice:'',outputDevice:''});
      return winplayAudio.outputState();
    })()`);
    console.log(JSON.stringify(result));
    if (result.direct && result.state === 'running' && result.sampleRate === 48000) code = 0;
  } catch (error) {
    console.error(error.stack);
  } finally {
    window?.destroy();
    app.exit(code);
  }
});
