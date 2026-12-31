/**
 * End-to-end Playwright tests (#259) running against the real Vigil server seeded with golden fixtures:
 * 1. Finding list → finding card → source popover
 * 2. Company page (header, statement tabs, 3-month/cumulative view toggle, metrics panel)
 * 3. Settings page (quarters, rebuild confirmation, hidden LLM section)
 */
import { expect, test } from "@playwright/test";

test.describe("Vigil E2E flows", () => {
  test("finding list → finding card → source popover", async ({ page }) => {
    await page.goto("/bulgular");
    await expect(page.getByRole("heading", { level: 1, name: "Bulgular" })).toBeVisible();

    const findingLink = page.locator('a[href="/bulgular/2026-2-KATMR-gross_margin_change"]').first();
    await expect(findingLink).toBeVisible();
    await findingLink.click();

    await expect(page).toHaveURL(/\/bulgular\/2026-2-KATMR-gross_margin_change$/);
    await expect(page.getByRole("heading", { level: 2, name: "Hesaplama" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Girdiler" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Eşikler" })).toBeVisible();

    // Open the first SourcedValue popover and verify its KAP source details and link.
    const sourceButton = page.locator("button.sourced-value").first();
    await expect(sourceButton).toBeVisible();
    await sourceButton.click();

    const popover = page.locator(".popover:popover-open");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("1651411");
    await expect(popover.locator('a[href="https://www.kap.org.tr/tr/Bildirim/1651411"]')).toBeVisible();
  });

  test("company page: header, statement tabs, period toggle, and metrics", async ({ page }) => {
    await page.goto("/sirketler/KATMR");

    await expect(
      page.getByRole("heading", { level: 1, name: /KATMERCİLER ARAÇ ÜSTÜ EKİPMAN SANAYİ VE TİCARET A\.Ş\./ }),
    ).toBeVisible();
    await expect(page.getByText("OTOMOTİV")).toBeVisible();
    await expect(page.getByRole("rowheader", { name: "TOPLAM VARLIKLAR" })).toBeVisible();

    // Switch to income statement tab (retry click until Tabs hydrates) and verify 3-month and cumulative toggle.
    const incomeTab = page.getByRole("tab", { name: "Gelir tablosu" });
    await expect(async () => {
      await incomeTab.click();
      await expect(incomeTab).toHaveAttribute("aria-selected", "true");
    }).toPass();
    await expect(page.getByRole("rowheader", { name: "Hasılat" })).toBeVisible();

    const cumulativeLink = page.getByRole("link", { name: "Kümülatif" });
    await cumulativeLink.click();
    await expect(page).toHaveURL(/gosterim=kumulatif/);
    await expect(page.getByRole("rowheader", { name: "Hasılat" })).toBeVisible();

    // Verify metrics panel renders below the statements.
    await expect(page.getByRole("heading", { level: 2, name: "Ölçütler" })).toBeVisible();
  });

  test("settings page: loads quarters and rebuild controls, and hides LLM settings (#544)", async ({ page }) => {
    await page.goto("/ayarlar");
    await expect(page.getByRole("heading", { level: 1, name: "Ayarlar" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Dönemler ve disk kullanımı" })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Veritabanını yeniden oluştur" })).toBeVisible();

    // LLM provider settings are hidden until a feature uses them (#544).
    await expect(page.getByLabel("Sağlayıcı", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/API anahtar|LLM sağlayıcısı/i)).toHaveCount(0);

    // Interactive rebuild confirmation toggles cleanly without running a rebuild.
    const rebuildButton = page.getByRole("button", { name: "Veritabanını yeniden oluştur" });
    await expect(async () => {
      await rebuildButton.click();
      await expect(page.getByRole("button", { name: "Onayla ve yeniden oluştur" })).toBeVisible();
    }).toPass();
    await page.getByRole("button", { name: "Vazgeç" }).click();
    await expect(page.getByRole("button", { name: "Onayla ve yeniden oluştur" })).toHaveCount(0);
  });
});
