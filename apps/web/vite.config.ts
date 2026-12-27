import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [sveltekit()],
  // Never inline assets as data: URIs; the CSP allows fonts and images from 'self' only.
  build: { assetsInlineLimit: 0 }, server: { port: 3000, strictPort: true },
  // adapter-node's server bundle otherwise leaves CommonJS deps as external `import`s the runtime
  // image can't resolve (it ships no node_modules, by design — see apps/web/Dockerfile): bundle
  // them into the server chunk instead of externalizing them.
  ssr: { noExternal: ["qrcode"] } });
