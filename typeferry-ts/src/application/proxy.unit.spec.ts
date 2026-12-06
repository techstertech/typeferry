import { describe, expect, it } from "vitest";

import {
  findDevelopmentProxyRoute,
  formatRawHttpHead,
  isTypeFerryWebSocketUpgradePath,
  rewriteProxyHeaders,
} from "./proxy";
import { resolveApplicationConfig } from "./config";

describe("TypeFerry development proxy", () => {
  it("matches the framework routes at path-segment boundaries", () => {
    const { development } = resolveApplicationConfig("/workspace/application");

    expect(
      findDevelopmentProxyRoute("/__h", development.proxyRoutes),
    ).toMatchObject({
      pathPrefix: "/__h",
      preserveHostHeader: true,
      rewriteLocalhostCookies: true,
    });
    expect(
      findDevelopmentProxyRoute(
        "/oauth/authorize?client=test",
        development.proxyRoutes,
      ),
    ).toMatchObject({ pathPrefix: "/oauth" });
    expect(
      findDevelopmentProxyRoute("/mcp-tools", development.proxyRoutes),
    ).toBeNull();
    expect(
      findDevelopmentProxyRoute("/apiary", development.proxyRoutes),
    ).toBeNull();
    expect(
      findDevelopmentProxyRoute("/healthz", development.proxyRoutes),
    ).toBeNull();
  });

  it("includes typed application-owned routes", () => {
    const { development } = resolveApplicationConfig("/workspace/application", {
      development: {
        proxyRoutes: [
          { pathPrefix: "/api" },
          { pathPrefix: "/board", preserveHostHeader: true },
        ],
      },
    });

    expect(
      findDevelopmentProxyRoute("/api/files", development.proxyRoutes),
    ).toMatchObject({
      pathPrefix: "/api",
      preserveHostHeader: false,
      rewriteLocalhostCookies: false,
    });
    expect(
      findDevelopmentProxyRoute("/board/asset", development.proxyRoutes),
    ).toMatchObject({
      pathPrefix: "/board",
      preserveHostHeader: true,
    });
  });

  it("selects application routes only on their configured hostnames", () => {
    const { development } = resolveApplicationConfig("/workspace/application", {
      development: { proxyRoutes: [{
        pathPrefix: "/blog",
        hostnames: ["showcase.localhost"],
        preserveHostHeader: true,
      }] },
    });

    for (const host of ["showcase.localhost:8000", "SHOWCASE.localhost:8000", "showcase.localhost.:8000"]) {
      expect(findDevelopmentProxyRoute("/blog/article?preview=1", development.proxyRoutes, host))
        .toMatchObject({ pathPrefix: "/blog", preserveHostHeader: true });
    }
    for (const host of [undefined, "localhost:8000", "showcase.localhost.evil:8000", "evil@showcase.localhost", "showcase.localhost/path"]) {
      expect(findDevelopmentProxyRoute("/blog/article", development.proxyRoutes, host)).toBeNull();
    }
    expect(findDevelopmentProxyRoute("/blogger", development.proxyRoutes, "showcase.localhost:8000")).toBeNull();
    expect(findDevelopmentProxyRoute("/__h", development.proxyRoutes, "localhost:8000")).not.toBeNull();
  });

  it("normalizes backend cookies for the browser-facing localhost origin", () => {
    expect(
      rewriteProxyHeaders({
        "set-cookie": [
          "session=value; Domain=localhost; Path=/__h; Secure; HttpOnly",
          "token=value; Path=/__h; SecureToken=abc; Secure",
        ],
      }),
    ).toEqual({
      "set-cookie": [
        "session=value; Path=/; HttpOnly",
        "token=value; Path=/; SecureToken=abc",
      ],
    });
  });

  it("matches only TypeFerry WebSocket upgrade paths and ignores Vite HMR", () => {
    expect(isTypeFerryWebSocketUpgradePath("/typeferry-ws")).toBe(true);
    expect(
      isTypeFerryWebSocketUpgradePath("/typeferry-ws?uuid=client-1&token=abc"),
    ).toBe(true);

    expect(isTypeFerryWebSocketUpgradePath("/")).toBe(false);
    expect(isTypeFerryWebSocketUpgradePath("/?token=vite-hmr")).toBe(false);
    expect(isTypeFerryWebSocketUpgradePath("/typeferry-ws-extra")).toBe(false);
    expect(isTypeFerryWebSocketUpgradePath("/typeferry-ws/nested")).toBe(false);
    expect(isTypeFerryWebSocketUpgradePath(undefined)).toBe(false);
  });

  it("strips CRLF injections across consecutive headers and response lines cleanly", () => {
    const head = formatRawHttpHead(
      "1.1\r\nX-Injected-Version: 1",
      502,
      "Bad\r\nGateway\nNow",
      [
        "X-Long-Bad-Header\r\n",
        "ok",
        "X-Bad\r\n",
        "ok",
        "X-First",
        "0123456789\r\ninjected",
        "X-Second",
        "a\nb",
        "X-Safe",
        "kept",
        "Transfer-Encoding",
        "chunked",
        "Connection",
        "keep-alive",
      ],
      {
        stripHeaders: new Set(["transfer-encoding", "connection"]),
        forceClose: true,
      },
    );

    expect(head).toBe(
      [
        "HTTP/1.1X-Injected-Version: 1 502 BadGatewayNow",
        "X-Safe: kept",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    expect(head).not.toContain("X-Long-Bad-Header");
    expect(head).not.toContain("X-Bad");
    expect(head).not.toContain("X-First");
    expect(head).not.toContain("X-Second");
    expect(head).not.toContain("Transfer-Encoding");
  });
});
