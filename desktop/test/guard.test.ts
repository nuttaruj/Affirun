import { describe, expect, it } from "vitest";
import { MAX_BODY_CHARS, MAX_ITEMS, isListUrl, parseListResponse } from "../src/core/capture/guard";
import fixture from "./fixtures/shopee-product-list.json" with { type: "json" };
import { LIST_URL } from "./helpers";

const ok = JSON.stringify(fixture);

describe("isListUrl", () => {
  it("accepts only the list path on the affiliate origin", () => {
    expect(isListUrl(LIST_URL)).toBe(true);
    expect(isListUrl("https://affiliate.shopee.co.th/api/v3/offer/product/list")).toBe(true);
    expect(isListUrl("https://affiliate.shopee.co.th/api/v3/offer/product/detail")).toBe(false);
    expect(isListUrl("https://affiliate.shopee.co.th/api/v3/offer/product/list/extra")).toBe(false);
    expect(isListUrl("https://shopee.co.th/api/v3/offer/product/list")).toBe(false);
    expect(isListUrl("https://affiliate.shopee.co.th.evil.test/api/v3/offer/product/list")).toBe(false);
    expect(isListUrl("http://affiliate.shopee.co.th/api/v3/offer/product/list")).toBe(false);
    expect(isListUrl("/api/v3/offer/product/list")).toBe(false);
    expect(isListUrl("not a url")).toBe(false);
  });
});

describe("parseListResponse", () => {
  it("returns the item list of a good response", () => {
    expect(parseListResponse(LIST_URL, ok)).toHaveLength(11);
  });

  it("drops a body over 2 MB", () => {
    expect(parseListResponse(LIST_URL, " ".repeat(MAX_BODY_CHARS + 1) + ok)).toBeNull();
  });

  it("drops bad JSON, non-objects, code != 0, a missing or non-array list", () => {
    expect(parseListResponse(LIST_URL, "{not json")).toBeNull();
    expect(parseListResponse(LIST_URL, "null")).toBeNull();
    expect(parseListResponse(LIST_URL, JSON.stringify({ code: 1, data: { list: [] } }))).toBeNull();
    expect(parseListResponse(LIST_URL, JSON.stringify({ data: { list: [] } }))).toBeNull();
    expect(parseListResponse(LIST_URL, JSON.stringify({ code: 0, data: {} }))).toBeNull();
    expect(parseListResponse(LIST_URL, JSON.stringify({ code: 0, data: { list: {} } }))).toBeNull();
  });

  it("drops a list over the item cap and any other URL", () => {
    const big = JSON.stringify({ code: 0, data: { list: new Array(MAX_ITEMS + 1).fill({}) } });
    expect(parseListResponse(LIST_URL, big)).toBeNull();
    expect(parseListResponse("https://affiliate.shopee.co.th/api/v3/other", ok)).toBeNull();
  });
});
