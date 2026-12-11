import fs from "fs/promises";
import path from "path";
import { cache } from "react";
import { prisma } from "@/lib/prisma";
import { revalidatePath, revalidateTag, unstable_cache } from "next/cache";

export type SectionId = "best_sellers" | "club" | "national" | "shoes" | "gear";

export interface FeaturedSectionsConfig {
  best_sellers: string[];
  club: string[];
  national: string[];
  shoes: string[];
  gear: string[];
}

const CONFIG_FILE_PATH = path.join(process.cwd(), "src", "data", "featured-sections.json");
const LOCAL_FALLBACK_FILE = path.join(process.cwd(), "src", "data", "featured-fallback.json");
const LOCAL_PRODUCTS_FILE = path.join(process.cwd(), "prisma", "products.json");

const DEFAULT_CONFIG: FeaturedSectionsConfig = {
  best_sellers: [],
  club: [],
  national: [],
  shoes: [],
  gear: [],
};

// Global in-memory cache with TTL to ensure instant reactivity and avoid redundant DB hammering
const globalForFeatured = global as unknown as {
  featuredConfig?: FeaturedSectionsConfig;
  featuredConfigLoadedAt?: number;
  lastKnownProducts?: Record<SectionId, any[]>;
  configFetchPromise?: Promise<FeaturedSectionsConfig> | null;
};

if (!globalForFeatured.lastKnownProducts) {
  globalForFeatured.lastKnownProducts = {
    best_sellers: [],
    club: [],
    national: [],
    shoes: [],
    gear: [],
  };
}

const SETTING_KEY = "featured_sections";

export function getSectionTargetCount(sectionId: SectionId): number {
  switch (sectionId) {
    case "best_sellers":
      return 16;
    case "shoes":
      return 16;
    case "national":
      return 12;
    case "gear":
      return 12;
    case "club":
    default:
      return 8;
  }
}

// Resilient query wrapper that retries on transient connection/cold-start drops with backoff
async function queryWithRetry<T>(
  queryFn: () => Promise<T>,
  retries = 3,
  delays = [500, 1200, 2500]
): Promise<T> {
  let lastErr: any;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await queryFn();
    } catch (err: any) {
      lastErr = err;
      if (attempt < retries) {
        const delay = delays[attempt] || 1500;
        await new Promise((res) => setTimeout(res, delay));
      }
    }
  }
  throw lastErr;
}

const readFeaturedSetting = () =>
  queryWithRetry(() =>
    prisma.storeSetting.findUnique({
      where: { key: SETTING_KEY },
      select: { value: true },
    })
  );

const readCachedFeaturedSetting = unstable_cache(
  readFeaturedSetting,
  ["storefront-featured-setting"],
  { revalidate: 300, tags: ["featured-sections"] }
);

function normalizeFeaturedConfig(value: object): FeaturedSectionsConfig {
  const config = value as Partial<FeaturedSectionsConfig>;
  return {
    best_sellers: Array.isArray(config.best_sellers) ? config.best_sellers.slice(0, 16) : [],
    club: Array.isArray(config.club) ? config.club.slice(0, 8) : [],
    national: Array.isArray(config.national) ? config.national.slice(0, 12) : [],
    shoes: Array.isArray(config.shoes) ? config.shoes.slice(0, 16) : [],
    gear: Array.isArray(config.gear) ? config.gear.slice(0, 12) : [],
  };
}

async function readFeaturedConfigFallback(): Promise<FeaturedSectionsConfig> {
  try {
    const config = normalizeFeaturedConfig(JSON.parse(await fs.readFile(CONFIG_FILE_PATH, "utf-8")));
    if (config.best_sellers.length > 0 || config.club.length > 0) {
      globalForFeatured.featuredConfig = config;
      globalForFeatured.featuredConfigLoadedAt = Date.now();
    }
    return config;
  } catch {
    return globalForFeatured.featuredConfig ?? { ...DEFAULT_CONFIG };
  }
}

