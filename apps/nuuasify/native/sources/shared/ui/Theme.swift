import AppKit
import SwiftUI

// Mirrors desktop/shared/theme.css. Native controls share the product's visual
// language instead of inheriting the user's macOS control appearance.
enum AppTheme {
  static let brand = color(0x35383b)
  static let text = color(0x1d1e20)
  static let muted = color(0x4e5156)
  static let canvas = Color.white
  static let brandSoft = color(0xe9e9e9)
  static let brandTint = color(0xf6f6f6)
  static let surfaceLight = color(0xf6f6f6)
  static let surface = color(0xf1f1f1)
  static let surfaceHover = color(0xebebeb)
  static let line = color(0xe8eaed)
  static let lineStrong = color(0xd2d5db)
  static let controlOff = color(0xadb4bd)
  static let completed = color(0x30c82d)
  static let warning = color(0xfb9700)
  static let warningSoft = color(0xfff5e5)
  static let warningLabel = color(0x8e631f)
  static let error = color(0xf30b35)
  static let errorSoft = color(0xfef3f5)
  static func color(_ rgb: UInt32) -> Color {
    Color(.sRGB, red: Double((rgb >> 16) & 255) / 255,
      green: Double((rgb >> 8) & 255) / 255, blue: Double(rgb & 255) / 255, opacity: 1)
  }
}

struct AppButtonStyle: ButtonStyle {
  enum Kind { case primary, secondary, text, icon }
  var kind: Kind = .secondary
  @Environment(\.isEnabled) private var isEnabled
  @State private var hovered = false
  init(_ kind: Kind = .secondary) { self.kind = kind }
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: kind == .text ? 10 : 11, weight: kind == .text ? .regular : .semibold))
      .padding(.horizontal, kind == .icon ? 0 : kind == .text ? 9 : 13)
      .padding(.vertical, kind == .icon ? 0 : kind == .text ? 9 : 8)
      .frame(width: kind == .icon ? 26 : nil, height: kind == .icon ? 26 : nil)
      .foregroundColor(kind == .primary ? .white : kind == .icon ? AppTheme.muted : AppTheme.brand)
      .background(kind == .primary ? AppTheme.brand : kind == .secondary
        ? (hovered || configuration.isPressed ? AppTheme.surfaceHover : AppTheme.surface)
        : (hovered || configuration.isPressed ? AppTheme.surface : .clear))
      .cornerRadius(kind == .icon ? 4 : 5)
      .opacity(isEnabled ? 1 : 0.55)
      .contentShape(Rectangle())
      .onHover { hovered = $0 }
  }
}

struct AppFieldStyle: TextFieldStyle {
  var fontSize: CGFloat = 12
  var verticalPadding: CGFloat = 8
  var horizontalPadding: CGFloat = 9
  var radius: CGFloat = 5
  func _body(configuration: TextField<Self._Label>) -> some View {
    configuration.textFieldStyle(.plain).font(.system(size: fontSize))
      .padding(.vertical, verticalPadding).padding(.horizontal, horizontalPadding)
      .background(AppTheme.surface).cornerRadius(radius)
      .overlay(RoundedRectangle(cornerRadius: radius).strokeBorder(AppTheme.lineStrong, lineWidth: 1))
  }
}

struct AppToggleStyle: ToggleStyle {
  func makeBody(configuration: Configuration) -> some View {
    Button { configuration.isOn.toggle() } label: {
      HStack(spacing: 12) {
        configuration.label
        Spacer(minLength: 0)
        Capsule().fill(configuration.isOn ? AppTheme.brand : AppTheme.controlOff)
          .frame(width: 27, height: 16)
          .overlay(Circle().fill(.white).frame(width: 12, height: 12)
            .offset(x: configuration.isOn ? 5.5 : -5.5))
      }.contentShape(Rectangle())
    }.buttonStyle(.plain).accessibilityRepresentation {
      Toggle(isOn: configuration.$isOn) { configuration.label }.toggleStyle(.switch)
    }
  }
}

