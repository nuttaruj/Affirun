export const PLATFORMS = ["shopee", "facebook"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const isPlatform = (v: unknown): v is Platform => typeof v === "string" && (PLATFORMS as readonly string[]).includes(v);

/** One persistent session per platform; a platform never sees another's cookies. */
export const partitionFor = (p: Platform): string => `persist:${p}`;

export const START_URL: Record<Platform, string> = {
  shopee: "https://affiliate.shopee.co.th/",
  facebook: "https://www.facebook.com/",
};

export const TAB_LABEL: Record<Platform, string> = { shopee: "Shopee affiliate", facebook: "Facebook" };
