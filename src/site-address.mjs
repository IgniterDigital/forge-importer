/** Checking that a website address is public before the importer opens it. */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** A private, local or reserved address: never opened for a website copy. */
function privateAddress(ip) {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === "::1" || v === "::" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v)) return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? privateAddress(mapped[1]) : false;
  }
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

/** "acme.com" or "https://acme.com/x" → "https://acme.com", if it's a public website. */
export async function publicSite(raw) {
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || !u.hostname.includes(".")) return null;
  if (u.port && u.port !== "443" && u.port !== "80") return null;
  try {
    const ips = await lookup(u.hostname, { all: true });
    if (!ips.length || ips.some((x) => privateAddress(x.address))) return null;
  } catch {
    return null;
  }
  return u.origin;
}
