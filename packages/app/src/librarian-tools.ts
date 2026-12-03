import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { type LibrarianToolSource, setLibrarianToolSource } from '@silo/core/ai-credential';
import { createSiloMcpServer } from '@silo/mcp-server';
export async function registerLibrarianTools() {
  const server = createSiloMcpServer();
  const client = new Client({ name: 'silo-librarian', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  // This connection's tool definitions are fixed when its in-memory server starts.
  const loadCatalog = async () =>
    (await client.listTools()).tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema,
    }));
  let catalog: ReturnType<typeof loadCatalog> | undefined;
  const source: LibrarianToolSource = {
    list: async () => {
      catalog ??= loadCatalog().catch((error: unknown) => {
        catalog = undefined;
        throw error;
      });
      return structuredClone(await catalog);
    },
    call: async (name, args, signal) => {
      const result = await client.callTool(
        { name, arguments: args },
        undefined,
        signal ? { signal } : undefined,
      );
      const content = Array.isArray(result.content) ? result.content : [];
      return {
        text: content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n'),
        ...(result.structuredContent === undefined ? {} : { structured: result.structuredContent }),
        isError: result.isError === true,
      };
    },
  };
  setLibrarianToolSource(source);
  return {
    source,
    close: async () => {
      catalog = undefined;
      setLibrarianToolSource(undefined);
      await client.close();
      await server.close();
    },
  };
}
