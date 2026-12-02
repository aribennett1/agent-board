import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// Mock-up harness only (ui/mockups). Builds a static page to a temp dir; never served by the board.
export default defineConfig({ root: "mockups", base: "./", plugins: [react()], server: { fs: { allow: [".."] } }, build: { outDir: process.env.MOCK_OUT || "/tmp/gate-mock-dist", emptyOutDir: true } });
