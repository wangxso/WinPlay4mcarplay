const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('settings window no longer hosts the audio pump', () => {
  const html = fs.readFileSync('src/ui/index.html', 'utf8');
  assert.equal(html.includes('src="audio.js"'), false);
  assert.equal(html.includes('src="audio-timeline.js"'), false);
});

test('dedicated audio host loads the existing audio pipeline', () => {
  const html = fs.readFileSync('src/ui/audio.html', 'utf8');
  assert.match(html, /src="audio-timeline\.js"/);
  assert.match(html, /src="audio\.js"/);
  assert.match(html, /src="audio-host\.js"/);
});
