'use client';

import { useQuery } from '@tanstack/react-query';

import { useRange } from '@/hooks/use-range';
import { apiClient } from '@/lib/api-client';
import { queryKeys } from '@/lib/query-keys';

/**
 * Practice findings for the chosen period and the same length of time before
 * it. If the earlier request fails, the view drops the comparison and still
 * shows the current period.
 */
export function usePracticeHealth() {
  const state = useRange();
  const current = useQuery({
    queryKey: queryKeys.practiceHealth(state.range),
    queryFn: () => apiClient.practiceHealth(state.range),
  });
  const previous = useQuery({
    queryKey: queryKeys.practiceHealth(state.previous),
    queryFn: () => apiClient.practiceHealth(state.previous),
  });
  return { ...state, current, previous: previous.data };
}
