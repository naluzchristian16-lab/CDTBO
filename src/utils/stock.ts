/**
 * stock.ts
 * --------
 * Pure helpers for working out how much of each ingredient an order uses.
 * Kept free of React / database code so the maths can be tested on its own.
 */

import type { CartItem, Recipe } from "../types";

/**
 * Find the recipe for a cart line.
 *
 * The Recipes screen saves a recipe either per product ("hot_latte") or per
 * size ("iced_latte__Malaki"). A size-specific recipe wins; otherwise fall back
 * to the product-level one. (The old checkout code only looked at the product
 * id, so every size-specific recipe — i.e. all iced drinks — was ignored and
 * their stock was never deducted.)
 */
export function findRecipeForItem(
  recipes: Recipe[],
  item: Pick<CartItem, "id" | "sizeType">
): Recipe | null {
  if (item.sizeType) {
    const bySize = recipes.find(
      (r) => r.productId === `${item.id}__${item.sizeType}`
    );
    if (bySize) return bySize;
  }

  return recipes.find((r) => r.productId === item.id) ?? null;
}

/**
 * Total quantity of every ingredient used by a whole cart.
 *
 * Totals are accumulated PER INGREDIENT first. Previously each cart line wrote
 * its own deduction from the same stale stock number, so when two drinks shared
 * an ingredient (milk in a latte and a mocha) only the last line's deduction
 * survived.
 */
export function computeIngredientUsage(
  items: Pick<CartItem, "id" | "sizeType" | "qty">[],
  recipes: Recipe[]
): Map<string, number> {
  const usage = new Map<string, number>();

  for (const item of items) {
    const recipe = findRecipeForItem(recipes, item);
    if (!recipe) continue;

    for (const ri of recipe.ingredients) {
      usage.set(
        ri.ingredientId,
        (usage.get(ri.ingredientId) ?? 0) + ri.qty * item.qty
      );
    }
  }

  return usage;
}

/** Avoid floating-point dust like 0.30000000000000004 in stock levels. */
export function roundStock(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
