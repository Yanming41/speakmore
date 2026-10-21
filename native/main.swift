// 仿刻客户端的原生小帮手：听热键、把文字贴进当前输入框。
// 这两件事 Electron 自己做不了，原版也是交给 Swift 写的库和子进程（docs/07-native-helpers.md）。
//
// 和父进程用"一行一个 JSON"通信：
//   标准输出  {"event":"ready","listen":true,"trusted":true,"capture":true}
//                                                               启动完成，附两项权限的状态；capture：截不截得住 esc 和点击
//             {"event":"hotkey","down":true}                    热键按下 / 松开
//             {"event":"other_key"}                             热键按住时又按了别的键（是组合键，不是听写）
//             {"event":"pasted","id":1,"ok":true}               贴完了；ok 为 false 时文字留在剪贴板里
//             {"event":"escape"}                                截着的时候按了 esc
//             {"event":"click","id":"cancel"}                   截着的时候点了某一块
//             {"event":"context","id":1,"data":{…}}             读到的上下文（见"读上下文"）
//   标准输入  {"cmd":"paste","id":1,"text":"…"}
//             {"cmd":"capture","regions":[{"id":"cancel","x":0,"y":0,"width":28,"height":28}]}
//                                                               开始截：esc，和这几块（屏幕坐标）里的鼠标点击
//             {"cmd":"release"}                                 不截了
//             {"cmd":"context","id":1}                          读一次前台应用的上下文
// 父进程退出（标准输入关闭）时自己也退出。
//
// 热键用 --key 指定，是单独一个修饰键：right_option（默认）、right_command、right_control、fn。
// 原版用 fn；仿刻要和原版同时开着用，所以默认换成右 Option。
// --no-prompt：缺权限时不让系统弹授权提示，只照实报。
//
// 按键内容不出这个进程：除了热键的按下松开，只报"有别的键"，不报是哪个键。
// 例外只有 esc，而且只在父进程说"开始截"之后、"不截了"之前：那段时间它是用来取消听写的。

import AppKit
import ApplicationServices

/// 一个修饰键：键码用来认"是不是这个键的事件"，标志位用来认"它现在是按下还是松开"。
/// 左右两个 Option 共用 maskAlternate，要用设备相关的标志位（IOLLEvent.h 里的 NX_DEVICER*KEYMASK）才分得开。
struct Hotkey {
    let keyCode: Int64
    let flagMask: UInt64
}

let hotkeys: [String: Hotkey] = [
    "right_option": Hotkey(keyCode: 61, flagMask: 0x40),
    "right_command": Hotkey(keyCode: 54, flagMask: 0x10),
    "right_control": Hotkey(keyCode: 62, flagMask: 0x2000),
    "fn": Hotkey(keyCode: 63, flagMask: CGEventFlags.maskSecondaryFn.rawValue),
]
var hotkey = hotkeys["right_option"]!
let vKeyCode: CGKeyCode = 9
/// 剪贴板管理工具之间的约定：带这个类型的内容是临时的，不要记进历史
let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
/// 模拟粘贴之后等多久再恢复剪贴板。原版的值没有读到；太短的话目标应用还没来得及读
let restoreDelay: TimeInterval = 0.3

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          let line = String(data: data, encoding: .utf8) else {
        FileHandle.standardError.write("emit: 序列化失败 \(object)\n".data(using: .utf8)!)
        return
    }
    print(line)
    fflush(stdout)
}

// MARK: - 剪贴板

typealias PasteboardSnapshot = [[(NSPasteboard.PasteboardType, Data)]]

/// 存下剪贴板里每一项的每一种格式，这样图片、文件、富文本都能原样还回去
func snapshotPasteboard(_ pasteboard: NSPasteboard) -> PasteboardSnapshot {
    (pasteboard.pasteboardItems ?? []).map { item in
        item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
    }
}

func restorePasteboard(_ pasteboard: NSPasteboard, from snapshot: PasteboardSnapshot) {
    pasteboard.clearContents()
    let items = snapshot.map { entries -> NSPasteboardItem in
        let item = NSPasteboardItem()
        for (type, data) in entries { item.setData(data, forType: type) }
        return item
    }
    if !items.isEmpty { pasteboard.writeObjects(items) }
}

