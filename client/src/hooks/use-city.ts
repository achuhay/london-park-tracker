import { useLocation } from "wouter";
import { CITIES, cityFromPath, type CityConfig } from "@shared/cities";

/** The city of the page being shown: /edinburgh/… is Edinburgh, everything else is London. */
export function useCity(): CityConfig {
  const [location] = useLocation();
  return CITIES[cityFromPath(location)];
}
