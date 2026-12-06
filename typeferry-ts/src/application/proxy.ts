import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as createHttpRequest,
  type ServerResponse,
} from "node:http";
import { Socket } from "node:net";
import type { Duplex } from "node:stream";

import type { Plugin } from "vite";

import { TYPEFERRY_WS_PATH } from "../utils/constants";
import type { ResolvedDevelopmentProxyRoute } from "./config";

const COOKIE_DOMAIN_ATTRIBUTE_PATTERN = /;\s*Domain=[^;]*/giu;
const COOKIE_PATH_ATTRIBUTE_PATTERN = /;\s*Path=[^;]*/iu;
const COOKIE_SECURE_ATTRIBUTE_PATTERN = /;\s*Secure(?=;|$)/giu;
const HEADER_CRLF_PATTERN = /[\r\n]/u;
const HEADER_CRLF_STRIP_PATTERN = /[\r\n]/gu;
const NON_101_STRIP_HEADERS = new Set(["transfer-encoding", "connection"]);

const LOOPBACK_BACKEND_HOST = "127.0.0.1";
const WEBSOCKET_PROXY_BAD_GATEWAY_RESPONSE =
  "HTTP/1.1 502 Bad Gateway\r\n" +
  "Connection: close\r\n" +
  "Content-Type: text/plain\r\n" +
  "\r\n" +
  "TypeFerry development WebSocket proxy error";

/**
 * Matches complete path segments and, when configured, the browser-facing Host.
 * Omitting Host retains unrestricted routes but cannot select a restricted route.
 */
export function findDevelopmentProxyRoute(
  url: string | undefined,
  routes: readonly ResolvedDevelopmentProxyRoute[],
  hostHeader?: string,
): ResolvedDevelopmentProxyRoute | null {
  if (url === undefined) return null;

  const pathname = url.split("?", 1)[0];
  const hostname = parseDevelopmentHostname(hostHeader);

  return (
    routes.find(
      (route) =>
        (route.hostnames === undefined ||
          (hostname !== null && route.hostnames.includes(hostname))) &&
        (pathname === route.pathPrefix ||
          pathname?.startsWith(`${route.pathPrefix}/`) === true),
    ) ?? null
  );
}

/**
 * Identifies TypeFerry WebSocket upgrade requests without intercepting Vite
 * HMR or unrelated WebSocket paths.
 */
export function isTypeFerryWebSocketUpgradePath(
  url: string | undefined,
): boolean {
  if (url === undefined) return false;

  const pathname = url.split("?", 1)[0];

  return pathname === TYPEFERRY_WS_PATH;
}

/**
 * Parses only an HTTP authority, rejecting paths and credentials rather than
 * allowing URL normalization to turn an invalid Host into a trusted hostname.
 */
function parseDevelopmentHostname(
  hostHeader: string | undefined,
): string | null {
  if (!hostHeader || /[\s/@?#\\]/u.test(hostHeader)) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname
      .toLowerCase()
      .replace(/\.$/u, "");
  } catch {
    return null;
  }
}

export function createTypeFerryDevProxy(
  backendPort: number,
  routes: readonly ResolvedDevelopmentProxyRoute[],
): Plugin {
  return {
    name: "typeferry-development-proxy",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const route = findDevelopmentProxyRoute(
          request.url,
          routes,
          request.headers.host,
        );
        if (route === null) {
          next();
          return;
        }

        proxyRequest(request, response, backendPort, route);
      });

      server.httpServer?.on(
        "upgrade",
        (request: IncomingMessage, socket: Duplex, head: Buffer) => {
          if (!isTypeFerryWebSocketUpgradePath(request.url)) {
            return;
          }

          proxyWebSocketUpgrade(request, socket, head, backendPort);
        },
      );
    },
  };
}

/**
 * Removes backend-only cookie domains without adding undefined headers.
 */
export function rewriteProxyHeaders(
  proxyHeaders: IncomingHttpHeaders,
): IncomingHttpHeaders {
  const headers = { ...proxyHeaders };
  const setCookie = headers["set-cookie"];
  if (setCookie) {
    headers["set-cookie"] = setCookie.map((cookie) => {
      const normalizedCookie = cookie
        .replace(COOKIE_SECURE_ATTRIBUTE_PATTERN, "")
        .replace(COOKIE_DOMAIN_ATTRIBUTE_PATTERN, "");

      if (COOKIE_PATH_ATTRIBUTE_PATTERN.test(normalizedCookie)) {
        return normalizedCookie.replace(
          COOKIE_PATH_ATTRIBUTE_PATTERN,
          "; Path=/",
        );
      }

      return `${normalizedCookie}; Path=/`;
    });
  }
  return headers;
}

