// -----------------------------------------------------------------------------
// The transport on a real local HTTP server: the size cap cuts the body, the
// deadline holds, a beforeSend refusal sends no byte, the User-Agent is the
// module one, a redirect is not followed, plain HTTP leaves only for a local
// test server.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { httpRequest } from '../src/netro/http.js';
import { NetroClient } from '../src/netro/client.js';

async function server(t, handler) {
  const srv = createServer(handler);
  srv.requests = [];
  srv.on('request', (req) => srv.requests.push(req));
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    return new Promise((resolve) => srv.close(resolve));
  });
  return { srv, base: `http://127.0.0.1:${srv.address().port}/npa/v1/` };
}

const options = (url, extra = {}) => ({
  method: 'GET',
  url: new URL(url),
  timeout: 3000,
  maxBytes: 1024,
  ...extra,
});

test('an answer bigger than the cap is cut before its end', async (t) => {
  const { base } = await server(t, (req, res) => {
    res.write('x'.repeat(2000));
    // Never ends: the cap must cut it.
  });
  await assert.rejects(httpRequest(options(base)), { kind: 'tooLarge' });
});

test('a declared Content-Length over the cap is refused at once', async (t) => {
  const { base } = await server(t, (req, res) => {
    res.writeHead(200, { 'content-length': 5000 });
    res.write('x');
  });
  await assert.rejects(httpRequest(options(base)), { kind: 'tooLarge' });
});

test('a server that never answers: timeout, sent', async (t) => {
  const { base } = await server(t, () => {});
  await assert.rejects(httpRequest(options(base, { timeout: 300 })), {
    kind: 'timeout',
    sent: true,
  });
});

test('a beforeSend refusal sends no byte', async (t) => {
  let bytes = 0;
  const tcp = createTcp((socket) => socket.on('data', (d) => (bytes += d.length)));
  await new Promise((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => tcp.close(resolve)));
  const url = `http://127.0.0.1:${tcp.address().port}/`;
  const refusal = new Error('no');
  await assert.rejects(
    httpRequest(
      options(url, {
        method: 'POST',
        body: Buffer.from('{}'),
        beforeSend: () => {
          throw refusal;
        },
      }),
    ),
    (err) => err === refusal && err.sent === false,
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(bytes, 0);
});

test('the module User-Agent, the key only in the query of a GET and the body of a POST; no redirect followed', async (t) => {
  const { srv, base } = await server(t, (req, res) => {
    if (req.url.startsWith('/npa/v1/stop_water.json')) {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        req.body = body;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'OK', meta: {}, data: {} }));
      });
      return;
    }
    res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
    res.end();
  });
  const client = new NetroClient({ base });
  const key = ['k', 'e', 'y', '0', '1', '2'].join('');
  await assert.rejects(client.info(key), { kind: 'http', status: 302 });
  await client.stopWater(key);
  const [get, post] = srv.requests;
  assert.match(get.headers['user-agent'], /^gladys-netro\//);
  assert.equal(new URL(get.url, 'http://x').searchParams.get('key'), key);
  assert.equal(post.url, '/npa/v1/stop_water.json');
  assert.deepEqual(JSON.parse(post.body), { key });
  assert.equal(srv.requests.length, 2, 'the redirect was not followed');
});

test('plain HTTP never leaves for another host than the local test servers', async () => {
  await assert.rejects(httpRequest(options('http://api.netrohome.com/npa/v1/info.json')), {
    kind: 'unreachable',
    sent: false,
  });
});

test('the errors carry no URL (the key is in its query)', async () => {
  const key = ['s', 'e', 'c', 'r', 'e', 't', '9'].join('');
  try {
    await httpRequest(options(`http://127.0.0.1:1/npa/v1/info.json?key=${key}`));
    assert.fail('should fail');
  } catch (err) {
    assert.ok(!String(err.message).includes(key));
    assert.ok(!JSON.stringify(err).includes(key));
  }
});
