/**
 * Best-effort IP geolocation for the admin Audit Logs UI (Activity Stream /
 * Active Session Registry "Location" column).
 *
 * Uses the free ip-api.com JSON endpoint (no API key, generous free-tier
 * rate limit) with a short in-memory cache so repeated lookups of the same
 * admin's IP across many audit rows don't re-hit the network on every page
 * load. Geolocation is purely informational here - a lookup failure (rate
 * limit, offline, timeout) degrades to a null location rather than ever
 * blocking or failing the audit log response.
 */

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const LOOKUP_TIMEOUT_MS = 2500;
const cache = new Map(); // ip -> { expiresAt, location }

const PRIVATE_IP_RE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|::1$|fc00:|fe80:|0\.0\.0\.0$)/;

function firstForwardedIp(raw) {
  if (!raw) return raw;
  return String(raw).split(',')[0].trim();
}

async function lookupOne(ip) {
  if (!ip || PRIVATE_IP_RE.test(ip)) return null;

  const cached = cache.get(ip);
  if (cached && cached.expiresAt > Date.now()) return cached.location;

  let location = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
    const res = await fetch(
      `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,city,regionName,countryCode`,
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data && data.status === 'success') {
        location = {
          city: data.city || null,
          region: data.regionName || null,
          country: data.countryCode || null
        };
      }
    }
  } catch (_) {
    // Offline, rate-limited, or timed out - silently degrade.
  }
  cache.set(ip, { expiresAt: Date.now() + CACHE_TTL_MS, location });
  return location;
}

/**
 * Resolves a batch of (possibly repeated) IPs in parallel, deduped and
 * cached. Returns a Map<ip, {city, region, country} | null>.
 */
export async function resolveLocations(ips) {
  const unique = [...new Set((ips || []).map(firstForwardedIp).filter(Boolean))];
  const map = new Map();
  await Promise.all(unique.map(async (ip) => {
    map.set(ip, await lookupOne(ip));
  }));
  return map;
}

export function formatLocation(loc) {
  if (!loc || (!loc.city && !loc.region && !loc.country)) return null;
  return [loc.city, loc.region, loc.country].filter(Boolean).join(', ');
}

export function normalizeIpAddress(raw) {
  return firstForwardedIp(raw) || null;
}
