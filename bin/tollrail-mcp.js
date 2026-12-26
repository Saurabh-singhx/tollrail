#!/usr/bin/env node
// Tollrail MCP v2 Stdio executable: node bin/tollrail-mcp.js
// All diagnostic output goes strictly to stderr so stdout carries pure JSON-RPC frames.

import { startMcpStdio } from '../src/mcp_server.js';

startMcpStdio();
