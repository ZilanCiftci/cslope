import { StrictMode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { Analytics } from "@vercel/analytics/react";
import { ThemeProvider } from "@/components/theme-provider";
import { App } from "./App";
import "./index.css";

const app = (
  <StrictMode>
    <ThemeProvider defaultTheme="system">
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </ThemeProvider>
    {/* Visitor and page view counts, without cookies. The script and its
        requests are on the site's own origin (/_vercel/insights), so the
        Content-Security-Policy needs no exception. Not in development,
        where the package would load a debug script from another host. */}
    {import.meta.env.PROD && <Analytics />}
  </StrictMode>
);

// Pages are pre-rendered at build time (scripts/prerender.ts) and hydrated
// here; the development server serves an empty root.
const root = document.getElementById("root")!;
if (root.hasChildNodes()) hydrateRoot(root, app);
else createRoot(root).render(app);