func writeTransientText(_ pasteboard: NSPasteboard, _ text: String) {
    pasteboard.clearContents()
    let item = NSPasteboardItem()
    item.setString(text, forType: .string)
    item.setData(Data(), forType: transientType)
    pasteboard.writeObjects([item])
}

// MARK: - 贴字

func postCommandV() {
    let source = CGEventSource(stateID: .combinedSessionState)
    for keyDown in [true, false] {
        let event = CGEvent(keyboardEventSource: source, virtualKey: vKeyCode, keyDown: keyDown)
        event?.flags = .maskCommand
        event?.post(tap: .cghidEventTap)
    }
}

/// 存剪贴板 → 写入文字 → 模拟 ⌘V → 恢复剪贴板。只有粘贴这一条路，和原版一样。
func paste(id: Int, text: String) {
    let pasteboard = NSPasteboard.general
    guard AXIsProcessTrusted() else {
        // 没有辅助功能权限时模拟按键不会生效。把文字留在剪贴板里，让用户自己按 ⌘V
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
        emit(["event": "pasted", "id": id, "ok": false, "reason": "not_trusted"])
        return
    }
    let saved = snapshotPasteboard(pasteboard)
    writeTransientText(pasteboard, text)
    postCommandV()
    DispatchQueue.main.asyncAfter(deadline: .now() + restoreDelay) {
        restorePasteboard(pasteboard, from: saved)
        emit(["event": "pasted", "id": id, "ok": true])
    }
}

// MARK: - 按键监听

var hotkeyIsDown = false
/// 回车一共按了多少次（主键盘和小键盘）。修改跟踪拿前后两次的差判断"按过回车"
var enterPresses = 0
var reportedOtherKey = false
var eventTap: CFMachPort?

let onKeyEvent: CGEventTapCallBack = { _, type, event, _ in
    switch type {
    case .tapDisabledByTimeout, .tapDisabledByUserInput:
        // 系统会在回调太慢或用户切换安全输入时停掉监听，要自己重新打开
        if let tap = eventTap { CGEvent.tapEnable(tap: tap, enable: true) }
    case .flagsChanged:
        // 别的键的事件也可能带着同一个标志位（比如方向键带 fn 的），所以先认键码
        guard event.getIntegerValueField(.keyboardEventKeycode) == hotkey.keyCode else {
            // 热键按住时又按了别的修饰键，同样是组合键
            reportOtherKeyIfHeld()
            break
        }
        let down = event.flags.rawValue & hotkey.flagMask != 0
        if down != hotkeyIsDown {
            hotkeyIsDown = down
            reportedOtherKey = false
            emit(["event": "hotkey", "down": down])
        }
    case .keyDown:
        reportOtherKeyIfHeld()
        // 修改跟踪要知道用户按没按回车（发出了消息），见下面的 field 命令
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        if code == 36 || code == 76 { enterPresses += 1 }
    default:
        break
    }
    return Unmanaged.passUnretained(event)
}

func reportOtherKeyIfHeld() {
    if hotkeyIsDown && !reportedOtherKey {
        reportedOtherKey = true
        emit(["event": "other_key"])
    }
}

func startKeyListener() -> Bool {
    let mask = CGEventMask(1 << CGEventType.flagsChanged.rawValue | 1 << CGEventType.keyDown.rawValue)
    // 只听不改：事件原样放行，系统和别的应用照常收到
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                      options: .listenOnly, eventsOfInterest: mask,
                                      callback: onKeyEvent, userInfo: nil) else { return false }
    eventTap = tap
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    return true
}

// MARK: - 截住 esc 和悬浮条上的点击
//
// 听写进行中，悬浮条上有"取消"和"完成"两个按钮，按 esc 也能取消。这两样都不能让别的应用收到：
// 点击要是落到悬浮条的窗口上，我们的应用会被切到最前面，用户正在写的那个输入框就丢了焦点，文字贴不进去；
// esc 要是也传给前台应用，取消听写的同时会顺手关掉它的对话框、打断它正在做的事。
// 所以另开一个能改事件的监听，平时关着，只在听写进行中打开，只吞这两样，别的原样放行。它要辅助功能权限。

