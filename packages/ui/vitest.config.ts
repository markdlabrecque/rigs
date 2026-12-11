import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Vite cannot import `.html`; Bun does it natively. In tests, stand in a static response for the page.
export default defineConfig({
  plugins: [
    {
      name: 'html-as-response',
      transform: (_code, id) =>
        id.endsWith('.html')
          ? {
              code: `export default new Response(${JSON.stringify(readFileSync(id, 'utf8'))}, { headers: { 'content-type': 'text/html' } });`,
              map: null,
            }
          : undefined,
    },
  ],
});
