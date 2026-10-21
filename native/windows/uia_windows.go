package main

// 读上下文（同 macOS 版 native/main.swift 的"读上下文"和"修改跟踪要的输入框读数"，交出去的字段一样）：
// 前台是哪个程序、哪个窗口，焦点输入框里光标前后写着什么，窗口里看得见哪些字；以及修改跟踪每秒读一次的整框。
// macOS 读的是辅助功能接口，Windows 上对应的是 UI 自动化（UI Automation，UIA）。它是 COM 接口，
// 这里不引第三方包，按 UIAutomationClient.h 里的方法顺序直接调虚表。
//
// COM 要在初始化过的线程上用：所有读取都交给一个专门的线程（uiaThread），一次做一件，和钩子线程互不耽误
// （钩子回调里慢了系统会把钩子卸掉）。

import (
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

// 和 macOS 版一样的上限（原版抓包看到的：光标前 5000、可见文字 10000，docs/06-context-capture-and-privacy.md）
const (
	contextBeforeLimit = 5000
	contextAfterLimit  = 1000
	contextScreenLimit = 10000
	contextTimeBudget  = 500 * time.Millisecond
	contextNodeLimit   = 8000
	fieldValueLimit    = 20000
)

// 这些程序里一个字都不读，只报程序名：密码管理器
var contextBlockedExes = map[string]bool{
	"1password.exe": true, "bitwarden.exe": true, "keepass.exe": true, "keepassxc.exe": true,
	"lastpass.exe": true, "dashlane.exe": true, "enpass.exe": true, "credentialuibroker.exe": true,
}

// 网址（或者浏览器的窗口标题）里带这些字的不读：网银、支付、登录页。同 macOS 版
var contextBlockedURLWords = []string{"bank", "paypal", "alipay", "stripe.com", "login", "signin", "accounts.google.com",
	"1password.com", "bitwarden.com", "银行", "支付宝", "登录"}

func isBlockedText(text string) bool {
	lower := strings.ToLower(text)
	for _, word := range contextBlockedURLWords {
		if strings.Contains(lower, word) {
			return true
		}
	}
	return false
}

var (
	ole32    = syscall.NewLazyDLL("ole32.dll")
	oleaut32 = syscall.NewLazyDLL("oleaut32.dll")

	procCoInitializeEx   = ole32.NewProc("CoInitializeEx")
	procCoCreateInstance = ole32.NewProc("CoCreateInstance")
	procSysFreeString    = oleaut32.NewProc("SysFreeString")
	procSysStringLen     = oleaut32.NewProc("SysStringLen")
	procVariantClear     = oleaut32.NewProc("VariantClear")

	procGetWindowTextW             = user32.NewProc("GetWindowTextW")
	procQueryFullProcessImageNameW = kernel32.NewProc("QueryFullProcessImageNameW")
)

type guid struct {
	data1 uint32
	data2 uint16
	data3 uint16
	data4 [8]byte
}

var (
	clsidCUIAutomation         = guid{0xFF48DBA4, 0x60EF, 0x4201, [8]byte{0xAA, 0x87, 0x54, 0x10, 0x3E, 0xEF, 0x59, 0x4E}}
	iidIUIAutomation           = guid{0x30CBE57D, 0xD9D0, 0x452A, [8]byte{0xAB, 0x13, 0x7A, 0xC5, 0xAC, 0x48, 0x25, 0xEE}}
	iidIUIAutomationTextPattern = guid{0x32EBA289, 0x3583, 0x42C9, [8]byte{0x9C, 0x59, 0x3B, 0x6D, 0x9A, 0x1E, 0x9B, 0x6A}}
)

const (
	coinitMultithreaded = 0x0
	clsctxInprocServer  = 0x1

	// UIAutomationClient.h 里的属性、模式、控件类型编号
	propProcessID           = 30002
	propControlType         = 30003
	propName                = 30005
	propIsPassword          = 30019
	propIsTextPatternAvail  = 30040
	propIsValuePatternAvail = 30043
	propValueValue          = 30045
	propValueIsReadOnly     = 30046
	patternText             = 10014

	controlEdit      = 50004
	controlHyperlink = 50005
	controlText      = 50020
	controlDataItem  = 50029
	controlDocument  = 50030

	endpointStart = 0
	endpointEnd   = 1

	vtI4   = 3
	vtBSTR = 8
	vtBool = 11
)

// 窗口里这几种控件的字算"看得见的字"（同 macOS 版的 contextTextRoles）
var contextTextControls = map[int32]bool{controlText: true, controlEdit: true, controlHyperlink: true,
	controlDataItem: true, controlDocument: true}

// 一个 COM 对象：指向它的指针，第一个字是虚表
type comObject uintptr

// 调虚表里第 index 个方法（0–2 是 IUnknown 的 QueryInterface、AddRef、Release）。返回 HRESULT
func (o comObject) call(index int, args ...uintptr) int32 {
	vtable := *(*uintptr)(unsafe.Pointer(o))
	method := *(*uintptr)(unsafe.Pointer(vtable + uintptr(index)*unsafe.Sizeof(uintptr(0))))
	result, _, _ := syscall.SyscallN(method, append([]uintptr{uintptr(o)}, args...)...)
	return int32(result)
}

func (o comObject) release() {
	if o != 0 {
		o.call(2)
	}
}

func (o comObject) addRef() {
	if o != 0 {
		o.call(1)
	}
}

// 调一个"交出一个对象"的方法；失败或者交出的是空的都给 0
func (o comObject) object(index int, args ...uintptr) comObject {
	var out comObject
	if o.call(index, append(args, uintptr(unsafe.Pointer(&out)))...) < 0 {
		return 0
	}
	return out
}

func bstrToString(bstr uintptr) string {
	if bstr == 0 {
		return ""
	}
	length, _, _ := procSysStringLen.Call(bstr)
	text := syscall.UTF16ToString(unsafe.Slice((*uint16)(unsafe.Pointer(bstr)), length))
	procSysFreeString.Call(bstr)
	return text
}

// VARIANT 在 x64 上 24 字节：类型在开头，值从第 8 字节起
type variant struct {
	vt       uint16
	reserved [3]uint16
	value    uintptr
	extra    uintptr
}

// IUIAutomation 的方法
const (
	uiaCompareElements      = 3
	uiaElementFromHandle    = 6
	uiaGetFocusedElement    = 8
	uiaGetControlViewWalker = 14
)

// IUIAutomationElement 的方法
const (
	elementGetCurrentPropertyValue = 10
	elementGetCurrentPatternAs     = 14
)

// IUIAutomationTreeWalker 的方法
const (
	walkerGetParent      = 3
	walkerGetFirstChild  = 4
	walkerGetNextSibling = 6
)

// IUIAutomationTextPattern、IUIAutomationTextRangeArray、IUIAutomationTextRange 的方法
const (
	textPatternGetSelection   = 5
	textPatternDocumentRange  = 7
	rangeArrayLength          = 3
	rangeArrayGetElement      = 4
	rangeClone                = 3
	rangeGetText              = 12
	rangeMoveEndpointByRange  = 15
)

type uia struct {
	automation comObject
	walker     comObject
	// 修改跟踪记下的那个输入框
	marked comObject
}

// 读一个属性。字符串、布尔、整数三种够用了，别的类型当成没有
func (u *uia) property(element comObject, id int) (string, bool, int32, bool) {
	var v variant
	if element.call(elementGetCurrentPropertyValue, uintptr(id), uintptr(unsafe.Pointer(&v))) < 0 {
		return "", false, 0, false
	}
	defer procVariantClear.Call(uintptr(unsafe.Pointer(&v)))
	switch v.vt {
	case vtBSTR:
		if v.value == 0 {
			return "", false, 0, true
		}
		length, _, _ := procSysStringLen.Call(v.value)
		return syscall.UTF16ToString(unsafe.Slice((*uint16)(unsafe.Pointer(v.value)), length)), false, 0, true
	case vtBool:
		return "", int16(v.value) != 0, 0, true
	case vtI4:
		return "", false, int32(v.value), true
	}
	return "", false, 0, false
}

func (u *uia) text(element comObject, id int) string {
	text, _, _, _ := u.property(element, id)
	return text
}

func (u *uia) flag(element comObject, id int) bool {
	_, value, _, _ := u.property(element, id)
	return value
}

func (u *uia) number(element comObject, id int) int32 {
	_, _, value, _ := u.property(element, id)
	return value
}

func (u *uia) same(a, b comObject) bool {
	var equal int32
	return a != 0 && b != 0 && u.automation.call(uiaCompareElements, uintptr(a), uintptr(b), uintptr(unsafe.Pointer(&equal))) >= 0 && equal != 0
}

func (u *uia) textPattern(element comObject) comObject {
	if !u.flag(element, propIsTextPatternAvail) {
		return 0
	}
	return element.object(elementGetCurrentPatternAs, uintptr(patternText), uintptr(unsafe.Pointer(&iidIUIAutomationTextPattern)))
}

func rangeText(r comObject, max int) string {
	var bstr uintptr
	if r.call(rangeGetText, uintptr(int32(max)), uintptr(unsafe.Pointer(&bstr))) < 0 {
		return ""
	}
	return bstrToString(bstr)
}

// 从 r 的一头挪到 target 的一头，取中间的字
func textBetween(document, selection comObject, fromStart bool, max int) string {
	part := document.object(rangeClone)
	if part == 0 {
		return ""
	}
	defer part.release()
	if fromStart {
		// 文档开头 → 选区开头：光标前
		part.call(rangeMoveEndpointByRange, endpointEnd, uintptr(selection), endpointStart)
	} else {
		// 选区末尾 → 文档末尾：光标后
		part.call(rangeMoveEndpointByRange, endpointStart, uintptr(selection), endpointEnd)
	}
	return rangeText(part, max)
}

func lastRunes(text string, limit int) string {
	runes := []rune(text)
	if len(runes) > limit {
		return string(runes[len(runes)-limit:])
	}
	return text
}

func firstRunes(text string, limit int) string {
	runes := []rune(text)
	if len(runes) > limit {
		return string(runes[:limit])
	}
	return text
}

// 输入框里光标前后、选中的字（同 macOS 版的 fieldContext）
func (u *uia) fieldContext(field comObject) map[string]any {
	result := map[string]any{"role": u.number(field, propControlType)}
	if u.flag(field, propIsPassword) {
		result["secure"] = true
		return result
	}
	// 有文本模式（富文本框、网页里的输入框）：按选区切
	if pattern := u.textPattern(field); pattern != 0 {
		defer pattern.release()
		document := pattern.object(textPatternDocumentRange)
		var selections comObject
		if pattern.call(textPatternGetSelection, uintptr(unsafe.Pointer(&selections))) >= 0 && selections != 0 && document != 0 {
			defer selections.release()
			defer document.release()
			var count int32
			selections.call(rangeArrayLength, uintptr(unsafe.Pointer(&count)))
			if count > 0 {
				if selection := selections.object(rangeArrayGetElement, 0); selection != 0 {
					defer selection.release()
					if selected := rangeText(selection, contextAfterLimit); selected != "" {
						result["selected"] = selected
					}
					// 光标前要的是离光标最近的那一段，只能整段取回来再留后面
					result["before"] = lastRunes(textBetween(document, selection, true, -1), contextBeforeLimit)
					result["after"] = textBetween(document, selection, false, contextAfterLimit)
					return result
				}
			}
		} else {
			selections.release()
			document.release()
		}
	}
	// 只有值（普通输入框）：不知道光标在哪，当它在最后
	if value := u.text(field, propValueValue); value != "" {
		result["before"] = lastRunes(value, contextBeforeLimit)
		result["after"] = ""
	}
	return result
}

// 一个控件交出来的字：输入框和文档取值，别的取名字
func (u *uia) elementText(element comObject, control int32) string {
	if control == controlEdit || control == controlDocument {
		if value := u.text(element, propValueValue); value != "" {
			return value
		}
	}
	return u.text(element, propName)
}

// 窗口里看得见的字，离输入框近的先读（同 macOS 版的 screenText：先读输入框所在那一层，再一层层往外到整个窗口）
func (u *uia) screenText(window, field comObject, deadline time.Time) string {
	var rings []comObject
	if field != 0 {
		current := u.walker.object(walkerGetParent, uintptr(field))
		for current != 0 && len(rings) < 64 {
			rings = append(rings, current)
			if u.same(current, window) {
				break
			}
			current = u.walker.object(walkerGetParent, uintptr(current))
		}
		if len(rings) == 0 || !u.same(rings[len(rings)-1], window) {
			window.addRef()
			rings = append(rings, window)
		}
	} else {
		window.addRef()
		rings = []comObject{window}
	}
	defer func() {
		for _, ring := range rings {
			ring.release()
		}
	}()

	walked := []comObject{}
	if field != 0 {
		walked = append(walked, field)
	}
	seen := map[string]bool{}
	var parts []string
	total, visited := 0, 0
	for _, ring := range rings {
		if total >= contextScreenLimit || visited >= contextNodeLimit || time.Now().After(deadline) {
			break
		}
		var pieces []string
		// 深度优先、先左后右：界面上从上到下的顺序
		var walk func(element comObject)
		walk = func(element comObject) {
			for _, done := range walked {
				if u.same(done, element) {
					return
				}
			}
			visited++
			control := u.number(element, propControlType)
			if contextTextControls[control] && !u.flag(element, propIsPassword) {
				text := strings.TrimSpace(u.elementText(element, control))
				// 同一句字在界面上常出现好几次（标题栏、标签页、列表），留一份就够
				if text != "" && !seen[text] {
					seen[text] = true
					pieces = append(pieces, text)
				}
			}
			child := u.walker.object(walkerGetFirstChild, uintptr(element))
			for child != 0 {
				if visited >= contextNodeLimit || time.Now().After(deadline) {
					child.release()
					return
				}
				walk(child)
				next := u.walker.object(walkerGetNextSibling, uintptr(child))
				child.release()
				child = next
			}
		}
		walk(ring)
		walked = append(walked, ring)
		text := strings.Join(pieces, "\n")
		if text == "" {
			continue
		}
		// 一层的字超出剩下的额度时留后面那段：聊天和终端里靠下的是最新的、离光标最近的
		kept := lastRunes(text, contextScreenLimit-total)
		parts = append(parts, kept)
		total += len([]rune(kept)) + 1
	}
	// 离得远的放前面、近的放后面
	for i, j := 0, len(parts)-1; i < j; i, j = i+1, j-1 {
		parts[i], parts[j] = parts[j], parts[i]
	}
	return strings.Join(parts, "\n")
}

// 前台窗口和它的程序：程序文件名（Discord.exe）当 bundle_id，去掉 .exe 当程序名
func foregroundApp() (hwnd uintptr, exe, title string) {
	hwnd, _, _ = procGetForegroundWindow.Call()
	if hwnd == 0 {
		return 0, "", ""
	}
	buffer := make([]uint16, 512)
	length, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buffer[0])), uintptr(len(buffer)))
	title = syscall.UTF16ToString(buffer[:length])
	var pid uint32
	procGetWindowThreadProcess.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	process, _, _ := procOpenProcess.Call(processQueryLimitedInformation, 0, uintptr(pid))
	if process != 0 {
		defer procCloseHandle.Call(process)
		path := make([]uint16, 1024)
		size := uint32(len(path))
		if ok, _, _ := procQueryFullProcessImageNameW.Call(process, 0, uintptr(unsafe.Pointer(&path[0])), uintptr(unsafe.Pointer(&size))); ok != 0 {
			exe = filepath.Base(syscall.UTF16ToString(path[:size]))
		}
	}
	return hwnd, exe, title
}

