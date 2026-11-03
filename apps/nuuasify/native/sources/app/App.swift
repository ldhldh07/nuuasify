import AppKit

@main
enum NuuasifyApplication {
  @MainActor static func main() {
    let arguments = Array(CommandLine.arguments.dropFirst())
    if arguments.first == "--cli" || arguments.first == "--storage"
      || arguments.first == "--install-cli"
    {
      let cliArguments = arguments.first == "--cli" ? Array(arguments.dropFirst()) : arguments
      let strings = cliArguments.map { strdup($0) }
      defer { strings.forEach { free($0) } }
      let pointers = strings.map { UnsafePointer<CChar>($0) }
      let code = pointers.withUnsafeBufferPointer {
        nuuasify_core_cli(Int32($0.count), $0.baseAddress)
      }
      exit(code)
    }
    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)
    let delegate = NativeHost(arguments: arguments)
    application.delegate = delegate
    withExtendedLifetime(delegate) { application.run() }
  }
}