struct AppSegmentedControl: View {
  @Environment(\.isEnabled) private var isEnabled
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let options: [(String, String)]
  var counts: [String: String] = [:]
  var countsLoading = false
  @Binding var selection: String
  @FocusState private var focusedOption: String?
  var body: some View {
    HStack(spacing: 4) {
      ForEach(options, id: \.0) { option in
        Button { selection = option.0 } label: {
          HStack(spacing: 3) {
            Text(option.1).font(.system(size: 11, weight: .semibold))
            if countsLoading {
              SkeletonBlock().frame(width: 16, height: 10)
            } else if let count = counts[option.0] { Text(count).font(.system(size: 10)) }
          }
            .frame(maxWidth: .infinity).padding(.vertical, 7)
            .foregroundColor(selection == option.0 ? AppTheme.brand : AppTheme.muted)
            .contentShape(Rectangle())
        }.buttonStyle(.plain).focused($focusedOption, equals: option.0)
          .accessibilityAddTraits(selection == option.0 ? .isSelected : [])
      }
    }.background {
      GeometryReader { geometry in
        let segmentWidth = (geometry.size.width - CGFloat(max(0, options.count - 1)) * 4) / CGFloat(max(1, options.count))
        if let index = options.firstIndex(where: { $0.0 == selection }) {
          RoundedRectangle(cornerRadius: 4).fill(AppTheme.canvas)
            .shadow(color: Color.black.opacity(0.15), radius: 1, y: 1)
            .frame(width: segmentWidth)
            .offset(x: CGFloat(index) * (segmentWidth + 4))
            // Animate only the selection background, never the list or its counts.
            .animation(reduceMotion ? nil : .timingCurve(0.2, 0.8, 0.2, 1, duration: 0.18), value: selection)
        }
      }.allowsHitTesting(false).accessibilityHidden(true)
    }.padding(3).background(AppTheme.surface).cornerRadius(6)
      .opacity(isEnabled ? 1 : 0.45)
      .onMoveCommand { direction in
        guard isEnabled, let focusedOption,
          let current = options.firstIndex(where: { $0.0 == focusedOption }) else { return }
        let next = direction == .left || direction == .up ? current - 1 : current + 1
        let nextOption = options[(next + options.count) % options.count].0
        selection = nextOption
        self.focusedOption = nextOption
      }
      .background(Button("") { selectEdge(first: true) }
        .keyboardShortcut(KeyEquivalent("\u{f729}"), modifiers: []).disabled(focusedOption == nil).hidden().accessibilityHidden(true))
      .background(Button("") { selectEdge(first: false) }
        .keyboardShortcut(KeyEquivalent("\u{f72b}"), modifiers: []).disabled(focusedOption == nil).hidden().accessibilityHidden(true))
  }
  private func selectEdge(first: Bool) {
    guard isEnabled, let option = first ? options.first : options.last else { return }
    selection = option.0; focusedOption = option.0
  }
}

struct ProductIcon: View {
  let product: String
  var size: CGFloat = 15

  private static let logos: [String: NSImage] = {
    let products = ["jira", "gitlab", "confluence", "figma", "bitbucket"]
    let bundledLogos = products.compactMap { product -> (String, NSImage)? in
      guard let url = Bundle.main.url(forResource: product, withExtension: "png", subdirectory: "product-icons"),
        let image = NSImage(contentsOf: url)
      else { return nil }
      return (product, image)
    }
    return Dictionary(uniqueKeysWithValues: bundledLogos)
  }()

