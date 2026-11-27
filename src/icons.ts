import favicon from "../plugin/assets/favicon.png";
import icon from "../plugin/assets/icon.png";

export const ICON_PATH = "/icon.png";

// The plugin's icon, served by the Worker so clients that read the MCP
// server's icons or the site's favicon show the same picture.
export function iconResponse(pathname: string): Response | undefined {
  const bytes = pathname === ICON_PATH ? icon : pathname === "/favicon.ico" || pathname === "/favicon.png" ? favicon : undefined;
  if (!bytes) return undefined;
  return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
}
