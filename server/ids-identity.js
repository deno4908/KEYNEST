import {isIP} from 'node:net';

export const canonicalIp = value => {
  if (typeof value !== 'string') return null;
  const normalized = value.startsWith('::ffff:') && isIP(value.slice(7)) === 4 ? value.slice(7) : value;
  if (!isIP(normalized) || normalized.includes('%')) return null;
  if (!normalized.includes(':')) return normalized;
  const compressed = new URL(`http://[${normalized}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(compressed);
  if (!mapped) return compressed;
  const high=parseInt(mapped[1],16),low=parseInt(mapped[2],16);
  return `${high>>8}.${high&255}.${low>>8}.${low&255}`;
};

export function parseIdsExemptIps(value='') {
  const entries=value.split(',').map(ip=>ip.trim()).filter(Boolean);
  if(entries.length>16 || entries.some(ip=>!canonicalIp(ip))) throw new Error('IDS_EXEMPT_IPS requires at most 16 valid host addresses.');
  return [...new Set(entries.map(canonicalIp))];
}

export function isIdsExempt(address, addresses=[]) {
  const ip=canonicalIp(address);
  return !!ip && addresses.includes(ip);
}
