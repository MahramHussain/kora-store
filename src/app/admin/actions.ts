"use server";

import { prisma } from "@/lib/prisma";
import { currentUser, auth, clerkClient } from "@clerk/nextjs/server";
import { resolveImageFilename } from "@/lib/resolveImage";
import { revalidatePath, revalidateTag } from "next/cache";
import { getFeaturedSectionsConfig, saveFeaturedSectionsConfig, getSectionCriteria, FeaturedSectionsConfig } from "@/lib/featuredSections";

// Helper to guarantee only the admin can call protected operations
async function ensureAdmin() {
  if (process.env.NODE_ENV === "development" || process.env.NEXT_PUBLIC_BYPASS_AUTH_FOR_DEV === "true") {
    return;
  }
  let emails: string[] = [];
  try {
    const user = await currentUser();
    if (user?.emailAddresses) {
      emails = user.emailAddresses.map(e => e.emailAddress?.toLowerCase()).filter(Boolean);
    }
  } catch (err) {
    console.error("ensureAdmin currentUser error:", err);
  }

  // Fallback 1: Check auth() userId via clerkClient if currentUser() didn't get emails
  if (emails.length === 0) {
    try {
      const { userId } = await auth();
      if (userId) {
        const client = await clerkClient();
        const user = await client.users.getUser(userId);
        if (user?.emailAddresses) {
          emails = user.emailAddresses.map(e => e.emailAddress?.toLowerCase()).filter(Boolean);
        }
      }
    } catch (err) {
      console.error("ensureAdmin auth fallback error:", err);
    }
  }

  // Fallback 2: Check Prisma user record for admin email
  if (emails.length === 0) {
    try {
      const { userId } = await auth();
      if (userId) {
        const dbUser = await prisma.user.findUnique({ where: { id: userId } });
        if (dbUser?.email) {
          emails.push(dbUser.email.toLowerCase());
        }
      }
    } catch (err) {
      console.error("ensureAdmin dbUser fallback error:", err);
    }
  }

  const isAuthorized = emails.includes("mahramh40@gmail.com") || emails.includes("korastore.ae@gmail.com");
  if (!isAuthorized) {
    throw new Error("Access Denied: Unauthorized admin access");
  }
}

export async function getOrders() {
  try {
    await ensureAdmin();
    const orders = await prisma.order.findMany({
      where: {
        status: { not: "Pending" }
      },
      orderBy: { createdAt: "desc" },
      include: {
        user: true,
        items: {
          include: {
            product: true
          }
        }
      }
    });

    return orders.map(order => ({
      ...order,
      total: order.total.toString(),
      items: order.items.map(item => ({
        ...item,
        price: item.price.toString()
      }))
    }));
  } catch (error) {
    console.error("Failed to fetch orders:", error);
    return [];
  }
}

export async function updateOrderFulfillment(orderId: string, status: string, trackingId: string | null) {
  try {
    await ensureAdmin();
    const updatedOrder = await prisma.order.update({
      where: { id: orderId },
      data: {
        status,
        trackingId,
      },
    });
    return { success: true, order: updatedOrder };
  } catch (error) {
    console.error("Failed to update order:", error);
    return { success: false, error: "Failed to update order" };
  }
}

export async function getProducts() {
  try {
    const products = await prisma.product.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        sizeStocks: true,
        playerStocks: true
      }
    });
    
    return products.map(product => ({
      ...product,
      price: product.price.toString(),
      originalPrice: product.originalPrice ? product.originalPrice.toString() : null
    }));
  } catch (error) {
    console.error("Failed to fetch products:", error);
    return [];
  }
}

export async function deleteProduct(productId: string) {
  try {
    await ensureAdmin();
    await prisma.product.delete({
      where: { id: productId },
    });
    try {
      (revalidateTag as any)("products");
      (revalidateTag as any)("shop-products");
      revalidatePath("/admin/inventory");
      revalidatePath("/admin");
      revalidatePath("/shop");
      revalidatePath(`/shop/${productId}`);
      revalidatePath("/", "layout");
    } catch (e) {}
    return { success: true };
  } catch (error: any) {
    console.error("Failed to delete product:", error);
    if (error.code === 'P2003') {
      return { success: false, error: "Cannot delete this product because it has already been ordered by customers. Archiving options must be used instead." };
    }
    return { success: false, error: "An unexpected error occurred while deleting." };
  }
}

