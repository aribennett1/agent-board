import { useEffect } from "react";
import { bannerText, useOffline } from "./offline";

// Fixed over the top of the page; while it shows, the page gets a top offset so it never covers the header.
export function OfflineBanner() {
  const { offline, lastGood } = useOffline();
  useEffect(() => {
    document.body.classList.toggle("has-offline-banner", offline);
    return () => document.body.classList.remove("has-offline-banner");
  }, [offline]);
  if (!offline) return null;
  return (
    <div className="offline-banner" role="alert">
      <span>{bannerText(lastGood)}</span>
    </div>
  );
}
