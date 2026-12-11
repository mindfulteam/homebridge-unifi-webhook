import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { ClientRequest, IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { RequestOptions } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Server as TcpServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { WebhookClient, type Transport, type WebhookRequestSpec } from '../src/webhookClient.js';

type SpecOverrides = Partial<WebhookRequestSpec> & { url: URL };

function spec(overrides: SpecOverrides): WebhookRequestSpec {
  return {
    method: 'POST',
    apiKey: 'test-key',
    timeoutMs: 2000,
    allowSelfSigned: true,
    trustedFingerprints: undefined,
    ...overrides,
  };
}

const servers: Server[] = [];

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<URL> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return new URL(`http://127.0.0.1:${port}/hook/abcdef123456`);
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

describe('WebhookClient against a real http server', () => {
  it('POSTs with the api key header and an empty body', async () => {
    let seen: { method?: string; apiKey?: string; contentLength?: string } = {};
    const url = await startServer((req, res) => {
      seen = {
        method: req.method,
        apiKey: req.headers['x-api-key'] as string,
        contentLength: req.headers['content-length'] as string,
      };
      res.statusCode = 204;
      res.end();
    });

    const result = await new WebhookClient().send(spec({ url }));

    expect(result).toMatchObject({ ok: true, status: 204 });
    expect(seen).toEqual({ method: 'POST', apiKey: 'test-key', contentLength: '0' });
  });

  it('GETs without an api key header when no key is configured', async () => {
    let sawHeader = true;
    const url = await startServer((req, res) => {
      sawHeader = 'x-api-key' in req.headers;
      res.statusCode = 200;
      res.end('ok');
    });

    const result = await new WebhookClient().send(spec({ url, method: 'GET', apiKey: undefined }));

    expect(result.ok).toBe(true);
    expect(sawHeader).toBe(false);
  });

  it('reports non-2xx statuses as failures', async () => {
    const url = await startServer((_req, res) => {
      res.statusCode = 401;
      res.end();
    });

    const result = await new WebhookClient().send(spec({ url }));

    expect(result).toMatchObject({ ok: false, reason: 'http-status', status: 401 });
  });

  it('times out when the server never answers', async () => {
    const url = await startServer(() => {
      // hold the request open
    });

    const result = await new WebhookClient().send(spec({ url, timeoutMs: 150 }));

    expect(result).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('reports connection failures as network errors', async () => {
    const url = await startServer((_req, res) => res.end());
    const heldPort = (new URL(url)).port;
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }

    const result = await new WebhookClient().send(spec({ url: new URL(`http://127.0.0.1:${heldPort}/hook/x`) }));

    expect(result).toMatchObject({ ok: false, reason: 'network' });
    expect((result as { message: string }).message).toContain('ECONNREFUSED');
  });

  it('resolves as aborted when the external signal fires', async () => {
    const url = await startServer(() => {
      // hold the request open
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const result = await new WebhookClient().send(spec({ url, signal: controller.signal, timeoutMs: 5000 }));

    expect(result).toMatchObject({ ok: false, reason: 'aborted' });
  });
});

interface CapturedCall {
  url: URL;
  options: Record<string, unknown>;
}

function createFakeTransport(): { transport: Transport; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const requestFn = (url: URL, options: unknown, _callback: (res: IncomingMessage) => void): ClientRequest => {
    calls.push({ url, options: options as Record<string, unknown> });
    const request = new EventEmitter() as unknown as ClientRequest;
    (request as unknown as { end: () => void }).end = () => {
      queueMicrotask(() => (request as unknown as EventEmitter).emit('error', new Error('fake transport')));
    };
    return request;
  };
  return { transport: { httpRequest: requestFn, httpsRequest: requestFn, tlsConnect: vi.fn() }, calls };
}

describe('WebhookClient TLS and socket options', () => {
  it('verifies certificates strictly when self-signed certs are not allowed', async () => {
    const { transport, calls } = createFakeTransport();

    await new WebhookClient(transport).send(spec({ url: new URL('https://console.local/hook/x'), allowSelfSigned: false }));

    expect(calls[0]?.options.rejectUnauthorized).toBe(true);
    expect(calls[0]?.options.agent).toBe(false);
    expect(calls[0]?.options.createConnection).toBeUndefined();
  });

  it('routes self-signed https through the pinning connection instead of disabling verification', async () => {
    const { transport, calls } = createFakeTransport();

    await new WebhookClient(transport).send(spec({ url: new URL('https://console.local/hook/x'), allowSelfSigned: true }));

    expect(calls[0]?.options.createConnection).toBeTypeOf('function');
    expect(calls[0]?.options).not.toHaveProperty('agent');
    expect(calls[0]?.options).not.toHaveProperty('rejectUnauthorized');
  });

  it('never sets TLS options for plain http and always disables pooling', async () => {
    const { transport, calls } = createFakeTransport();
    const client = new WebhookClient(transport);

    await client.send(spec({ url: new URL('http://console.local/hook/x'), allowSelfSigned: true }));

    expect('rejectUnauthorized' in (calls[0]?.options ?? {})).toBe(false);
    expect(calls[0]?.options.agent).toBe(false);
  });

  it('routes https urls to the https transport', async () => {
    const httpRequest = vi.fn();
    const { transport } = createFakeTransport();
    const client = new WebhookClient({ ...transport, httpRequest });

    await client.send(spec({ url: new URL('https://console.local/hook/x') }));

    expect(httpRequest).not.toHaveBeenCalled();
  });
});

describe('WebhookClient failure hygiene', () => {
  it('never rejects, even when the transport throws synchronously', async () => {
    const throwing: Transport = {
      httpRequest: () => {
        throw new Error('boom with test-key inside');
      },
      httpsRequest: () => {
        throw new Error('boom with test-key inside');
      },
      tlsConnect: vi.fn(),
    };

    const result = await new WebhookClient(throwing).send(spec({ url: new URL('http://x/hook/y') }));

    expect(result).toMatchObject({ ok: false, reason: 'internal' });
  });

  it('scrubs the api key out of error messages', async () => {
    const throwing: Transport = {
      httpRequest: () => {
        throw new Error('denied for key test-key');
      },
      httpsRequest: () => {
        throw new Error('denied for key test-key');
      },
      tlsConnect: vi.fn(),
    };

    const result = await new WebhookClient(throwing).send(spec({ url: new URL('http://x/hook/y') }));

    expect((result as { message: string }).message).not.toContain('test-key');
    expect((result as { message: string }).message).toContain('***');
  });
});

const FP_CONSOLE = Array.from({ length: 32 }, () => 'C0').join(':');
const FP_OTHER = Array.from({ length: 32 }, () => '0F').join(':');

interface Handshake {
  authorized?: boolean;
  fingerprint?: string;
  error?: Error;
  hang?: boolean;
}

interface FakeTlsSocket extends EventEmitter {
  authorized: boolean;
  destroy: ReturnType<typeof vi.fn>;
  getPeerCertificate: () => { fingerprint256?: string };
}

/**
 * Drives `createConnection` like node:http does, and answers 204 only when a
 * socket is actually handed over — so "no socket" proves nothing was sent.
 */
function createHandshakeTransport(handshake: Handshake): {
  transport: Transport;
  connectOptions: unknown[];
  socketHandedOver: () => boolean;
  socket: () => FakeTlsSocket | undefined;
} {
  const connectOptions: unknown[] = [];
  let handedOver = false;
  let fakeSocket: FakeTlsSocket | undefined;

  const tlsConnectFake = (options: unknown): TLSSocket => {
    connectOptions.push(options);
    const socket = Object.assign(new EventEmitter(), {
      authorized: handshake.authorized ?? false,
      destroy: vi.fn(),
      getPeerCertificate: () => (handshake.fingerprint === undefined ? {} : { fingerprint256: handshake.fingerprint }),
    });
    fakeSocket = socket;
    if (!handshake.hang) {
      setImmediate(() => (handshake.error ? socket.emit('error', handshake.error) : socket.emit('secureConnect')));
    }
    return socket as unknown as TLSSocket;
  };

  const httpsRequest = (_url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void): ClientRequest => {
    const request = new EventEmitter() as unknown as ClientRequest;
    options.signal?.addEventListener('abort', () => (request as unknown as EventEmitter).emit('error', new Error('aborted')));
    (request as unknown as { end: () => void }).end = () => {
      options.createConnection!(options, (error: Error | null, _socket: Duplex) => {
        if (error) {
          (request as unknown as EventEmitter).emit('error', error);
          return;
        }
        handedOver = true;
        callback({ statusCode: 204, statusMessage: 'No Content', resume: () => {} } as unknown as IncomingMessage);
      });
    };
    return request;
  };

  return {
    transport: { httpRequest: vi.fn(), httpsRequest, tlsConnect: tlsConnectFake },
    connectOptions,
    socketHandedOver: () => handedOver,
    socket: () => fakeSocket,
  };
}

const CONSOLE_URL = new URL('https://192.168.1.1/proxy/protect/integration/v1/alarm-manager/webhook/abc');

describe('WebhookClient certificate pinning', () => {
  it('trusts on first use and reports the fingerprint to pin', async () => {
    const fake = createHandshakeTransport({ fingerprint: FP_CONSOLE });

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL }));

    expect(result).toEqual({ ok: true, status: 204, durationMs: expect.any(Number), certificateFingerprint: FP_CONSOLE });
    expect(fake.connectOptions[0]).toEqual({ host: '192.168.1.1', port: 443, rejectUnauthorized: false });
  });

  it('accepts a certificate whose fingerprint is trusted', async () => {
    const fake = createHandshakeTransport({ fingerprint: FP_CONSOLE });

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL, trustedFingerprints: [FP_OTHER, FP_CONSOLE] }));

    expect(result).toMatchObject({ ok: true, certificateFingerprint: FP_CONSOLE });
  });

  it('refuses a different certificate before any request is written', async () => {
    const fake = createHandshakeTransport({ fingerprint: FP_OTHER });

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL, trustedFingerprints: [FP_CONSOLE] }));

    expect(result).toMatchObject({ ok: false, reason: 'certificate' });
    expect((result as { message: string }).message).toContain(FP_OTHER);
    expect(fake.socketHandedOver()).toBe(false);
    expect(fake.socket()?.destroy).toHaveBeenCalled();
  });

  it('refuses every self-signed certificate when the trusted list is configured but empty', async () => {
    const fake = createHandshakeTransport({ fingerprint: FP_CONSOLE });

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL, trustedFingerprints: [] }));

    expect(result).toMatchObject({ ok: false, reason: 'certificate' });
    expect(fake.socketHandedOver()).toBe(false);
  });

  it('refuses a peer that presents no certificate', async () => {
    const fake = createHandshakeTransport({});

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL }));

    expect(result).toMatchObject({ ok: false, reason: 'certificate' });
    expect(fake.socketHandedOver()).toBe(false);
  });

  it('accepts a publicly trusted certificate without pinning it', async () => {
    const fake = createHandshakeTransport({ authorized: true, fingerprint: FP_OTHER });

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL, trustedFingerprints: [FP_CONSOLE] }));

    expect(result).toEqual({ ok: true, status: 204, durationMs: expect.any(Number) });
  });

  it('reports handshake failures as network errors', async () => {
    const fake = createHandshakeTransport({ error: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL }));

    expect(result).toMatchObject({ ok: false, reason: 'network', message: 'ECONNRESET: socket hang up' });
  });

  it('destroys a stalled handshake when the request times out', async () => {
    const fake = createHandshakeTransport({ hang: true });

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL, timeoutMs: 50 }));

    expect(result).toMatchObject({ ok: false, reason: 'timeout' });
    expect(fake.socket()?.destroy).toHaveBeenCalled();
  });

  it('never dials when the caller has already aborted', async () => {
    const fake = createHandshakeTransport({ hang: true });
    const controller = new AbortController();
    controller.abort();

    const result = await new WebhookClient(fake.transport).send(spec({ url: CONSOLE_URL, signal: controller.signal }));

    expect(result).toMatchObject({ ok: false, reason: 'aborted' });
    expect(fake.connectOptions).toHaveLength(0);
  });

  it('sends SNI for hostnames and strips brackets from IPv6 literals', async () => {
    const named = createHandshakeTransport({ fingerprint: FP_CONSOLE });
    const v6 = createHandshakeTransport({ fingerprint: FP_CONSOLE });

    await new WebhookClient(named.transport).send(spec({ url: new URL('https://unifi.example.com:8443/hook/x') }));
    await new WebhookClient(v6.transport).send(spec({ url: new URL('https://[fd00::1]/hook/x') }));

    expect(named.connectOptions[0]).toMatchObject({ host: 'unifi.example.com', port: 8443, servername: 'unifi.example.com' });
    expect(v6.connectOptions[0]).toEqual({ host: 'fd00::1', port: 443, rejectUnauthorized: false });
  });
});

