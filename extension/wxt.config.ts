import { defineConfig } from "wxt";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  manifest: {
    name: "Affirun",
    description: "เก็บสินค้า Shopee Affiliate จัดอันดับ และสร้างคลิปในเครื่องคุณ",
    permissions: ["sidePanel", "storage", "unlimitedStorage", "downloads"],
    host_permissions: ["https://affiliate.shopee.co.th/*", "https://generativelanguage.googleapis.com/*", "https://openrouter.ai/*", "https://*.googleusercontent.com/*", "https://*.susercontent.com/*"],
    action: { default_title: "Affirun" },
  },
});
