#if canImport(SQLite3)
  import Foundation
  import SQLite3

  public enum SqliteMbtiles {
    /// The metadata table (names in lower case) of a file that has at least one tile.
    public static func read(_ url: URL) -> [String: String]? {
      var db: OpaquePointer?
      defer { sqlite3_close(db) }
      // Immutable: the file never changes, and SQLite may not create journal files next to it.
      guard sqlite3_open_v2(url.absoluteString + "?immutable=1", &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil) == SQLITE_OK
      else { return nil }
      var meta: [String: String] = [:]
      guard
        rows(db, "SELECT name, value FROM metadata", { row in
          if let k = sqlite3_column_text(row, 0), let v = sqlite3_column_text(row, 1) {
            meta[String(cString: k).lowercased()] = String(cString: v)
          }
        }) != nil, rows(db, "SELECT 1 FROM tiles LIMIT 1", { _ in }) == 1
      else { return nil }
      return meta
    }

    /// Number of rows, nil on any error.
    private static func rows(_ db: OpaquePointer?, _ sql: String, _ each: (OpaquePointer?) -> Void) -> Int? {
      var statement: OpaquePointer?
      defer { sqlite3_finalize(statement) }
      guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { return nil }
      var n = 0
      while true {
        switch sqlite3_step(statement) {
        case SQLITE_ROW:
          n += 1
          each(statement)
        case SQLITE_DONE: return n
        default: return nil
        }
      }
    }
  }
#endif