struct Region {
    let id: String
    let rect: CGRect
}

let escapeKeyCode: Int64 = 53
var captureTap: CFMachPort?
var capturing = false
var regions: [Region] = []
/// 按下已经被吞掉、还在等松开的：esc，和鼠标（记着按在哪一块上）
var escapeIsDown = false
var pressedRegion: String?
/// 一次录音最长 9 分钟。过了这么久父进程还没说"不截了"，多半是它那边出了岔子：自己松开，
/// 不能让 esc 在所有应用里一直按不出来
let captureLimit: TimeInterval = 600
var captureDeadline: DispatchWorkItem?

/// 这个监听现在该不该开着。手还没松开的那一下要吞完整，所以"不截了"之后可能还要再开一小会儿：
/// 按下吞了、松开却放出去的话，前台应用会收到没头没尾的半个事件
var captureWanted: Bool { capturing || escapeIsDown || pressedRegion != nil }

func settleCapture() {
    guard let tap = captureTap else { return }
    CGEvent.tapEnable(tap: tap, enable: captureWanted)
}

func setCapturing(_ on: Bool, regions newRegions: [Region] = []) {
    captureDeadline?.cancel()
    captureDeadline = nil
    capturing = on
    regions = newRegions
    settleCapture()
    guard on else { return }
    let deadline = DispatchWorkItem {
        emit(["event": "error", "message": "截了 \(Int(captureLimit)) 秒还没人说不截了，自己松开"])
        setCapturing(false)
    }
    captureDeadline = deadline
    DispatchQueue.main.asyncAfter(deadline: .now() + captureLimit, execute: deadline)
}

func regionAt(_ point: CGPoint) -> String? {
    regions.first { $0.rect.contains(point) }?.id
}

let onCaptureEvent: CGEventTapCallBack = { _, type, event, _ in
    let pass = Unmanaged.passUnretained(event)
    switch type {
    case .tapDisabledByTimeout, .tapDisabledByUserInput:
        // 它被停掉了：可能是系统嫌回调慢，也可能就是我们自己关的（自己关也会收到这个通知）。
        // 该开着就重新打开；不该开的不能碰——在这里再关一次会再收到一次通知，没完没了地转（实测转起来过）
        if captureWanted, let tap = captureTap { CGEvent.tapEnable(tap: tap, enable: true) }
        return pass
    case .keyDown:
        guard event.getIntegerValueField(.keyboardEventKeycode) == escapeKeyCode else { return pass }
        let isRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
        if capturing {
            if !isRepeat {
                escapeIsDown = true
                emit(["event": "escape"])
            }
            return nil
        }
        // 已经不截了，但取消用的那一下还按着没松：长按产生的重复也不放出去
        if escapeIsDown && isRepeat { return nil }
        // 新的一下：和我们无关了。万一上一次的松开没收到，也在这里收拾掉
        escapeIsDown = false
        settleCapture()
        return pass
    case .keyUp:
        guard escapeIsDown, event.getIntegerValueField(.keyboardEventKeycode) == escapeKeyCode else { return pass }
        escapeIsDown = false
        settleCapture()
        return nil
    case .leftMouseDown:
        guard capturing, let region = regionAt(event.location) else { return pass }
        pressedRegion = region
        return nil
    case .leftMouseDragged:
        return pressedRegion == nil ? pass : nil
    case .leftMouseUp:
        guard let pressed = pressedRegion else { return pass }
        pressedRegion = nil
        // 和普通按钮一样，按下和松开在同一块里才算点了它：按下之后拖出去再松手是反悔
        if capturing && regionAt(event.location) == pressed {
            emit(["event": "click", "id": pressed])
        }
        settleCapture()
        return nil
    default:
        return pass
    }
}

func startCaptureTap() -> Bool {
    let types: [CGEventType] = [.keyDown, .keyUp, .leftMouseDown, .leftMouseUp, .leftMouseDragged]
    let mask = types.reduce(CGEventMask(0)) { $0 | CGEventMask(1 << $1.rawValue) }
    guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                      options: .defaultTap, eventsOfInterest: mask,
                                      callback: onCaptureEvent, userInfo: nil) else { return false }
    captureTap = tap
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    // 平时关着：不在任何按键和点击的必经之路上
    CGEvent.tapEnable(tap: tap, enable: false)
    return true
}

