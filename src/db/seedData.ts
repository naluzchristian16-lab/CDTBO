/**
 * seedData.ts
 * -----------
 * Local-database maintenance helpers.
 *
 * NOTE: this file used to insert sample suppliers / ingredients / recipes on
 * every fresh install. That was removed on purpose:
 *   - the sample records did not match the app's data types (no `costPerUnit`,
 *     wrong supplier fields), so costs and margins came out as NaN;
 *   - their recipes pointed at product ids that do not exist in the menu;
 *   - the first sign-in sync deletes any local record that is not in Firestore,
 *     so the "sample" data vanished anyway.
 * Add your real ingredients and recipes in Admin → Inventory / Recipes.
 */

import { localDb } from "./localDb";

/**
 * Wipes every locally cached table on THIS device (cloud data is untouched and
 * will be pulled again on the next sync). Anything still waiting in the offline
 * queue is lost, so only call this deliberately.
 */
export async function clearAllData(): Promise<boolean> {
  try {
    console.warn("🗑️ Clearing all local database data...");

    await Promise.all([
      localDb.orders.clear(),
      localDb.ingredients.clear(),
      localDb.recipes.clear(),
      localDb.expenses.clear(),
      localDb.restockLog.clear(),
      localDb.suppliers.clear(),
      localDb.cashReconciliations.clear(),
      localDb.products.clear(),
      localDb.categories.clear(),
      localDb.shifts.clear(),
      localDb.pendingWrites.clear(),
      localDb.pendingShiftSales.clear(),
      localDb.meta.clear(),
    ]);

    console.log("✅ Local data cleared");
    return true;
  } catch (error) {
    console.error("❌ Error clearing local data:", error);
    return false;
  }
}
