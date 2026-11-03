import SwiftUI

// Match the original one-second refresh rotation. Mounting the animated child
// only while busy gives SwiftUI ownership of its lifetime and cancellation.
struct RefreshIcon: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let isRefreshing: Bool
  var size: CGFloat = 18
  var body: some View {
    Group {
      if isRefreshing && !reduceMotion {
        SpinningRefreshIcon(size: size)
      } else {
        AppIcon(name: "refresh", size: size)
      }
    }.accessibilityHidden(true)
  }
}

private struct SpinningRefreshIcon: View {
  let size: CGFloat
  @State private var rotating = false
  var body: some View {
    AppIcon(name: "refresh", size: size)
      .rotationEffect(.degrees(rotating ? 360 : 0))
      .animation(.linear(duration: 1).repeatForever(autoreverses: false), value: rotating)
      .onAppear { rotating = true }
  }
}

// CSS skeleton-pulse takes 1.5 seconds for the full low/high/low cycle.
// SwiftUI animates the opacity directly; no polling timer or loading state lives
// in the placeholder. Reduced motion keeps the original static .7 opacity.
struct SkeletonBlock: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var pulsing = false
  var body: some View {
    RoundedRectangle(cornerRadius: 4).fill(AppTheme.line)
      .opacity(reduceMotion ? 0.7 : pulsing ? 1 : 0.45)
      .animation(
        reduceMotion ? nil : .easeInOut(duration: 0.75).repeatForever(autoreverses: true),
        value: pulsing
      )
      .onAppear { pulsing = !reduceMotion }
      .onChange(of: reduceMotion) { pulsing = !$0 }
      .accessibilityHidden(true)
  }
}

struct LoadingSkeletonView: View {
  enum Kind { case inbox, work }
  let kind: Kind
  var body: some View {
    VStack(spacing: 0) {
      if kind == .work {
        VStack(spacing: 9) {
          workCard
          workCard
        }.padding(.top, 9)
      } else {
        VStack(spacing: 0) {
          notification
          notification
          notification
        }.padding(.horizontal, 12).padding(.vertical, 8)
        Spacer(minLength: 0)
      }
    }.frame(maxWidth: .infinity, alignment: .topLeading)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(kind == .work ? "담당 업무와 리뷰 요청을 가져오고 있어요." : "알림을 가져오고 있어요.")
  }

  private var workCard: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        SkeletonBlock().frame(width: 62, height: 11)
        SkeletonBlock().frame(width: 43, height: 23)
        Spacer(minLength: 0)
      }.padding(.bottom, 15)
      SkeletonLine(fraction: 0.88, height: 12).padding(.bottom, 9)
      SkeletonLine(fraction: 0.63, height: 10).padding(.bottom, 9)
      SkeletonLine(fraction: 0.4, height: 9)
      HStack(spacing: 5) {
        SkeletonBlock().frame(width: 56, height: 24)
        SkeletonBlock().frame(width: 56, height: 24)
        Spacer(minLength: 0)
      }.padding(.top, 17)
    }.padding(.horizontal, 11).padding(.vertical, 13).padding(1)
      .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(AppTheme.line, lineWidth: 1))
  }

  private var notification: some View {
    VStack(spacing: 0) {
      HStack(alignment: .top, spacing: 10) {
        SkeletonBlock().frame(width: 20, height: 20)
        VStack(alignment: .leading, spacing: 0) {
          SkeletonLine(fraction: 0.88, height: 12).padding(.bottom, 9)
          SkeletonLine(fraction: 0.63, height: 10).padding(.bottom, 9)
        }.frame(maxWidth: .infinity)
        SkeletonBlock().frame(width: 20, height: 9)
      }.padding(.vertical, 18)
      Rectangle().fill(AppTheme.line).frame(height: 1)
    }
  }
}

private struct SkeletonLine: View {
  let fraction: CGFloat
  let height: CGFloat
  var body: some View {
    GeometryReader { geometry in
      SkeletonBlock().frame(width: geometry.size.width * fraction, height: height)
    }.frame(height: height)
  }
}
