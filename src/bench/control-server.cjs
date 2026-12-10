'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {timingSafeEqual} = require('node:crypto');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png'
};

function loopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function matches(received, expected) {
  const left = Buffer.from(String(received || ''));
  const right = Buffer.from(String(expected || ''));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function bearer(request) {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || '');
  return match ? match[1] : '';
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  response.end(JSON.stringify(value));
}

async function readBody(request, limit = 64 * 1024) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > limit) throw Object.assign(new Error(`request body exceeds ${limit} bytes`), {statusCode: 413});
  }
  if (!body.trim()) return {};
  try {
    const value = JSON.parse(body);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be a JSON object');
    return value;
  } catch (error) {
    throw Object.assign(new Error(`invalid JSON body: ${error.message}`), {statusCode: 400});
  }
}

function serveFile(response, file) {
  let data;
  try {
    data = fs.readFileSync(file);
  } catch {
    sendJson(response, 404, {ok: false, error: 'not found'});
    return;
  }
  response.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  response.end(data);
}

function startControlServer({
  host = '127.0.0.1',
  port = 0,
  controlToken,
  readToken,
  observerDir = null,
  getStatus,
  onControl,
  onMetadata,
  onComplete,
  onAbort,
  eventHub
}) {
  if (!controlToken || !readToken) throw new Error('controlToken and readToken are required');
  const server = http.createServer(async (request, response) => {
    if (!loopback(request.socket.remoteAddress)) {
      sendJson(response, 403, {ok: false, error: 'loopback clients only'});
      return;
    }
    let url;
    try {
      url = new URL(request.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(response, 400, {ok: false, error: 'invalid request URL'});
      return;
    }
    const readAllowed = matches(bearer(request), readToken) || matches(bearer(request), controlToken) || matches(url.searchParams.get('token'), readToken) || matches(url.searchParams.get('token'), controlToken);
    const controlAllowed = matches(bearer(request), controlToken);
    try {
      if (request.method === 'GET' && url.pathname === '/v1/status') {
        if (!readAllowed) return sendJson(response, 401, {ok: false, error: 'invalid read token'});
        return sendJson(response, 200, {ok: true, status: await getStatus(), eventSequence: eventHub.sequence});
      }
      if (request.method === 'GET' && url.pathname === '/v1/events') {
        if (!readAllowed) return sendJson(response, 401, {ok: false, error: 'invalid read token'});
        eventHub.subscribe(request, response);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/control') {
        if (!controlAllowed) return sendJson(response, 401, {ok: false, error: 'invalid control token'});
        return sendJson(response, 200, {ok: true, result: await onControl(await readBody(request))});
      }
      if (request.method === 'POST' && url.pathname === '/v1/metadata') {
        if (!controlAllowed) return sendJson(response, 401, {ok: false, error: 'invalid control token'});
        return sendJson(response, 200, {ok: true, result: await onMetadata(await readBody(request))});
      }
      if (request.method === 'POST' && url.pathname === '/v1/complete') {
        if (!controlAllowed) return sendJson(response, 401, {ok: false, error: 'invalid control token'});
        const body = await readBody(request);
        Promise.resolve(onComplete(body)).catch(() => {});
        return sendJson(response, 202, {ok: true, state: 'completing'});
      }
      if (request.method === 'POST' && url.pathname === '/v1/abort') {
        if (!controlAllowed) return sendJson(response, 401, {ok: false, error: 'invalid control token'});
        const body = await readBody(request);
        Promise.resolve(onAbort(body)).catch(() => {});
        return sendJson(response, 202, {ok: true, state: 'aborting'});
      }
      if (request.method === 'GET' && observerDir && (url.pathname === '/observer' || url.pathname === '/observer/' || url.pathname === '/observer/index.html')) {
        return serveFile(response, path.join(observerDir, 'index.html'));
      }
      if (request.method === 'GET' && observerDir && url.pathname === '/observer/app.js') {
        return serveFile(response, path.join(observerDir, 'app.js'));
      }
      if (request.method === 'GET' && observerDir && url.pathname === '/observer/style.css') {
        return serveFile(response, path.join(observerDir, 'style.css'));
      }
      sendJson(response, 404, {ok: false, error: 'unknown route'});
    } catch (error) {
      sendJson(response, error?.statusCode || 400, {ok: false, error: String(error?.message || error)});
    }
  });

  return new Promise((resolve, reject) => {
    const fail = error => {
      server.removeListener('error', fail);
      reject(error);
    };
    server.once('error', fail);
    server.listen({port, host}, () => {
      server.removeListener('error', fail);
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('control server did not obtain a TCP port'));
        return;
      }
      const base = `http://127.0.0.1:${address.port}`;
      resolve({
        server,
        port: address.port,
        urls: {
          controlUrl: `${base}/v1/control`,
          statusUrl: `${base}/v1/status`,
          eventsUrl: `${base}/v1/events`,
          observerUrl: observerDir ? `${base}/observer` : null,
          metadataUrl: `${base}/v1/metadata`,
          completeUrl: `${base}/v1/complete`,
          abortUrl: `${base}/v1/abort`
        },
        close() {
          eventHub.close();
          return new Promise(done => {
            const force = setTimeout(() => server.closeAllConnections?.(), 100);
            force.unref?.();
            server.close(() => {
              clearTimeout(force);
              done();
            });
          });
        }
      });
    });
  });
}

module.exports = {startControlServer, matches, loopback};
