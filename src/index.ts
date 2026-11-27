import { env } from "cloudflare:workers";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { type AuthEnv, defaultHandler } from "./auth";
import { createServer } from "./mcp";

export { Mailbox } from "./mailbox";

const mcpHandler = createMcpHandler(createServer);

export default new OAuthProvider<AuthEnv>({
  apiRoute: "/mcp",
  apiHandler: { fetch: (request: Request, env: Env, ctx: ExecutionContext) => mcpHandler(request, env, ctx) },
  defaultHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: ["offline_access"],
  // A connection lives while it is used: each refresh extends it by 90 days.
  refreshTokenTTL: 90 * 24 * 3600,
  refreshTokenIdleTTL: 90 * 24 * 3600,
  resourceMetadata: { resource: env.MCP_RESOURCE },
});
