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
//             {"event":"captured","regions":[…]}                原生悬浮条：按 ids 截时实际截的位置
//   标准输入  {"cmd":"paste","id":1,"text":"…"}
//             {"cmd":"capture","regions":[{"id":"cancel","x":0,"y":0,"width":28,"height":28}]}
//                                                               开始截：esc，和这几块（屏幕坐标）里的鼠标点击
//             {"cmd":"release"}                                 不截了
//             {"cmd":"context","id":1}                          读一次前台应用的上下文
//             {"cmd":"capture","ids":["cancel","confirm"]}      同上，截原生悬浮条上这几个按钮（位置这里自己算）
//             {"cmd":"bar","view":"recording","text":"","hint":["按 ",{"key":"⌥"}],"controls":true}
//                                                               原生悬浮条换成这个样子；view 为 hidden 是收起（见"悬浮条"）
//             {"cmd":"wave","heights":[0.1,…]}                  正在听时的声波高度
//             {"cmd":"colors","bar":{"surface":"#1a1a1a",…}}    悬浮条的颜色（主题里"悬浮条"那一组）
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

// MARK: - 悬浮条
//
// 说话时屏幕底部那一条，由这里用 AppKit 原生画。原来是 Electron 的窗口，但 Electron 设不全、还会自己改回
// 窗口的层级和"所有桌面可见"，全屏的应用（比如 Discord）一开就把它盖住。输入法的候选框从来不会被盖住，
// 因为它是一个非激活的 NSPanel：层级够高、能进全屏空间、显示时不抢焦点。这里照着它做。
// 该显示成什么样还是 Electron 那边的状态机说了算（src/renderer/bar），它用 bar / wave 命令告诉这里；
// 这里只管画。窗口本身点不到，两个按钮的点击照旧由上面的"截住点击"那一段截下来。

/// 和 bar.css 对齐的尺寸
let barPanelSize = CGSize(width: 380, height: 124)
let barBottomGap: CGFloat = 28
let barControlSize: CGFloat = 28
let barMidSize = CGSize(width: 76, height: 22)
let barGap: CGFloat = 8
let barPadding: CGFloat = 6
/// 按钮点得到的范围比看到的圆大一圈（bar-ui.mjs 的 HIT_SLOP）
let barHitSlop: CGFloat = 6
let waveBars = 15
let thinkBars = 11

func colorFromHex(_ hex: String) -> NSColor? {
    var text = hex.trimmingCharacters(in: .whitespaces)
    if text.hasPrefix("#") { text.removeFirst() }
    guard text.count == 6 || text.count == 8, let value = UInt64(text, radix: 16) else { return nil }
    let shift: UInt64 = text.count == 8 ? 8 : 0
    let channel = { (at: UInt64) in CGFloat((value >> (at + shift)) & 0xFF) / 255 }
    let alpha = text.count == 8 ? CGFloat(value & 0xFF) / 255 : 1
    return NSColor(srgbRed: channel(16), green: channel(8), blue: channel(0), alpha: alpha)
}

/// 一段提示：普通的字，或者标成键名的一个键
struct HintPart {
    let text: String
    let isKey: Bool
}

final class BarPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class BarView: NSView {
    /// 主题里"悬浮条"那一组颜色（src/themes），由 colors 命令换掉；这是没收到之前的默认
    var colors: [String: NSColor] = [
        "surface": NSColor(white: 0.12, alpha: 1), "edge": NSColor(white: 0.3, alpha: 1),
        "ink": .white, "muted": NSColor(white: 0.72, alpha: 1), "ghost": NSColor(white: 0.29, alpha: 1),
        "live": .white, "working": .white, "go": .white, "onGo": NSColor(white: 0.12, alpha: 1),
        "problem": NSColor(srgbRed: 0.93, green: 0.74, blue: 0.2, alpha: 1),
    ]
    var view = "hidden"
    var text = ""
    var hint: [HintPart] = []
    var controls = false
    var heights: [CGFloat] = []
    /// 换成现在这个样子的时刻：呼吸、滚动的波、打勾的动画都从这里算
    var viewSince = Date()

    let messageFont = NSFont.systemFont(ofSize: 13)
    let hintFont = NSFont.systemFont(ofSize: 11)

    override var isFlipped: Bool { true }

    func color(_ name: String) -> NSColor { colors[name] ?? .white }

    var showsMessage: Bool { view == "notice" || view == "error" }

