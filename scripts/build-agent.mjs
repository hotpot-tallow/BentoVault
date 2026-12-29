import path from 'node:path';
import * as esbuild from 'esbuild';

const root = process.cwd();

const shared = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  alias: {
    '@': path.join(root, 'src'),
  },
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
};

await Promise.all([
  esbuild.build({
    ...shared,
    entryPoints: [path.join(root, 'src/agent/mcpServer.ts')],
    outfile: path.join(root, 'dist-agent/mcp.mjs'),
  }),
  esbuild.build({
    ...shared,
    entryPoints: [path.join(root, 'src/agent/cli.ts')],
    outfile: path.join(root, 'dist-agent/cli.mjs'),
  }),
]);

console.log('Built dist-agent/mcp.mjs and dist-agent/cli.mjs');
