import AppKit
import Foundation

let filePaths = Array(CommandLine.arguments.dropFirst())
guard let firstPath = filePaths.first else {
  exit(1)
}

let pasteboard = NSPasteboard.general
let filenamesType = NSPasteboard.PasteboardType("NSFilenamesPboardType")
pasteboard.clearContents()

let fileURLs = filePaths.map { NSURL(fileURLWithPath: $0) }
let wroteObjects = pasteboard.writeObjects(fileURLs)
pasteboard.addTypes([filenamesType, .fileURL], owner: nil)
let wroteFiles = pasteboard.setPropertyList(filePaths, forType: filenamesType)
let wroteURL = pasteboard.setString(URL(fileURLWithPath: firstPath).absoluteString, forType: .fileURL)

exit((wroteObjects || wroteFiles) && wroteURL ? 0 : 1)