func parseRegions(_ value: Any?) -> [Region]? {
    guard let list = value as? [[String: Any]] else { return nil }
    var parsed: [Region] = []
    for item in list {
        guard let id = item["id"] as? String,
              let x = item["x"] as? Double, let y = item["y"] as? Double,
              let width = item["width"] as? Double, let height = item["height"] as? Double,
              width > 0, height > 0 else { return nil }
        parsed.append(Region(id: id, rect: CGRect(x: x, y: y, width: width, height: height)))
    }
    return parsed
}

// MARK: - 读上下文
//
// 开口那一刻读一次：前台是哪个应用、哪个窗口、输入框里光标前后写着什么、窗口里看得见哪些字。
// 交给模型认词用——屏幕上写着 Pi agent，听成"派 agent"时它就知道该写哪个。
// 原版每秒读一次、录音中也读（docs/06-context-capture-and-privacy.md）；这里只在开口时读一次，够用也少读。
// 读的是辅助功能接口，和贴字要的是同一项权限。

/// 光标前留多少字、光标后留多少字、窗口里看得见的字最多留多少。和原版一样（抓包看到光标前截到 5000、
/// 可见文字截到 10000，docs/06-context-capture-and-privacy.md）
let contextBeforeLimit = 5000
let contextAfterLimit = 1000
let contextScreenLimit = 10000
/// 整次读取的时间上限。有的应用（尤其是网页很长时）一层层问下去会很慢，到点就交出已经读到的。原版每项 500 ms
let contextTimeBudget: TimeInterval = 0.5
/// 最多走多少个界面元素，防止在巨大的列表里打转
let contextNodeLimit = 8000
/// 问单个应用时一次最多等多久。卡住的应用不能把整次读取拖住
let contextMessagingTimeout: Float = 0.2

/// 这些应用里一个字都不读，只报应用名：密码管理器、钥匙串、系统设置
let contextBlockedBundles: Set<String> = [
    "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop",
    "com.lastpass.LastPass", "com.dashlane.dashlanephonefinal", "com.apple.keychainaccess",
    "com.apple.Passwords", "com.apple.systempreferences",
]
/// 网址里带这些字的网页不读：网银、支付、登录页
let contextBlockedURLWords = ["bank", "paypal", "alipay", "stripe.com", "login", "signin", "accounts.google.com",
                              "1password.com", "bitwarden.com"]
/// 窗口里这几种元素的字算"看得见的字"
let contextTextRoles: Set<String> = ["AXStaticText", "AXTextArea", "AXTextField", "AXHeading", "AXLink", "AXCell"]

