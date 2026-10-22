import type { Platform } from "./platforms";
import type { ProductsSnapshot } from "./store/productStore";

export const CH = {
  productsList: "products:list",
  productsChanged: "products:changed",
  sessionLogout: "session:logout",
  tabSelect: "tab:select",
  tabsState: "tabs:state",
} as const;

export interface TabsState {
  active: Platform;
  /** Last captured-response problem or session event, as plain text. Never a body or a cookie. */
  notice: string | null;
}

/** What the preload exposes to the renderer. Nothing here carries a cookie or a raw response body. */
export interface AffirunApi {
  listProducts(): Promise<ProductsSnapshot>;
  onProductsChanged(cb: (s: ProductsSnapshot) => void): () => void;
  logout(platform: Platform): Promise<void>;
  selectTab(platform: Platform): Promise<void>;
  tabsState(): Promise<TabsState>;
  onTabsState(cb: (s: TabsState) => void): () => void;
}