export function formatRawHttpHead(
  httpVersion: string,
  statusCode: number,
  statusMessage: string,
  rawHeaders: readonly string[],
  options?: {
    readonly stripHeaders?: ReadonlySet<string>;
    readonly forceClose?: boolean;
  },
): string {
  const safeVersion = (httpVersion || "1.1").replace(
    HEADER_CRLF_STRIP_PATTERN,
    "",
  );
  const safeStatus = String(statusMessage).replace(
    HEADER_CRLF_STRIP_PATTERN,
    "",
  );
  const lines = [`HTTP/${safeVersion} ${statusCode} ${safeStatus}`];

  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index];
    const value = rawHeaders[index + 1];

    if (
      name === undefined ||
      value === undefined ||
      HEADER_CRLF_PATTERN.test(name) ||
      HEADER_CRLF_PATTERN.test(value) ||
      options?.stripHeaders?.has(name.toLowerCase())
    ) {
      continue;
    }

    lines.push(`${name}: ${value}`);
  }

  if (options?.forceClose) {
    lines.push("Connection: close");
  }

  return `${lines.join("\r\n")}\r\n\r\n`;
}

function configureTunnelSocket(socket: Duplex): void {
  if (socket instanceof Socket) {
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 0);
  }
}

function destroySocketQuietly(socket: Duplex): void {
  if (!socket.destroyed) {
    socket.destroy();
  }
}

function proxyWebSocketUpgrade(
  clientRequest: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  backendPort: number,
): void {
  const upstreamRequest = createHttpRequest({
    hostname: LOOPBACK_BACKEND_HOST,
    port: backendPort,
    method: clientRequest.method ?? "GET",
    path: clientRequest.url ?? TYPEFERRY_WS_PATH,
    headers: clientRequest.headers,
  });

  let upgraded = false;

  clientSocket.on("error", () => {
    if (!upgraded) {
      upstreamRequest.destroy();
    }
  });

  clientSocket.on("close", () => {
    if (!upgraded) {
      upstreamRequest.destroy();
    }
  });

  upstreamRequest.on("upgrade", (proxyResponse, proxySocket, proxyHead) => {
    upgraded = true;

    if (clientSocket.destroyed) {
      destroySocketQuietly(proxySocket);
      return;
    }

    configureTunnelSocket(clientSocket);
    configureTunnelSocket(proxySocket);

    const statusLineAndHeaders = formatRawHttpHead(
      proxyResponse.httpVersion,
      proxyResponse.statusCode ?? 101,
      proxyResponse.statusMessage || "Switching Protocols",
      proxyResponse.rawHeaders,
    );

    clientSocket.write(statusLineAndHeaders);

    if (proxyHead.length > 0) {
      clientSocket.write(proxyHead);
    }

    if (head.length > 0) {
      proxySocket.write(head);
    }

    const closeBoth = (): void => {
      destroySocketQuietly(clientSocket);
      destroySocketQuietly(proxySocket);
    };

    proxySocket.on("error", closeBoth);
    clientSocket.on("error", closeBoth);
    proxySocket.on("close", () => destroySocketQuietly(clientSocket));
    clientSocket.on("close", () => destroySocketQuietly(proxySocket));

    proxySocket.pipe(clientSocket);
    clientSocket.pipe(proxySocket);
  });

  // Preserve non-101 rejection responses (for example, 403 origin denial)
  // rather than dropping the TCP socket silently.
  upstreamRequest.on("response", (proxyResponse) => {
    upgraded = true;

    if (clientSocket.destroyed) {
      proxyResponse.resume();
      return;
    }

    const statusLineAndHeaders = formatRawHttpHead(
      proxyResponse.httpVersion,
      proxyResponse.statusCode ?? 502,
      proxyResponse.statusMessage || "Bad Gateway",
      proxyResponse.rawHeaders,
      {
        stripHeaders: NON_101_STRIP_HEADERS,
        forceClose: true,
      },
    );

    clientSocket.write(statusLineAndHeaders);
    proxyResponse.pipe(clientSocket);
    clientSocket.on("close", () => {
      proxyResponse.destroy();
    });
  });

  upstreamRequest.on("error", () => {
    if (!clientSocket.destroyed) {
      clientSocket.end(WEBSOCKET_PROXY_BAD_GATEWAY_RESPONSE);
    }
  });

  upstreamRequest.end();
}

function proxyRequest(
  clientRequest: IncomingMessage,
  clientResponse: ServerResponse,
  backendPort: number,
  route: ResolvedDevelopmentProxyRoute,
): void {
  const proxyRequest = createHttpRequest(
    {
      hostname: LOOPBACK_BACKEND_HOST,
      port: backendPort,
      method: clientRequest.method,
      path: clientRequest.url,
      headers: route.preserveHostHeader
        ? clientRequest.headers
        : { ...clientRequest.headers, host: `localhost:${backendPort}` },
    },
    (proxyResponse) => {
      const headers = route.rewriteLocalhostCookies
        ? rewriteProxyHeaders(proxyResponse.headers)
        : proxyResponse.headers;
      clientResponse.writeHead(proxyResponse.statusCode ?? 502, headers);
      proxyResponse.pipe(clientResponse);
    },
  );

  proxyRequest.on("error", (error: Error) => {
    if (!clientResponse.headersSent) {
      clientResponse.writeHead(502, { "content-type": "text/plain" });
    }
    clientResponse.end(`TypeFerry development proxy error: ${error.message}`);
  });
  clientRequest.on("aborted", () => proxyRequest.destroy());
  clientRequest.pipe(proxyRequest);
}
