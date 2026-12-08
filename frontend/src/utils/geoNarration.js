// Geo narration helpers for the chatbot's proximity voice guide.
// Pure functions so the trigger rules can be unit-tested without a browser.

// Announce when the visitor is within this many metres of a POI.
export const NARRATION_RADIUS_M = 500;
// Never re-announce the same POI sooner than this, even after leaving and
// coming back — stops the guide repeating itself while someone walks around.
export const NARRATION_COOLDOWN_MS = 5 * 60 * 1000;

const toRad = (degrees) => (degrees * Math.PI) / 180;

// Number(null) and Number('') are both 0, which would silently turn a missing
// coordinate into a point off the coast of Africa — treat those as missing.
const asNumber = (value) =>
  (value === null || value === undefined || value === '' || typeof value === 'boolean' ? NaN : Number(value));

// Great-circle distance in kilometres between { latitude, longitude } pairs.
export const haversineKm = (from, to) => {
  const lat1 = asNumber(from?.latitude);
  const lon1 = asNumber(from?.longitude);
  const lat2 = asNumber(to?.latitude);
  const lon2 = asNumber(to?.longitude);
  if (![lat1, lon1, lat2, lon2].every(Number.isFinite)) return Infinity;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

// Nearest POI inside the radius, or null. POIs without usable coordinates are
// skipped instead of poisoning the whole list.
export const nearestPoi = (pois, coords, radiusM = NARRATION_RADIUS_M) => {
  if (!Array.isArray(pois) || !coords) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const poi of pois) {
    const latitude = asNumber(poi?.latitude);
    const longitude = asNumber(poi?.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    const distanceM = haversineKm(coords, { latitude, longitude }) * 1000;
    if (distanceM <= radiusM && distanceM < bestDistance) {
      best = poi;
      bestDistance = distanceM;
    }
  }
  return best;
};

// Zone state machine. Announces only on the outside → inside transition, stays
// quiet while the visitor remains inside, and respects the cooldown when they
// leave and come back. `state` is { insideId, lastAnnounced: { id, at } }.
export const evaluateZone = (state, poi, now = Date.now(), cooldownMs = NARRATION_COOLDOWN_MS) => {
  const current = state && typeof state === 'object'
    ? { insideId: state.insideId ?? null, lastAnnounced: state.lastAnnounced ?? null }
    : { insideId: null, lastAnnounced: null };
  if (!poi) return { state: { ...current, insideId: null }, announce: null };
  if (current.insideId === poi.id) return { state: current, announce: null };
  const last = current.lastAnnounced;
  const cooledDown = !last || last.id !== poi.id || now - last.at >= cooldownMs;
  return {
    state: {
      insideId: poi.id,
      lastAnnounced: cooledDown ? { id: poi.id, at: now } : last
    },
    announce: cooledDown ? poi : null
  };
};

// Fills the spoken/chat template: "You are now near {name}. {info}".
// Falls back to the location line when the attraction has no description.
export const renderGeoAnnouncement = (template, poi) =>
  String(template ?? '')
    .replace('{name}', poi?.name ?? '')
    .replace('{info}', poi?.description || poi?.location || '');
