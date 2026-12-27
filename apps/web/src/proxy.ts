/**
 * In front of every page (#527): only this computer's names are answered. A web page can point a name of its own at
 * 127.0.0.1 and read local pages as if they were its own; the settings page shows the LLM address, for example. Unlike
 * the API, a page may be opened by a link on another site. `/v1` has the stricter rule of `proxyApiRequest`.
 */
import { isLocalHost } from "@vigil/api-types";

export function proxy(request: Request): Response | undefined {
  if (isLocalHost(request.headers, request.url)) return undefined;
  return new Response("Vigil yalnızca http://127.0.0.1 veya http://localhost adresinden açılır.\n", {
    status: 403,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
