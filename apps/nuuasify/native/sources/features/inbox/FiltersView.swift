import SwiftUI

struct FiltersView: View {
  @ObservedObject var store: AppStore
  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("제품 필터").font(.system(size: 11, weight: .semibold))
      Text("선택하지 않으면 모든 제품을 표시합니다.").font(.system(size: 10)).foregroundColor(AppTheme.muted)
      ForEach(store.inbox.availableProducts, id: \.self) { product in
        Toggle(isOn: Binding(get: { store.inbox.selectedProducts.contains(product) }, set: { selected in
          store.inbox.setProduct(product, selected: selected)
        })) { HStack(spacing: 7) { ProductIcon(product: product); Text(productName(product)) } }
          .toggleStyle(.checkbox).font(.system(size: 11))
      }
      HStack(spacing: 0) {
        Button("목록 보기") { store.selectPage(.inbox) }.buttonStyle(AppButtonStyle(.secondary))
        Button("초기화") { store.inbox.resetProducts() }.buttonStyle(AppButtonStyle(.text))
      }
      Spacer()
    }.padding(.horizontal, 17).padding(.vertical, 15).frame(maxWidth: .infinity, alignment: .leading)
  }
}
