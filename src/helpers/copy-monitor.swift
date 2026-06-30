import ApplicationServices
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

guard let tap = CGEvent.tapCreate(
  tap: .cgSessionEventTap,
  place: .headInsertEventTap,
  options: .listenOnly,
  eventsOfInterest: CGEventMask(eventMask),
  callback: callback,
  userInfo: nil
) else {
  emit("UNAVAILABLE")
  exit(0)
}

emit("READY")

let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
CFRunLoopRun()
