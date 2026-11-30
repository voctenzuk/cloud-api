import type { Request, Response } from "express";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import type { ReadableStream as WebReadableStream } from "stream/web";

export const DEFAULT_UPSTREAM_RELEASES_URL = "https://api.jetkvm.com/releases";
export const DEFAULT_UPSTREAM_CDN_ORIGIN = "https://update.jetkvm.com";

const ALLOWED_CDN_PREFIXES = new Set(["app", "system", "recovery"]);
const SAFE_SEGMENT = /^[A-Za-z0-9._+-]+$/;
const ENCODED_TRAVERSAL = /%(2e|2f|5c)/i;

const RELEASES_TIMEOUT_MS = 15_000;
const CDN_HEADERS_TIMEOUT_MS = 30_000;

const FORWARDED_CDN_HEADERS = [
  "content-type",
  "content-length",
  "etag",
  "last-modified",
  "cache-control",
  "accept-ranges",
  "content-range",
] as const;

export interface OtaProxyOptions {
  fetchImpl?: typeof fetch;
  upstreamReleasesUrl?: string;
  upstreamCdnOrigin?: string;
  apiHostname?: string;
}

/**
 * Allows only official JetKVM artifact paths under /app, /system, or /recovery.
 */
export function isValidOtaCdnPath(path: string): boolean {
  if (!path.startsWith("/") || path.includes("?") || path.includes("#") || path.includes("\\")) {
    return false;
  }
  const segments = path.slice(1).split("/");
  if (segments.length < 2 || !ALLOWED_CDN_PREFIXES.has(segments[0])) {
    return false;
  }
  return segments.every(
    seg => seg.length > 0 && seg !== "." && seg !== ".." && SAFE_SEGMENT.test(seg),
  );
}

/**
 * Rewrites upstream CDN URLs inside the /releases JSON payload to point at this server's /ota/cdn proxy.
 */
export function rewriteReleasePayload(
  payload: unknown,
  proxyOrigin: string,
  upstreamCdnOrigin = DEFAULT_UPSTREAM_CDN_ORIGIN,
): unknown {
  const normalizedProxy = proxyOrigin.replace(/\/+$/, "");
  const normalizedCdn = upstreamCdnOrigin.replace(/\/+$/, "");
  const prefix = `${normalizedCdn}/`;

  if (typeof payload === "string") {
    if (!payload.startsWith(prefix)) return payload;
    const cdnPath = payload.slice(normalizedCdn.length);
    return isValidOtaCdnPath(cdnPath) ? `${normalizedProxy}/ota/cdn${cdnPath}` : payload;
  }

  if (Array.isArray(payload)) {
    return payload.map(item => rewriteReleasePayload(item, normalizedProxy, normalizedCdn));
  }

  if (payload && typeof payload === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload)) {
      out[key] = rewriteReleasePayload(value, normalizedProxy, normalizedCdn);
    }
    return out;
  }

  return payload;
}

function resolveProxyOrigin(req: Request, apiHostname?: string): string {
  const configured = (apiHostname ?? process.env.API_HOSTNAME ?? "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  const host = req.get("host");
  return host ? `${req.protocol}://${host}` : "";
}

export function createOtaReleasesHandler(options: OtaProxyOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const upstreamReleasesUrl = options.upstreamReleasesUrl ?? DEFAULT_UPSTREAM_RELEASES_URL;
  const upstreamCdnOrigin = options.upstreamCdnOrigin ?? DEFAULT_UPSTREAM_CDN_ORIGIN;

  return async (req: Request, res: Response) => {
    const queryIndex = req.originalUrl.indexOf("?");
    const queryString = queryIndex >= 0 ? req.originalUrl.slice(queryIndex) : "";
    const targetUrl = `${upstreamReleasesUrl}${queryString}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELEASES_TIMEOUT_MS);
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);

    try {
      const upstream = await fetchImpl(targetUrl, {
        method: "GET",
        headers: {
          accept: "application/json",
          "accept-encoding": "identity",
        },
        redirect: "manual",
        signal: controller.signal,
      });

      const bodyText = await upstream.text();
      if (!upstream.ok) {
        const contentType = upstream.headers.get("content-type");
        if (contentType) res.setHeader("content-type", contentType);
        res.status(upstream.status).send(bodyText);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        res.status(502).json({ name: "BadGatewayError", message: "Invalid JSON from upstream releases API" });
        return;
      }

      const proxyOrigin = resolveProxyOrigin(req, options.apiHostname);
      const rewritten = rewriteReleasePayload(parsed, proxyOrigin, upstreamCdnOrigin);
      res.status(upstream.status).json(rewritten);
    } catch (error) {
      if (controller.signal.aborted && res.destroyed) return;
      console.error("[OTA Proxy] Releases request failed:", error);
      if (!res.headersSent) {
        res.status(502).json({ name: "BadGatewayError", message: "Upstream releases API unavailable" });
      }
    } finally {
      clearTimeout(timer);
      res.off("close", onClose);
    }
  };
}

export function createOtaCdnHandler(options: OtaProxyOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const upstreamCdnOrigin = (options.upstreamCdnOrigin ?? DEFAULT_UPSTREAM_CDN_ORIGIN).replace(/\/+$/, "");

  return async (req: Request, res: Response) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("allow", "GET, HEAD");
      res.status(405).json({ name: "MethodNotAllowedError", message: "Only GET and HEAD are allowed" });
      return;
    }

    const rawPathOnly = req.originalUrl.split("?")[0];
    if (ENCODED_TRAVERSAL.test(rawPathOnly) || !isValidOtaCdnPath(req.path)) {
      res.status(400).json({ name: "BadRequestError", message: "Invalid OTA artifact path" });
      return;
    }

    const targetUrl = `${upstreamCdnOrigin}${req.path}`;
    const headers: Record<string, string> = {
      // Prevent transparent decompression so Content-Length stays exact for the device OTA client.
      "accept-encoding": "identity",
    };
    const range = req.get("range");
    if (range) headers.range = range;
    const ifNoneMatch = req.get("if-none-match");
    if (ifNoneMatch) headers["if-none-match"] = ifNoneMatch;

    const controller = new AbortController();
    const headerTimer = setTimeout(() => controller.abort(), CDN_HEADERS_TIMEOUT_MS);
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on("close", onClose);

    try {
      const upstream = await fetchImpl(targetUrl, {
        method: req.method,
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      clearTimeout(headerTimer);

      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        res.status(502).json({ name: "BadGatewayError", message: "Unexpected redirect from upstream CDN" });
        return;
      }

      res.status(upstream.status);
      for (const name of FORWARDED_CDN_HEADERS) {
        const value = upstream.headers.get(name);
        if (value !== null) res.setHeader(name, value);
      }

      if (req.method === "HEAD" || !upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstream.body as unknown as WebReadableStream<Uint8Array>);
      await pipeline(nodeStream, res);
    } catch (error) {
      if (controller.signal.aborted && (res.destroyed || res.writableEnded)) return;
      console.error("[OTA Proxy] CDN stream failed:", error);
      if (!res.headersSent) {
        res.status(502).json({ name: "BadGatewayError", message: "Upstream OTA CDN unavailable" });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    } finally {
      clearTimeout(headerTimer);
      res.off("close", onClose);
    }
  };
}

export const RetrieveReleases = createOtaReleasesHandler();
export const RetrieveCdnArtifact = createOtaCdnHandler();
