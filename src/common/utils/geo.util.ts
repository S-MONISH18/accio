export interface GeoPoint {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371.0;

/**
 * Great-circle distance between two WGS-84 coordinates in kilometers.
 */
export function haversineDistanceKm(a: GeoPoint, b: GeoPoint): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_RADIUS_KM * c;
}

/**
 * Exponential moving average smoothing for noisy GPS pings.
 * Higher alpha weights the newest reading more heavily (0 < alpha <= 1).
 */
export function smoothCoordinates(
  previous: GeoPoint | null,
  current: GeoPoint,
  alpha = 0.7,
): GeoPoint {
  if (!previous) {
    return current;
  }
  const clampedAlpha = Math.min(1, Math.max(0.05, alpha));
  return {
    lat: roundCoord(clampedAlpha * current.lat + (1 - clampedAlpha) * previous.lat),
    lng: roundCoord(clampedAlpha * current.lng + (1 - clampedAlpha) * previous.lng),
  };
}

export function roundCoord(val: number): number {
  return Math.round(val * 1e6) / 1e6;
}

export interface EtaCalculation {
  available: boolean;
  distanceKm: number | null;
  etaMinutes: number | null;
  etaSeconds: number | null;
  reason?: string;
}

/**
 * Calculate ETA in minutes/seconds using distance and average speed.
 * Uses a minimum 1-minute floor when rider is not yet at the destination.
 */
export function calculateEta(
  from: GeoPoint | null,
  to: GeoPoint,
  avgSpeedKmh = 25,
  isStale = false,
): EtaCalculation {
  if (!from) {
    return {
      available: false,
      distanceKm: null,
      etaMinutes: null,
      etaSeconds: null,
      reason: 'Rider location is unavailable.',
    };
  }
  if (isStale) {
    return {
      available: false,
      distanceKm: null,
      etaMinutes: null,
      etaSeconds: null,
      reason: 'Rider location is stale.',
    };
  }
  const safeSpeed = avgSpeedKmh > 0 ? avgSpeedKmh : 25;
  const distanceKm = haversineDistanceKm(from, to);
  const roundedDistance = Math.round(distanceKm * 100) / 100;

  if (distanceKm < 0.05) {
    return {
      available: true,
      distanceKm: roundedDistance,
      etaMinutes: 0,
      etaSeconds: 0,
    };
  }

  const rawSeconds = Math.ceil((distanceKm / safeSpeed) * 3600);
  const etaMinutes = Math.max(1, Math.ceil(rawSeconds / 60));

  return {
    available: true,
    distanceKm: roundedDistance,
    etaMinutes,
    etaSeconds: rawSeconds,
  };
}
