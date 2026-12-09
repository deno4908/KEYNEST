export type IpBlock = { expires_at: string | null };
let current: IpBlock | null = null;
export const currentIpBlock = () => current;
export function receiveIpBlock(body: unknown) {
  if (
    !body ||
    typeof body !== "object" ||
    !("code" in body) ||
    body.code !== "IP_BANNED"
  )
    return false;
  const until =
    "expires_at" in body &&
    typeof body.expires_at === "string" &&
    Number.isFinite(Date.parse(body.expires_at))
      ? body.expires_at
      : null;
  current = { expires_at: until };
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event("keynest:ip-blocked"));
  return true;
}
