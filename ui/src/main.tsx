import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import Tabs from "./Tabs";
import { AppErrorFallback, ErrorBoundary } from "./ErrorBoundary";
import "./styles.css";
import { initTheme } from "./theme";

initTheme();

// Production only: the service worker keeps the app shell available when the server is unreachable.
if (import.meta.env.PROD && "serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary name="app" fallback={AppErrorFallback}>
      <Tabs />
    </ErrorBoundary>
  </StrictMode>,
);