    func messageText() -> NSAttributedString {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byWordWrapping
        return NSAttributedString(string: text, attributes: [.font: messageFont, .foregroundColor: color("ink"),
                                                             .paragraphStyle: style])
    }

    /// 条（不含上方提示）的大小。一句话的样子最多两行，和 bar.css 一样
    func barSize() -> CGSize {
        if showsMessage {
            let icon: CGFloat = view == "error" ? 16 + barGap : 0
            let maxText = 300 - 20 - icon
            let lineHeight = ceil(messageFont.ascender - messageFont.descender + messageFont.leading)
            let measured = messageText().boundingRect(with: CGSize(width: maxText, height: 1000),
                                                      options: [.usesLineFragmentOrigin])
            let width = ceil(min(measured.width, maxText)) + icon + 20 + barPadding * 2
            let height = max(40, min(ceil(measured.height), lineHeight * 2) + barPadding * 2)
            return CGSize(width: width, height: height)
        }
        if !controls { return CGSize(width: barMidSize.width + 28, height: 40) }
        return CGSize(width: barControlSize * 2 + barGap * 2 + barMidSize.width + barPadding * 2, height: 40)
    }

    func barRect() -> CGRect {
        let size = barSize()
        return CGRect(x: ((bounds.width - size.width) / 2).rounded(), y: bounds.height - barBottomGap - size.height,
                      width: size.width, height: size.height)
    }

    /// 一个按钮在窗口里的位置（只有带按钮的样子才有）
    func buttonRect(_ id: String) -> CGRect? {
        guard controls, !showsMessage else { return nil }
        let bar = barRect()
        let x = id == "cancel" ? bar.minX + barPadding : bar.maxX - barPadding - barControlSize
        return CGRect(x: x, y: bar.midY - barControlSize / 2, width: barControlSize, height: barControlSize)
    }

    func hintText() -> NSAttributedString {
        let result = NSMutableAttributedString()
        for part in hint {
            // 键名用和正文一样的字体加粗：等宽字体里 ⌥ ⌘ 这些符号又小又偏
            let font = part.isKey ? NSFont.systemFont(ofSize: 11, weight: .semibold) : hintFont
            result.append(NSAttributedString(string: part.text, attributes: [
                .font: font, .foregroundColor: part.isKey ? color("ink") : color("muted"),
            ]))
        }
        return result
    }

    override func draw(_ dirtyRect: NSRect) {
        guard view != "hidden" else { return }
        let age = Date().timeIntervalSince(viewSince)
        let bar = barRect()

        if !hint.isEmpty {
            let text = hintText()
            let size = text.size()
            let pill = CGRect(x: ((bounds.width - size.width - 20) / 2).rounded(), y: bar.minY - 6 - ceil(size.height) - 6,
                              width: ceil(size.width) + 20, height: ceil(size.height) + 6)
            let path = NSBezierPath(roundedRect: pill, xRadius: pill.height / 2, yRadius: pill.height / 2)
            color("surface").setFill()
            path.fill()
            color("edge").setStroke()
            path.lineWidth = 1
            path.stroke()
            text.draw(at: CGPoint(x: pill.minX + 10, y: pill.minY + 3))
        }

        // 条的底：浮在任何壁纸上都要看得清，所以带影子和一圈描边
        let radius = min(20, bar.height / 2)
        let body = NSBezierPath(roundedRect: bar, xRadius: radius, yRadius: radius)
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.35)
        shadow.shadowBlurRadius = 18
        shadow.shadowOffset = CGSize(width: 0, height: -6)
        shadow.set()
        color("surface").setFill()
        body.fill()
        NSGraphicsContext.restoreGraphicsState()
        color("edge").setStroke()
        body.lineWidth = 1
        body.stroke()

