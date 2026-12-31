# Agent Note: Child process streams and MCP request lifetime

Status: implemented

## Problem

A server waiting for its log write to finish could never send a reply when stderr filled. Splitting a multibyte character across stdout writes corrupted otherwise valid JSON. A shared cancellation signal kept callbacks for completed calls. HTTP JSON also accepted another request's response.

RPC callers could see success after a rejected command or startup interrupted by a signal. Stopping the reader left outstanding requests waiting for a timeout. A throwing subscriber could hide the settlement event from later subscribers. MCP advertised servers before discovery and after process exit. A stalled HTTP exchange or a repeating cursor blocked discovery of subsequent servers.

## Decision

MCP drains stderr and decodes stdout as a continuous UTF-8 stream. Both CLI readers use the same decoding rule for each pipe. Each stdio request removes its listener on settlement. HTTP JSON requires the same normalized ID and result or error fields as the event stream.

RPC rejects errors at response dispatch, including commands without return data. Stop rejects pending requests before detaching the reader. Each event listener runs inside its own error boundary.

MCP callers share one initialization promise. The registry reports readiness after tool registration. Pipe errors and child exits reject pending calls and invalidate the client. Each HTTP deadline covers the response body as well as the headers. Discovery remembers cursors for one listing.

## Alternatives considered

Collecting all bytes until exit simplifies decoding but prevents a long-lived server from replying during its lifetime. A one-shot abort listener handles cancellation but stays attached after success.

Checking errors only in RPC data extraction leaves commands without return data unchecked. Comparing only adjacent cursors misses cycles spanning several pages.

## Consequences

MCP diagnostics are discarded without accumulating them in memory. A foreign JSON reply fails the request immediately because a single JSON body cannot supply a later matching event.

HTTP calls now share the 120-second stdio request budget. Each page gets its own deadline, so a slow listing can still take longer overall. A disconnected client needs a new instance to connect again.

## Testing

`packages/coding-agent/test/mcp-lite-transport.test.ts` exercises 4 MiB of diagnostics, split characters, listener counts and mismatched IDs. `packages/coding-agent/test/subagent-cli-output.test.ts` covers fragmented CLI output.

`packages/coding-agent/test/client-lifecycle.test.ts` checks RPC errors, event delivery and shutdown, MCP discovery, shared startup, broken pipes, process exit, cyclic cursors and HTTP timeout using simulated children and requests.