func appName(exe string) string {
	return strings.TrimSuffix(strings.TrimSuffix(exe, ".exe"), ".EXE")
}

// 同 macOS 版的 captureContext
func (u *uia) captureContext() map[string]any {
	startedAt := time.Now()
	hwnd, exe, title := foregroundApp()
	if hwnd == 0 {
		return map[string]any{"error": "no_frontmost_app"}
	}
	result := map[string]any{"app": appName(exe), "bundle_id": exe}
	elapsed := func() { result["ms"] = time.Since(startedAt).Milliseconds() }
	if contextBlockedExes[strings.ToLower(exe)] {
		result["blocked"] = "app"
		return result
	}
	// 浏览器的网址这里读不到（地址栏的名字随语言变），拿窗口标题（网页的标题）代替着拦
	if isBlockedText(title) {
		result["blocked"] = "url"
		elapsed()
		return result
	}
	if title != "" {
		result["window_title"] = title
	}
	window := u.automation.object(uiaElementFromHandle, hwnd)
	if window == 0 {
		result["error"] = "no_window_element"
		elapsed()
		return result
	}
	defer window.release()
	field := u.automation.object(uiaGetFocusedElement)
	// 焦点不在前台窗口这个程序里（比如落在我们自己身上）就不算输入框
	if field != 0 && u.number(field, propProcessID) != u.number(window, propProcessID) {
		field.release()
		field = 0
	}
	defer field.release()
	if field != 0 {
		result["field"] = u.fieldContext(field)
	}
	if text := u.screenText(window, field, startedAt.Add(contextTimeBudget)); text != "" {
		result["screen_text"] = text
	}
	elapsed()
	return result
}