/** Undefined only when openssl is not installed; any other failure throws so the suite can't silently skip. */
function generateSelfSigned(): { key: string; cert: string } | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'uw-tls-'));
  try {
    const keyPath = join(dir, 'key.pem');
    const certPath = join(dir, 'cert.pem');
    const args = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=unifi.local'];
    const result = spawnSync('openssl', [...args, '-keyout', keyPath, '-out', certPath], { encoding: 'utf8' });
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return undefined;
    }
    if (result.status !== 0) {
      throw new Error(`openssl failed: ${result.stderr || result.error?.message}`);
    }
    return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const selfSigned = generateSelfSigned();

describe.skipIf(selfSigned === undefined)('WebhookClient against a real self-signed TLS server', () => {
  const received: Array<string | undefined> = [];
  let server: ReturnType<typeof createHttpsServer>;
  let url: URL;
  let fingerprint: string;

  beforeAll(async () => {
    fingerprint = new X509Certificate(selfSigned!.cert).fingerprint256;
    server = createHttpsServer({ key: selfSigned!.key, cert: selfSigned!.cert }, (req, res) => {
      received.push(req.headers['x-api-key'] as string | undefined);
      res.statusCode = 204;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    url = new URL(`https://127.0.0.1:${(server.address() as AddressInfo).port}/hook/abcdef123456`);
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  afterEach(() => {
    received.length = 0;
  });

  it('delivers on first use and reports the real certificate fingerprint', async () => {
    const result = await new WebhookClient().send(spec({ url }));

    expect(result).toMatchObject({ ok: true, status: 204, certificateFingerprint: fingerprint });
    expect(received).toEqual(['test-key']);
  });

  it('delivers when the certificate matches the pin', async () => {
    const result = await new WebhookClient().send(spec({ url, trustedFingerprints: [fingerprint] }));

    expect(result).toMatchObject({ ok: true, status: 204 });
    expect(received).toEqual(['test-key']);
  });

  it('never sends the API key to a certificate that does not match the pin', async () => {
    const result = await new WebhookClient().send(spec({ url, trustedFingerprints: [FP_OTHER] }));

    expect(result).toMatchObject({ ok: false, reason: 'certificate' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toEqual([]);
  });

  it('rejects the self-signed certificate outright in strict mode', async () => {
    const result = await new WebhookClient().send(spec({ url, allowSelfSigned: false }));

    expect(result).toMatchObject({ ok: false, reason: 'network' });
    expect((result as { message: string }).message).toMatch(/SELF_SIGNED|self.signed/i);
    expect(received).toEqual([]);
  });
});

describe('WebhookClient against a server that never completes the TLS handshake', () => {
  const sockets: Socket[] = [];
  let tcp: TcpServer;

  afterEach(() => {
    for (const socket of sockets.splice(0)) {
      socket.destroy();
    }
    tcp.close();
  });

  it('times out and frees the pending socket', async () => {
    let closed = 0;
    tcp = createTcpServer((socket) => {
      sockets.push(socket);
      socket.resume();
      socket.on('close', () => closed++);
    });
    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', () => resolve()));
    const port = (tcp.address() as AddressInfo).port;

    const result = await new WebhookClient().send(spec({ url: new URL(`https://127.0.0.1:${port}/hook/x`), timeoutMs: 150 }));

    expect(result).toMatchObject({ ok: false, reason: 'timeout' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sockets).toHaveLength(1);
    expect(closed).toBe(1);
  });
});
