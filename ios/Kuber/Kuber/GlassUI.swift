import SwiftUI
import UIKit

/// The web app's look (apps/web/src/lib/styles/app.css and luxe.css) on the phone: the same night and
/// day tokens, a still light field behind every screen, cards that are glass by tint with a hairline
/// edge and top highlight, gold for the one action, and serif headings.
enum KuberPalette {
    static let ink0 = adaptive(light: 0xF4F2ED, dark: 0x04060C)
    static let ink1 = adaptive(light: 0xFBFAF7, dark: 0x080C16)
    static let text = adaptive(light: 0x1A1A1F, dark: 0xF3F1EC)
    static let brass = adaptive(light: 0x9A6410, dark: 0xF0A93B)
    static let brassLight = adaptive(light: 0x7D4F0A, dark: 0xF9D296)
    static let brassInk = adaptive(light: 0xFFFFFF, dark: 0x050505)
    static let sage = adaptive(light: 0x16714F, dark: 0x6EE7B7)

    static let glassTop = adaptive(light: 0xFFFFFF, 0.90, dark: 0xFFFFFF, 0.085)
    static let glassBottom = adaptive(light: 0xFFFFFF, 0.56, dark: 0xFFFFFF, 0.025)
    static let glassEdge = adaptive(light: 0x5C4218, 0.14, dark: 0xFFFFFF, 0.11)
    static let glassShine = adaptive(light: 0xFFFFFF, 0.95, dark: 0xFFFFFF, 0.20)
    static let field = adaptive(light: 0xFFFFFF, 0.72, dark: 0x02040A, 0.46)
    /// A list row: the same glass, flat, so neighbouring rows read as one card.
    static let row = adaptive(light: 0xFFFFFF, 0.72, dark: 0xFFFFFF, 0.055)
    static let lift = adaptive(light: 0x422E10, 0.20, dark: 0x000000, 0.55)

    static let glow1 = adaptive(light: 0xD69E3E, 0.26, dark: 0xF0A93B, 0.17)
    static let glow2 = adaptive(light: 0x802234, 0.11, dark: 0x3468D6, 0.24)
    static let glow3 = adaptive(light: 0x3468BE, 0.10, dark: 0x804ABE, 0.13)

    static let glass = LinearGradient(colors: [glassTop, glassBottom], startPoint: .topLeading, endPoint: .bottomTrailing)
    static let gild = LinearGradient(stops: [.init(color: adaptive(light: 0xB57C1E, dark: 0xFBE0AB), location: 0),
                                             .init(color: adaptive(light: 0x9A6410, dark: 0xF0A93B), location: 0.5),
                                             .init(color: adaptive(light: 0x7A4C08, dark: 0xC9821C), location: 1)],
                                     startPoint: .topLeading, endPoint: .bottomTrailing)

    private static func adaptive(light: UInt32, _ lightAlpha: CGFloat = 1, dark: UInt32, _ darkAlpha: CGFloat = 1) -> Color {
        Color(uiColor: UIColor { traits in
            let isLight = traits.userInterfaceStyle == .light
            let hex = isLight ? light : dark
            return UIColor(red: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
                           blue: CGFloat(hex & 0xff) / 255, alpha: isLight ? lightAlpha : darkAlpha)
        })
    }
}

/// The light field behind a screen, so translucent surfaces have something to refract. It does not move.
struct KuberBackground: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        GeometryReader { geometry in
            let span = max(geometry.size.width, geometry.size.height)
            ZStack {
                KuberPalette.ink0
                if !reduceTransparency {
                    glow(KuberPalette.glow1, at: UnitPoint(x: 0.92, y: -0.02), radius: span * 0.55)
                    glow(KuberPalette.glow2, at: UnitPoint(x: -0.10, y: 0.34), radius: span * 0.60)
                    glow(KuberPalette.glow3, at: UnitPoint(x: 0.75, y: 1.06), radius: span * 0.52)
                }
            }
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func glow(_ color: Color, at center: UnitPoint, radius: CGFloat) -> some View {
        RadialGradient(colors: [color, color.opacity(0)], center: center, startRadius: 0, endRadius: radius)
    }
}

struct KuberGlassCard: ViewModifier {
    var cornerRadius: CGFloat = 22
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        content
            .background {
                ZStack {
                    if reduceTransparency { shape.fill(KuberPalette.ink1) }
                    shape.fill(KuberPalette.glass)
                }
                .shadow(color: KuberPalette.lift, radius: 22, y: 14)
            }
            .overlay { KuberEdge(shape: shape) }
    }
}

