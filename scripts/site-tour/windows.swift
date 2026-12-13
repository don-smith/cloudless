import CoreGraphics
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
for w in list where (w[kCGWindowLayer as String] as? Int) == 0 {
  let pid = w[kCGWindowOwnerPID as String] as! Int
  let b = w[kCGWindowBounds as String] as! [String: Any]
  print(w[kCGWindowNumber as String]!, pid, w[kCGWindowOwnerName as String] ?? "", w[kCGWindowName as String] ?? "-", b["Width"]!, b["Height"]!)
}
