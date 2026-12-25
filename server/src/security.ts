/**
 * The application has no login and acts with the saved API token, so a web
 * page opened in the same browser must not be able to use it.
 */
import type { NextFunction, Request, Response } from "express";
import { isIP } from "node:net";

/** The application itself: its own scripts only, and never inside a frame of another page. */
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Generated reports carry content of Allure TestOps and scripts of their own.
 * Opened from here they run in a sandbox with an origin of its own, out of
 * reach of the API of the application.
 */
export const REPORT_CSP = "sandbox allow-scripts allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads; frame-ancestors 'none'";

/** Host names from ALLOWED_HOSTS, comma separated; `*` allows any. */
export function parseHosts(value: string | undefined): Set<string> {
  return new Set((value ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean));
}

/**
 * Whether the application answers under this Host header. A page that points
 * its own domain at this machine (DNS rebinding) comes with that domain, so
 * only localhost, plain IP addresses and names allowed explicitly pass.
 */
export function hostAllowed(header: string | undefined, allowed: Set<string>): boolean {
  if (allowed.has("*")) return true;
  let name: string;
  try {
    name = new URL(`http://${header}`).hostname.toLowerCase();
  } catch {
    return false;
  }
  return name === "localhost" || name.endsWith(".localhost") || isIP(name.replace(/^\[|\]$/g, "")) !== 0 || allowed.has(name);
}

/** Whether a request comes from a page of the application itself, or from no page at all, such as curl. */
export function sameOrigin(headers: { host?: string; origin?: string; "sec-fetch-site"?: string }): boolean {
  const site = headers["sec-fetch-site"];
  if (site) return site === "same-origin" || site === "none";
  if (!headers.origin) return true;
  try {
    return new URL(headers.origin).host === headers.host;
  } catch {
    return false;
  }
}

export function security(allowed: Set<string>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.set({
      "Content-Security-Policy": APP_CSP,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
    });
    if (req.path !== "/api/health" && !hostAllowed(req.headers.host, allowed)) {
      res.status(403).json({ error: "This host name is not allowed; add it to ALLOWED_HOSTS of the application" });
      return;
    }
    const reads = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
    if (!reads && !sameOrigin(req.headers as Parameters<typeof sameOrigin>[0])) {
      res.status(403).json({ error: "Requests from other sites are not allowed" });
      return;
    }
    next();
  };
}
