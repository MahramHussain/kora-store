import { getShopPage } from "@/lib/shop-catalog";
import { getShopFilters } from "@/lib/shop-filters";

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const offset = Number(params.get("offset"));
  const after = params.get("after");
  const cursor = after && Number.isSafeInteger(offset) && offset > 0
    ? { after, offset }
    : undefined;

  try {
    const page = await getShopPage(getShopFilters((name) => params.get(name)), cursor);
    return Response.json(page, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[Shop] Could not load catalog page", error);
    return Response.json({ error: "Could not load catalog page" }, { status: 500 });
  }
}
