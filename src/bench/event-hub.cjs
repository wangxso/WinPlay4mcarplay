'use strict';

class EventHub {
  constructor({maxBufferedBytes = 1024 * 1024, heartbeatMs = 15000} = {}) {
    this.maxBufferedBytes = maxBufferedBytes;
    this.heartbeatMs = heartbeatMs;
    this.clients = new Set();
    this.sequence = 0;
    this.closed = false;
  }

  subscribe(request, response) {
    if (this.closed) {
      response.writeHead(503, {'Content-Type': 'application/json; charset=utf-8'});
      response.end(JSON.stringify({ok: false, error: 'event stream is closed'}));
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    response.write(': winplay-bench events\n\n');
    const client = {response, heartbeat: null};
    client.heartbeat = setInterval(() => {
      if (response.writableEnded || response.destroyed) return this.drop(client);
      try { response.write(': heartbeat\n\n'); } catch { this.drop(client); }
    }, this.heartbeatMs);
    client.heartbeat.unref?.();
    this.clients.add(client);
    const drop = () => this.drop(client);
    request.once('close', drop);
    request.once('aborted', drop);
    response.once('error', drop);
  }

  drop(client) {
    if (!this.clients.delete(client)) return;
    clearInterval(client.heartbeat);
    try { client.response.end(); } catch {}
  }

  publish(type, data) {
    if (this.closed) return null;
    const event = {
      sequence: ++this.sequence,
      type,
      at: new Date().toISOString(),
      data: data === undefined ? null : data
    };
    const frame = `id: ${event.sequence}\nevent: message\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of [...this.clients]) {
      if (client.response.writableEnded || client.response.destroyed) {
        this.drop(client);
        continue;
      }
      if (client.response.writableLength > this.maxBufferedBytes) {
        this.drop(client);
        continue;
      }
      try {
        client.response.write(frame);
      } catch {
        this.drop(client);
      }
    }
    return event;
  }

  close() {
    this.closed = true;
    for (const client of [...this.clients]) this.drop(client);
  }
}

module.exports = {EventHub};
