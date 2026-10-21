import { defineConfig } from "wxt";

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  manifest: {
    name: "Affirun",
    description: "เก็บสินค้า Shopee Affiliate และส่งไปทำคลิป",
    permissions: ["sidePanel", "storage"],
    host_permissions: ["https://affiliate.shopee.co.th/*", "http://127.0.0.1/*"],
    action: { default_title: "Affirun" },
  },
});