export async function getAdminStats() {
  try {
    await ensureAdmin();
    const [productCount, orderCount, products, orders] = await Promise.all([
      prisma.product.count(),
      prisma.order.count({ where: { status: { not: "Pending" } } }),
      prisma.product.findMany({ select: { price: true, stock: true } }),
      prisma.order.findMany({ where: { status: { not: "Pending" } }, select: { total: true } })
    ]);
    
    const totalValue = products.reduce((acc, p) => acc + (parseFloat(p.price.toString()) * p.stock), 0);
    const totalEarnings = orders.reduce((acc, o) => acc + parseFloat(o.total.toString()), 0);

    return {
      productCount,
      orderCount,
      totalValue,
      totalEarnings
    };
  } catch (error) {
    console.error("Failed to fetch admin stats:", error);
    return { productCount: 0, orderCount: 0, totalValue: 0, totalEarnings: 0 };
  }
}

export async function updateProduct(
  productId: string, 
  data: { 
    name: string; 
    price: number; 
    category: string; 
    team: string | null; 
    tag: string | null; 
    sizes: string[]; 
    description?: string | null; 
    images: string[]; 
    stock?: number;
    sizeStocks?: Record<string, number>;
    isWorldCup?: boolean;
    originalPrice: number | null;
    brand?: string | null;
    gender?: string | null;
    subCategory?: string | null;
    soleplate?: string | null;
    colorway?: string | null;
    playerStocks?: Array<{ name: string; number: string; stock: number }>;
    patches?: Array<{ name: string; image: string; sleeve?: "right" | "left" | "both" }>;
  }
) {
  try {
    await ensureAdmin();
    
    // Resolve short filenames to exact paths recursively on the server safely
    const resolvedImages = (Array.isArray(data.images) ? data.images : [])
      .map((img: string) => {
        try {
          return resolveImageFilename(img);
        } catch {
          return img;
        }
      })
      .filter(Boolean);

    const resolvedPatches = Array.isArray(data.patches)
      ? data.patches
          .map((p: any) => {
            const name = String(p?.name || "").trim();
            let image = String(p?.image || "").trim();
            if (image) {
              try {
                image = resolveImageFilename(image);
              } catch {}
            }
            return {
              name,
              image,
              sleeve: p?.sleeve || "both"
            };
          })
          .filter(p => p.name)
      : null;

    // Calculate total stock if sizeStocks is provided
    let totalStock = data.stock;
    if (data.sizeStocks && typeof data.sizeStocks === "object") {
      totalStock = Object.values(data.sizeStocks).reduce((acc: number, val: any) => acc + Math.max(0, parseInt(val as any) || 0), 0);
    }

    const cleanSizes = Array.from(new Set((data.sizes || []).map(s => String(s).trim()).filter(Boolean)));

    // Run updates in transaction
    const result = await prisma.$transaction(async (tx) => {
      // 1. Delete old sizeStocks and create new sanitized entries
      if (data.sizeStocks && typeof data.sizeStocks === "object") {
        await tx.sizeStock.deleteMany({
          where: { productId }
        });
        
        const sizeStockEntries = Object.entries(data.sizeStocks)
          .filter(([size]) => size && size.trim())
          .map(([size, quantity]) => ({
            productId,
            size: size.trim(),
            quantity: Math.max(0, parseInt(quantity as any) || 0)
          }));

        if (sizeStockEntries.length > 0) {
          await tx.sizeStock.createMany({
            data: sizeStockEntries,
            skipDuplicates: true
          });
        }
      }

      // 2. Update playerStocks safely
      if (data.playerStocks && Array.isArray(data.playerStocks)) {
        await tx.playerStock.deleteMany({
          where: { productId }
        });
        
        const seenPlayerNames = new Set<string>();
        const playerStockEntries = [];

        for (const p of data.playerStocks) {
          const pName = String(p?.name || "").toUpperCase().trim();
          const pNum = String(p?.number ?? "").trim();
          const pQty = Math.max(0, parseInt(p?.stock as any) || 0);

          if (pName && !seenPlayerNames.has(pName)) {
            seenPlayerNames.add(pName);
            playerStockEntries.push({
              productId,
              playerName: pName,
              playerNumber: pNum,
              quantity: pQty
            });
          }
        }

        if (playerStockEntries.length > 0) {
          await tx.playerStock.createMany({
            data: playerStockEntries,
            skipDuplicates: true
          });
        }
      }

      // 3. Update the product
      const updatedProduct = await tx.product.update({
        where: { id: productId },
        data: {
          name: data.name,
          price: data.price,
          category: data.category,
          team: data.team || null,
          tag: data.tag || null,
          sizes: cleanSizes,
          description: data.description !== undefined ? data.description : undefined,
          images: resolvedImages,
          stock: totalStock !== undefined ? totalStock : undefined,
          isWorldCup: data.isWorldCup !== undefined ? data.isWorldCup : undefined,
          originalPrice: data.originalPrice !== undefined ? data.originalPrice : null,
          brand: data.brand || null,
          gender: data.gender || null,
          subCategory: data.subCategory || null,
          soleplate: data.soleplate || null,
          colorway: data.colorway || null,
          patches: resolvedPatches && resolvedPatches.length > 0 ? (resolvedPatches as any) : null,
        },
      });

      return updatedProduct;
    });

    try {
      (revalidateTag as any)("products");
      (revalidateTag as any)("shop-products");
      revalidatePath("/admin/inventory");
      revalidatePath("/admin");
      revalidatePath("/shop");
      revalidatePath(`/shop/${productId}`);
      revalidatePath("/", "layout");
    } catch (e) {}

    return { 
      success: true, 
      product: { 
        ...result, 
        price: result.price ? result.price.toString() : "0", 
        originalPrice: result.originalPrice ? result.originalPrice.toString() : null 
      } 
    };
  } catch (error: any) {
    console.error("Failed to update product:", error);
    return { success: false, error: error?.message || "Failed to save product changes" };
  }
}

