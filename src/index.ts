#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { NsoClient, type Lang } from "./client.js";
import { loadIndex } from "./catalog.js";
import { createServer } from "./server.js";

const lang: Lang = process.env.NSO_LANG === "en" ? "en" : "mn";
const server = createServer(new NsoClient(), loadIndex(), lang);
await server.connect(new StdioServerTransport());
// stdout carries the MCP protocol; log only to stderr.
console.error(`nso1212-mcp ready (lang=${lang})`);