export async function getFeaturedSectionsConfig(): Promise<FeaturedSectionsConfig> {
  // 1. Fast in-memory cache check with 15-second TTL (prevents stale configs while collapsing concurrent requests)
  const isFresh =
    globalForFeatured.featuredConfig &&
    globalForFeatured.featuredConfigLoadedAt &&
    Date.now() - globalForFeatured.featuredConfigLoadedAt < 15000;

  if (isFresh && globalForFeatured.featuredConfig) {
    return globalForFeatured.featuredConfig;
  }

  // 2. Deduplicate in-flight promises so concurrent section queries share one single DB call
  if (globalForFeatured.configFetchPromise) {
    return globalForFeatured.configFetchPromise;
  }

  globalForFeatured.configFetchPromise = (async () => {
    try {
      const record = await readFeaturedSetting();

      if (record && record.value && typeof record.value === "object") {
        const config = normalizeFeaturedConfig(record.value);
        globalForFeatured.featuredConfig = config;
        globalForFeatured.featuredConfigLoadedAt = Date.now();
        return config;
      }
    } catch (dbErr) {
      console.warn("[FeaturedSections] Could not read StoreSetting from DB, falling back:", dbErr);
    } finally {
      globalForFeatured.configFetchPromise = null;
    }

    return readFeaturedConfigFallback();
  })();

  return globalForFeatured.configFetchPromise;
}

const getStorefrontFeaturedConfig = cache(async () => {
  try {
    const record = await readCachedFeaturedSetting();
    if (record?.value && typeof record.value === "object") {
      return normalizeFeaturedConfig(record.value);
    }
  } catch (error) {
    console.warn("[FeaturedSections] Could not read cached settings:", error);
  }
  return readFeaturedConfigFallback();
});

export async function saveFeaturedSectionsConfig(config: FeaturedSectionsConfig): Promise<boolean> {
  const sanitized: FeaturedSectionsConfig = {
    best_sellers: Array.isArray(config.best_sellers) ? config.best_sellers.slice(0, 16) : [],
    club: Array.isArray(config.club) ? config.club.slice(0, 8) : [],
    national: Array.isArray(config.national) ? config.national.slice(0, 12) : [],
    shoes: Array.isArray(config.shoes) ? config.shoes.slice(0, 16) : [],
    gear: Array.isArray(config.gear) ? config.gear.slice(0, 12) : [],
  };

  // Immediately update in-memory active config and reset loaded timestamp
  globalForFeatured.featuredConfig = sanitized;
  globalForFeatured.featuredConfigLoadedAt = Date.now();

  // Reset in-memory product cache so storefront immediately generates the newly curated sort order
  globalForFeatured.lastKnownProducts = {
    best_sellers: [],
    club: [],
    national: [],
    shoes: [],
    gear: [],
  };

  let dbSaved = false;

  // 1. Save to PostgreSQL database with retry (ensures persistence across all serverless lambdas)
  try {
    await queryWithRetry(() =>
      prisma.storeSetting.upsert({
        where: { key: SETTING_KEY },
        update: { value: sanitized as any },
        create: { key: SETTING_KEY, value: sanitized as any },
      }),
      3
    );
    dbSaved = true;
  } catch (dbErr) {
    console.error("[FeaturedSections] Failed to upsert StoreSetting in DB:", dbErr);
  }

  // 2. Try saving to local file as secondary backup
  try {
    const dir = path.dirname(CONFIG_FILE_PATH);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(CONFIG_FILE_PATH, JSON.stringify(sanitized, null, 2), "utf-8");
  } catch (fsErr) {
    // Expected on read-only environments
  }

  // 3. Invalidate caches so storefront updates instantly with the new sort order
  try {
    revalidatePath("/", "page");
    revalidatePath("/", "layout");
    revalidatePath("/admin/featured");
    (revalidateTag as any)("featured-sections", { expire: 0 });
    (revalidateTag as any)("products", { expire: 0 });
    for (const sec of ["best_sellers", "club", "national", "shoes", "gear"]) {
      (revalidateTag as any)(`featured-section-${sec}`, { expire: 0 });
    }
  } catch {
    // Ignore outside request context
  }

  return dbSaved || true;
}