func axValue(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func axString(_ element: AXUIElement, _ name: String) -> String? {
    (axValue(element, name) as? String).flatMap { $0.isEmpty ? nil : $0 }
}

func axRange(_ element: AXUIElement, _ name: String) -> CFRange? {
    guard let value = axValue(element, name), CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    var range = CFRange()
    return AXValueGetValue(value as! AXValue, .cfRange, &range) ? range : nil
}

/// 长文本框（终端、编辑器）只取看得见的那一段，不然拿到的是整个回滚记录
func axVisibleText(_ element: AXUIElement) -> String? {
    guard let range = axRange(element, kAXVisibleCharacterRangeAttribute), range.length > 0 else { return nil }
    var cfRange = range
    guard let rangeValue = AXValueCreate(.cfRange, &cfRange) else { return nil }
    var value: AnyObject?
    let status = AXUIElementCopyParameterizedAttributeValue(
        element, kAXStringForRangeParameterizedAttribute as CFString, rangeValue, &value)
    return status == .success ? value as? String : nil
}

func isBlockedURL(_ url: String) -> Bool {
    let lowered = url.lowercased()
    return contextBlockedURLWords.contains { lowered.contains($0) }
}

/// 光标前后的字。range 是 UTF-16 位置（辅助功能接口的约定），按字符截，不切坏表情和生僻字
func fieldContext(_ field: AXUIElement) -> [String: Any] {
    var result: [String: Any] = [:]
    if let role = axString(field, kAXRoleAttribute) { result["role"] = role }
    if axString(field, kAXSubroleAttribute) == "AXSecureTextField" {
        result["secure"] = true
        return result
    }
    if let selected = axString(field, kAXSelectedTextAttribute) {
        result["selected"] = String(selected.prefix(contextAfterLimit))
    }
    guard let text = axString(field, kAXValueAttribute) else { return result }
    let utf16 = text.utf16
    let caret = axRange(field, kAXSelectedTextRangeAttribute)
        .map { (start: max(0, min($0.location, utf16.count)), end: max(0, min($0.location + $0.length, utf16.count))) }
        ?? (start: utf16.count, end: utf16.count)
    let startIndex = String.Index(utf16Offset: caret.start, in: text)
    let endIndex = String.Index(utf16Offset: caret.end, in: text)
    result["before"] = String(text[..<startIndex].suffix(contextBeforeLimit))
    result["after"] = String(text[endIndex...].prefix(contextAfterLimit))
    return result
}

/// 输入框往上一层层的容器，最后一个是窗口。没有输入框时只有窗口
func ringsAround(_ field: AXUIElement?, in window: AXUIElement) -> [AXUIElement] {
    guard let field else { return [window] }
    var rings: [AXUIElement] = []
    var current = axValue(field, kAXParentAttribute).map { $0 as! AXUIElement }
    while let element = current, rings.count < 64 {
        rings.append(element)
        if CFEqual(element, window) { return rings }
        current = axValue(element, kAXParentAttribute).map { $0 as! AXUIElement }
    }
    // 输入框不在这个窗口里（比如浮在外面的弹层）：附近读完再读整个窗口
    rings.append(window)
    return rings
}

/// 收集窗口里看得见的字，**离输入框近的先读**：先读输入框所在的那一层容器，再往外一层层扩到整个窗口。
/// 按窗口从上到下读的话，Discord、Slack 左边一长串频道名先把额度占满，读不到正在聊的内容（实测 4000 字全是侧边栏）。
/// 每一层只按界面顺序走它里面还没走过的部分；一层的字超出剩下的额度时留后面那段——聊天和终端里，
/// 靠下的是最新的、离光标最近的。到元素数或时间上限就交出已经读到的
func screenText(in window: AXUIElement, around field: AXUIElement?, deadline: Date) -> (text: String, url: String?) {
    var seen = Set<String>()
    var url: String?
    var visited = 0
    var walked: [AXUIElement] = []
    if let field { walked.append(field) }
    var rings: [String] = []
    var total = 0

    for ring in ringsAround(field, in: window) {
        guard total < contextScreenLimit, visited < contextNodeLimit, Date() < deadline else { break }
        var pieces: [String] = []
        // 深度优先、先左后右，才是界面上从上到下的顺序
        var stack: [AXUIElement] = [ring]
        while let element = stack.popLast(), visited < contextNodeLimit, Date() < deadline {
            // 里面一层已经读过了（输入框本身也算读过：它的字单独放在 field 里）
            if walked.contains(where: { CFEqual($0, element) }) { continue }
            visited += 1
            let role = axString(element, kAXRoleAttribute) ?? ""
            if role == "AXWebArea", url == nil, let found = axValue(element, kAXURLAttribute) {
                url = (found as? URL)?.absoluteString ?? (found as? String)
            }
            if axString(element, kAXSubroleAttribute) == "AXSecureTextField" { continue }
            if contextTextRoles.contains(role) {
                let text = role == "AXTextArea"
                    ? axVisibleText(element) ?? axString(element, kAXValueAttribute)
                    : axString(element, kAXValueAttribute) ?? axString(element, kAXTitleAttribute)
                        ?? axString(element, kAXDescriptionAttribute)
                let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                // 同一句字在界面上常出现好几次（标题栏、标签页、列表），留一份就够
                if !trimmed.isEmpty, seen.insert(trimmed).inserted { pieces.append(trimmed) }
            }
            if let children = axValue(element, kAXChildrenAttribute) as? [AXUIElement] {
                stack.append(contentsOf: children.reversed())
            }
        }
        walked.append(ring)
        let text = pieces.joined(separator: "\n")
        guard !text.isEmpty else { continue }
        let room = contextScreenLimit - total
        let kept = text.count > room ? String(text.suffix(room)) : text
        rings.append(kept)
        total += kept.count + 1
    }
    // 离得远的放前面、近的放后面，读起来仍是由外到里、最后落到输入框旁边
    return (rings.reversed().joined(separator: "\n"), url)
}

func captureContext() -> [String: Any] {
    let startedAt = Date()
    guard AXIsProcessTrusted() else { return ["error": "not_trusted"] }
    guard let app = NSWorkspace.shared.frontmostApplication else { return ["error": "no_frontmost_app"] }
    var result: [String: Any] = ["app": app.localizedName ?? "", "bundle_id": app.bundleIdentifier ?? ""]
    if let bundle = app.bundleIdentifier, contextBlockedBundles.contains(bundle) {
        result["blocked"] = "app"
        return result
    }
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appElement, contextMessagingTimeout)
    // Electron 应用（VS Code、Discord、Slack）不主动对外暴露界面，要先跟它说一声。第一次说完要过一会儿才生效
    AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)

    let window = axValue(appElement, kAXFocusedWindowAttribute).map { $0 as! AXUIElement }
    if let window, let title = axString(window, kAXTitleAttribute) { result["window_title"] = title }
    if let window, let document = axString(window, kAXDocumentAttribute) { result["document"] = document }
    let field = axValue(appElement, kAXFocusedUIElementAttribute).map { $0 as! AXUIElement }

    var screen = (text: "", url: nil as String?)
    if let window {
        screen = screenText(in: window, around: field, deadline: startedAt.addingTimeInterval(contextTimeBudget))
    }
    if let url = screen.url { result["url"] = url }
    if let url = screen.url ?? (result["document"] as? String), isBlockedURL(url) {
        result["blocked"] = "url"
        result.removeValue(forKey: "window_title")
        result["ms"] = Int(Date().timeIntervalSince(startedAt) * 1000)
        return result
    }
    if let field { result["field"] = fieldContext(field) }
    if !screen.text.isEmpty { result["screen_text"] = screen.text }
    result["ms"] = Int(Date().timeIntervalSince(startedAt) * 1000)
    return result
}

