import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { ClientRequest, IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { RequestOptions } from 'node:https';
import type { Duplex } from 'node:stream';
import type { ConnectionOptions, TLSSocket } from 'node:tls';

import type { HttpMethod } from './config.js';

export interface WebhookRequestSpec {
  readonly url: URL;
  readonly method: HttpMethod;
  /** Sent as X-API-KEY when set (UniFi Protect Integration API). */
  readonly apiKey: string | undefined;
  readonly timeoutMs: number;
  /**
   * UniFi consoles serve self-signed certificates. When true, a certificate that fails CA
   * verification is still accepted if its SHA-256 fingerprint is in `trustedFingerprints`,
   * or on first use when that is undefined.
   */
  readonly allowSelfSigned: boolean;
  /** Accepted fingerprints in Node's `fingerprint256` format (uppercase, colon-separated). */
  readonly trustedFingerprints: readonly string[] | undefined;
  /** External abort, e.g. Homebridge shutdown. */
  readonly signal?: AbortSignal;
}

export type WebhookFailureReason = 'http-status' | 'timeout' | 'aborted' | 'network' | 'certificate' | 'internal';

export type WebhookResult =
  | {
    readonly ok: true;
    readonly status: number;
    readonly durationMs: number;
    /** Set when the certificate failed CA verification and was accepted by fingerprint. */
    readonly certificateFingerprint?: string;
  }
  | { readonly ok: false; readonly reason: WebhookFailureReason; readonly status?: number; readonly message: string };

type RequestFn = (url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => ClientRequest;
type TlsConnectFn = (options: ConnectionOptions) => TLSSocket;
type OnSocket = (error: Error | null, socket: Duplex) => void;

/** Injectable for tests, so TLS handling can be asserted without a real TLS server. */
export interface Transport {
  readonly httpRequest: RequestFn;
  readonly httpsRequest: RequestFn;
  readonly tlsConnect: TlsConnectFn;
}

const DEFAULT_TRANSPORT: Transport = { httpRequest, httpsRequest, tlsConnect };

class UntrustedCertificateError extends Error {
  constructor(fingerprint: string | undefined) {
    super(
      fingerprint === undefined
        ? 'the console presented no certificate'
        : `the console presented a certificate that is not trusted (SHA-256 ${fingerprint})`,
    );
  }
}

/**
 * Minimal zero-dependency HTTP client on node:http(s). Self-signed consoles are
 * pinned by certificate fingerprint inside `createConnection`, so the request —
 * and its API key — is only ever written to a socket whose certificate passed.
 */
export class WebhookClient {
  constructor(private readonly transport: Transport = DEFAULT_TRANSPORT) {}

  /** Fires the webhook. Always resolves — a failed webhook is a result, not an exception. */
  async send(spec: WebhookRequestSpec): Promise<WebhookResult> {
    try {
      return await this.dispatch(spec);
    } catch (error) {
      return { ok: false, reason: 'internal', message: scrub(describeError(error), spec.apiKey) };
    }
  }

  private dispatch(spec: WebhookRequestSpec): Promise<WebhookResult> {
    if (spec.signal?.aborted) {
      return Promise.resolve({ ok: false, reason: 'aborted', message: 'request aborted' });
    }
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const isHttps = spec.url.protocol === 'https:';

      const headers: OutgoingHttpHeaders = {};
      if (spec.apiKey !== undefined) {
        headers['X-API-KEY'] = spec.apiKey;
      }
      if (spec.method === 'POST') {
        headers['Content-Length'] = 0;
      }

      const timeoutSignal = AbortSignal.timeout(spec.timeoutMs);
      const signal = AbortSignal.any(spec.signal ? [timeoutSignal, spec.signal] : [timeoutSignal]);
      let certificateFingerprint: string | undefined;

      // Every request gets a fresh socket (no agent pooling), so a TLS decision
      // can never carry over to a request with different verification settings.
      const connection: RequestOptions = !isHttps
        ? { agent: false }
        : spec.allowSelfSigned
          ? {
            defaultPort: 443,
            createConnection: (_options, onSocket) => {
              this.connectPinned(spec, signal, onSocket, (fingerprint) => {
                certificateFingerprint = fingerprint;
              });
              return undefined;
            },
          }
          : { agent: false, rejectUnauthorized: true };

      const options: RequestOptions = { method: spec.method, headers, signal, ...connection };

      const requestFn = isHttps ? this.transport.httpsRequest : this.transport.httpRequest;
      const request = requestFn(spec.url, options, (response) => {
        response.resume(); // drain — only the status matters
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          resolve({
            ok: true,
            status,
            durationMs: Date.now() - startedAt,
            ...(certificateFingerprint === undefined ? {} : { certificateFingerprint }),
          });
        } else {
          resolve({
            ok: false,
            reason: 'http-status',
            status,
            message: `HTTP ${status}${response.statusMessage ? ` ${response.statusMessage}` : ''}`,
          });
        }
      });

      request.on('error', (error) => {
        if (timeoutSignal.aborted) {
          resolve({ ok: false, reason: 'timeout', message: `no response within ${spec.timeoutMs} ms` });
        } else if (spec.signal?.aborted) {
          resolve({ ok: false, reason: 'aborted', message: 'request aborted' });
        } else if (error instanceof UntrustedCertificateError) {
          resolve({ ok: false, reason: 'certificate', message: error.message });
        } else {
          resolve({ ok: false, reason: 'network', message: scrub(describeError(error), spec.apiKey) });
        }
      });

      request.end();
    });
  }

  private connectPinned(
    spec: WebhookRequestSpec,
    signal: AbortSignal,
    onSocket: OnSocket,
    onAccepted: (fingerprint: string | undefined) => void,
  ): void {
    const host = spec.url.hostname.replace(/^\[(.*)\]$/, '$1');
    const socket = this.transport.tlsConnect({
      host,
      port: Number(spec.url.port) || 443,
      ...(isIP(host) === 0 ? { servername: host } : {}),
      rejectUnauthorized: false,
    });

    let settled = false;
    const settle = (error: Error | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) {
        socket.destroy();
      }
      onSocket(error, socket);
    };
    const onAbort = (): void => settle(new Error('request aborted'));

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    // Stays attached after the hand-off: the request installs its own error
    // listener a tick later, and an unhandled socket error would crash Homebridge.
    socket.on('error', (error) => settle(error));
    socket.once('secureConnect', () => {
      if (socket.authorized) {
        onAccepted(undefined);
        settle(null);
        return;
      }
      const fingerprint = socket.getPeerCertificate()?.fingerprint256;
      const trusted = spec.trustedFingerprints;
      if (fingerprint === undefined || (trusted !== undefined && !trusted.includes(fingerprint))) {
        settle(new UntrustedCertificateError(fingerprint));
        return;
      }
      onAccepted(fingerprint);
      settle(null);
    });
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

/** Paranoia: make sure an API key can never leak through an error message. */
function scrub(text: string, apiKey: string | undefined): string {
  return apiKey ? text.split(apiKey).join('***') : text;
}