        if showsMessage {
            var x = bar.minX + barPadding + 10
            if view == "error" {
                drawWarning(at: CGPoint(x: x, y: bar.midY - 8))
                x += 16 + barGap
            }
            let height = bar.height - barPadding * 2
            let measured = messageText().boundingRect(with: CGSize(width: bar.maxX - barPadding - 10 - x, height: height),
                                                      options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
            messageText().draw(with: CGRect(x: x, y: bar.midY - min(measured.height, height) / 2,
                                            width: bar.maxX - barPadding - 10 - x, height: height),
                               options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
            return
        }

        // 整理中、完成时两个按钮退场（这时已经取消不了）
        let leaving = view == "finishing" || view == "done"
        let controlsAlpha: CGFloat = leaving ? max(0, 1 - CGFloat(age) / 0.2) : 1
        if controlsAlpha > 0, let cancel = buttonRect("cancel") {
            drawButton(cancel, fill: color("ghost"), ink: color("ink"), alpha: controlsAlpha, glyph: "cancel")
        }
        if controlsAlpha > 0, let confirm = buttonRect("confirm") {
            // 打开麦克风时"完成"先暗着，这时点不动
            drawButton(confirm, fill: color("go"), ink: color("onGo"),
                       alpha: controlsAlpha * (view == "starting" ? 0.35 : 1), glyph: "confirm")
        }

        let mid = CGRect(x: bar.midX - barMidSize.width / 2, y: bar.midY - barMidSize.height / 2,
                         width: barMidSize.width, height: barMidSize.height)
        switch view {
        case "starting":
            // 还没有声音：伏着的一排小点，一明一暗
            let phase = (1 - cos(age * .pi)) / 2
            drawWave(in: mid, heights: [], alpha: 1 - 0.7 * CGFloat(phase))
        case "recording":
            drawWave(in: mid, heights: heights, alpha: 1)
        case "finishing":
            drawThink(in: mid, time: age)
        case "done":
            drawTick(in: mid, progress: min(1, CGFloat(age) / 0.38))
        default:
            break
        }
    }

    func drawButton(_ rect: CGRect, fill: NSColor, ink: NSColor, alpha: CGFloat, glyph: String) {
        fill.withAlphaComponent(fill.alphaComponent * alpha).setFill()
        NSBezierPath(ovalIn: rect).fill()
        // 图标是 14×14 的，摆在圆的正中间（bar.html 里的 svg）
        let origin = CGPoint(x: rect.midX - 7, y: rect.midY - 7)
        let point = { (x: CGFloat, y: CGFloat) in CGPoint(x: origin.x + x, y: origin.y + y) }
        let path = NSBezierPath()
        if glyph == "cancel" {
            path.move(to: point(3, 3))
            path.line(to: point(11, 11))
            path.move(to: point(11, 3))
            path.line(to: point(3, 11))
        } else {
            path.move(to: point(2.5, 7.5))
            path.line(to: point(5.5, 10.5))
            path.line(to: point(11.5, 3.5))
        }
        path.lineWidth = 2.2
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        ink.withAlphaComponent(alpha).setStroke()
        path.stroke()
    }

    /// 声波：15 根 2 像素宽的竖条，间隔 2。heights 是每根占的高度比例（wave.mjs 算的），没给就是伏着
    func drawWave(in rect: CGRect, heights: [CGFloat], alpha: CGFloat) {
        var x = rect.midX - CGFloat(waveBars * 4 - 2) / 2
        color("live").withAlphaComponent(alpha).setFill()
        for index in 0..<waveBars {
            let ratio = index < heights.count ? heights[index] : 0.1
            let height = max(2, min(1, ratio) * rect.height)
            NSBezierPath(roundedRect: CGRect(x: x, y: rect.midY - height / 2, width: 2, height: height),
                         xRadius: 1, yRadius: 1).fill()
            x += 4
        }
    }

    /// 整理中：11 根竖条依次起伏，看着是一道匀速滚过去的波（bar.css 的 think 动画）
    func drawThink(in rect: CGRect, time: TimeInterval) {
        var x = rect.midX - CGFloat(thinkBars * 6 - 3) / 2
        color("working").setFill()
        for index in 0..<thinkBars {
            let wave = (1 - cos((time + Double(index) * 0.09) / 1.15 * 2 * .pi)) / 2
            let height = rect.height * (0.2 + 0.58 * CGFloat(wave))
            NSBezierPath(roundedRect: CGRect(x: x, y: rect.midY - height / 2, width: 3, height: height),
                         xRadius: 1.5, yRadius: 1.5).fill()
            x += 6
        }
    }

    /// 完成：一笔画出来的勾（bar.html 里的 tick，76×22 的框）
    func drawTick(in rect: CGRect, progress: CGFloat) {
        let points = [CGPoint(x: 30, y: 11.5), CGPoint(x: 35.5, y: 17), CGPoint(x: 47, y: 5.5)]
            .map { CGPoint(x: rect.minX + $0.x, y: rect.minY + $0.y) }
        let lengths = [hypot(points[1].x - points[0].x, points[1].y - points[0].y),
                       hypot(points[2].x - points[1].x, points[2].y - points[1].y)]
        var left = (lengths[0] + lengths[1]) * progress
        let path = NSBezierPath()
        path.move(to: points[0])
        for segment in 0..<2 where left > 0 {
            let step = min(left, lengths[segment]) / lengths[segment]
            let from = points[segment]
            let to = points[segment + 1]
            path.line(to: CGPoint(x: from.x + (to.x - from.x) * step, y: from.y + (to.y - from.y) * step))
            left -= lengths[segment]
        }
        path.lineWidth = 2.4
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        color("go").setStroke()
        path.stroke()
    }

    func drawWarning(at origin: CGPoint) {
        let point = { (x: CGFloat, y: CGFloat) in CGPoint(x: origin.x + x, y: origin.y + y) }
        let path = NSBezierPath()
        path.move(to: point(8, 2.2))
        path.line(to: point(14.5, 13.5))
        path.line(to: point(1.5, 13.5))
        path.close()
        path.move(to: point(8, 6.6))
        path.line(to: point(8, 9.8))
        path.move(to: point(8, 11.6))
        path.line(to: point(8, 11.7))
        path.lineWidth = 2
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        color("problem").setStroke()
        path.stroke()
    }
}

var barPanel: BarPanel?
var barView: BarView?
var barTimer: Timer?
var barHideWork: DispatchWorkItem?

var barObserving = false

/// 扔掉现在的窗口，下次显示时换一个新的（画面 BarView 留着接着用）。
/// 系统偶尔会把条的窗口"钉"在某一个桌面上：之后它一直报告不在当前桌面、被挡住，
/// 怎么往前放都看不见（canJoinAllSpaces 失效了，见日志 bar_state 的 on_active_space）。新开一个窗口就好了
func dropBarPanel() {
    guard let panel = barPanel else { return }
    panel.orderOut(nil)
    panel.contentView = nil
    barPanel = nil
}

func makeBarPanel() -> (BarPanel, BarView) {
    if let panel = barPanel, let view = barView { return (panel, view) }
    let panel = BarPanel(contentRect: CGRect(origin: .zero, size: barPanelSize),
                         styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    // 屏保那一层：比全屏应用、菜单栏、输入法候选框都高
    panel.level = .screenSaver
    // 所有桌面都在、能进别的应用的全屏空间、切桌面时不跟着滑走、不进 ⌘` 的轮换
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.isFloatingPanel = true
    panel.hidesOnDeactivate = false
    panel.becomesKeyOnlyIfNeeded = true
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    // 点不到：鼠标事件穿过去落到下面的应用，焦点不会离开用户的输入框
    panel.ignoresMouseEvents = true
    let view = barView ?? BarView(frame: CGRect(origin: .zero, size: barPanelSize))
    panel.contentView = view
    barPanel = panel
    barView = view
    if barObserving { return (panel, view) }
    barObserving = true
    // 切了桌面、进出全屏：还在显示的话再往最前面放一次
    NSWorkspace.shared.notificationCenter.addObserver(
        forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
    ) { _ in
        if let panel = barPanel, panel.isVisible { panel.orderFrontRegardless() }
    }
    return (panel, view)
}

/// 摆到鼠标所在那块屏的底部正中（避开程序坞）
func placeBarPanel(_ panel: NSPanel) {
    let mouse = NSEvent.mouseLocation
    let screen = NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main ?? NSScreen.screens.first
    guard let area = screen?.visibleFrame else { return }
    panel.setFrameOrigin(CGPoint(x: (area.midX - barPanelSize.width / 2).rounded(), y: area.minY))
}

/// 一个按钮在屏幕上的位置，按事件监听用的坐标（原点在主屏左上角，y 向下）
func barButtonScreenRect(_ id: String) -> CGRect? {
    guard let panel = barPanel, let view = barView, let rect = view.buttonRect(id) else { return nil }
    let onScreen = panel.convertToScreen(view.convert(rect.insetBy(dx: -barHitSlop, dy: -barHitSlop), to: nil))
    let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
    return CGRect(x: onScreen.minX, y: primaryHeight - onScreen.maxY, width: onScreen.width, height: onScreen.height)
}

func showBar(view next: String, text: String, hint: [HintPart], controls: Bool) {
    // 每次从藏着到出来都用新窗口，旧窗口就算被钉在别的桌面上也不影响这一次
    if next != "hidden", let old = barPanel, !old.isVisible { dropBarPanel() }
    let (panel, view) = makeBarPanel()
    barHideWork?.cancel()
    barHideWork = nil
    if next == "hidden" {
        // 照现在的样子淡出去，淡完再收起来
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.2
            panel.animator().alphaValue = 0
        }
        let work = DispatchWorkItem {
            panel.orderOut(nil)
            view.view = "hidden"
            barTimer?.invalidate()
            barTimer = nil
        }
        barHideWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2, execute: work)
        return
    }
    if view.view != next { view.viewSince = Date() }
    if next != "recording" { view.heights = [] }
    view.view = next
    view.text = text
    view.hint = hint
    view.controls = controls
    view.needsDisplay = true
    if !panel.isVisible || panel.alphaValue < 1 {
        if !panel.isVisible {
            placeBarPanel(panel)
            panel.alphaValue = 0
        }
        panel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.2
            panel.animator().alphaValue = 1
        }
        // "条没出来"时先看这条：窗口在不在当前桌面、是不是被挡住了、层级多少、前台是谁
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            emit(["event": "bar_state", "visible": panel.isVisible, "on_active_space": panel.isOnActiveSpace,
                  "occluded": !panel.occlusionState.contains(.visible), "alpha": Double(panel.alphaValue),
                  "level": panel.level.rawValue, "frame": NSStringFromRect(panel.frame),
                  "front_app": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""])
        }
    }
    if barTimer == nil {
        // 动画一秒 30 帧；每半秒再往最前面放一次，就算有别的窗口抢到上面也能拉回来
        var ticks = 0
        let timer = Timer(timeInterval: 1.0 / 30, repeats: true) { _ in
            guard let panel = barPanel, let view = barView else { return }
            view.needsDisplay = true
            ticks += 1
            guard ticks % 15 == 0, panel.isVisible else { return }
            // 显示到一半被钉到别的桌面上了：换个新窗口摆回原处
            if !panel.isOnActiveSpace {
                emit(["event": "bar_rebuilt", "front_app": NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""])
                let frame = panel.frame
                dropBarPanel()
                let (fresh, _) = makeBarPanel()
                fresh.setFrame(frame, display: false)
                fresh.alphaValue = 1
            }
            barPanel?.orderFrontRegardless()
        }
        RunLoop.main.add(timer, forMode: .common)
        barTimer = timer
    }
}

