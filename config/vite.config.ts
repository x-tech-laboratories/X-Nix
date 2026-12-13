// The page for a browser, from X-App's preset, with React in a chunk of its own, which changes far less often than
// the app and so stays cached across X-Nix releases.

import { defineConfig } from "vite";
import { web_vite_config } from "@x-tech-laboratories/x-app/config/vite";

const preset = web_vite_config({ port: 7720 });

export default defineConfig({
  ...preset,
  build: {
    ...preset.build,
    rolldownOptions: { output: { codeSplitting: { groups: [{ name: "react", test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ }] } } },
  },
});
