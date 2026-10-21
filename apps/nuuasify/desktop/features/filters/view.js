import { escapeHtml as html } from "../../shared/format.js";
import { productIcon } from "../../shared/ui/product-icon.js";

export function renderFilters(products) {
  return `<section class="page-section"><h2 class="section-heading">제품 필터</h2><p class="section-note">선택하지 않으면 모든 제품을 표시합니다.</p>${products.map(product => `<label class="filter-option"><input type="checkbox" data-product="${html(product.key)}" ${product.isSelected ? "checked" : ""} />${productIcon(product.key)}${html(product.name)}</label>`).join("")}<button class="secondary" data-action="apply-filter">목록 보기</button><button class="text-button" data-action="clear-filter">초기화</button></section>`;
}
