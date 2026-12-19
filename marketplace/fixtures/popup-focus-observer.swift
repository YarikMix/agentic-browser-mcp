import AppKit
import Foundation

// LaunchServices starts this executable inside a uniquely identified private .app.
let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let requestFile = root.appendingPathComponent("control-request.json")
let responseFile = root.appendingPathComponent("control-response.json")
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 360, height: 100),
                      styleMask: [.titled], backing: .buffered, defer: false)
window.title = "Private popup focus acceptance control"
var events: [Int32] = []
var confirmedForeground: [Int32] = []
var spaceEvents: [Double] = []
var windowEvents: [String] = []
let spaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
) { _ in spaceEvents.append(Date().timeIntervalSince1970) }
let keyObserver = NotificationCenter.default.addObserver(
    forName: NSWindow.didBecomeKeyNotification, object: window, queue: .main
) { _ in windowEvents.append("became-key") }
let resignObserver = NotificationCenter.default.addObserver(
    forName: NSWindow.didResignKeyNotification, object: window, queue: .main
) { _ in windowEvents.append("resigned-key") }
var lastID = 0
func state(_ id: Int) -> [String: Any] {
    return ["id": id, "pid": ProcessInfo.processInfo.processIdentifier,
            "bundleId": Bundle.main.bundleIdentifier ?? "",
            "activationPolicy": app.activationPolicy().rawValue,
            "frontPid": NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1,
            "events": events, "confirmedForeground": confirmedForeground,
            "spaceEvents": spaceEvents, "windowEvents": windowEvents,
            "controlKey": window.isKeyWindow]
}
func emit(_ value: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: value)
    try! data.write(to: responseFile, options: .atomic)
}
let observer = NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
) { notification in
    if let running = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
        events.append(running.processIdentifier)
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == running.processIdentifier {
            confirmedForeground.append(running.processIdentifier)
        }
    }
}
// One request at a time; atomic files avoid pipe/stdin inheritance through LaunchServices.
let timer = Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { _ in
    guard let data = try? Data(contentsOf: requestFile),
          let command = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let id = command["id"] as? Int, id > lastID,
          let action = command["action"] as? String else { return }
    lastID = id
    if action == "reset" {
        events.removeAll()
        confirmedForeground.removeAll()
        spaceEvents.removeAll()
        windowEvents.removeAll()
    }
    emit(state(id))
    if action == "terminate" { app.terminate(nil) }
}
DispatchQueue.main.async {
    window.makeKeyAndOrderFront(nil)
    emit(state(0))
}
app.run()
timer.invalidate()
NSWorkspace.shared.notificationCenter.removeObserver(observer)
NSWorkspace.shared.notificationCenter.removeObserver(spaceObserver)
NotificationCenter.default.removeObserver(keyObserver)
NotificationCenter.default.removeObserver(resignObserver)
