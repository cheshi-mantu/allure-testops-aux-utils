import express from "express";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tokenFor } from "../src/config.js";
import { csvCell } from "../src/csv.js";
import { documentEnd, documentStart, sanitizeHtml } from "../src/launchDocument/render.js";
import { hostAllowed, parseHosts, security } from "../src/security.js";

describe("saved token", () => {
  const saved = { endpoint: "https://testops.example.com", token: "secret" };

  it("is used only with the endpoint it was saved for", () => {
    expect(tokenFor("https://testops.example.com", "", saved)).toBe("secret");
    expect(tokenFor("https://evil.example", "", saved)).toBe("");
    expect(tokenFor("https://other.example", "entered", saved)).toBe("entered");
  });
});

describe("requests of other sites", () => {
  let server: Server;
  let port = 0;

  beforeAll(async () => {
    const app = express();
    app.use(security(parseHosts("tools.example.com")));
    app.all("/{*path}", (_req, res) => void res.json({ ok: true }));
    await new Promise<void>((resolve) => (server = app.listen(0, "127.0.0.1", () => resolve())));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.close();
  });

  const send = (method: string, headers: Record<string, string>, path = "/api/config") =>
    new Promise<number>((resolve, reject) => {
      request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on("error", reject)
        .end();
    });

  it("answers only under known hosts", async () => {
    expect(await send("GET", { host: "localhost:8080" })).toBe(200);
    expect(await send("GET", { host: "192.168.1.5:8080" })).toBe(200);
    expect(await send("GET", { host: "tools.example.com" })).toBe(200);
    expect(await send("GET", { host: "rebind.evil.example" })).toBe(403);
    expect(await send("GET", { host: "aux-utils:8080" }, "/api/health")).toBe(200);
    expect(hostAllowed("[::1]:8080", new Set())).toBe(true);
    expect(hostAllowed("127.0.0.1.evil.example", new Set())).toBe(false);
    expect(hostAllowed(undefined, new Set())).toBe(false);
    expect(hostAllowed("any.example", parseHosts("*"))).toBe(true);
  });

  it("refuses changes asked for by another site", async () => {
    const host = "localhost:8080";
    expect(await send("POST", { host })).toBe(200);
    expect(await send("POST", { host, origin: "http://localhost:8080" })).toBe(200);
    expect(await send("POST", { host, "sec-fetch-site": "same-origin", origin: "http://localhost:5173" })).toBe(200);
    expect(await send("POST", { host, origin: "https://evil.example" })).toBe(403);
    expect(await send("DELETE", { host, "sec-fetch-site": "cross-site" })).toBe(403);
    // A report opened in the sandbox has no origin.
    expect(await send("POST", { host, origin: "null" })).toBe(403);
  });
});

describe("content of Allure TestOps", () => {
  it("keeps only safe HTML of descriptions", () => {
    const clean = (html: string) => sanitizeHtml(html, "https://t.example");
    // Each of these got through a filter made of regular expressions.
    expect(clean("<img/onerror=alert(1) src=x>")).not.toContain("onerror");
    expect(clean("<a href=javascript:alert(1)>x</a>")).not.toContain("javascript");
    expect(clean('<a href="java&#115;cript:alert(1)">x</a>')).not.toMatch(/script/);
    expect(clean("<scr<script></script>ipt>alert(1)</script>")).not.toContain("<script");
    expect(clean('<svg><animate onbegin="alert(1)"></svg>')).not.toMatch(/svg|onbegin/);
    expect(clean('<p><strong>b</strong> <img src="/api/rs/a.png"></p>')).toBe('<p><strong>b</strong> <img src="https://t.example/api/rs/a.png" /></p>');
  });

  it("lets only the script of the document run", () => {
    const html = documentStart({ id: 1, name: "L", projectId: 1 }, "https://t.example") + documentEnd();
    expect(html).toMatch(/Content-Security-Policy" content="default-src 'none'; script-src 'sha256-[^']+'/);
  });

  it("does not let a CSV cell start a formula", () => {
    expect(csvCell('=HYPERLINK("http://evil.example")')).toBe(`"'=HYPERLINK(""http://evil.example"")"`);
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell(-3)).toBe("-3");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell("Login works")).toBe("Login works");
  });
});