export async function deleteOrder(orderId: string) {
  try {
    await ensureAdmin();

    // 1. Delete associated order items due to foreign key constraints
    await prisma.orderItem.deleteMany({
      where: { orderId: orderId }
    });

    // 2. Delete the order itself from the database
    await prisma.order.delete({
      where: { id: orderId }
    });

    return { success: true };
  } catch (error) {
    console.error("Failed to delete order from database:", error);
    return { success: false, error: "Failed to delete order from database" };
  }
}

export async function getUsers() {
  try {
    await ensureAdmin();
    const users = await prisma.user.findMany({
      include: {
        orders: {
          where: { status: { not: "Pending" } },
          orderBy: { createdAt: "desc" },
        },
        reviews: true,
      },
      orderBy: { createdAt: "desc" },
    });

    return users.map((u) => {
      // Resolve phone and location from order history if not filled
      const resolvedPhone = u.phone || u.orders[0]?.shippingPhone || null;
      const resolvedLocation =
        u.location ||
        (u.orders[0]
          ? `${u.orders[0].shippingStreet || ""}, ${u.orders[0].shippingCity || ""}`.trim()
          : null);

      return {
        ...u,
        phone: resolvedPhone,
        location: resolvedLocation,
        createdAt: u.createdAt.toISOString(),
        bannedUntil: u.bannedUntil ? u.bannedUntil.toISOString() : null,
        shadowBanExpiresAt: u.shadowBanExpiresAt ? u.shadowBanExpiresAt.toISOString() : null,
        orders: u.orders.map((o) => ({
          ...o,
          total: o.total.toString(),
          createdAt: o.createdAt.toISOString(),
        })),
        reviews: u.reviews.map((r) => ({
          ...r,
          createdAt: r.createdAt.toISOString(),
          adminReplyAt: r.adminReplyAt ? r.adminReplyAt.toISOString() : null,
        })),
      };
    });
  } catch (error) {
    console.error("Failed to fetch users:", error);
    return [];
  }
}

export async function updateUserBanStatus(
  userId: string,
  data: {
    isBanned: boolean;
    bannedUntil: string | null;
    isShadowBanned: boolean;
    shadowBanExpiresAt: string | null;
  }
) {
  try {
    await ensureAdmin();
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        isBanned: data.isBanned,
        bannedUntil: data.bannedUntil ? new Date(data.bannedUntil) : null,
        isShadowBanned: data.isShadowBanned,
        shadowBanExpiresAt: data.shadowBanExpiresAt ? new Date(data.shadowBanExpiresAt) : null,
      },
    });

    return {
      success: true,
      user: {
        ...updatedUser,
        createdAt: updatedUser.createdAt.toISOString(),
        bannedUntil: updatedUser.bannedUntil ? updatedUser.bannedUntil.toISOString() : null,
        shadowBanExpiresAt: updatedUser.shadowBanExpiresAt ? updatedUser.shadowBanExpiresAt.toISOString() : null,
      },
    };
  } catch (error) {
    console.error("Failed to update user ban status:", error);
    return { success: false, error: "Failed to update ban configuration" };
  }
}