/// Hairline edge with a brighter top, the highlight that makes a flat tint read as glass.
private struct KuberEdge<S: InsettableShape>: View {
    let shape: S

    var body: some View {
        ZStack {
            shape.strokeBorder(KuberPalette.glassEdge, lineWidth: 1)
            shape.strokeBorder(LinearGradient(colors: [KuberPalette.glassShine, .clear], startPoint: .top, endPoint: .center), lineWidth: 1)
        }
        .allowsHitTesting(false)
    }
}

extension View {
    func kuberGlassCard(cornerRadius: CGFloat = 22) -> some View {
        modifier(KuberGlassCard(cornerRadius: cornerRadius))
    }

    /// A card inside a card.
    func kuberInset(cornerRadius: CGFloat = 14) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return background(KuberPalette.glass, in: shape).overlay { KuberEdge(shape: shape) }
    }

    /// A text field's well.
    func kuberField(cornerRadius: CGFloat = 14) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return background(KuberPalette.field, in: shape).overlay { shape.strokeBorder(KuberPalette.glassEdge, lineWidth: 1) }
    }

    /// A scrolling screen, list or form on the light field.
    func kuberScreen() -> some View {
        scrollContentBackground(.hidden).background { KuberBackground() }
    }

    /// Glass rows for the lists and forms: apply to a Group around their content.
    func kuberRows() -> some View {
        listRowBackground(KuberPalette.row)
    }

    /// A page heading: serif, fading from the type colour into brass.
    func kuberHeading() -> some View {
        font(.system(.largeTitle, design: .serif))
            .foregroundStyle(LinearGradient(colors: [KuberPalette.text, KuberPalette.text, KuberPalette.brassLight], startPoint: .leading, endPoint: .trailing))
    }
}

/// Serif navigation titles, matching the web's headings.
@MainActor
enum KuberChrome {
    static func apply() {
        let bar = UINavigationBar.appearance()
        bar.largeTitleTextAttributes = [.font: serif(.largeTitle, weight: .regular)]
        bar.titleTextAttributes = [.font: serif(.headline, weight: .medium)]
    }

    private static func serif(_ style: UIFont.TextStyle, weight: UIFont.Weight) -> UIFont {
        let size = UIFontDescriptor.preferredFontDescriptor(withTextStyle: style).pointSize
        let base = UIFont.systemFont(ofSize: size, weight: weight)
        return base.fontDescriptor.withDesign(.serif).map { UIFont(descriptor: $0, size: size) } ?? base
    }
}

/// The one gold action.
struct KuberPrimaryButtonStyle: ButtonStyle {
    var compact = false

    func makeBody(configuration: Configuration) -> some View {
        KuberButtonBody(configuration: configuration, prominent: true, compact: compact, active: false)
    }
}

/// Every other action: a glass capsule.
struct KuberSecondaryButtonStyle: ButtonStyle {
    var compact = false
    /// A toggle that is on (for example Mute) is edged and labelled in brass.
    var active = false

    func makeBody(configuration: Configuration) -> some View {
        KuberButtonBody(configuration: configuration, prominent: false, compact: compact, active: active)
    }
}

private struct KuberButtonBody: View {
    let configuration: ButtonStyle.Configuration
    let prominent: Bool
    let compact: Bool
    let active: Bool
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .headline)
            .foregroundStyle(ink)
            .tint(ink)
            .padding(.horizontal, compact ? 14 : 18)
            .padding(.vertical, compact ? 8 : 12)
            .background {
                if prominent {
                    Capsule().fill(KuberPalette.gild)
                        .shadow(color: KuberPalette.brass.opacity(0.35), radius: 12, y: 6)
                } else {
                    Capsule().fill(KuberPalette.glass)
                }
            }
            .overlay { Capsule().strokeBorder(edge, lineWidth: 1) }
            .opacity(isEnabled ? (configuration.isPressed ? 0.85 : 1) : 0.45)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
    }

    private var ink: Color {
        if prominent { return KuberPalette.brassInk }
        if configuration.role == .destructive { return .red }
        return active ? KuberPalette.brass : KuberPalette.text
    }

    private var edge: Color {
        if prominent { return .white.opacity(0.35) }
        return active ? KuberPalette.brass.opacity(0.55) : KuberPalette.glassEdge
    }
}
