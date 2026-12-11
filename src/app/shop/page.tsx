import { Suspense } from "react";
import { getShopPage } from "@/lib/shop-catalog";
import { getShopFilters } from "@/lib/shop-filters";
import ShopUI from "./ShopUI";

export default async function ShopPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const filters = getShopFilters((name) => params[name]);
  const page = await getShopPage(filters);

  return (
    <Suspense fallback={<div className="min-h-screen bg-white dark:bg-slate-950 text-slate-500 flex items-center justify-center font-sans text-sm">Loading the Shop...</div>}>
      <ShopUI key={JSON.stringify(filters)} initialFilters={filters} initialPage={page} />
    </Suspense>
  );
}
