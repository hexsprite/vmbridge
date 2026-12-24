// The bundle adds <style> tags at runtime (toasts, the canvas) and embeds its fonts as data: URLs. GitHub serves
// account avatars, and models.dev the logos of the AI providers OpenCode sessions use. Accounts posts a form to GitHub
// to make a GitHub App.
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://avatars.githubusercontent.com https://models.dev",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self' https://github.com",
  "frame-ancestors 'none'",
].join("; ");

export const securityHeaders: Record<string, string> = {
  "content-security-policy": contentSecurityPolicy,
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/**
 * For a VM's answers on the dashboard's address: a browser that opens one as a page gives it an origin of its own, with
 * no cookies or storage. Scripts still run there. It is T3's policy for the HTML it serves.
 */
export const vmSandbox = "sandbox allow-scripts allow-forms allow-popups allow-downloads";

/**
 * For the dashboard and its API: keeps other pages, such as one on another port of this host, from framing them. A
 * policy the response already has, such as a project logo's, stays beside the dashboard's, and browsers enforce both.
 */
export function withSecurityHeaders(response: Response): Response {
  // Copied as Headers, which keep every Set-Cookie, such as logout's two.
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders)) {
    if (name === "content-security-policy") headers.append(name, value);
    else headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
