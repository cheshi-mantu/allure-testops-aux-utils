/**
 * One CSV cell. Texts come from Allure TestOps, so anyone who can name a
 * launch or a test case writes them: a text a spreadsheet would run as a
 * formula gets an apostrophe in front.
 */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (typeof v === "string" && /^\s*[=+\-@]|^[\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