// MARK: - 修改跟踪要的输入框读数
//
// 贴完字后父进程每秒问一次（src/app/edit-tracker.mjs）：焦点输入框的全文、能不能编辑、还是不是贴字的那一个、
// 回车按了几次。mark 为真时把当前焦点框记下来，之后的 same 都和它比。原版也是每秒读一次整框（类 Bm）

/// 跟踪的是哪一个输入框
var markedField: AXUIElement?
/// 整框最多带回多少字。再长的框（终端回滚、长文档）比对不出什么，也不该整个读走
let fieldValueLimit = 20000

func readField(mark: Bool) -> [String: Any] {
    guard AXIsProcessTrusted() else { return ["error": "not_trusted"] }
    guard let app = NSWorkspace.shared.frontmostApplication else { return ["error": "no_frontmost_app"] }
    var result: [String: Any] = ["bundle_id": app.bundleIdentifier ?? "", "app": app.localizedName ?? "",
                                 "enter": enterPresses]
    if let bundle = app.bundleIdentifier, contextBlockedBundles.contains(bundle) {
        result["blocked"] = "app"
        return result
    }
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appElement, contextMessagingTimeout)
    guard let field = axValue(appElement, kAXFocusedUIElementAttribute).map({ $0 as! AXUIElement }) else {
        result["error"] = "no_focused_element"
        if mark { markedField = nil }
        return result
    }
    if mark { markedField = field }
    result["same"] = markedField.map { CFEqual($0, field) } ?? false
    if axString(field, kAXSubroleAttribute) == "AXSecureTextField" {
        result["secure"] = true
        return result
    }
    var settable = DarwinBoolean(false)
    result["editable"] = AXUIElementIsAttributeSettable(field, kAXValueAttribute as CFString, &settable) == .success
        && settable.boolValue
    let value = (axValue(field, kAXValueAttribute) as? String) ?? ""
    result["value"] = value.count > fieldValueLimit ? String(value.suffix(fieldValueLimit)) : value
    return result
}