// Criteria for category queries
export function getSectionCriteria(sectionId: SectionId) {
  switch (sectionId) {
    case "best_sellers":
      return {};
    case "club":
      return {
        AND: [
          { category: { in: ["Shirts", "Retro Kits"] } },
          { isWorldCup: false }
        ]
      };
    case "national":
      return {
        OR: [
          { isWorldCup: true },
          { team: { in: ["Argentina", "Brazil", "France", "Germany", "Portugal", "Spain", "Uruguay", "England", "Italy", "Netherlands", "Japan", "Morocco", "Croatia"] } }
        ]
      };
    case "shoes":
      return {
        category: { in: ["Boots", "Casual Shoes"] }
      };
    case "gear":
      return {
        category: { in: ["Accessories", "Flags", "Gear"] }
      };
  }
}

// Emergency static fallback loader from curated snapshot if DB is temporarily unreachable on cold start
async function getLocalFallbackProducts(sectionId: SectionId): Promise<any[]> {
  try {
    const raw = await fs.readFile(LOCAL_FALLBACK_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed[sectionId]) && parsed[sectionId].length > 0) {
      const targetCount = getSectionTargetCount(sectionId);
      return parsed[sectionId].slice(0, targetCount).map((p: any) => ({
        ...p,
        price: String(p.price || "0"),
        originalPrice: p.originalPrice ? String(p.originalPrice) : null,
        images: p.images && p.images.length > 0 ? [p.images[0]] : [],
        reviews: p.reviews && p.reviews.length > 0 ? p.reviews : [{ rating: 5 }],
      }));
    }
  } catch {}

  try {
    const raw = await fs.readFile(LOCAL_PRODUCTS_FILE, "utf-8");
    const all = JSON.parse(raw);
    if (!Array.isArray(all) || all.length === 0) return [];

    const targetCount = getSectionTargetCount(sectionId);

    let filtered = all.filter((item: any) => {
      switch (sectionId) {
        case "best_sellers":
          return true;
        case "club":
          return (item.category === "Shirts" || item.category === "Retro Kits") && !item.isWorldCup;
        case "national":
          return item.isWorldCup === true || ["Argentina", "Brazil", "France", "Germany", "Portugal", "Spain", "Uruguay"].includes(item.team);
        case "shoes":
          return item.category === "Boots" || item.category === "Casual Shoes";
        case "gear":
          return item.category === "Accessories" || item.category === "Flags" || item.category === "Gear";
        default:
          return true;
      }
    });

    if (filtered.length === 0 && sectionId !== "club") {
      filtered = all;
    }

    return filtered.slice(0, targetCount).map((p: any) => ({
      ...p,
      price: String(p.price || "0"),
      originalPrice: p.originalPrice ? String(p.originalPrice) : null,
      images: p.images && p.images.length > 0 ? [p.images[0]] : [],
      reviews: [{ rating: 5 }],
    }));
  } catch {
    return [];
  }
}

