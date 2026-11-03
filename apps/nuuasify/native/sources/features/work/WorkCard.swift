import Foundation

struct WorkCard: Identifiable {
  let raw: JSONValue
  var id: String { raw["id"].string }
  var key: String { raw["key"].string }
  var title: String { raw["title"].string }
  var url: String { raw["url"].string }
  var status: String { raw["issue"]["status"].string }
  var statusCategory: String { raw["issue"]["statusCategory"].string }
  var roles: [String] {
    raw["relationships"].array.map { role in
      ["assignee": "담당자", "reporter": "보고자", "reference": "참조자", "watcher": "지켜보는 중"][role.string]
        ?? role.string
    }
  }
  var mergeRequests: [JSONValue] { raw["mergeRequests"].array }
}
