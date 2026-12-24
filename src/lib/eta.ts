import type { City } from "@/lib/allergens";

export interface Coordinates {
  lat: number;
  lng: number;
}

export type LocationSource = "saved_address" | "city_centre";

export interface UserLocationInput {
  city: City;
  address_lat: number | null;
  address_lng: number | null;
}

export interface ResolvedLocation {
  coords: Coordinates;
  source: LocationSource;
  city: City;
}

export const EARTH_RADIUS_KM = 6371;
export const TRAVEL_MINUTES_PER_KM = 3;
export const TRAVEL_KM_PER_HOUR = 20;
export const ASSUMED_SPEED_LABEL = "3 min/km (20 km/h straight-line)";

/**
 * Documented city-centre reference points used when the user has no saved coordinates.
 */
export const CITY_CENTRES: Record<City, Coordinates> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

export interface EtaBreakdown {
  prep_minutes: number;
  distance_km: number;
  travel_minutes: number;
  eta_minutes: number;
  location_source: LocationSource;
  assumed_speed: string;
  travel_minutes_per_km: number;
}

export function haversineKm(from: Coordinates, to: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(to.lat - from.lat);
  const dLng = toRad(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(from.lat)) *
      Math.cos(toRad(to.lat)) *
      Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Converts straight-line distance in km to whole travel minutes at 3 min/km.
 * Rounds up with Math.ceil so max_eta hard filters do not underestimate delivery time.
 */
export function calculateTravelMinutes(distanceKm: number): number {
  if (distanceKm <= 0) return 0;
  return Math.ceil(distanceKm * TRAVEL_MINUTES_PER_KM);
}

/**
 * Resolves the ETA origin point for a restaurant in `restaurantCity`.
 * Uses saved user coordinates when both are present and match the restaurant's city;
 * otherwise falls back to the documented city-centre coordinate.
 */
export function resolveEtaLocation(
  userLocation: UserLocationInput | null | undefined,
  restaurantCity: City
): ResolvedLocation {
  if (
    userLocation &&
    userLocation.address_lat !== null &&
    userLocation.address_lng !== null &&
    userLocation.city === restaurantCity
  ) {
    return {
      coords: {
        lat: userLocation.address_lat,
        lng: userLocation.address_lng,
      },
      source: "saved_address",
      city: restaurantCity,
    };
  }

  return {
    coords: CITY_CENTRES[restaurantCity],
    source: "city_centre",
    city: restaurantCity,
  };
}

/**
 * Shared ETA calculator for both restaurants (using fastest dish prep time)
 * and individual dishes (using that dish's own prep_minutes).
 */
export function calculateEta(
  prepMinutes: number,
  restaurantCoords: Coordinates,
  origin: ResolvedLocation
): EtaBreakdown {
  const rawDistanceKm = haversineKm(origin.coords, restaurantCoords);
  const travelMinutes = calculateTravelMinutes(rawDistanceKm);
  const roundedDistanceKm = Math.round(rawDistanceKm * 100) / 100;

  return {
    prep_minutes: prepMinutes,
    distance_km: roundedDistanceKm,
    travel_minutes: travelMinutes,
    eta_minutes: prepMinutes + travelMinutes,
    location_source: origin.source,
    assumed_speed: ASSUMED_SPEED_LABEL,
    travel_minutes_per_km: TRAVEL_MINUTES_PER_KM,
  };
}
