import { translations } from "@/lib/translations";

const catalogTranslations: Partial<Record<string, { en: string; ar: string }>> = translations;

type FilterValue = string | string[] | null | undefined;

export interface ShopFilters {
  searchQuery: string;
  activeCategory: string;
  activeTeam: string;
  activeTag: string;
}

export function getShopFilters(get: (name: string) => FilterValue): ShopFilters {
  function first(name: string, fallback: string) {
    const value = get(name);
    return (Array.isArray(value) ? value[0] : value) || fallback;
  }

  return {
    searchQuery: first("q", ""),
    activeCategory: first("category", "All"),
    activeTeam: first("team", "All Teams"),
    activeTag: first("tag", "All"),
  };
}

interface ShopSearchProduct {
  id: string;
  name: string;
  nameAr: string | null;
  category: string;
  team: string | null;
  tag: string | null;
  description: string | null;
  descriptionAr: string | null;
}

export function selectShopProducts<T extends ShopSearchProduct>(
  products: T[],
  { searchQuery, activeCategory, activeTeam, activeTag }: ShopFilters,
): T[] {
  const normalizeTeam = (teamName: string) => {
    const lower = teamName.toLowerCase().trim();
    if (lower === "man city" || lower === "manchester city") return "manchester city";
    if (lower === "psg" || lower === "paris saint-germain") return "paris saint-germain";
    return lower;
  };

  const query = searchQuery.toLowerCase().trim();
  const filteredProducts = products.filter((product) => {
    const matchesSearch = (() => {
      if (!query) return true;

      const staticEntry = catalogTranslations[product.id];
      const nameEn = (product.name || "").toLowerCase();
      const nameAr = (product.nameAr || "").toLowerCase();
      const staticEn = (staticEntry?.en || "").toLowerCase();
      const staticAr = (staticEntry?.ar || "").toLowerCase();

      const descriptionEn = (product.description || "").toLowerCase();
      const descriptionAr = (product.descriptionAr || "").toLowerCase();
      const staticDescription = catalogTranslations[product.id + "_desc"];
      const descStaticEn = (staticDescription?.en || "").toLowerCase();
      const descStaticAr = (staticDescription?.ar || "").toLowerCase();

      const categoryEn = (product.category || "").toLowerCase();

      return nameEn.includes(query) ||
             nameAr.includes(query) ||
             staticEn.includes(query) ||
             staticAr.includes(query) ||
             descriptionEn.includes(query) ||
             descriptionAr.includes(query) ||
             descStaticEn.includes(query) ||
             descStaticAr.includes(query) ||
             categoryEn.includes(query);
    })();
    const matchesCategory = activeCategory === "All" ||
      (activeCategory === "Accessories" && (product.category === "Flags" || product.category === "Accessories")) ||
      product.category === activeCategory;
    const matchesTag = activeTag === "All" || product.tag === activeTag;
    const matchesTeam = activeTeam === "All Teams" || (product.team && normalizeTeam(product.team) === normalizeTeam(activeTeam));

    return matchesSearch && matchesCategory && matchesTag && matchesTeam;
  });

  // Sort display products: "On Sale" tags always appear first.
  // Then follow standard Category hierarchy: Shirts (1) -> Boots (2) -> Accessories (3) -> Others (4)
  // Then Tag priority within category: Trending (1) -> Latest (2) -> Others (3)
  const displayProducts = filteredProducts;
  const categoryPriority = (cat: string) => {
    if (cat === "Shirts") return 1;
    if (cat === "Boots") return 2;
    if (cat === "Casual Shoes") return 3;
    if (cat === "Accessories" || cat === "Flags") return 4;
    return 5;
  };

  const tagPriority = (tag: string | null) => {
    if (tag === "On Sale") return 0;
    if (tag === "Trending") return 1;
    if (tag === "Latest") return 2;
    return 3; // Other or null
  };

  displayProducts.sort((a, b) => {
    // 1. Tag priority absolute top check for "On Sale"
    const isSaleA = a.tag === "On Sale";
    const isSaleB = b.tag === "On Sale";
    if (isSaleA !== isSaleB) return isSaleA ? -1 : 1;

    // 2. Category Priority
    const catA = categoryPriority(a.category);
    const catB = categoryPriority(b.category);
    if (catA !== catB) return catA - catB;

    // 3. Tag Priority
    const tagA = tagPriority(a.tag);
    const tagB = tagPriority(b.tag);
    if (tagA !== tagB) return tagA - tagB;

    return a.name.localeCompare(b.name);
  });

  return displayProducts;
}
