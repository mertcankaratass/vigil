/**
 * Small-screen layout check (#257): open every page at 375 px wide and verify that nothing overflows
 * horizontally (`scrollWidth <= innerWidth`), while wide tables scroll inside their `.table-scroll` box.
 */
import { expect, test } from "@playwright/test";

const VIEWPORT = { width: 375, height: 812 };

const ROUTES = [
  "/bulgular",
  "/bulgular/2026-2-KATMR-gross_margin_change",
  "/sirketler",
  "/sirketler/KATMR",
  "/kalite",
  "/metodoloji",
  "/ayarlar",
  "/kurulum",
] as const;

test.describe("small screens at 375 px (#257)", () => {
  test.use({ viewport: VIEWPORT });

  for (const route of ROUTES) {
    test(`${route} does not scroll sideways`, async ({ page }) => {
      await page.goto(route, { waitUntil: "networkidle" });
      await expect(page.locator("main")).toBeVisible();

      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
    });
  }

  test("company page tabs and tables stay within 375 px and scroll inside their box", async ({ page }) => {
    await page.goto("/sirketler/KATMR", { waitUntil: "networkidle" });

    for (const tabName of ["Bilanço", "Gelir tablosu", "Nakit akış"]) {
      const tab = page.getByRole("tab", { name: tabName });
      await expect(async () => {
        await tab.click();
        await expect(tab).toHaveAttribute("aria-selected", "true");
      }).toPass();

      const metrics = await page.evaluate(() => {
        const scrollBoxes = [...document.querySelectorAll<HTMLElement>(".table-scroll")].map((el) => ({
          overflowX: getComputedStyle(el).overflowX,
          right: el.getBoundingClientRect().right,
        }));
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          scrollBoxes,
        };
      });

      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
      for (const box of metrics.scrollBoxes) {
        expect(["auto", "scroll"]).toContain(box.overflowX);
        expect(box.right).toBeLessThanOrEqual(metrics.innerWidth + 1);
      }
    }
  });
});