// 回车一共按了多少次：钩子线程记，读输入框时报（修改跟踪拿前后两次的差判断"按过回车"）
var enterPresses atomic.Int64

// 同 macOS 版的 readField
func (u *uia) readField(mark bool) map[string]any {
	_, exe, _ := foregroundApp()
	result := map[string]any{"bundle_id": exe, "app": appName(exe), "enter": enterPresses.Load()}
	if contextBlockedExes[strings.ToLower(exe)] {
		result["blocked"] = "app"
		return result
	}
	field := u.automation.object(uiaGetFocusedElement)
	if field == 0 {
		result["error"] = "no_focused_element"
		if mark {
			u.marked.release()
			u.marked = 0
		}
		return result
	}
	if mark {
		u.marked.release()
		field.addRef()
		u.marked = field
	}
	defer field.release()
	result["same"] = u.same(u.marked, field)
	if u.flag(field, propIsPassword) {
		result["secure"] = true
		return result
	}
	value := ""
	editable := false
	if u.flag(field, propIsValuePatternAvail) {
		value = u.text(field, propValueValue)
		editable = !u.flag(field, propValueIsReadOnly)
	}
	// 网页里的富文本框（Discord、Slack 的输入框）没有值模式，有文本模式
	if pattern := u.textPattern(field); pattern != 0 {
		if document := pattern.object(textPatternDocumentRange); document != 0 {
			if value == "" {
				value = rangeText(document, -1)
			}
			document.release()
		}
		pattern.release()
		control := u.number(field, propControlType)
		editable = editable || control == controlEdit || control == controlDocument
	}
	result["editable"] = editable
	result["value"] = lastRunes(value, fieldValueLimit)
	return result
}

