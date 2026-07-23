import ApplicationServices
import AppKit
import Foundation

func emit(_ value: String) {
  print(value)
  fflush(stdout)
}

let eventMask = (1 << CGEventType.keyDown.rawValue)

let callback: CGEventTapCallBack = { _, type, event, _ in
  guard type == .keyDown else { return Unmanaged.passUnretained(event) }
  let flags = event.flags
  guard flags.contains(.maskCommand) else { return Unmanaged.passUnretained(event) }
  let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
  if keyCode == 8 {
    emit("COPY")
  } else if keyCode == 7 {
    emit("CUT")
  } else if keyCode == 9 {
    emit("PASTE")
  }
  return Unmanaged.passUnretained(event)
}

let tap = CGEvent.tapCreate(
  tap: .cgSessionEventTap,
  place: .headInsertEventTap,
  options: .listenOnly,
  eventsOfInterest: CGEventMask(eventMask),
  callback: callback,
  userInfo: nil
)

emit("READY")

// NSPasteboard.changeCount is a cheap integer read.  Keeping this native avoids
// Electron repeatedly decoding clipboard images just to discover that nothing
// changed.
let pasteboard = NSPasteboard.general
var lastPasteboardChangeCount = pasteboard.changeCount
let pasteboardTimer = Timer(timeInterval: 0.25, repeats: true) { _ in
  let changeCount = pasteboard.changeCount
  guard changeCount != lastPasteboardChangeCount else { return }
  lastPasteboardChangeCount = changeCount
  emit("CLIPBOARD_CHANGED")
}

CFRunLoopAddTimer(CFRunLoopGetCurrent(), pasteboardTimer, .commonModes)
if let tap {
  let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
  CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
  CGEvent.tapEnable(tap: tap, enable: true)
} else {
  // Clipboard change monitoring remains fully functional without Input
  // Monitoring permission; only COPY/CUT/PASTE gesture hints are unavailable.
  emit("KEYBOARD_UNAVAILABLE")
}
CFRunLoopRun()
