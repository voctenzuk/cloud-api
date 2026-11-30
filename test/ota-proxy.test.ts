import http from "http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createOtaCdnHandler,
  createOtaReleasesHandler,
  isValidOtaCdnPath,
  rewriteReleasePayload,
} from "../src/ota-proxy";

describe("isValidOtaCdnPath", () => {
  it.each([
    "/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app",
    "/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app.sig",
    "/system/0.2.8/skus/jetkvm-v2/system.tar",
    "/recovery/0.2.8/recovery.img",
    "/app/0.5.11+dev/jetkvm_app",
  ])("accepts valid path %s", path => {
    expect(isValidOtaCdnPath(path)).toBe(true);
  });

  it.each([
    "/",
    "/app",
    "/app/",
    "/other/0.5.11/file",
    "/app/../secret",
    "/app/0.5.11/./jetkvm_app",
    "/app//0.5.11/jetkvm_app",
    "/app/0.5.11/jetkvm_app?foo=bar",
    "/app/0.5.11\\jetkvm_app",
    "/app/0.5.11/%2e%2e/secret",
  ])("rejects invalid path %s", path => {
    expect(isValidOtaCdnPath(path)).toBe(false);
  });
});

describe("rewriteReleasePayload", () => {
  it("rewrites only valid upstream CDN URLs and keeps hashes/versions intact", () => {
    const input = {
      appVersion: "0.5.11-dev202611191401",
      appUrl: "https://update.jetkvm.com/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app",
      appHash: "331d7d4c",
      appSigUrl: "https://update.jetkvm.com/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app.sig",
      systemVersion: "0.2.8",
      systemUrl: "https://update.jetkvm.com/system/0.2.8/skus/jetkvm-v2/system.tar",
      systemHash: "fe8d636d",
      systemSigUrl: "https://update.jetkvm.com/system/0.2.8/skus/jetkvm-v2/system.tar.sig",
      otherUrl: "https://example.com/app/file",
    };

    expect(rewriteReleasePayload(input, "https://jetkvm.luluai.ru/")).toEqual({
      appVersion: "0.5.11-dev202611191401",
      appUrl: "https://jetkvm.luluai.ru/ota/cdn/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app",
      appHash: "331d7d4c",
      appSigUrl: "https://jetkvm.luluai.ru/ota/cdn/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app.sig",
      systemVersion: "0.2.8",
      systemUrl: "https://jetkvm.luluai.ru/ota/cdn/system/0.2.8/skus/jetkvm-v2/system.tar",
      systemHash: "fe8d636d",
      systemSigUrl: "https://jetkvm.luluai.ru/ota/cdn/system/0.2.8/skus/jetkvm-v2/system.tar.sig",
      otherUrl: "https://example.com/app/file",
    });
  });
});

describe("OTA proxy HTTP handlers", () => {
  const fetchMock = vi.fn<typeof fetch>();
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.get(
      "/ota/releases",
      createOtaReleasesHandler({
        fetchImpl: fetchMock,
        apiHostname: "https://jetkvm.luluai.ru",
      }),
    );
    app.use("/ota/cdn", createOtaCdnHandler({ fetchImpl: fetchMock }));

    await new Promise<void>(resolve => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
    });
  });

  it("forwards query params and rewrites release URLs on /ota/releases", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          appVersion: "0.5.11-dev202611191401",
          appUrl: "https://update.jetkvm.com/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app",
          appSigUrl: "https://update.jetkvm.com/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app.sig",
          appHash: "deadbeef",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const res = await fetch(`${baseUrl}/ota/releases?deviceId=abc&prerelease=true&sku=jetkvm-v2`);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://api.jetkvm.com/releases?deviceId=abc&prerelease=true&sku=jetkvm-v2",
      expect.objectContaining({ method: "GET" }),
    );
    expect(await res.json()).toEqual({
      appVersion: "0.5.11-dev202611191401",
      appUrl: "https://jetkvm.luluai.ru/ota/cdn/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app",
      appSigUrl: "https://jetkvm.luluai.ru/ota/cdn/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app.sig",
      appHash: "deadbeef",
    });
  });

  it("streams binary artifacts with exact Content-Length preserved on /ota/cdn", async () => {
    const payload = Buffer.from("jetkvm-binary-payload-bytes");
    fetchMock.mockResolvedValueOnce(
      new Response(payload, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(payload.length),
          etag: '"abc"',
        },
      }),
    );

    const res = await fetch(`${baseUrl}/ota/cdn/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(payload.length));
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(payload);
  });

  it("supports HEAD requests and rejects unsafe paths and POST", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "32660236",
        },
      }),
    );

    const headRes = await fetch(
      `${baseUrl}/ota/cdn/app/0.5.11-dev202611191401/skus/jetkvm-v2/jetkvm_app`,
      { method: "HEAD" },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe("32660236");

    const badPath = await fetch(`${baseUrl}/ota/cdn/other/secret`);
    expect(badPath.status).toBe(400);

    const encodedTraversal = await fetch(`${baseUrl}/ota/cdn/app/%2e%2e/secret`);
    expect(encodedTraversal.status).toBe(400);

    const postRes = await fetch(`${baseUrl}/ota/cdn/app/0.5.11/jetkvm_app`, { method: "POST" });
    expect(postRes.status).toBe(405);
  });
});
