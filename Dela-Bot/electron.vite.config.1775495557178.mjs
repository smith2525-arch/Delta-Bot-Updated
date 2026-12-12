// electron.vite.config.ts
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import path from "path";
var __electron_vite_injected_dirname = "D:\\Delta-Bot";
var electron_vite_config_default = defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        "@": path.resolve(__electron_vite_injected_dirname, "./src"),
        "@api": path.resolve(__electron_vite_injected_dirname, "./src/api"),
        "@strategies": path.resolve(__electron_vite_injected_dirname, "./src/strategies"),
        "@types": path.resolve(__electron_vite_injected_dirname, "./src/types"),
        "@utils": path.resolve(__electron_vite_injected_dirname, "./src/utils")
      }
    },
    build: {
      outDir: "dist/main",
      emptyOutDir: true,
      rollupOptions: {
        input: path.resolve(__electron_vite_injected_dirname, "src/main/index.ts")
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: "dist/main",
      emptyOutDir: false,
      // must NOT wipe main/index.js already built above
      rollupOptions: {
        input: path.resolve(__electron_vite_injected_dirname, "src/main/preload.ts")
      }
    }
  },
  renderer: {
    root: path.resolve(__electron_vite_injected_dirname, "src/renderer"),
    build: {
      outDir: path.resolve(__electron_vite_injected_dirname, "dist/renderer"),
      rollupOptions: {
        input: path.resolve(__electron_vite_injected_dirname, "src/renderer/index.html")
      }
    },
    plugins: [react()],
    resolve: {
      alias: {
        "@": path.resolve(__electron_vite_injected_dirname, "./src"),
        "@types": path.resolve(__electron_vite_injected_dirname, "./src/types"),
        "@utils": path.resolve(__electron_vite_injected_dirname, "./src/utils"),
        "@components": path.resolve(__electron_vite_injected_dirname, "./src/renderer/components"),
        "@store": path.resolve(__electron_vite_injected_dirname, "./src/renderer/store")
      }
    }
  }
});
export {
  electron_vite_config_default as default
};
