import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { PersonSuggestion } from "../../api/types";
import { api } from "../../app/api";

/** The hub lists nobody for a shorter query. */
const SEARCH_MIN = 2;
/** A search is sent once typing has paused this long. */
const SEARCH_PAUSE_MS = 200;

/**
 * People whose name or email matches what is typed in a person field (the hub's Slack directory).
 * Only an aid: when the hub has no directory, or a search fails or is refused for coming too fast,
 * nothing is suggested and the field works as a plain email field.
 */
export function usePeopleSuggestions(typed: string, enabled: boolean): PersonSuggestion[] {
  const text = typed.trim();
  const [paused, setPaused] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setPaused(text), SEARCH_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const query = useQuery({
    queryKey: ["people", paused],
    queryFn: ({ signal }) => api.searchPeople(paused, signal),
    enabled: enabled && paused.length >= SEARCH_MIN,
    staleTime: 60_000,
    retry: false,
  });
  // Nothing while the field has moved on from the query the answer belongs to.
  if (!enabled || paused !== text || text.length < SEARCH_MIN) return [];
  return query.data?.people ?? [];
}
