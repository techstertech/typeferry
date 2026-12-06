import { createServer as createHttpServer, request } from 'node:http';
import type { Server as HttpServer } from 'node:http';

import { createServer as createViteServer } from 'vite';
import { expect, it } from 'vitest';
import WebSocket from 'ws';

import { Client } from '../client';
import { Server } from '../server';
import { resolveApplicationConfig } from './config';
import { createTypeFerryDevProxy } from './proxy';

async function listen(server: HttpServer): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener address');
  return address.port;
}

async function close(server: HttpServer): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

it('streams selected host requests and leaves other hostnames to the SPA', async () => {
  let receivedHost: string | undefined;
  let receivedBytes = 0;
  const backend = createHttpServer((incoming, outgoing) => {
    receivedHost = incoming.headers.host;
    incoming.on('data', (chunk: Buffer) => { receivedBytes += chunk.length; });
    incoming.once('end', () => {
      outgoing.writeHead(200, { 'content-type': 'text/plain' });
      outgoing.write('first');
      outgoing.end('second');
    });
  });
  const backendPort = await listen(backend);
  const { development } = resolveApplicationConfig('/workspace/application', {
    development: { proxyRoutes: [{
      pathPrefix: '/blog', hostnames: ['showcase.localhost'], preserveHostHeader: true,
    }] },
  });
  const vite = await createViteServer({
    configFile: false, appType: 'custom',
    server: { middlewareMode: true, hmr: false },
    plugins: [createTypeFerryDevProxy(backendPort, development.proxyRoutes)],
  });
  vite.middlewares.use((_incoming, outgoing) => { outgoing.end('spa'); });
  const browser = createHttpServer(vite.middlewares);
  const browserPort = await listen(browser);

  try {
    const body = 'x'.repeat(128 * 1024);
    const responseBody = await new Promise<string>((resolve, reject) => {
      const outgoing = request({
        host: '127.0.0.1', port: browserPort, method: 'POST', path: '/blog/article?test=1',
        headers: { Host: `showcase.localhost:${browserPort}` },
      }, incoming => {
        let result = '';
        incoming.setEncoding('utf8');
        incoming.on('data', (chunk: string) => { result += chunk; });
        incoming.once('end', () => resolve(result));
        incoming.once('error', reject);
      });
      outgoing.once('error', reject);
      outgoing.write(body.slice(0, body.length / 2));
      outgoing.end(body.slice(body.length / 2));
    });
    expect(responseBody).toBe('firstsecond');
    expect(receivedHost).toBe(`showcase.localhost:${browserPort}`);
    expect(receivedBytes).toBe(body.length);

    for (const [host, path] of [['localhost', '/blog/article'], ['showcase.localhost', '/blogger']] as const) {
      const response = await fetch(`http://127.0.0.1:${browserPort}${path}`, {
        headers: { Host: `${host}:${browserPort}` },
      });
      expect(await response.text()).toBe('spa');
    }
  } finally {
    await close(browser);
    await vite.close();
    await close(backend);
  }
});

