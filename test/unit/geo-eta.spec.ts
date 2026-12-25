import {
  calculateEta,
  haversineDistanceKm,
  smoothCoordinates,
} from '../../src/common/utils/geo.util';

describe('Geo & ETA Utilities', () => {
  test('calculates realistic Haversine distance in km', () => {
    // MG Road Bengaluru to Indiranagar (~5.1 km)
    const dist = haversineDistanceKm(
      { lat: 12.9716, lng: 77.5946 },
      { lat: 12.9784, lng: 77.6408 },
    );
    expect(dist).toBeGreaterThan(4.8);
    expect(dist).toBeLessThan(5.4);
  });

  test('smooths noisy GPS readings with EMA', () => {
    const prev = { lat: 12.97, lng: 77.59 };
    const next = { lat: 12.98, lng: 77.60 };
    const smoothed = smoothCoordinates(prev, next, 0.7);
    expect(smoothed.lat).toBeCloseTo(12.977, 5);
    expect(smoothed.lng).toBeCloseTo(77.597, 5);
  });

  test('returns explicit unavailable ETA when location is missing or stale', () => {
    const dest = { lat: 12.9784, lng: 77.6408 };
    const missing = calculateEta(null, dest, 25, false);
    expect(missing.available).toBe(false);
    expect(missing.etaMinutes).toBeNull();

    const stale = calculateEta({ lat: 12.9716, lng: 77.5946 }, dest, 25, true);
    expect(stale.available).toBe(false);
    expect(stale.reason).toContain('stale');
  });

  test('calculates ETA accurately from distance and speed', () => {
    const eta = calculateEta(
      { lat: 12.9716, lng: 77.5946 },
      { lat: 12.9784, lng: 77.6408 },
      25,
      false,
    );
    expect(eta.available).toBe(true);
    expect(eta.distanceKm).toBeGreaterThan(4.8);
    expect(eta.etaMinutes).toBeGreaterThanOrEqual(11);
    expect(eta.etaMinutes).toBeLessThanOrEqual(15);
  });

  test('returns 0 minute ETA when rider has arrived at destination', () => {
    const eta = calculateEta(
      { lat: 12.9716, lng: 77.5946 },
      { lat: 12.97165, lng: 77.59465 },
      25,
      false,
    );
    expect(eta.available).toBe(true);
    expect(eta.etaMinutes).toBe(0);
  });
});
