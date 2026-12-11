import { unstable_cache } from "next/cache";
import { prisma } from "@/lib/prisma";
import { selectShopProducts, type ShopFilters } from "@/lib/shop-filters";

const PAGE_SIZE = 16;
const cacheOptions = { revalidate: 60, tags: ["products", "shop-products"] };

const getSearchCatalog = unstable_cache(
  () => prisma.product.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: {
      id: true,
      name: true,
      nameAr: true,
      category: true,
      team: true,
      tag: true,
      description: true,
      descriptionAr: true,
    },
  }),
  ["shop-search-catalog"],
  cacheOptions,
);

const getCatalogCards = unstable_cache(
  async (ids: string[]) => {
    const products = await prisma.product.findMany({
      where: { id: { in: ids } },
      select: {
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
        reviews: { select: { rating: true } },
      },
    });
    return products.map((product) => ({
      ...product,
      images: product.images.slice(0, 1),
      price: product.price.toString(),
      originalPrice: product.originalPrice?.toString() ?? null,
    }));
  },
  ["shop-catalog-cards"],
  cacheOptions,
);

interface ShopCursor {
  after: string;
  offset: number;
}

export async function getShopPage(filters: ShopFilters, cursor?: ShopCursor) {
  const matches = selectShopProducts(await getSearchCatalog(), filters);
  const previousIndex = cursor ? matches.findIndex(({ id }) => id === cursor.after) : -1;
  const offset = previousIndex < 0 ? cursor?.offset ?? 0 : previousIndex + 1;
  const page = matches.slice(offset, offset + PAGE_SIZE);
  const ids = page.map(({ id }) => id);
  const cards = ids.length ? await getCatalogCards([...ids].sort()) : [];
  const cardsById = new Map(cards.map((card) => [card.id, card]));
  const nextOffset = offset + page.length;

  return {
    products: ids.flatMap((id) => {
      const card = cardsById.get(id);
      return card ? [card] : [];
    }),
    total: matches.length,
    next: nextOffset < matches.length && page.length
      ? { after: page[page.length - 1].id, offset: nextOffset }
      : null,
  };
}

export type ShopPageData = Awaited<ReturnType<typeof getShopPage>>;