func parseHint(_ value: Any?) -> [HintPart] {
    guard let list = value as? [Any] else { return [] }
    return list.compactMap { item in
        if let text = item as? String { return HintPart(text: text, isKey: false) }
        if let object = item as? [String: Any], let key = object["key"] as? String { return HintPart(text: key, isKey: true) }
        return nil
    }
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
// 原生画悬浮条要有 NSApplication：做成不出现在程序坞里的配角应用
let application = NSApplication.shared
application.setActivationPolicy(.accessory)
emit(["event": "ready", "listen": listening, "trusted": trusted, "capture": capture, "context": true,
      "field": true, "bar": true])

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
        case "capture" where object["ids"] != nil:
            // 原生画的悬浮条：只说截哪几个按钮，位置这里自己算
            guard let ids = object["ids"] as? [String] else {
                emit(["event": "error", "message": "capture 的 ids 要是一组按钮名"])
                continue
            }
            DispatchQueue.main.async {
                let parsed = ids.compactMap { id in barButtonScreenRect(id).map { Region(id: id, rect: $0) } }
                setCapturing(true, regions: parsed)
                // "点了按钮没反应"时先看这条：位置对不对得上屏幕上画的那两个圆
                emit(["event": "captured", "regions": parsed.map { region -> [String: Any] in
                    ["id": region.id, "x": region.rect.minX, "y": region.rect.minY,
                     "width": region.rect.width, "height": region.rect.height]
                }])
            }
        case "bar":
            guard let view = object["view"] as? String else {
                emit(["event": "error", "message": "bar 需要 view"])
                continue
            }
            let text = object["text"] as? String ?? ""
            let hint = parseHint(object["hint"])
            let controls = object["controls"] as? Bool ?? false
            DispatchQueue.main.async { showBar(view: view, text: text, hint: hint, controls: controls) }
        case "wave":
            let heights = (object["heights"] as? [Double] ?? []).map { CGFloat($0) }
            DispatchQueue.main.async { barView?.heights = heights }
        case "colors":
            let given = object["bar"] as? [String: String] ?? [:]
            DispatchQueue.main.async {
                let view = makeBarPanel().1
                for (name, hex) in given {
                    guard let color = colorFromHex(hex) else {
                        emit(["event": "error", "message": "看不懂的颜色 \(name)=\(hex)"])
                        continue
                    }
                    view.colors[name] = color
                }
                view.needsDisplay = true
            }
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

application.run()
