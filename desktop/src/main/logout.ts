import { START_URL, partitionFor, type Platform } from "../core/platforms";

/** The slice of Electron's Session that logout uses. */
export interface SessionLike {
  clearStorageData(): Promise<void>;
  clearCache(): Promise<void>;
}

/** Clears only this platform's partition (cookies, storage, cache), then returns its tab to the start page. */
export async function logoutPlatform(platform: Platform, sessionFor: (partition: string) => SessionLike, load: (url: string) => Promise<unknown>): Promise<void> {
  const ses = sessionFor(partitionFor(platform));
  await ses.clearStorageData();
  await ses.clearCache();
  await load(START_URL[platform]).catch(() => undefined);
}
