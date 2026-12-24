import { env, exports } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { CARD_URI, cardHtml, OLD_CARD_URIS } from "../src/card";
import { createServer } from "../src/mcp";
import { startSession } from "../src/signin";

const base = new URL(env.MCP_RESOURCE).origin;

async function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

describe("tool annotations", () => {
  it("state all three hints on every tool, so clients know which ones need approval", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint, tool.name).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint, tool.name).toBe("boolean");
    }
  });

  it("let only confirm_ tools change anything, and keep them out of the model's reach", async () => {
    const { tools } = await (await connect()).listTools();
    const writes = tools.filter((tool) => tool.annotations?.readOnlyHint === false).map((tool) => tool.name).sort();
    expect(writes).toEqual(["confirm_draft", "confirm_organize", "confirm_send", "confirm_unsubscribe"]);
    const cardOnly = (name: string) => name.startsWith("confirm_") || name === "cancel_action" || name === "action_status";
    expect(tools.filter((t) => cardOnly(t.name)).length).toBe(6);
    for (const tool of tools.filter((t) => cardOnly(t.name))) {
      expect(tool._meta?.ui, tool.name).toEqual({ visibility: ["app"] });
      expect(tool._meta?.["ui/resourceUri"]).toBeUndefined();
    }
    // A client opens a card for every call of a tool that has one, so only decisions have it.
    const withCard = tools.filter((t) => (t._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri === CARD_URI).map((t) => t.name);
    expect(withCard).toEqual(tools.map((t) => t.name).filter((name) => name.startsWith("prepare_")));
  });

  it("offer one tool for everything a triage changes", async () => {
    const { tools } = await (await connect()).listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("prepare_organize");
    for (const gone of ["prepare_move", "prepare_mark", "prepare_label"]) expect(names).not.toContain(gone);
  });
});

describe("confirmation card", () => {
  it("never turns e-mail text into markup and loads script only from this Worker", () => {
    const html = cardHtml("https://mail.example.com");
    expect(html).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    const imports = [...html.matchAll(/import .* from "([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["https://mail.example.com/ui/mcp-app.js"]);
  });

  it("is served with a CSP limited to this Worker", async () => {
    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources).toContainEqual(expect.objectContaining({ uri: CARD_URI, mimeType: "text/html;profile=mcp-app" }));
    const resource = await client.readResource({ uri: CARD_URI });
    for (const uri of OLD_CARD_URIS) {
      expect((await client.readResource({ uri })).contents[0], uri).toMatchObject({ text: cardHtml(base) });
    }
    expect(resource.contents[0]).toMatchObject({ text: cardHtml(base) });
    expect(resources.find((r) => r.uri === CARD_URI)?._meta?.ui).toEqual(resource.contents[0]?._meta?.ui);
    const content = resource.contents[0] as { mimeType: string; _meta?: { ui?: { csp?: unknown } } };
    expect(content.mimeType).toBe("text/html;profile=mcp-app");
    expect(content._meta?.ui?.csp).toEqual({ resourceDomains: [base, "https://assets.claude.ai"], connectDomains: [] });
  });
});

describe("HTTP surface", () => {
  it("asks for a token on /mcp", async () => {
    const response = await exports.default.fetch(`${base}/mcp`, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });

  it("refuses to approve a connection without the owner signed in", async () => {
    const body = new URLSearchParams({ handle: "h", decision: "approve" });
    const response = await exports.default.fetch(`${base}/authorize`, { method: "POST", body });
    expect(response.status).toBe(403);
  });

  it("refuses clients that would send a code anywhere outside claude.ai, chatgpt.com or localhost", async () => {
    const register = await exports.default.fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "evil", redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }),
    });
    const { client_id } = (await register.json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: "https://evil.example/cb", state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", resource: env.MCP_RESOURCE,
    });
    const response = await exports.default.fetch(`${base}/authorize?${query}`, { headers: { Cookie: (await startSession(env)).split(";")[0]! } });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("evil.example");
  });

  it("serves the card's script to sandboxed frames", async () => {
    const response = await exports.default.fetch(`${base}/ui/mcp-app.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await response.text()).toContain("as App}");
  });
});

describe("plugin identity", () => {
  it("serves the plugin icon and favicon, and declares the icon in the server info", async () => {
    for (const path of ["/icon.png", "/favicon.ico"]) {
      const response = await exports.default.fetch(`${base}${path}`);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(new Uint8Array(await response.arrayBuffer()).slice(1, 4)).toEqual(new TextEncoder().encode("PNG"));
    }
    const info = (await connect()).getServerVersion();
    expect(info?.icons).toEqual([expect.objectContaining({ src: expect.stringMatching(/^data:image\/png;base64,/) }), { src: `${base}/icon.png`, mimeType: "image/png", sizes: ["256x256"] }]);
  });

  it("marks sending as destructive, since a sent message cannot be taken back", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.find((t) => t.name === "confirm_send")?.annotations?.destructiveHint).toBe(true);
  });
});