it('proxies TypeFerry WebSocket upgrades and HTTP RPC through Vite without intercepting other upgrades', async () => {
  const { development } = resolveApplicationConfig('/workspace/application');
  const backend = new Server({
    globalInstance: false,
    host: '127.0.0.1',
    port: 0,
  });

  backend.addMethod('greeting.hello', (params: { name: string }) => ({
    message: `Hello, ${params.name}`,
  }));
  backend.addEvent('updates:ping');
  await backend.isReady();

  const vite = await createViteServer({
    configFile: false,
    appType: 'custom',
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: { overlay: false },
    },
    plugins: [createTypeFerryDevProxy(backend.port, development.proxyRoutes)],
  });

  await vite.listen();

  const viteAddress = vite.httpServer?.address();
  if (!viteAddress || typeof viteAddress === 'string') {
    throw new Error('Missing Vite listener address');
  }

  const viteOrigin = `http://127.0.0.1:${viteAddress.port}`;
  let unrelatedUpgradePath: string | undefined;

  vite.httpServer?.on('upgrade', (incoming, socket) => {
    if (incoming.url === '/custom-hmr') {
      unrelatedUpgradePath = incoming.url;
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    }
  });

  const client = new Client({
    backend: viteOrigin,
  });

  try {
    await client.initialize();

    const wsResult = await client.call<{ name: string }, { message: string }>(
      'greeting.hello',
      { name: 'Render' },
    );
    expect(wsResult).toEqual({ message: 'Hello, Render' });

    const httpResult = await client.call<{ name: string }, { message: string }>(
      'greeting.hello',
      { name: 'HTTP' },
      { http: true },
    );
    expect(httpResult).toEqual({ message: 'Hello, HTTP' });

    const receivedEvent = new Promise<unknown>(resolve => {
      client.on('updates:ping', payload => resolve(payload));
    });
    await client.subscribe('updates:ping');
    backend.defer('updates:ping', { ok: true });
    expect(await receivedEvent).toEqual({ ok: true });

    // Unrelated upgrade paths (such as Vite HMR) must bypass the proxy cleanly.
    const unrelatedStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${viteAddress.port}/custom-hmr`);
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once('error', () => undefined);
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected unrelated upgrade path to return 404'));
      });
    });
    expect(unrelatedStatus).toBe(404);
    expect(unrelatedUpgradePath).toBe('/custom-hmr');
  } finally {
    await client.close();
    await vite.close();
    await backend.close();
  }
});

it('relays backend WebSocket rejections and returns 502 when the backend is unavailable', async () => {
  const { development } = resolveApplicationConfig('/workspace/application');
  const restrictedBackend = new Server({
    globalInstance: false,
    host: '127.0.0.1',
    port: 0,
    origins: ['http://allowed.example.test'],
  });
  await restrictedBackend.isReady();

  const vite = await createViteServer({
    configFile: false,
    appType: 'custom',
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: false,
    },
    plugins: [
      createTypeFerryDevProxy(restrictedBackend.port, development.proxyRoutes),
    ],
  });
  await vite.listen();

  const viteAddress = vite.httpServer?.address();
  if (!viteAddress || typeof viteAddress === 'string') {
    throw new Error('Missing Vite listener address');
  }

  try {
    const forbiddenStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${viteAddress.port}/typeferry-ws`,
        {
          headers: { Origin: 'http://evil.example.test' },
        },
      );
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once('error', () => undefined);
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected disallowed origin to be rejected'));
      });
    });
    expect(forbiddenStatus).toBe(403);

    await restrictedBackend.close();

    const badGatewayStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${viteAddress.port}/typeferry-ws`,
      );
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once('error', () => undefined);
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected stopped backend to return 502'));
      });
    });
    expect(badGatewayStatus).toBe(502);
  } finally {
    await vite.close();
    await restrictedBackend.close();
  }
});

it('strips transfer-encoding and relays valid framing for chunked non-101 upgrade rejections', async () => {
  const { development } = resolveApplicationConfig('/workspace/application');
  const chunkedBackend = createHttpServer((_req, res) => {
    res.writeHead(403, 'Forbidden', {
      'Content-Type': 'text/plain',
      'Transfer-Encoding': 'chunked',
    });
    res.write('denied');
    res.end();
  });
  const backendPort = await listen(chunkedBackend);

  const vite = await createViteServer({
    configFile: false,
    appType: 'custom',
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: false,
    },
    plugins: [
      createTypeFerryDevProxy(backendPort, development.proxyRoutes),
    ],
  });
  await vite.listen();

  const viteAddress = vite.httpServer?.address();
  if (!viteAddress || typeof viteAddress === 'string') {
    throw new Error('Missing Vite listener address');
  }

  try {
    const result = await new Promise<{ status: number; transferEncoding?: string; body: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${viteAddress.port}/typeferry-ws`);
      ws.once('unexpected-response', (_req, res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.once('end', () => {
          const transferEncoding = res.headers['transfer-encoding'];
          resolve({
            status: res.statusCode ?? 0,
            ...(transferEncoding === undefined ? {} : { transferEncoding }),
            body,
          });
        });
      });
      ws.once('error', () => undefined);
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected 403 rejection'));
      });
    });

    expect(result.status).toBe(403);
    expect(result.transferEncoding).toBeUndefined();
    expect(result.body).toBe('denied');
  } finally {
    await vite.close();
    await close(chunkedBackend);
  }
});
