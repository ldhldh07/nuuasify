import { PRODUCTS } from "../products.js";

export function productIcon(product) {
  const item = PRODUCTS[product] || { color: "#6b778c", glyph: "N" };
  return `<span class="product-icon" style="background:${item.color}" aria-hidden="true">${item.glyph}</span>`;
}
