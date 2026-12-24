export function ledgerDescription(description: string) {
  const refund = /^Hoàn sản phẩm\s+(KN-[A-Z0-9-]+)\s+·\s+(.+)\s+·\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.exec(description.trim());
  return refund ? `${refund[1]} · ${refund[2].trim()}` : description;
}