// MARK: - 自检（不发按键，只验证剪贴板存取能原样还原）

func selfTest() -> Bool {
    let pasteboard = NSPasteboard.general
    let before = snapshotPasteboard(pasteboard)
    writeTransientText(pasteboard, "speakmore 自检")
    let wroteText = pasteboard.string(forType: .string) == "speakmore 自检"
    let markedTransient = pasteboard.types?.contains(transientType) ?? false
    restorePasteboard(pasteboard, from: before)
    let after = snapshotPasteboard(pasteboard)
    let restored = before.count == after.count && zip(before, after).allSatisfy { old, new in
        old.count == new.count && zip(old, new).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
    }
    emit(["event": "selftest", "wrote_text": wroteText, "marked_transient": markedTransient,
          "restored": restored, "items": before.count])
    return wroteText && markedTransient && restored
}

// MARK: - 入口

let arguments = Array(CommandLine.arguments.dropFirst())
if let flag = arguments.firstIndex(of: "--key") {
    let name = flag + 1 < arguments.count ? arguments[flag + 1] : ""
    guard let chosen = hotkeys[name] else {
        emit(["event": "error", "message": "不认识的热键 \(name)，可选：\(hotkeys.keys.sorted().joined(separator: "、"))"])
        exit(2)
    }
    hotkey = chosen
}
if arguments.contains("--check") {
    emit(["event": "check", "listen": CGPreflightListenEventAccess(), "trusted": AXIsProcessTrusted()])
    exit(0)
}
if arguments.contains("--selftest") {
    exit(selfTest() ? 0 : 1)
}

// 没给权限时让系统弹出授权提示，并把应用加进"输入监控"和"辅助功能"的列表里。
// --no-prompt：只查不弹。父进程重新检查权限靠的是重启本进程，那时再弹的话每查一次就弹一次
let mayPrompt = !arguments.contains("--no-prompt")
let listenAllowed = CGPreflightListenEventAccess() || (mayPrompt && CGRequestListenEventAccess())
let trusted = mayPrompt
    ? AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
    : AXIsProcessTrusted()
let listening = listenAllowed && startKeyListener()
// 先开只听的那个，再开能改事件的这个：后开的排在前面，它吞掉的 esc 不会再被当成"热键加别的键"
let capture = trusted && startCaptureTap()
emit(["event": "ready", "listen": listening, "trusted": trusted, "capture": capture, "context": true,
      "field": true])

Thread.detachNewThread {
    while let line = readLine() {
        guard let data = line.data(using: .utf8),
              let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let command = object["cmd"] as? String else {
            emit(["event": "error", "message": "看不懂的命令行"])
            continue
        }
        switch command {
        case "paste":
            guard let id = object["id"] as? Int, let text = object["text"] as? String else {
                emit(["event": "error", "message": "paste 需要 id 和 text"])
                continue
            }
            DispatchQueue.main.async { paste(id: id, text: text) }
        case "capture":
            guard let parsed = parseRegions(object["regions"]) else {
                emit(["event": "error", "message": "capture 需要 regions：一组 { id, x, y, width, height }"])
                continue
            }
            DispatchQueue.main.async { setCapturing(true, regions: parsed) }
        case "release":
            DispatchQueue.main.async { setCapturing(false) }
        case "context":
            guard let id = object["id"] as? Int else {
                emit(["event": "error", "message": "context 需要 id"])
                continue
            }
            // 不占主线程：主线程上跑着按键监听，读慢了系统会把监听停掉
            DispatchQueue.global(qos: .userInitiated).async {
                let data = captureContext()
                DispatchQueue.main.async { emit(["event": "context", "id": id, "data": data]) }
            }
        case "field":
            guard let id = object["id"] as? Int else {
                emit(["event": "error", "message": "field 需要 id"])
                continue
            }
            let mark = object["mark"] as? Bool ?? false
            DispatchQueue.global(qos: .userInitiated).async {
                let data = readField(mark: mark)
                DispatchQueue.main.async { emit(["event": "field", "id": id, "data": data]) }
            }
        default:
            emit(["event": "error", "message": "不认识的命令：\(command)"])
        }
    }
    exit(0)
}

RunLoop.main.run()
