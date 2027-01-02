// What Codex starts. `npm run build:codex` bundles it with everything else into server.cjs.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { version } from "./.codex-plugin/plugin.json";

const { BB_THREAD_ID, CODEX_MCP_NODE_PATH } = process.env;
// bb's Codex threads load the user's Codex plugins too. There Ideal Buzz for bb has these tools, under its own identity.
// The app sets the second variable. It can have the first one too, when something in bb has opened it.
if (BB_THREAD_ID && !CODEX_MCP_NODE_PATH && process.argv[2] !== "setup")
  void new McpServer({ name: "ideal-buzz", version }).connect(new StdioServerTransport());
else void import("./server.js");
