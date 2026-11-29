import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { registerFonts } from "./lib/fonts.ts";
import { installKeyboardInstant } from "./lib/motion.ts";

registerFonts();
installKeyboardInstant();

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