// 读取请求排队交给 UIA 线程
var uiaRequests = make(chan func(*uia), 16)

// 起 UIA 线程。起不来（COM 初始化不了、没有 UIA）返回 false，ready 里就不报 context、field
func startUIA() bool {
	started := make(chan bool)
	go func() {
		runtime.LockOSThread()
		if hr, _, _ := procCoInitializeEx.Call(0, coinitMultithreaded); int32(hr) < 0 {
			started <- false
			return
		}
		var automation comObject
		hr, _, _ := procCoCreateInstance.Call(uintptr(unsafe.Pointer(&clsidCUIAutomation)), 0, clsctxInprocServer,
			uintptr(unsafe.Pointer(&iidIUIAutomation)), uintptr(unsafe.Pointer(&automation)))
		if int32(hr) < 0 || automation == 0 {
			started <- false
			return
		}
		state := &uia{automation: automation, walker: automation.object(uiaGetControlViewWalker)}
		if state.walker == 0 {
			started <- false
			return
		}
		started <- true
		for request := range uiaRequests {
			request(state)
		}
	}()
	return <-started
}

// 读上下文：交给 UIA 线程，读完报 context 事件
func requestContext(id int) {
	uiaRequests <- func(u *uia) {
		emit(event{"event": "context", "id": id, "data": u.captureContext()})
	}
}

// 读输入框：交给 UIA 线程，读完报 field 事件
func requestField(id int, mark bool) {
	uiaRequests <- func(u *uia) {
		emit(event{"event": "field", "id": id, "data": u.readField(mark)})
	}
}
