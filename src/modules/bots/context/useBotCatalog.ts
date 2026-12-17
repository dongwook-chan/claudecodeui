import { createContext, useContext, type Dispatch, type SetStateAction } from 'react';

import type { BotSummary, BotUnread } from '@/shared/types';

type Review = (path: string, session: string, text: string, attachments: boolean) => 'opened' | 'blocked' | 'unavailable' | 'chat';
type Catalog = {
  registerReview: (review: Review) => () => void;
  reviewSchedule: Review;
  bots: BotSummary[] | null;
  setBots: Dispatch<SetStateAction<BotSummary[] | null>>;
  failed: boolean;
  activity: BotUnread[];
  activityAt: number;
  refreshBots: () => Promise<void>;
  refreshActivity: () => void;
};

/** BotCatalogProvider supplies these shared summaries to the sidebar and the workspace. */
export const BotCatalog = createContext<Catalog>({ registerReview: () => () => {}, reviewSchedule: () => 'chat', bots: null, setBots: () => {}, failed: false, activity: [], activityAt: 0, refreshBots: async () => {}, refreshActivity: () => {} });

/** Sidebar and chat tabs use the same registered home paths, never directory-name heuristics. */
export function useBotCatalog() {
  return useContext(BotCatalog);
}