export async function getFeaturedSectionsAdminData() {
  await ensureAdmin();
  const config = await getFeaturedSectionsConfig();

  const allDbProducts = await prisma.product.findMany({
    orderBy: { createdAt: "desc" },
    select: { 
      id: true, 
      name: true, 
      category: true, 
      team: true, 
      price: true, 
      tag: true, 
      images: true, 
      stock: true,
      isWorldCup: true,
      subCategory: true
    }
  });

  const serializeProduct = (p: any) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    team: p.team,
    price: p.price.toString(),
    tag: p.tag,
    images: p.images || [],
    stock: p.stock ?? 0,
    isWorldCup: p.isWorldCup ?? false,
    subCategory: p.subCategory ?? null,
  });

  const serialized = allDbProducts.map(serializeProduct);

  const clubProducts = serialized.filter(p => 
    (p.category === "Shirts" || p.category === "Retro Kits") && !p.isWorldCup
  );
  const nationalProducts = serialized.filter(p => 
    p.isWorldCup === true || (p.team && ["Argentina", "Brazil", "France", "Germany", "Portugal", "Spain", "Uruguay", "England", "Italy", "Netherlands", "Japan", "Morocco", "Croatia"].includes(p.team))
  );
  const shoeProducts = serialized.filter(p => 
    p.category === "Boots" || p.category === "Casual Shoes"
  );
  const gearProducts = serialized.filter(p => 
    p.category === "Accessories" || p.category === "Flags" || p.category === "Gear"
  );

  const resolveInitialSlots = (sectionId: "best_sellers" | "club" | "national" | "shoes" | "gear", targetCount: number, sectionProducts: any[]) => {
    const rawConfigured = Array.isArray(config[sectionId]) ? config[sectionId].filter(Boolean) : [];
    const validConfigured = rawConfigured.filter((id: string) => serialized.some((p: any) => p.id === id));

    const result = [...validConfigured];
    const seen = new Set(result);

    // Pre-fill remaining slots with section products in priority order so every card is visible & editable
    if (result.length < targetCount) {
      for (const p of sectionProducts) {
        if (!seen.has(p.id)) {
          result.push(p.id);
          seen.add(p.id);
          if (result.length >= targetCount) break;
        }
      }
    }

    // Ultra fallback: fill from any available store products if section products were fewer than targetCount
    if (result.length < targetCount) {
      for (const p of serialized) {
        if (!seen.has(p.id)) {
          result.push(p.id);
          seen.add(p.id);
          if (result.length >= targetCount) break;
        }
      }
    }

    return result.slice(0, targetCount);
  };

  const resolvedConfig = {
    best_sellers: resolveInitialSlots("best_sellers", 16, serialized),
    club: resolveInitialSlots("club", 8, clubProducts.length > 0 ? clubProducts : serialized),
    national: resolveInitialSlots("national", 12, nationalProducts.length > 0 ? nationalProducts : serialized),
    shoes: resolveInitialSlots("shoes", 16, shoeProducts.length > 0 ? shoeProducts : serialized),
    gear: resolveInitialSlots("gear", 12, gearProducts.length > 0 ? gearProducts : serialized),
  };

  return {
    config: resolvedConfig,
    allProducts: serialized,
    categoryProducts: {
      best_sellers: serialized,
      club: clubProducts.length > 0 ? clubProducts : serialized,
      national: nationalProducts.length > 0 ? nationalProducts : serialized,
      shoes: shoeProducts.length > 0 ? shoeProducts : serialized,
      gear: gearProducts.length > 0 ? gearProducts : serialized,
    }
  };
}

export async function saveFeaturedSectionsAdmin(config: FeaturedSectionsConfig) {
  await ensureAdmin();
  const success = await saveFeaturedSectionsConfig(config);
  try {
    revalidatePath("/", "page");
    revalidatePath("/", "layout");
    revalidatePath("/admin/featured");
    (revalidateTag as any)("featured-sections", { expire: 0 });
    (revalidateTag as any)("products", { expire: 0 });
    for (const sec of ["best_sellers", "club", "national", "shoes", "gear"]) {
      (revalidateTag as any)(`featured-section-${sec}`, { expire: 0 });
    }
  } catch (err) {
    console.warn("Revalidation warning in saveFeaturedSectionsAdmin:", err);
  }
  return { success };
}
