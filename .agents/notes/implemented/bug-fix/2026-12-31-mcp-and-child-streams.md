# Agent Note: Child process streams and MCP request lifetime

Status: implemented

## Problem

A server waiting for its log write to finish could never send a reply when stderr filled. Splitting a multibyte character across stdout writes corrupted otherwise valid JSON. A shared cancellation signal kept callbacks for completed calls. HTTP JSON also accepted another request's response.

## Decision

MCP drains stderr and decodes stdout as a continuous UTF-8 stream. Both CLI readers use the same decoding rule for each pipe. Each stdio request removes its listener on settlement. HTTP JSON requires the same normalized ID and result or error fields as the event stream.

## Alternatives considered

Collecting all bytes until exit simplifies decoding but prevents a long-lived server from replying during its lifetime. A one-shot abort listener handles cancellation but stays attached after success.

## Consequences

MCP diagnostics are discarded without accumulating them in memory. A foreign JSON reply fails the request immediately because a single JSON body cannot supply a later matching event.

## Testing

`packages/coding-agent/test/mcp-lite-transport.test.ts` exercises 4 MiB of diagnostics, split characters, listener counts and mismatched IDs. `packages/coding-agent/test/subagent-cli-output.test.ts` covers fragmented CLI output.
