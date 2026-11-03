import Foundation

struct CommentRuleDraft: Identifiable {
  // Editor identity survives editable rule IDs, reordering, and snapshot refreshes.
  let id = UUID()
  var ruleID: String, name: String, enabled: Bool, pattern: String, flags: String
  var titleTemplate: String, descriptionTemplate: String, actorMode: String, actorNames: String
  init(_ value: JSONValue) {
    ruleID = value["id"].string
    name = value["name"].string
    enabled = value["enabled"] != .bool(false)
    pattern = value["pattern"].string
    flags = value["flags"].string
    titleTemplate = value["titleTemplate"].string
    descriptionTemplate = value["descriptionTemplate"].string
    actorMode =
      value["actorFilter"]["mode"].string.isEmpty ? "all" : value["actorFilter"]["mode"].string
    actorNames = value["actorFilter"]["names"].array.map(\.string).joined(separator: "\n")
  }
  var value: JSONValue {
    .object([
      "id": .string(ruleID), "name": .string(name), "enabled": .bool(enabled),
      "pattern": .string(pattern),
      "flags": .string(flags.trimmingCharacters(in: .whitespacesAndNewlines)),
      "titleTemplate": .string(titleTemplate), "descriptionTemplate": .string(descriptionTemplate),
      "actorFilter": .object([
        "mode": .string(actorMode),
        "names": .array(
          actorNames.components(separatedBy: .newlines).map {
            $0.trimmingCharacters(in: .whitespacesAndNewlines)
          }.filter { !$0.isEmpty }.map(JSONValue.string)),
      ]),
    ])
  }
}
