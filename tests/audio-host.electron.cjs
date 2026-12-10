const {app, BrowserWindow} = require('electron');
const path = require('node:path');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(window, predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  let value;
  do {
    value = await window.webContents.executeJavaScript('winplayAudio.outputState()');
    if (predicate(value)) return value;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`audio host state timeout: ${JSON.stringify(value)}`);
}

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
    window.webContents.on('console-message', (_event, details) => {
      console.error(`[audio-host] ${details.message}`);
    });
    await window.loadFile(path.join(__dirname, '..', 'src', 'ui', 'audio.html'));
    const initial = await window.webContents.executeJavaScript(`(async()=>{
      await winplayAudio.prepare({audioEnabled:false,inputDevice:'',outputDevice:''});
      return winplayAudio.outputState();
    })()`);
    window.webContents.send('event', {type: 'audio-config', id: 999, opts: {codec: 'pcm', clockRate: 48000, channels: 2, latencyMs: 60, realtime: true}});
    window.webContents.send('event', {type: 'audio-active', id: 999, active: true});
    window.webContents.send('event', {type: 'audio', id: 999, sample: 0, sequence: 1, data: new Uint8Array(3840)});
    const processed = await waitFor(window, state =>
      state.streams?.some(stream => stream.id === 999 && stream.receivedPackets === 1 && stream.submittedPackets === 1)
    );
    window.webContents.send('event', {type: 'audio-devices', inputDevice: 'fixture-input', outputDevice: ''});
    const devices = await waitFor(window, state => state.settings?.inputDevice === 'fixture-input');
    window.webContents.send('event', {type: 'audio-close', id: 999});
    await waitFor(window, state => !state.streams?.some(stream => stream.id === 999));
    window.webContents.send('event', {type: 'audio-config', id: 1000, opts: {codec: 'pcm', clockRate: 48000, channels: 2, latencyMs: 60, realtime: true}});
    await waitFor(window, state => state.streams?.some(stream => stream.id === 1000));
    window.webContents.send('event', {type: 'stopped'});
    const stopped = await waitFor(window, state => state.streams?.length === 0);
    const result = {initial, processed: processed.streams.find(stream => stream.id === 999), devices: devices.settings, stopped};
    console.log(JSON.stringify(result));
    const stream = result.processed;
    if (initial.direct && initial.state === 'running' && initial.sampleRate === 48000 &&
        stream?.receivedPackets === 1 && stream?.submittedPackets === 1 && stream?.counts.late === 0 &&
        devices.settings.inputDevice === 'fixture-input' && stopped.streams.length === 0) code = 0;
  } catch (error) {
    console.error(error.stack);
  } finally {
    window?.destroy();
    app.exit(code);
  }
});
