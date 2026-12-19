import { useEffect, useState } from "react";
import { api, type Page, type Stop } from "./api";

let cache: Promise<Stop[]> | null = null;
/** All stops, fetched once (a few hundred rows at most) and shared by every screen. */
export function loadStops(): Promise<Stop[]> {
  cache ??= api<Page<Stop>>("/stops?limit=100", { anonymous: true })
    .then((p) => p.items)
    .catch((e) => {
      cache = null; // allow a retry
      throw e;
    });
  return cache;
}

export function useStops(): { stops: Stop[]; byId: Map<string, Stop>; error: boolean } {
  const [stops, setStops] = useState<Stop[]>([]);
  const [error, setError] = useState(false);
  useEffect(() => {
    loadStops().then(setStops, () => setError(true));
  }, []);
  return { stops, byId: new Map(stops.map((s) => [s.id, s])), error };
}
