import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import Tabs from "./Tabs";
import "./styles.css";

// Production only: the service worker keeps the app shell available when the server is unreachable.
if (import.meta.env.PROD && "serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Tabs />
  </StrictMode>,
);