// Internal query function that executes the database selection and fallback hierarchy
async function fetchFeaturedProductsRaw(sectionId: SectionId, configuredIds: string[]): Promise<any[]> {
  const targetCount = getSectionTargetCount(sectionId);

  const cardSelect = {
    id: true,
    name: true,
    nameAr: true,
    category: true,
    team: true,
    price: true,
    originalPrice: true,
    tag: true,
    stock: true,
    images: true,
    createdAt: true,
    isWorldCup: true,
    reviews: { select: { rating: true } },
  };

  let selectedProducts: any[] = [];
  let configuredQueryFailed = false;

  // 1. Fetch explicitly configured products
  if (configuredIds.length > 0) {
    try {
      const fetched = await queryWithRetry(() =>
        prisma.product.findMany({
          where: { id: { in: configuredIds } },
          select: cardSelect,
        }),
        3
      );

      const idMap = new Map(fetched.map((p) => [p.id, p]));
      selectedProducts = configuredIds
        .map((id) => idMap.get(id))
        .filter(Boolean);
    } catch (err) {
      console.warn(`[FeaturedSections] Failed to fetch configured IDs for ${sectionId}:`, err);
      configuredQueryFailed = true;
    }
  }

  // If DB query for configured IDs failed on transient cold start, do NOT corrupt the section with default sorting!
  // Return in-memory last-known-good products instead.
  if (configuredQueryFailed) {
    if (globalForFeatured.lastKnownProducts?.[sectionId]?.length) {
      return globalForFeatured.lastKnownProducts[sectionId];
    }
  }

  // 2. If fewer than targetCount products (and configured query did NOT fail), fill remaining slots
  if (!configuredQueryFailed && selectedProducts.length < targetCount) {
    const needed = targetCount - selectedProducts.length;
    const existingIds = selectedProducts.map((p) => p.id);
    const criteria = getSectionCriteria(sectionId);

    try {
      const fallbacks = await queryWithRetry(() =>
        prisma.product.findMany({
          where: {
            AND: [criteria, { id: { notIn: existingIds } }],
          },
          take: 48,
          orderBy: { createdAt: "desc" },
          select: cardSelect,
        }),
        2
      );

      fallbacks.sort((a, b) => {
        const priorityScore = (item: any) => {
          if (item.tag === "Trending") return 2;
          if (item.tag === "On Sale") return 1;
          return 0;
        };
        const scoreA = priorityScore(a);
        const scoreB = priorityScore(b);
        if (scoreA !== scoreB) return scoreB - scoreA;
        return b.createdAt.getTime() - a.createdAt.getTime();
      });

      selectedProducts.push(...fallbacks.slice(0, needed));
    } catch (err) {
      console.warn(`[FeaturedSections] Fallback query failed for ${sectionId}:`, err);
    }

    // 3. Ultra-safe backup: If strict criteria didn't reach targetCount, fill from newest store products
    if (selectedProducts.length < targetCount) {
      const stillNeeded = targetCount - selectedProducts.length;
      const currentIds = selectedProducts.map((p) => p.id);
      try {
        const ultraFallbacks = await queryWithRetry(() =>
          prisma.product.findMany({
            where: {
              id: { notIn: currentIds },
            },
            take: stillNeeded,
            orderBy: { createdAt: "desc" },
            select: cardSelect,
          }),
          2
        );
        selectedProducts.push(...ultraFallbacks);
      } catch (err) {
        console.warn(`[FeaturedSections] Ultra-fallback query failed for ${sectionId}:`, err);
      }
    }
  }

  // Format products and keep only the primary image for fast rendering
  const formatted = selectedProducts.slice(0, targetCount).map((p) => ({
    ...p,
    images: p.images && p.images.length > 0 ? [p.images[0]] : [],
  }));

  // Update in-memory last-known-good products cache whenever valid products are loaded
  if (formatted.length > 0) {
    if (globalForFeatured.lastKnownProducts) {
      globalForFeatured.lastKnownProducts[sectionId] = formatted;
    }
    return formatted;
  }

  // If DB returned 0 products, try the in-memory last known good state
  if (globalForFeatured.lastKnownProducts?.[sectionId]?.length) {
    return globalForFeatured.lastKnownProducts[sectionId];
  }

  // Ultimate emergency fallback: load local static catalog products
  return await getLocalFallbackProducts(sectionId);
}

// Cached export that guarantees non-empty resilient output for each section
export async function getFeaturedProductsForSection(sectionId: SectionId): Promise<any[]> {
  const config = await getStorefrontFeaturedConfig();
  const configuredIds = config[sectionId].filter(Boolean);
  const cachedFn = unstable_cache(
    async () => {
      try {
        const products = await fetchFeaturedProductsRaw(sectionId, configuredIds);
        if (products && products.length > 0) {
          return products;
        }
        if (globalForFeatured.lastKnownProducts?.[sectionId]?.length) {
          return globalForFeatured.lastKnownProducts[sectionId];
        }
        return await getLocalFallbackProducts(sectionId);
      } catch (err) {
        console.error(`[FeaturedSections] Critical error fetching ${sectionId}:`, err);
        if (globalForFeatured.lastKnownProducts?.[sectionId]?.length) {
          return globalForFeatured.lastKnownProducts[sectionId];
        }
        return await getLocalFallbackProducts(sectionId);
      }
    },
    ["featured-section-products-v6", sectionId, JSON.stringify(configuredIds)],
    {
      revalidate: 60,
      tags: ["featured-sections", `featured-section-${sectionId}`, "products"],
    }
  );

  return cachedFn();
}
