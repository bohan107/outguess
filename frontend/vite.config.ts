import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Cross-origin isolation lets the FHE WASM use threads (faster encryption).
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  // Relative asset paths, so the same build works at a domain root (Vercel) and under /outguess/ (GitHub Pages).
  base: "./",
  plugins: [react()],
  server: { headers: isolation },
  preview: { headers: isolation },
  worker: { format: "es" },
  build: { target: "es2022" },
});
