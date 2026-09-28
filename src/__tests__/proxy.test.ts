import { ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ENTRY = resolve(import.meta.dirname, "../../build/index.js");
const API_KEY = process.env.KAITO_API_KEY;
const MCP_URL =
  process.env.KAITO_MCP_URL ?? "https://bff.kaito.ai/api/mcp";

function shouldSkip(): boolean {
  return !API_KEY;
}

/** Send a JSON-RPC request over stdin and read the JSON-RPC response from stdout. */
function sendRequest(
  proc: ChildProcess,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      proc.stdout!.off("data", onData);
      proc.off("exit", onExit);
      reject(new Error("Timed out waiting for response"));
    }, 30_000);
    const onExit = (code: number | null) => {
      clearTimeout(timeout);
      proc.stdout!.off("data", onData);
      reject(new Error(`Proxy exited before responding (code ${code})`));
    };

    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString();
      // JSON-RPC messages are newline-delimited
      const lines = buffer.split("\n");
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.id === request.id) {
            clearTimeout(timeout);
            proc.stdout!.off("data", onData);
            proc.off("exit", onExit);
            resolve(parsed);
            return;
          }
        } catch {
          // incomplete JSON, keep buffering
        }
      }
      // Keep the last incomplete line in the buffer
      buffer = lines[lines.length - 1];
    };
    proc.stdout!.on("data", onData);
    proc.once("exit", onExit);
    proc.stdin!.write(JSON.stringify(request) + "\n");
  });
}

describe.skipIf(shouldSkip())("proxy integration", () => {
  let proc: ChildProcess;

  beforeEach(() => {
    proc = spawn("node", [ENTRY], {
      env: {
        ...process.env,
        KAITO_API_KEY: API_KEY,
        KAITO_MCP_URL: MCP_URL,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
  });

  afterEach(() => {
    proc?.kill("SIGTERM");
  });

  it("initializes and lists tools", async () => {
    // Initialize
    const initRes = await sendRequest(proc, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "0.1.0" },
      },
    });
    expect(initRes.result).toBeDefined();
    expect((initRes.result as any).serverInfo?.name).toBe("kaito");

    // Send initialized notification (required before requests)
    proc.stdin!.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );

    // Wait briefly for notification to be processed
    await new Promise((r) => setTimeout(r, 200));

    // List tools
    const toolsRes = await sendRequest(proc, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    expect(toolsRes.result).toBeDefined();
    const tools = (toolsRes.result as any).tools;
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);

    // Verify known tools exist
    const toolNames = tools.map((t: any) => t.name);
    const currentToolNames = [
      "kaito_entities",
      "kaito_search",
      "kaito_feeds",
      "kaito_narratives",
      "kaito_advanced_search",
      "kaito_tweet_engagement_info",
      "kaito_sentiment_entity",
      "kaito_engagement",
      "kaito_mentions",
      "kaito_mindshare_entity",
      "kaito_mindshare_entity_arena",
      "kaito_mindshare_entity_delta",
      "kaito_smart_following_market",
      "kaito_smart_followers",
      "kaito_smart_following",
      "kaito_mindshare_entity_by_account",
      "kaito_twitter_user_metadata",
      "kaito_events",
      "kaito_mindshare_narrative",
    ];
    currentToolNames.forEach((name) => {
      expect(toolNames).toContain(name);
    });

    const removedToolNames = [
      "kaito_get_twitter_user",
      "kaito_twitter_account_type",
      "kaito_twitter_official_account",
    ];
    removedToolNames.forEach((name) => {
      expect(toolNames).not.toContain(name);
    });
  });

  it("forwards tool calls to remote", async () => {
    // Initialize
    await sendRequest(proc, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "0.1.0" },
      },
    });
    proc.stdin!.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
    await new Promise((r) => setTimeout(r, 200));

    // Call kaito_entities (reference lookup)
    const entitiesRes = await sendRequest(proc, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "kaito_entities",
        arguments: {},
      },
    });
    expect(entitiesRes.result).toBeDefined();
    expect((entitiesRes.result as any).content).toBeDefined();

    // Call kaito_sentiment_entity (requires auth, exercises full proxy path)
    const sentimentRes = await sendRequest(proc, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "kaito_sentiment_entity",
        arguments: { token: "BTC" },
      },
    });
    expect(sentimentRes.result).toBeDefined();
    expect((sentimentRes.result as any).content).toBeDefined();
  });
});

describe("proxy prompt forwarding", () => {
  it("forwards prompts/list cursor and prompts/get arguments over stdio and HTTP", async () => {
    const received: Array<{ method: string; params: unknown }> = [];
    const createRemoteServer = () => {
      const server = new Server(
        { name: "mock-kaito", version: "0.1.0" },
        { capabilities: { prompts: {} } },
      );
      server.setRequestHandler(ListPromptsRequestSchema, (request) => {
        received.push({ method: request.method, params: request.params });
        return {
          prompts: [{
            name: "analyze_token",
            description: "Analyze a token",
            arguments: [{ name: "token", required: true }],
          }],
        };
      });
      server.setRequestHandler(GetPromptRequestSchema, (request) => {
        received.push({ method: request.method, params: request.params });
        return {
          description: "Analyze a token",
          messages: [{
            role: "user" as const,
            content: { type: "text" as const, text: `Analyze ${request.params.name}: ${request.params.arguments?.token}` },
          }],
        };
      });
      return server;
    };
    const httpServer = createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      void (async () => {
        const server = createRemoteServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        await transport.handleRequest(req, res);
        await server.close();
      })().catch(() => res.writeHead(500).end());
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", resolve);
    });
    const port = (httpServer.address() as AddressInfo).port;
    const proc = spawn("node", [ENTRY], {
      env: {
        ...process.env,
        KAITO_API_KEY: "test-key",
        KAITO_MCP_URL: `http://127.0.0.1:${port}/mcp`,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    try {
      const initRes = await sendRequest(proc, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "0.1.0" },
        },
      });
      expect(initRes.result).toMatchObject({
        capabilities: { prompts: {} },
      });
      proc.stdin!.write(
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
      );

      const listRes = await sendRequest(proc, {
        jsonrpc: "2.0",
        id: 2,
        method: "prompts/list",
        params: { cursor: "page-2" },
      });
      expect(listRes.result).toEqual({
        prompts: [{
          name: "analyze_token",
          description: "Analyze a token",
          arguments: [{ name: "token", required: true }],
        }],
      });

      const getRes = await sendRequest(proc, {
        jsonrpc: "2.0",
        id: 3,
        method: "prompts/get",
        params: { name: "analyze_token", arguments: { token: "BTC" } },
      });
      expect(getRes.result).toEqual({
        description: "Analyze a token",
        messages: [{
          role: "user",
          content: { type: "text", text: "Analyze analyze_token: BTC" },
        }],
      });
      expect(received).toEqual([
        { method: "prompts/list", params: { cursor: "page-2" } },
        { method: "prompts/get", params: { name: "analyze_token", arguments: { token: "BTC" } } },
      ]);
    } finally {
      proc.kill("SIGTERM");
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