  var body: some View {
    Group {
      if let logo = Self.logos[product] {
        Image(nsImage: logo).resizable().interpolation(.high).scaledToFit()
      } else {
        Image(systemName: "bell").resizable().scaledToFit().foregroundColor(AppTheme.muted)
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

// The same vectors as desktop/shared/ui/icons.js, in its 24-point coordinate
// system (the logo alone has a 26-point viewport). No font-dependent symbols.
struct AppIcon: View {
  let name: String
  var size: CGFloat = 18
  var body: some View {
    Canvas { context, bounds in
      let scale = min(bounds.width / (name == "logo" ? 26 : 24), bounds.height / 24)
      context.scaleBy(x: scale, y: scale)
      let style = StrokeStyle(lineWidth: 1.7, lineCap: .round, lineJoin: .round)
      if name == "logo" {
        var logo = Path()
        logo.move(to: CGPoint(x: 4, y: 21)); logo.addLine(to: CGPoint(x: 4, y: 9))
        logo.addCurve(to: CGPoint(x: 12, y: 2), control1: CGPoint(x: 4, y: 4.8), control2: CGPoint(x: 7.1, y: 2))
        logo.addCurve(to: CGPoint(x: 20, y: 9), control1: CGPoint(x: 16.9, y: 2), control2: CGPoint(x: 20, y: 4.8))
        for point in [CGPoint(x: 20,y: 21), CGPoint(x: 15.4,y: 21), CGPoint(x: 15.4,y: 9.4)] { logo.addLine(to: point) }
        logo.addCurve(to: CGPoint(x: 12, y: 6), control1: CGPoint(x: 15.4, y: 7.4), control2: CGPoint(x: 14.2, y: 6))
        logo.addCurve(to: CGPoint(x: 8.6, y: 9.4), control1: CGPoint(x: 9.8, y: 6), control2: CGPoint(x: 8.6, y: 7.4))
        logo.addLine(to: CGPoint(x: 8.6, y: 21)); logo.closeSubpath()
        logo.addEllipse(in: CGRect(x: 21,y: 1,width: 4,height: 4))
        context.fill(logo, with: .foreground)
      } else {
        context.stroke(vector, with: .foreground, style: style)
      }
    }.frame(width: size, height: size).accessibilityHidden(true)
  }
  private var vector: Path {
    var p = Path()
    func lines(_ points: [(CGFloat, CGFloat)]) {
      guard let first = points.first else { return }
      p.move(to: CGPoint(x: first.0, y: first.1))
      for point in points.dropFirst() { p.addLine(to: CGPoint(x: point.0, y: point.1)) }
    }
    func circle(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat) {
      p.addEllipse(in: CGRect(x: x-radius,y: y-radius,width: 2*radius,height: 2*radius))
    }
    switch name {
    case "close": lines([(6,6),(18,18)]); lines([(6,18),(18,6)])
    case "search": circle(10,10,6); lines([(15,15),(20,20)])
    case "chevron": lines([(9,5),(16,12),(9,19)])
    case "filter": lines([(4,5),(20,5)]); lines([(7,12),(17,12)]); lines([(10,19),(14,19)])
    case "check": lines([(5,12),(9,16),(20,5)])
    case "mark-read": circle(12,12,9); lines([(8,12),(10.7,14.7),(16,9)])
    case "arrow": lines([(7,17),(17,7)]); lines([(7,7),(17,7),(17,17)])
    case "info": circle(12,12,9); lines([(12,11),(12,17)]); circle(12,7,0.1)
    case "accounts":
      circle(9,8,4); lines([(2,21),(2,18)])
      p.addCurve(to: CGPoint(x:16,y:18),control1:CGPoint(x:2,y:8.67),control2:CGPoint(x:16,y:8.67))
      p.addLine(to: CGPoint(x:16,y:21)); lines([(19,8),(19,16)]); lines([(15,12),(23,12)])
    case "bell":
      p.move(to: CGPoint(x:18,y:8)); p.addCurve(to: CGPoint(x:6,y:8),control1:CGPoint(x:18,y:0),control2:CGPoint(x:6,y:0))
      p.addCurve(to:CGPoint(x:3,y:17),control1:CGPoint(x:6,y:15),control2:CGPoint(x:3,y:15))
      p.addLine(to:CGPoint(x:21,y:17)); p.addCurve(to:CGPoint(x:18,y:8),control1:CGPoint(x:21,y:15),control2:CGPoint(x:18,y:15)); lines([(10,21),(14,21)])
    case "work":
      lines([(3,5),(21,5),(21,9)]); p.addCurve(to:CGPoint(x:21,y:15),control1:CGPoint(x:17,y:9),control2:CGPoint(x:17,y:15))
      for point in [CGPoint(x:21,y:19),CGPoint(x:3,y:19),CGPoint(x:3,y:15)] { p.addLine(to: point) }
      p.addCurve(to:CGPoint(x:3,y:9),control1:CGPoint(x:7,y:15),control2:CGPoint(x:7,y:9)); p.closeSubpath()
      lines([(15,5),(15,7)]); lines([(15,11),(15,13)]); lines([(15,17),(15,19)])
    case "refresh":
      p.addArc(center:CGPoint(x:12,y:12),radius:8,startAngle:.degrees(-14.48),endAngle:.degrees(38.68),clockwise:true)
      lines([(20,4),(20,10),(14,10)])
    case "undo":
      lines([(9,5),(4,10),(9,15)]); lines([(4,10),(14,10)])
      p.addArc(center:CGPoint(x:14,y:15),radius:5,startAngle:.degrees(-90),endAngle:.degrees(90),clockwise:false)
      p.addLine(to:CGPoint(x:11,y:20))
    case "settings":
      lines([(9.66,4.35),(10.09,2.18),(13.91,2.18),(14.34,4.35),(15.76,4.94),(17.59,3.71),(20.29,6.41),(19.06,8.24),(19.65,9.66),(21.82,10.09),(21.82,13.91),(19.65,14.34),(19.06,15.76),(20.29,17.59),(17.59,20.29),(15.76,19.06),(14.34,19.65),(13.91,21.82),(10.09,21.82),(9.66,19.65),(8.24,19.06),(6.41,20.29),(3.71,17.59),(4.94,15.76),(4.35,14.34),(2.18,13.91),(2.18,10.09),(4.35,9.66),(4.94,8.24),(3.71,6.41),(6.41,3.71),(8.24,4.94),(9.66,4.35)])
      p.closeSubpath(); circle(12,12,3.2)
    default: circle(12,12,9)
    }
    return p
  }
}
