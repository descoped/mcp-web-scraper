/**
 * Integration tests for simultaneous SSE clients on GET /mcp
 */

import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {createServer, type AddressInfo} from 'node:net';
import {PlaywrightMCPServer} from '@/server.js';
import type {ConnectionManager} from '@/core/connectionManager.js';
import type {SSEServerTransport} from '@modelcontextprotocol/sdk/server/sse.js';

interface SseEvent {
    event: string;
    data: string;
}

interface ToolListAnswer {
    id: number;
    result: { tools: Array<{ name: string }> };
}

async function getFreePort(): Promise<number> {
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, resolve));
    const {port} = probe.address() as AddressInfo;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

/** A client that collects the events of its own stream */
class SseClient {
    readonly events: SseEvent[] = [];
    private readonly controller = new AbortController();

    async open(url: string): Promise<void> {
        const response = await fetch(url, {signal: this.controller.signal});
        expect(response.status).toBe(200);
        void this.read(response);
    }

    close(): void {
        this.controller.abort();
    }

    messages(): ToolListAnswer[] {
        return this.events.filter(e => e.event === 'message').map(e => JSON.parse(e.data));
    }

    private async read(response: Response): Promise<void> {
        let buffer = '';
        try {
            for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
                buffer += chunk;
                const blocks = buffer.split('\n\n');
                buffer = blocks.pop()!;
                for (const block of blocks) {
                    const [event, data] = block.split('\n');
                    this.events.push({event: event.replace('event: ', ''), data: data.replace('data: ', '')});
                }
            }
        } catch {
            // The client closed its stream
        }
    }
}

describe('Simultaneous SSE clients', {timeout: 10000}, () => {
    let server: PlaywrightMCPServer;
    let baseUrl: string;
    let clients: SseClient[];

    const connections = () => (server as unknown as { connectionManager: ConnectionManager }).connectionManager;

    async function openClient(): Promise<SseClient> {
        const client = new SseClient();
        clients.push(client);
        await client.open(`${baseUrl}/mcp`);
        await expect.poll(() => client.events[0]?.event).toBe('endpoint');
        return client;
    }

    /** The server side of the stream that belongs to this client */
    function transportOf(client: SseClient): SSEServerTransport {
        const sessionId = new URL(client.events[0].data, baseUrl).searchParams.get('sessionId');
        return connections().getAllConnections()
            .map(connection => connection.getTransport() as SSEServerTransport)
            .find(transport => transport.sessionId === sessionId)!;
    }

    beforeEach(async () => {
        const port = await getFreePort();
        baseUrl = `http://127.0.0.1:${port}`;
        clients = [];
        server = new PlaywrightMCPServer({port, browserPoolSize: 1});
        await server.start();
    });

    afterEach(async () => {
        clients.forEach(client => client.close());
        await server.stop();
    });

    it('should serve two clients at the same time', async () => {
        const first = await openClient();
        const second = await openClient();
        const toolNames = server.toolRegistry.getToolNames();

        // Each client asks over its own connection and gets its own answer
        await transportOf(first).handleMessage({jsonrpc: '2.0', id: 1, method: 'tools/list'});
        await transportOf(second).handleMessage({jsonrpc: '2.0', id: 2, method: 'tools/list'});

        await expect.poll(() => first.messages().length).toBe(1);
        await expect.poll(() => second.messages().length).toBe(1);
        expect(first.messages()[0].id).toBe(1);
        expect(second.messages()[0].id).toBe(2);
        for (const client of [first, second]) {
            expect(client.messages()[0].result.tools.map(tool => tool.name)).toEqual(toolNames);
        }

        // The documented way for a request, with both streams open
        const response = await fetch(`${baseUrl}/mcp-request`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({jsonrpc: '2.0', id: 3, method: 'tools/list'})
        });
        expect((await response.json()).result.tools).toHaveLength(toolNames.length);
        expect(server.getStats().isShuttingDown).toBe(false);
    });

    it('should send a broadcast once to each client', async () => {
        const first = await openClient();
        const second = await openClient();

        await connections().broadcastNotification({
            method: 'notifications/progress',
            params: {progressToken: 'token', progress: 50, total: 100}
        });

        await expect.poll(() => first.messages().length).toBe(1);
        await expect.poll(() => second.messages().length).toBe(1);
    });

    it('should keep the other client when one disconnects', async () => {
        const first = await openClient();
        const second = await openClient();

        first.close();
        await expect.poll(() => connections().getAllConnections().length).toBe(1);

        await transportOf(second).handleMessage({jsonrpc: '2.0', id: 1, method: 'tools/list'});
        await expect.poll(() => second.messages().length).toBe(1);

        await openClient();
        expect(connections().getAllConnections()).toHaveLength(2);
        expect(server.getStats().isShuttingDown).toBe(false);
    });
});
