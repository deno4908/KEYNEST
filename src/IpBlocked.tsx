import { useEffect } from "react";
import { ipBlockedPage } from "../shared/ip-blocked-page.js";
import type { IpBlock } from "./ip-access";

export function IpBlocked({ block }: { block: IpBlock }) {
  useEffect(() => {
    const before = document.title;
    document.title = "Kết nối đã bị chặn · KEYNEST";
    return () => {
      document.title = before;
    };
  }, []);
  // Markup comes from our shared renderer. It accepts only a validated timestamp.
  return (
    <div
      dangerouslySetInnerHTML={{ __html: ipBlockedPage(block.expires_at) }}
    />
  );
}
