export const PRODUCTS = {
  jira: { name: "Jira", color: "#0c66e4", glyph: "J" },
  gitlab: { name: "GitLab", color: "#d94f00", glyph: "G" },
  confluence: { name: "Confluence", color: "#2684ff", glyph: "C" },
  bitbucket: { name: "Bitbucket", color: "#0052cc", glyph: "B" },
};
const productPriority = new Map(Object.keys(PRODUCTS).map((product, index) => [product, index]));
export function orderProducts(products) {
  return [...new Set(products)].toSorted((a, b) => (productPriority.get(a) ?? 99) - (productPriority.get(b) ?? 99) || a.localeCompare(b));
}
