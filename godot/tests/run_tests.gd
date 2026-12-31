extends SceneTree
## Headless tests: godot --headless --path godot -s tests/run_tests.gd   (run `--import` once first on a fresh checkout)
## Exit code = number of failed checks.

const Token := preload("res://addons/vs_playtest/token.gd")
const Payload := preload("res://addons/vs_playtest/payload.gd")
const ReportClient := preload("res://addons/vs_playtest/report_client.gd")
const AutoloadScript := preload("res://addons/vs_playtest/vs_playtest.gd")
const Picker := preload("res://addons/vs_playtest/picker.gd")
const Export := preload("res://addons/vs_playtest/export_plugin.gd")
const Transport := preload("res://addons/vs_playtest/transport.gd")
const LogCapture := preload("res://addons/vs_playtest/log_capture.gd")
const DockState := preload("res://addons/vs_playtest/state.gd")
const Dock := preload("res://addons/vs_playtest/dock.gd")
const Settings := preload("res://addons/vs_playtest/settings.gd")
const SampleAdapter := preload("res://vs_playtest_adapter/sample_adapter.gd")

## B2b fixtures: never real tokens.
const DEV_TOKEN := "Tk3n_B2b-test0123456789abcdefGHIJKLmnopqrstu" # gitleaks:allow fake device-token fixture (never a real token)
const DEV_TOKEN_2 := "Second_B2b-tok3n9876543210ZYXWVUTSrqponmlkj" # gitleaks:allow fake device-token fixture (never a real token)
## B2b CA pin fixture: a throwaway self-signed P-256 CA (public cert only; its key was deleted). Expected fingerprints
## computed outside Godot, the way server/auth.mjs caFingerprint does it:
##   node: createHash("sha256").update(new X509Certificate(pem).raw).digest("hex").toUpperCase() -> pairs joined by ":"
##   openssl x509 -noout -fingerprint -sha256  ->  the same 32 pairs
const CA_PEM := """-----BEGIN CERTIFICATE-----
MIIBnzCCAUWgAwIBAgIUQC8zfKbmH0xQKwtnrtfAdKNezd0wCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZVmliZVNxdWFkIHRlc3QgZml4dHVyZSBDQTAgFw0yNjExMjEy
MzU0MzJaGA8yMTI2MTAyODIzNTQzMlowJDEiMCAGA1UEAwwZVmliZVNxdWFkIHRl
c3QgZml4dHVyZSBDQTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABL+8voesZUXx
tMtUtur3EkUQ5CNBzq2Wa/e5w24MIPA8f6BCsDqgz6YRPjBVTf6Ti5s2L5FN9F8P
qMUbVeGosTGjUzBRMB0GA1UdDgQWBBQQmSDwgz09ZlM6z8KYGaQrvOvGbDAfBgNV
HSMEGDAWgBQQmSDwgz09ZlM6z8KYGaQrvOvGbDAPBgNVHRMBAf8EBTADAQH/MAoG
CCqGSM49BAMCA0gAMEUCIQC1+FPKXPJ4YVKE5wUfQynJ3lixPAdSLuL/D3xZEbuJ
DwIgMOSfC/VTjignJKv5JN8fPboxrEG7Mfuk0ijkIVTrcZQ=
-----END CERTIFICATE-----
"""
const CA_FP_FULL := "6A:17:46:3B:49:3B:2F:87:67:34:EF:4D:EE:B9:33:E0:67:8D:F0:BE:78:19:72:BC:A1:11:28:48:6C:4A:7D:F5"
const CA_FP_SHORT := "6A:17:46:3B:49:3B:2F:87"

## G1 (PLAN_V1_4_CA_COMPAT) real-shape CA: written by server/auth.mjs ensureTls() itself (test-only host forge.example.test,
## Meshnet 100.64.0.10, LAN 192.0.2.10), so it carries `nameConstraints = critical, permitted;…` like every live VS CA.
## Re-signed from ensureTls's own ca.cnf with -days 36500 so it never expires mid-suite; its key was deleted.
## Godot's mbedtls cannot parse it as is (-9570 on 4.7.2, -98 on 4.8-dev7). Fingerprint from node (caFingerprint) and openssl.
const REAL_CA_PEM := """-----BEGIN CERTIFICATE-----
MIIB3TCCAYKgAwIBAgIUCUX2a2laG3HmagXKm0InjgVkdAUwCgYIKoZIzj0EAwIw
HTEbMBkGA1UEAwwSVmliZVNxdWFkIExvY2FsIENBMCAXDTI2MTEyNzE3MzM0NloY
DzIxMjYxMTAzMTczMzQ2WjAdMRswGQYDVQQDDBJWaWJlU3F1YWQgTG9jYWwgQ0Ew
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATrp+Rx+SBVcNsp2BNzwHhSN/hns+tD
ao+fiwm7T8v81upTscrPk0vHayIDq7n0lB6O6OGPGCbCDCNs8WUHxMJko4GdMIGa
MBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYDVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBTu
nLMh9GAQ8GgpUZ0QbATph0FAtzBVBgNVHR4BAf8ESzBJoEcwC4IJbG9jYWxob3N0
MAqHCH8AAAH/////MBSCEmZvcmdlLmV4YW1wbGUudGVzdDAKhwhkQAAK/////zAK
hwjAAAIK/////zAKBggqhkjOPQQDAgNJADBGAiEAn0FOzpgGnZssnjRHrJkBlXf8
4bO+EpXSp8oLn6t40VkCIQCAPNnSUWl96Rxa4UWMus4yPwCb4rq0QyvDwiKCpMV6
uQ==
-----END CERTIFICATE-----
"""
const REAL_CA_FP_FULL := "FF:D4:59:BF:C7:DA:E6:67:58:33:26:17:A4:47:AC:42:AF:23:58:39:88:04:9C:2E:E6:DF:13:67:6C:54:76:39"

## Test-only P-256 CA (RFC 2606 / RFC 5737 / RFC 3849 names only, key deleted) with critical nameConstraints covering:
## permitted DNS: example.test, .sub.example.net; excluded DNS: blocked.example.test;
## permitted IP: 2001:db8::/32, 198.51.100.0/24; excluded IP: 2001:db8:dead::/48, 198.51.100.99/32.
const NC_IPV6_EXCL_CA_PEM := """-----BEGIN CERTIFICATE-----
MIICTjCCAfSgAwIBAgIUf7UyMUD2Yv2C1X40ZOgQcbiB/y0wCgYIKoZIzj0EAwIw
KTEnMCUGA1UEAwweVmliZVNxdWFkIFRlc3QgTkMgSVB2NiBFeGNsIENBMCAXDTI2
MTIzMDEyMTExN1oYDzIxMjYxMjA2MTIxMTE3WjApMScwJQYDVQQDDB5WaWJlU3F1
YWQgVGVzdCBOQyBJUHY2IEV4Y2wgQ0EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AASThujy3io2xek+4s0L7exGpA5ii9l70j6IaBoAD6AbNFpfvno7VGnAC3EuGHRP
mC8f5eOgIGAHYwapAmZ5Tf/wo4H3MIH0MBIGA1UdEwEB/wQIMAYBAf8CAQAwDgYD
VR0PAQH/BAQDAgEGMB0GA1UdDgQWBBS4FM7czhp6Jd7kITuF+sYE65X3YTCBrgYD
VR0eAQH/BIGjMIGgoFQwDoIMZXhhbXBsZS50ZXN0MBKCEC5zdWIuZXhhbXBsZS5u
ZXQwIocgIAENuAAAAAAAAAAAAAAAAP////8AAAAAAAAAAAAAAAAwCocIxjNkAP//
/wChSDAWghRibG9ja2VkLmV4YW1wbGUudGVzdDAihyAgAQ243q0AAAAAAAAAAAAA
////////AAAAAAAAAAAAADAKhwjGM2Rj/////zAKBggqhkjOPQQDAgNIADBFAiAQ
xHbfQ3yc5/nAoc0dFXjR1k++euvlLUIpuVrvTlWNJAIhAK1xPG7MK35kxbm5wbUB
kD63QELWhAHyKiUySEMMHCky
-----END CERTIFICATE-----
"""

var _pass := 0
var _fail := 0


class MockTransport extends RefCounted:
	var queue: Array = []
	var calls: Array = []
	func request(method: String, path: String, body: Variant = null) -> Dictionary:
		calls.append({"method": method, "path": path, "body": body})
		return queue.pop_front() if not queue.is_empty() else {"ok": true, "status": 200, "data": {}, "error": ""}


## Stands in for HTTPRequest (Transport.http_fn): records every call, answers from a queue.
class MockHttp extends RefCounted:
	var queue: Array = []
	var calls: Array = []
	func handle(url: String, headers: PackedStringArray, method: int, body: String, tls: Variant = null) -> Dictionary:
		calls.append({"url": url, "headers": headers, "method": method, "body": body, "tls": tls})
		return queue.pop_front() if not queue.is_empty() else {"result": HTTPRequest.RESULT_SUCCESS, "code": 200, "text": "{}"}
	static func json(code: int, data: Dictionary) -> Dictionary:
		return {"result": HTTPRequest.RESULT_SUCCESS, "code": code, "text": JSON.stringify(data)}
	static func text(code: int, body: String) -> Dictionary:
		return {"result": HTTPRequest.RESULT_SUCCESS, "code": code, "text": body}


class FullAdapter extends VSPlaytestAdapter:
	func get_info() -> Dictionary: return {"name": "t", "version": "1"}
	func get_state() -> Dictionary: return {"hp": 3}
	func get_seed() -> String: return "s1"
	func get_cheats() -> Array[Dictionary]: return [{"id": "god", "label": "God mode"}]
	func run_cheat(id: String, args: Array) -> Variant: return [id, args]


class MalformedEncounterAdapter extends VSPlaytestAdapter:
	var records: Variant
	func get_encounters() -> Variant: return records


## Overrides only the pre-0.2.0 methods with their exact old signatures.
class OldStyleAdapter extends VSPlaytestAdapter:
	var described: Array = []
	func get_info() -> Dictionary: return {"name": "old", "version": "1"}
	func get_state() -> Dictionary: return {"ok": true}
	func get_seed() -> String: return "old-seed"
	func get_build_hash() -> String: return "abc1234"
	func describe_node(node: Node) -> String:
		described.append(str(node.name))
		return "old:" + str(node.name)
	func get_cheats() -> Array[Dictionary]: return [{"id": "c", "label": "C"}]
	func run_cheat(id: String, args: Array) -> Variant: return {"id": id, "args": args}
	func apply_review_seed(value: String) -> bool: return value == "old-seed"
	func get_encounters() -> Variant: return []


class ClickPointAdapter extends VSPlaytestAdapter:
	var calls: Array = []
	func describe_node(node: Node) -> String:
		calls.append({"method": "describe_node", "name": str(node.name)})
		return "no-point:" + str(node.name)
	func describe_node_at(node: Node, point: Vector2) -> String:
		calls.append({"method": "describe_node_at", "name": str(node.name), "point": point})
		return "at:%s@%s,%s" % [node.name, point.x, point.y]


class ViewTestAdapter extends VSPlaytestAdapter:
	signal gate_opened
	var events: Array = []
	var open_result: Variant = true
	var async_mode := false
	var wait_for_gate := false
	var seed_result := true
	var cheat_result: Variant = {"ok": true}
	var current_seed := ""
	func get_seed() -> String: return current_seed
	func open_review_view(view: String) -> bool:
		events.append("open:" + view)
		if async_mode:
			var tree := Engine.get_main_loop() as SceneTree
			await tree.process_frame
		elif wait_for_gate:
			await gate_opened
		return open_result
	func apply_review_seed(value: String) -> bool:
		events.append("seed:" + value)
		if seed_result:
			current_seed = value
		return seed_result
	func run_cheat(id: String, args: Array) -> Variant:
		events.append("cheat:%s:%s" % [id, str(args)])
		return cheat_result


func _initialize() -> void:
	await _test_adapter_defaults()
	_test_encounter_validation()
	_test_json_safe_and_cap()
	_test_payload_shape()
	_test_token()
	_test_gate()
	await _test_retry()
	await _test_autoload_disabled_and_forwarding()
	_test_loopback_strict()
	_test_ring_math()
	await _test_picker()
	await _test_capture_flow()
	await _test_dock_persistence()
	await _test_recent_actions()
	_test_export_helpers()
	_test_device_egress_table()
	_test_auth_mode_selection()
	_test_device_token_path()
	_test_device_token_file()
	_test_ca_fingerprint_and_pem()
	await _test_real_ca_shape()
	await _test_name_constraints()
	await _test_device_transport()
	await _test_pairing()
	await _test_autoload_pairing_api()
	await _test_real_tls_pin()
	_test_override_path_refusals()
	_test_private_write_failures()
	_test_pinned_state_single_read()
	await _test_role_warning()
	await _test_hotkeys()
	await _test_sample_coins_label()
	await _test_review()
	await _test_review_library_2x()
	await _test_click_point_and_old_adapter()
	await _test_review_views()
	await _test_review_jump_timeout()
	print("---- vs_playtest tests: %d passed, %d failed" % [_pass, _fail])
	quit(_fail)


func check(cond: bool, label: String) -> void:
	if cond:
		_pass += 1
		print("ok   ", label)
	else:
		_fail += 1
		print("FAIL ", label)


func _test_adapter_defaults() -> void:
	var a := VSPlaytestAdapter.new()
	check(a.get_info() == {"name": "", "version": ""}, "adapter: default get_info")
	check(a.get_state() == {}, "adapter: default get_state")
	check(a.get_seed() == "", "adapter: default get_seed")
	check(a.get_build_hash() == String(ProjectSettings.get_setting("application/config/version", "")) and a.get_build_hash() == "sample-0.1.0", "adapter: build hash defaults to config/version")
	check(a.get_cheats().is_empty(), "adapter: default cheats empty")
	check(a.get_encounters() == [], "adapter: default encounters empty")
	check(a.run_cheat("x", []) == null, "adapter: default run_cheat null")
	var n := Node.new()
	n.name = "Lonely"
	check(a.describe_node(n) == "Lonely", "adapter: describe_node off-tree uses name")
	root.add_child(n)
	await process_frame
	check(a.describe_node(n) == str(n.get_path()), "adapter: describe_node default = get_path()")
	n.queue_free()


func _test_encounter_validation() -> void:
	var reach := {"scene": "res://sample/main.tscn", "cheat": {"id": "setup", "args": [NodePath("A/B")]}}
	var valid := {"id": "test_1-ok", "label": "Test", "reach": reach, "fixtures": {"pos": Vector2(INF, 2)}}
	var records: Array[Dictionary] = [
		{"label": "Missing id", "reach": reach},
		{"id": "missing-label", "reach": reach},
		{"id": "missing-reach", "label": "Missing reach"},
		{"id": "bad/id", "label": "Invalid id", "reach": reach},
		{"id": "UPPER", "label": "Uppercase id", "reach": reach},
		{"id": "newline\n", "label": "Trailing newline in id", "reach": reach},
		{"id": 12, "label": "Numeric id", "reach": reach},
		{"id": "", "label": "Empty id", "reach": reach},
		{"id": "blank-label", "label": " ", "reach": reach},
		{"id": "bad-reach", "label": "Invalid reach", "reach": []},
		{"id": "no-scene", "label": "Missing scene", "reach": {}},
		{"id": "blank-scene", "label": "Blank scene", "reach": {"scene": "   "}},
		{"id": "numeric-scene", "label": "Numeric scene", "reach": {"scene": 123}},
		{"id": "blank-view", "label": "Blank view", "reach": {"view": "   "}},
		{"id": "empty-view", "label": "Empty view", "reach": {"view": ""}},
		{"id": "numeric-view", "label": "Numeric view", "reach": {"view": 123}},
		{"id": "both-scene-view", "label": "Both", "reach": {"scene": "res://sample/main.tscn", "view": "hub"}},
		{"id": "scene-blank-view", "label": "Both with blank view", "reach": {"scene": "res://sample/main.tscn", "view": ""}},
		{"id": "scene-null-view", "label": "Both with null view", "reach": {"scene": "res://sample/main.tscn", "view": null}},
		{"id": "view-null-scene", "label": "Both with null scene", "reach": {"view": "hub", "scene": null}},
		valid,
	]
	var clean := Payload.clean_encounters(records)
	check(clean.size() == 1 and clean[0]["id"] == "test_1-ok", "encounters: invalid records dropped")
	var view_valid := {"id": "view_1-ok", "label": "View Test", "reach": {"view": "hideout", "seed": "s1"}}
	var view_clean := Payload.clean_encounters([view_valid, {"id": "both-v", "label": "Both", "reach": {"scene": "res://a.tscn", "view": "b"}}])
	check(view_clean.size() == 1 and view_clean[0]["id"] == "view_1-ok" and view_clean[0]["reach"]["view"] == "hideout", "encounters: valid view record kept and both rejected")
	if clean.size() == 1:
		check(clean[0]["reach"]["cheat"]["args"] == ["A/B"] and clean[0]["fixtures"]["pos"] == {"x": "inf", "y": 2.0}, "encounters: nested values are JSON-safe")
	check(valid["fixtures"]["pos"] is Vector2, "encounters: sanitizer preserves adapter's input")
	for records_value: Variant in [null, {}, "bad", 123]:
		check(Payload.clean_encounters(records_value) == [], "encounters: rejects %s collection" % type_string(typeof(records_value)))
	var mixed: Array = [null, 123, "bad", valid]
	check(Payload.clean_encounters(mixed) == [Payload.json_safe(valid)], "encounters: mixed array keeps only valid record")


func _test_json_safe_and_cap() -> void:
	var safe: Variant = Payload.json_safe({"v": Vector2(1, 2), "c": Color.RED, "p": NodePath("A/B"), 3: [Vector3(1, 2, 3)], "inf": INF})
	check(JSON.stringify(safe) != "", "payload: json_safe stringifies Godot types")
	check(safe["v"] == {"x": 1.0, "y": 2.0} and safe["3"][0]["z"] == 3.0 and safe["inf"] == "inf", "payload: json_safe maps vectors / int keys / non-finite floats")
	var small: Variant = Payload.cap_state({"a": 1})
	check(small is Dictionary and small["a"] == 1, "state: small state passes through untouched")
	var big := {"blob": "é".repeat(80000)}
	var capped: Variant = Payload.cap_state(big)
	check(capped is String, "state: oversize becomes a truncated string")
	check((capped as String).to_utf8_buffer().size() <= 65536, "state: truncated result <= 64 KB (%d bytes)" % (capped as String).to_utf8_buffer().size())
	check((capped as String).ends_with(Payload.TRUNC_MARKER), "state: truncation marker present")
	check((capped as String).find("\ufffd") == -1, "state: no split multibyte char")


func _test_payload_shape() -> void:
	var tel := {
		"clickedPoint": Vector2(10, 20), "viewport": {"w": 1280, "h": 720}, "cursorNode": "/root/Main/Btn", "scene": "res://sample/main.tscn",
		"state": {"coins": 1}, "seed": "abc", "adapter": {"name": "sample", "version": "0.1"}, "buildHash": "h", "engine": "4.7.2", "platform": "Windows",
		"logLines": range(250).map(func(i: int) -> String: return "line %d" % i), "junk": "dropped",
	}
	tel["clickedPoint"] = {"x": 10, "y": 20}
	var body := Payload.build("sample", "  it broke ", "cid-1", {"bytes": PackedByteArray([0x89, 0x50, 0x4e, 0x47]), "mime": "image/png"}, tel)
	var keys := body.keys()
	keys.sort()
	check(keys == ["clientReportId", "intent", "screenshotBase64", "screenshotMime", "teamId", "telemetry", "text"], "payload: exact top-level keys")
	check(body["intent"] == "apply", "payload: Apply is the default intent")
	check(body["teamId"] == "sample" and body["text"] == "it broke" and body["clientReportId"] == "cid-1", "payload: teamId/text/clientReportId")
	check(body["screenshotMime"] == "image/png" and body["screenshotBase64"] == "iVBORw==", "payload: screenshot base64 + mime")
	var tk: Array = body["telemetry"].keys()
	tk.sort()
	check(tk == ["adapter", "buildHash", "clickedPoint", "cursorNode", "engine", "logLines", "platform", "scene", "seed", "state", "viewport"], "payload: exact telemetry keys (junk dropped)")
	check(body["telemetry"]["logLines"].size() == 200 and body["telemetry"]["logLines"][199] == "line 249", "payload: logLines = last 200")
	var bare := Payload.build("t", "", "cid-2", {}, {})
	check(not bare.has("screenshotBase64") and bare["text"] == Payload.DEFAULT_TEXT and bare["telemetry"] == {}, "payload: no screenshot keys when none; default text when note empty")
	check(JSON.parse_string(JSON.stringify(body)) is Dictionary, "payload: round-trips as JSON")
	check(Payload.strip_owner_prefix("[Owner playtest · card:idea-12] hi there") == "hi there" and Payload.strip_owner_prefix("[Owner playtest] yo") == "yo" and Payload.strip_owner_prefix("plain") == "plain", "payload: owner chat prefix stripped for display")
	var id := Payload.new_uuid()
	var parts := id.split("-")
	check(parts.size() == 5 and id.length() == 36 and id[14] == "4" and id != Payload.new_uuid(), "payload: uuid v4 shape, unique")


func _test_token() -> void:
	var env := {"VIBESQUAD_HOME": "/tmp/vsh"}
	check(Token.token_path(func(k: String) -> String: return env.get(k, "")) == "/tmp/vsh/local-token", "token: $VIBESQUAD_HOME wins")
	var win := {"USERPROFILE": "C:/Users/x"}
	check(Token.token_path(func(k: String) -> String: return win.get(k, "")) == "C:/Users/x/.vibesquad/local-token", "token: Windows home fallback")
	var nix := {"HOME": "/home/x"}
	check(Token.token_path(func(k: String) -> String: return nix.get(k, "")) == "/home/x/.vibesquad/local-token", "token: HOME fallback")
	var dir := OS.get_temp_dir().path_join("vsp_token_test_%d" % Time.get_ticks_usec())
	DirAccess.make_dir_recursive_absolute(dir)
	var good := "0123456789abcdef".repeat(4)
	for case in [["good", good + "\n", good], ["short", "abc", ""], ["upper", good.to_upper(), ""], ["nonhex", "z".repeat(64), ""]]:
		var p: String = dir.path_join(case[0])
		var f := FileAccess.open(p, FileAccess.WRITE)
		f.store_string(case[1])
		f.close()
		check(Token.read_token(p) == case[2], "token: read_token %s" % case[0])
		DirAccess.remove_absolute(p)
	check(Token.read_token(dir.path_join("missing")) == "", "token: missing file -> empty")
	DirAccess.remove_absolute(dir)
	check(Token.server_url("", func(k: String) -> String: return "") == "http://127.0.0.1:4180", "server_url: default 4180")
	check(Token.server_url("", func(k: String) -> String: return "5555" if k == "VIBESQUAD_PORT" else "") == "http://127.0.0.1:5555", "server_url: $VIBESQUAD_PORT")
	check(Token.server_url("http://127.0.0.1:9/", func(k: String) -> String: return "5555") == "http://127.0.0.1:9", "server_url: explicit setting wins, slash trimmed")
	check(Token.is_loopback("http://127.0.0.1:4180") and Token.is_loopback("http://localhost") and not Token.is_loopback("http://127.0.0.1.evil.com") and not Token.is_loopback("https://example.com"), "token: loopback-only guard")


func _test_gate() -> void:
	check(AutoloadScript.gate(true, false) and AutoloadScript.gate(false, true) and AutoloadScript.gate(true, true) and not AutoloadScript.gate(false, false), "gate: editor or vs_playtest tag only")


func _test_retry() -> void:
	var m := MockTransport.new()
	m.queue = [
		{"ok": false, "status": 0, "data": {}, "error": "net"},
		{"ok": false, "status": 503, "data": {}, "error": "busy"},
		{"ok": true, "status": 200, "data": {"ok": true, "cardId": "idea-9"}, "error": ""},
	]
	var c := ReportClient.new(m)
	var sleeps: Array = []
	c.sleep_fn = func(s: float) -> void: sleeps.append(s)
	var body := Payload.build("sample", "x", Payload.new_uuid(), {}, {})
	var res: Dictionary = await c.send_report(body)
	check(res["ok"] and res["attempts"] == 3 and res["data"]["cardId"] == "idea-9", "retry: succeeds on 3rd attempt")
	check(m.calls.size() == 3 and m.calls[0]["body"]["clientReportId"] == m.calls[1]["body"]["clientReportId"] and m.calls[1]["body"]["clientReportId"] == m.calls[2]["body"]["clientReportId"] and m.calls[0]["body"]["clientReportId"] == body["clientReportId"], "retry: same clientReportId on every attempt")
	check(sleeps == [1.0, 2.0], "retry: backoff 1s, 2s")
	check(m.calls[0]["method"] == "POST" and m.calls[0]["path"] == "/__vibesquad/tester/report", "retry: POST /__vibesquad/tester/report")
	var m2 := MockTransport.new()
	m2.queue = [{"ok": false, "status": 400, "data": {}, "error": "bad"}]
	var c2 := ReportClient.new(m2)
	var r2: Dictionary = await c2.send_report(body)
	check(not r2["ok"] and m2.calls.size() == 1, "retry: 4xx is not retried")
	var m3 := MockTransport.new()
	m3.queue = [{"ok": false, "status": -1, "data": {}, "error": "no token"}]
	var r3: Dictionary = await ReportClient.new(m3).send_report(body)
	check(m3.calls.size() == 1 and not r3["ok"], "retry: local refusal (-1) is not retried")
	var m4 := MockTransport.new()
	for i in 10:
		m4.queue.append({"ok": false, "status": 500, "data": {}, "error": "x"})
	var c4 := ReportClient.new(m4)
	var r4: Dictionary = await c4.send_report(body)
	check(m4.calls.size() == c4.max_attempts and r4["attempts"] == 5, "retry: gives up after max_attempts")
	await c4.fetch_thread("sample", "agent:12", 25)
	await c4.post_reply("sample", "hi", "idea-9")
	check(m4.calls[-2]["path"] == "/__vibesquad/tester/thread?teamId=sample&limit=25&after=agent%3A12" and m4.calls[-2]["method"] == "GET", "thread: GET ?after= cursor")
	check(m4.calls[-1]["body"] == {"teamId": "sample", "text": "hi", "cardId": "idea-9"}, "thread: POST reply body")


func _test_autoload_disabled_and_forwarding() -> void:
	var off: Node = AutoloadScript.new()
	off.feature_probe = func(_f: String) -> bool: return false
	root.add_child(off)
	await process_frame
	check(off.enabled == false and off.get_child_count() == 0, "autoload: disabled -> enabled=false, zero child nodes")
	check(off.state() == {} and off.cheats() == [] and off.cheat("x") == null and off.seed() == "", "autoload: disabled helpers are inert")
	off.register_adapter(SampleAdapter.new())
	check(off.encounters() == [], "autoload: disabled encounters are inert")
	off.queue_free()
	var on: Node = AutoloadScript.new()
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	check(on.enabled == true and on.get_child_count() > 0, "autoload: vs_playtest tag -> enabled with nodes")
	check(on.encounters() == [], "autoload: encounters empty without adapter")
	on.register_adapter(FullAdapter.new())
	check(on.state() == {"hp": 3} and on.seed() == "s1" and on.cheats().size() == 1 and on.cheat("god", [1]) == ["god", [1]], "autoload: state/seed/cheats/cheat forward to adapter")
	check(on.encounters() == [], "autoload: existing adapters inherit empty encounters")
	var malformed := MalformedEncounterAdapter.new()
	on.register_adapter(malformed)
	for records_value: Variant in [null, {}, "bad", 123]:
		malformed.records = records_value
		check(on.encounters() == [], "autoload: ignores adapter returning %s encounters" % type_string(typeof(records_value)))
	on.register_adapter(SampleAdapter.new())
	var encounters: Array[Dictionary] = on.encounters()
	check(encounters.size() == 3, "sample encounters: three review checkpoints")
	if encounters.size() == 3:
		check(encounters[0] == {
			"id": "coin-hud-zero",
			"label": "Coin counter · initial state",
			"reach": {"scene": "res://sample/main.tscn", "seed": "sample-seed-42"},
			"fixtures": {"coins": 0},
			"covers": ["node:/root/Main/Coins", "lighttable:hud-coin-label"],
		}, "sample encounters: initial-state record")
		check(encounters[1] == {
			"id": "coin-hud-ten",
			"label": "Coin counter · +10 coins",
			"reach": {"scene": "res://sample/main.tscn", "cheat": {"id": "add_coins", "args": [10]}, "seed": "sample-seed-42"},
			"fixtures": {"coins": 10},
			"covers": ["node:/root/Main/Coins", "dial-room:coin-reward-step"],
		}, "sample encounters: ten-coin record")
		check(encounters[2] == {
			"id": "coin-view-five",
			"label": "Coin counter · in-shell view (+5)",
			"reach": {"view": "coins", "cheat": {"id": "add_coins", "args": [5]}, "seed": "sample-seed-42"},
			"fixtures": {"coins": 5},
			"covers": ["node:/root/Main/Coins"],
		}, "sample encounters: in-shell view record")
	var got: Array = []
	on.report_sent.connect(func(id: String) -> void: got.append(id))
	on.report_sent.emit("idea-1")
	check(got == ["idea-1"], "autoload: report_sent signal")
	on.queue_free()


func _test_loopback_strict() -> void:
	for u in ["http://127.0.0.1", "http://127.0.0.1:4180", "http://127.0.0.1:1/", "http://127.0.0.1:65535", "http://localhost:4180/x/y", "http://[::1]:4180", "http://LOCALHOST:4180", "HTTP://127.0.0.1:80"]:
		check(Token.is_loopback(u), "loopback: accepts %s" % u)
	for u in ["http://127.0.0.1:4180@evil.com", "http://127.0.0.1@evil.com", "http://localhost:80@evil.com/", "http://user:pw@127.0.0.1:4180", "http://127.0.0.1.evil.com", "http://localhost.evil.com",
			"http://localhost.", "http://127.0.0.1.", "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.1:99999", "http://127.0.0.1:", "http://127.0.0.1:abc",
			"https://127.0.0.1:4180", "ftp://127.0.0.1", "file://127.0.0.1", "//127.0.0.1", "127.0.0.1", "", "http://127.0.0.1:4180?x=1", "http://127.0.0.1:4180#f", "http://127.0.0.1\\@evil.com",
			"http://127.0.0.1:4180/a@evil.com", "http://0.0.0.0:4180", "http://127.0.0.2", "http://[::1", "http://evil.com/http://127.0.0.1"]:
		check(not Token.is_loopback(u), "loopback: refuses '%s'" % u)


func _test_ring_math() -> void:
	check(Payload.point_to_image(Vector2(100, 50), Vector2(1280, 720), Vector2(3840, 2160)) == Vector2(300, 150), "ring: canvas_items 1280x720 -> 3840x2160 triples the point")
	check(Payload.point_to_image(Vector2(100, 50), Vector2(1920, 1080), Vector2(1920, 1080)) == Vector2(100, 50), "ring: identity when sizes match")
	check(Payload.point_to_image(Vector2(10, 10), Vector2.ZERO, Vector2(100, 100)) == Vector2(10, 10), "ring: zero viewport guarded")


func _add_control(parent: Node, pos: Vector2, sz: Vector2, filter: int = Control.MOUSE_FILTER_STOP) -> Control:
	var c := Control.new()
	c.position = pos
	c.size = sz
	c.mouse_filter = filter as Control.MouseFilter
	parent.add_child(c)
	return c


func _sprite(pos: Vector2, z: int) -> Sprite2D:
	var s := Sprite2D.new()
	s.texture = ImageTexture.create_from_image(Image.create_empty(40, 40, false, Image.FORMAT_RGBA8))
	s.position = pos
	s.z_index = z
	root.add_child(s)
	return s


func _test_picker() -> void:
	var holder := Node.new()
	root.add_child(holder)
	# Control: topmost wins, IGNORE skipped, outside -> not that control
	var a := _add_control(holder, Vector2(10, 10), Vector2(200, 100))
	var b := _add_control(holder, Vector2(10, 10), Vector2(200, 100))
	check(Picker.pick_in(root, Vector2(50, 50)) == b, "pick/control: later sibling (drawn on top) wins")
	b.mouse_filter = Control.MOUSE_FILTER_IGNORE
	check(Picker.pick_in(root, Vector2(50, 50)) == a, "pick/control: MOUSE_FILTER_IGNORE is skipped")
	b.mouse_filter = Control.MOUSE_FILTER_STOP
	b.visible = false
	check(Picker.pick_in(root, Vector2(50, 50)) == a, "pick/control: hidden control skipped")
	b.visible = true
	check(Picker.pick_in(root, Vector2(900, 900)) == null, "pick/control: miss returns null")
	# hidden CanvasLayer must not intercept
	var layer := CanvasLayer.new()
	holder.add_child(layer)
	var hud := _add_control(layer, Vector2(0, 0), Vector2(1000, 1000))
	check(Picker.pick_in(root, Vector2(50, 50)) == hud, "pick/layer: visible CanvasLayer control is on top")
	layer.visible = false
	check(Picker.pick_in(root, Vector2(50, 50)) == b, "pick/layer: hidden CanvasLayer is skipped")
	layer.visible = true
	# nested SubViewport content is another coordinate space: skipped
	hud.queue_free()
	layer.queue_free()
	await process_frame
	var sv := SubViewport.new()
	holder.add_child(sv)
	_add_control(sv, Vector2(0, 0), Vector2(1000, 1000))
	check(Picker.pick_in(root, Vector2(50, 50)) == b, "pick/viewport: controls inside a nested SubViewport are skipped")
	# our own UI group is skipped
	var ours := CanvasLayer.new()
	ours.add_to_group(Picker.UI_GROUP)
	holder.add_child(ours)
	_add_control(ours, Vector2(0, 0), Vector2(1000, 1000))
	check(Picker.pick_in(root, Vector2(50, 50)) == b, "pick/ui-group: vs_playtest layers are skipped")
	holder.queue_free()
	await process_frame
	check(Picker.pick_in(root, Vector2(50, 50)) == null, "pick/freed: freed controls are gone")

	# 2D physics
	var body := StaticBody2D.new()
	body.position = Vector2(500, 500)
	body.z_index = 1
	var cs := CollisionShape2D.new()
	var rect := RectangleShape2D.new()
	rect.size = Vector2(60, 60)
	cs.shape = rect
	body.add_child(cs)
	root.add_child(body)
	await physics_frame
	await physics_frame
	check(Picker.pick_in(root, Vector2(505, 495)) == body, "pick/2d-physics: point query hits the body")
	check(Picker.pick_in(root, Vector2(560, 560)) == null, "pick/2d-physics: miss returns null")
	body.queue_free()
	await physics_frame

	# 2D sprite fallback: topmost (higher z, else later in tree) wins
	var s1 := _sprite(Vector2(700, 700), 0)
	var s2 := _sprite(Vector2(700, 700), 0)
	check(Picker.pick_in(root, Vector2(705, 705)) == s2, "pick/2d-sprite: later sprite at equal z is on top")
	s1.z_index = 5
	check(Picker.pick_in(root, Vector2(705, 705)) == s1, "pick/2d-sprite: higher z_index wins over tree order")
	s1.queue_free()
	s2.queue_free()

	# 3D ray
	var cam := Camera3D.new()
	cam.position = Vector3(0, 0, 5)
	root.add_child(cam)
	cam.make_current()
	var b3 := StaticBody3D.new()
	var cs3 := CollisionShape3D.new()
	var box := BoxShape3D.new()
	box.size = Vector3(2, 2, 2)
	cs3.shape = box
	b3.add_child(cs3)
	root.add_child(b3)
	await physics_frame
	await physics_frame
	var center := Vector2(root.get_visible_rect().size) / 2.0
	check(Picker.pick_in(root, center) == b3, "pick/3d: camera ray hits the body at screen center")
	check(Picker.pick_in(root, Vector2(1, 1)) == null, "pick/3d: ray that misses returns null")
	b3.queue_free()
	cam.queue_free()
	await process_frame


func _test_capture_flow() -> void:
	var previous_size := root.size
	root.size = Vector2i(1024, 768) # Headless windows start too small for the composer.
	var on: Node = AutoloadScript.new()
	var dir := _tmp_dir("capture_state")
	on.dock_state_store = DockState.new(dir)
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	on.register_adapter(FullAdapter.new())
	var mock := MockTransport.new()
	mock.queue = [{"ok": true, "status": 200, "data": {"ok": true, "cardId": "idea-77"}, "error": ""}]
	on._client = ReportClient.new(mock)
	on.set_team_id("sample")
	on.grab_fn = func() -> Image: return null # headless dummy renderer has no viewport image
	check(on._dock.intent == "apply" and on._dock._intent_toggle.apply.button_pressed, "intent: Apply is the dock default")
	check(on._dock.bucket == "change" and on._dock._bucket_toggle.buttons["change"].button_pressed, "bucket: change is the default")
	var apply_color: Color = on._dock._intent_toggle.apply.modulate
	# cancel path resets the guard
	on.start_capture()
	await process_frame
	check(on._capturing == true, "capture: guard set while picking")
	check("APPLY · sends to agent" in on._overlay._hint.text, "intent: F3 hint shows Apply")
	on._overlay.pick_done.emit(false, Vector2.ZERO)
	await process_frame
	check(on._capturing == false, "capture: cancel resets _capturing")
	on.start_capture()
	on._input(_key_event(KEY_TAB))
	check(on._dock.intent == "note" and on._dock._intent_toggle.note.button_pressed, "intent: Tab switches to Note")
	check(on._dock._intent_toggle.note.modulate != apply_color and not on._dock._intent_toggle.apply.button_pressed, "intent: Note and Apply have distinct colors")
	on._dock._intent_toggle.apply.pressed.emit()
	check(on._dock.intent == "apply", "intent: pressing the toggle switches back to Apply")
	on._input(_key_event(KEY_TAB))
	on._overlay.pick_done.emit(false, Vector2.ZERO)
	# click on a transient node that is freed while the note is typed
	var victim := _add_control(root, Vector2(20, 20), Vector2(100, 100))
	victim.name = "Victim"
	on.start_capture()
	await process_frame
	check("NOTE · inert" in on._overlay._hint.text, "intent: F3 hint shows Note")
	on._overlay.pick_done.emit(true, Vector2(50, 50))
	for i in 4:
		await process_frame
	check(on._overlay._intent_toggle.note.button_pressed, "intent: F3 composer shows Note")
	for letter in "boom":
		var typed := _key_event(letter.to_upper().unicode_at(0))
		typed.unicode = letter.unicode_at(0)
		root.push_input(typed)
	await process_frame
	check(on.dock_state_store.load_state("sample")["draft"] == "boom", "capture: unsent note is persisted while typing")
	root.push_input(_key_event(KEY_LEFT))
	_click_control(on._overlay._intent_toggle.apply)
	check(on._dock.intent == "apply" and on._overlay._intent_toggle.apply.button_pressed, "intent: F3 composer and dock share a mode")
	await process_frame
	_click_control(on._overlay._intent_toggle.note)
	check(on._dock.intent == "note", "intent: clicking Note selects it")
	check(root.gui_get_focus_owner() == on._overlay._note, "capture: toggle click returns focus to the note")
	check(on._overlay._note.text == "boom" and on._overlay._note.caret_column == 3, "capture: toggle click preserves text and caret")
	_click_control(on._overlay._bucket_toggle.buttons["next"])
	check(on._dock.bucket == "next" and on._dock._bucket_toggle.buttons["next"].button_pressed and on._dock.intent == "note", "bucket: F3 click selects next in both toggles, intent untouched")
	check(root.gui_get_focus_owner() == on._overlay._note and on._overlay._note.text == "boom", "bucket: click keeps note focus and text")
	check(on.dock_state_store.load_state("sample")["bucket"] == "next", "bucket: persisted per team")
	on._input(_key_event(KEY_TAB))
	check(on._dock.bucket == "next" and on._dock.intent == "apply", "bucket: Tab still only switches intent")
	on._input(_key_event(KEY_TAB))
	on.set_review_position({"sessionRef": "session:park", "objectRef": "evidence:idea-23"})
	victim.free() # freed mid-note
	var enter := _key_event(KEY_ENTER)
	root.push_input(enter)
	enter.pressed = false
	root.push_input(enter)
	await process_frame
	await process_frame
	check(mock.calls.size() == 1 and mock.calls[0]["body"].get("text") == "boom", "capture: Enter sends the typed note after the clicked node was freed")
	var tel: Dictionary = mock.calls[0]["body"]["telemetry"] if mock.calls.size() == 1 else {}
	check(str(tel.get("cursorNode", "")) == "/root/Victim" and tel.get("clickedPoint") == {"x": 50.0, "y": 50.0}, "capture: cursorNode snapshotted at click time (%s)" % str(tel.get("cursorNode", "")))
	check(tel.get("lastFocusedNode") == "/root/Victim", "capture: last focused node uses the clicked path")
	check(mock.calls.size() == 1 and mock.calls[0]["body"].get("intent") == "note", "intent: capture sends the selected mode")
	check(tel.get("bucket") == "next", "bucket: telemetry.bucket sent")
	check(not tel.has("buildId"), "bucket: buildId omitted when VS_BUILD_ID is empty")
	OS.set_environment("VS_BUILD_ID", "b-123")
	check(on._telemetry("", null).get("buildId") == "b-123" and Payload.clean_telemetry(on._telemetry("", null)).get("buildId") == "b-123", "bucket: VS_BUILD_ID env sent as telemetry.buildId")
	OS.unset_environment("VS_BUILD_ID")
	check(DockState.sanitize({"bucket": "bogus"})["bucket"] == "change", "bucket: invalid value falls back to change")
	check(tel.get("state") == {"hp": 3} and tel.get("seed") == "s1", "capture: telemetry snapshot includes state/seed")
	check(on._capturing == false, "capture: success resets _capturing")
	check(tel.get("reviewPosition") == {"sessionRef": "session:park", "objectRef": "evidence:idea-23"}, "capture: report forwards review refs")
	var saved: Dictionary = on.dock_state_store.load_state("sample")
	check(saved["draft"] == "" and saved["recentEvidenceCardIds"] == ["idea-77"], "capture: successful note clears its draft and records its card")
	check(_describe_freed(on), "capture: _describe_node(null / non-Node) is safe and empty")
	root.size = Vector2i(960, 540)
	on._overlay.apply_scale(1.0)
	on._overlay.begin_note(null, "")
	await process_frame
	await process_frame
	var note_bottom: float = on._overlay._note.get_global_rect().end.y
	check(note_bottom <= 540.0, "composer: note field bottom %s within 960x540 viewport" % note_bottom)
	on._overlay.hide_all()
	on.queue_free()
	await process_frame
	DirAccess.remove_absolute(dir.path_join("state_sample.json"))
	DirAccess.remove_absolute(dir)
	root.size = previous_size


func _click_control(control: Control) -> void:
	var click := InputEventMouseButton.new()
	click.position = control.get_global_rect().get_center()
	click.button_index = MOUSE_BUTTON_LEFT
	for pressed in [true, false]:
		click.pressed = pressed
		root.push_input(click)


func _test_dock_persistence() -> void:
	var dir := _tmp_dir("dock_state")
	var store := DockState.new(dir)
	var review := {"versionId": "version-12", "objectRef": "evidence:idea-101", "sessionRef": "session:park"}
	var expected := DockState.sanitize({
		"mode": "note", "draft": "Unsent report", "threadAfter": "agent:42",
		"reviewPosition": review, "recentEvidenceCardIds": ["evidence:idea-101"],
	})
	var fixtures := expected.merged({
		"token": DEV_TOKEN, "device_token": DEV_TOKEN, "local_token": DEV_TOKEN_2,
		"x-vibesquad-token": DEV_TOKEN, "ca_cert": CA_PEM, "screenshot": PackedByteArray([137, 80, 78, 71]),
		"png": "iVBORw0KGgo=", "jpg": "/9j/4AAQSkZJRg==", "base64": "image-bytes",
	})
	fixtures["reviewPosition"] = review.merged({"token": DEV_TOKEN})
	check(store.save_state("team_A", fixtures) == OK, "dock state: save succeeds")
	var path := dir.path_join("state_team_A.json")
	var raw := FileAccess.get_file_as_string(path)
	var parsed: Dictionary = JSON.parse_string(raw)
	check(parsed.get("schemaVersion") == DockState.SCHEMA_VERSION and parsed.size() == expected.size()
		and parsed.get("mode") == expected["mode"] and parsed.get("draft") == expected["draft"]
		and parsed.get("threadAfter") == expected["threadAfter"] and parsed.get("reviewPosition") == review
		and parsed.get("recentEvidenceCardIds") == expected["recentEvidenceCardIds"]
		and not DEV_TOKEN in raw and not DEV_TOKEN_2 in raw, "dock state: JSON contains exactly the allowed fields and values")
	var injected := FileAccess.open(path, FileAccess.WRITE)
	injected.store_string(JSON.stringify(expected.merged({"token": DEV_TOKEN, "screenshot": "image-bytes"})))
	injected.close()
	check(store.load_state("team_A") == expected, "dock state: load also strips unknown fields")
	check(store.save_state("../evil", fixtures) == ERR_FILE_BAD_PATH and store.load_state("../evil") == DockState.sanitize({}), "dock state: traversal team id rejected")
	check(store.save_state("team/A", fixtures) == ERR_FILE_BAD_PATH, "dock state: slash in team id rejected")
	check(DockState.new("res://tests").save_state("team_A", fixtures) == ERR_FILE_BAD_PATH, "dock state: resource directory refused")
	var bad := FileAccess.open(dir.path_join("state_bad.json"), FileAccess.WRITE)
	bad.store_string("{")
	bad.close()
	check(store.load_state("bad") == DockState.sanitize({}), "dock state: corrupt JSON falls back to defaults")
	var many_ids: Array[String] = []
	for i in 25:
		many_ids.append("idea-%d" % i)
	many_ids.append("idea-5")
	var bounded := DockState.sanitize({"draft": "x".repeat(4100), "recentEvidenceCardIds": many_ids})
	check(bounded["draft"].length() == 4000 and bounded["recentEvidenceCardIds"] == many_ids.slice(6), "dock state: draft and deduped newest-last ids are bounded")

	var old_team: Variant = ProjectSettings.get_setting(Settings.TEAM_ID)
	ProjectSettings.set_setting(Settings.TEAM_ID, "team_A")
	var first: Node = AutoloadScript.new()
	first.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	first.dock_state_store = store
	root.add_child(first)
	first._dock._input.text = "Edited before relaunch"
	first._dock._input.text_changed.emit("Edited before relaunch")
	first.close_dock()
	first.free()
	expected["draft"] = "Edited before relaunch"

	var relaunched: Node = AutoloadScript.new()
	relaunched.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	relaunched.dock_state_store = DockState.new(dir)
	root.add_child(relaunched)
	check(relaunched._dock.intent == "note" and relaunched._dock._input.text == expected["draft"] and relaunched._cursor == "agent:42" and relaunched._dock_state == expected, "dock state: fresh dock restores mode, draft, cursor, review position and evidence")
	var mock := MockTransport.new()
	mock.queue = [{"ok": true, "data": {"cursor": "agent:43", "agent": {}}}]
	relaunched._client = ReportClient.new(mock)
	relaunched.open_dock()
	check(mock.calls.size() == 1 and mock.calls[0]["path"].ends_with("&after=agent%3A42"), "dock state: opening polls from the saved cursor")
	check(store.load_state("team_A")["threadAfter"] == "agent:43", "dock state: an advanced cursor is persisted")
	expected["threadAfter"] = "agent:43"
	relaunched.close_dock()
	relaunched.set_team_id("team_B")
	check(relaunched._dock_state == DockState.sanitize({}) and relaunched._dock.intent == "apply" and relaunched._dock._input.text == "" and relaunched._cursor == "", "dock state: team B starts clean")
	relaunched._dock._input.text = "B draft"
	relaunched._dock._input.text_changed.emit("B draft")
	relaunched.set_review_position({"versionId": "version-B"})
	relaunched.set_team_id("team_A")
	check(relaunched._dock_state == expected and relaunched._dock._input.text == expected["draft"] and relaunched._cursor == "agent:43", "dock state: A to B to A restores A exactly")
	var team_b := store.load_state("team_B")
	check(team_b["draft"] == "B draft" and team_b["reviewPosition"]["versionId"] == "version-B", "dock state: B edits were saved separately")
	relaunched.free()
	ProjectSettings.set_setting(Settings.TEAM_ID, old_team)
	for name_: String in ["state_team_A.json", "state_team_B.json", "state_bad.json"]:
		DirAccess.remove_absolute(dir.path_join(name_))
	DirAccess.remove_absolute(dir)


func _test_recent_actions() -> void:
	var on: Node = AutoloadScript.new()
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	var actions: Array[StringName] = []
	for i in range(12):
		var action := StringName("playtest_action_%d" % i)
		var binding := _key_event(KEY_F13 + i)
		InputMap.add_action(action)
		InputMap.action_add_event(action, binding)
		actions.append(action)
		on._input(binding)
	var before: Array = on._telemetry("", null)["recentActions"]
	check(before.size() == 10 and before[0]["action"] == str(actions[2]) and before[-1]["action"] == str(actions[11]), "actions: keeps the last ten matched InputMap names in order")
	check(typeof(before[-1]["t"]) == TYPE_INT and before[-1]["t"] > 0, "actions: records an integer timestamp")
	var edit := LineEdit.new()
	edit.name = "SecretEntry"
	root.add_child(edit)
	edit.grab_focus()
	check(root.gui_get_focus_owner() == edit, "actions: LineEdit holds GUI focus")
	InputMap.action_add_event(actions[0], _key_event(KEY_E))
	var secret := "my_secret_pw_123" # gitleaks:allow
	for letter in secret:
		var event := _key_event(letter.to_upper().unicode_at(0))
		event.unicode = letter.unicode_at(0)
		root.push_input(event)
	check(edit.text == secret, "actions: the focused LineEdit received typed text")
	var tel := Payload.clean_telemetry(on._telemetry("", null))
	check(tel["recentActions"].size() == 10 and JSON.stringify(tel["recentActions"]) == JSON.stringify(before) and not JSON.stringify(tel["recentActions"]).contains(secret), "actions: typing leaves the action ring unchanged")
	check(tel.get("lastFocusedNode") == str(edit.get_path()), "actions: tracks the last focused Control path")
	for action in actions:
		InputMap.erase_action(action)
	edit.free()
	on.free()


func _describe_freed(on: Node) -> bool:
	return on._describe_node(null) == "" and on._describe_node(RefCounted.new()) == ""


func _test_export_helpers() -> void:
	var state_path := "res://addons/vs_playtest/state.gd"
	check(Export.should_strip(state_path, true, "") and Export.should_strip(state_path + ".uid", true, ""), "export: release strips state.gd and its UID")
	check(not Export.should_strip(state_path, false, ""), "export: playtest keeps state.gd")
	var BS := String.chr(92)
	var n := Export.normalize_adapter_dir
	check(n.call("") == "", "adapter_dir: empty disables")
	check(n.call("res://") == "", "adapter_dir: res:// disables")
	check(n.call("/") == "", "adapter_dir: / disables")
	check(n.call("  ") == "", "adapter_dir: blank disables")
	check(n.call("vs_playtest_adapter") == "res://vs_playtest_adapter/", "adapter_dir: no res:// works")
	check(n.call("res://vs_playtest_adapter") == "res://vs_playtest_adapter/", "adapter_dir: no trailing slash")
	check(n.call("res://vs_playtest_adapter/") == "res://vs_playtest_adapter/", "adapter_dir: canonical")
	check(n.call("a" + BS + "b" + BS) == "res://a/b/", "adapter_dir: backslashes")
	var c := Export.filter_covers_dir
	check(c.call("addons/vs_playtest/*", "addons/vs_playtest"), "filter: dir/*")
	check(c.call("addons/vs_playtest/**", "addons/vs_playtest"), "filter: dir/**")
	check(c.call("*", "addons/vs_playtest"), "filter: *")
	check(c.call("tests/*, addons/vs_playtest/* ,x", "addons/vs_playtest"), "filter: among entries, spaces")
	check(c.call("res://vs_playtest_adapter/*", "res://vs_playtest_adapter/"), "filter: res:// entry and dir")
	check(c.call("addons"+BS+"vs_playtest"+BS+"*", "addons/vs_playtest"), "filter: backslashes")
	check(not c.call("", "addons/vs_playtest"), "filter: empty rejected")
	check(not c.call("addons/vs_playtest/README.md,vs_playtest_adapter/foo.txt", "addons/vs_playtest"), "filter: file-only rejected")
	check(not c.call("addons/vs_playtest/dock.gd", "addons/vs_playtest"), "filter: single file rejected")
	check(not c.call("addons/vs_playtest,vs_playtest_adapter", "addons/vs_playtest"), "filter: missing wildcard rejected")
	check(not c.call("addons/vs_playtest/sub/*", "addons/vs_playtest"), "filter: partial subdir rejected")
	check(not c.call("other/addons/vs_playtest_extra/*", "addons/vs_playtest"), "filter: sibling prefix rejected")
	check(not c.call("addons/vs_playtest_extra/*", "addons/vs_playtest"), "filter: sibling prefix 2 rejected")
	check(not c.call("other/addons/vs_playtest/*", "addons/vs_playtest"), "filter: nested elsewhere rejected")
	check(not c.call("addons/*", "addons/vs_playtest"), "filter: parent wildcard rejected (strict; spec lists only dir/*, dir/**, *)")


# ---------------------------------------------------------------- B2b device-token mode

func _tmp_dir(tag: String) -> String:
	var d := OS.get_temp_dir().path_join("vsp_%s_%d" % [tag, Time.get_ticks_usec()])
	DirAccess.make_dir_recursive_absolute(d)
	return d


func _test_device_egress_table() -> void:
	var BS := String.chr(92)
	var allow := [
		"https://example.com", "https://vs.example.com:8443/", "https://forge.tail1234.ts.net", "https://forge.tail1234.ts.net:4180",
		"HTTPS://FORGE.Tail1234.TS.NET:4180", "https://100.64.0.1:4180", "https://[fd7a:115c:a1e0::1]:4180",
		"https://192.168.1.5:4180", "https://[2001:db8::1]:443", "https://127.0.0.1:4180",
	]
	for u: String in allow:
		check(Token.is_device_egress_allowed(u), "egress: allows %s" % u)
	var deny := [
		# Remote is https only (PLAN_V1): plain http never carries the device token, tailnet and loopback included
		"http://127.0.0.1:4180", "http://localhost:4180", "http://[::1]:4180", "HTTP://LOCALHOST",
		"http://100.64.0.1:4180", "http://100.127.255.255", "http://100.100.100.100:4180/", "http://100.64.0.0",
		"http://[fd7a:115c:a1e0::1]:4180", "http://[FD7A:115C:A1E0:ab12::5]", "http://[fd7a:115c:a1e0:0:0:0:0:1]",
		"http://forge.tail1234.ts.net:4180", "http://FORGE.Tail1234.TS.NET:4180", "http://a.ts.net",
		"http://example.com", "http://192.168.1.5:4180", "http://10.0.0.1", "http://100.63.255.255", "http://100.128.0.1", "http://99.64.0.1",
		"http://127.0.0.2", "http://0.0.0.0:4180",
		# lookalike hosts
		"http://evil.ts.net.attacker.com", "http://100.64.0.1.nip.io", "http://ts.net", "http://.ts.net", "http://evilts.net", "http://ts.net.evil.com",
		"http://forge.ts.net.", "http://forge.tail.ts.net.:4180", "http://forge..ts.net", "http://-forge.ts.net", "https://example.com.",
		"http://forge.ts.net-evil.com", "http://forge_ts.net",
		# userinfo (the B2 R1 bypass)
		"http://user@forge.ts.net", "http://forge.ts.net@evil.com", "http://100.64.0.1@evil.com", "https://user:pw@example.com",
		"http://127.0.0.1:4180@evil.com", "https://evil.com@forge.ts.net", "http://user:pw@100.64.0.1:4180", "http://@forge.ts.net",
		# IPv6
		"http://[fd7a:115c:a1e1::1]", "http://[fd7a:115c::1]", "http://[fe80::1%25eth0]", "http://[::ffff:100.64.0.1]", "http://[fd7a:115c:a1e0::1",
		"http://fd7a:115c:a1e0::1", "http://[fd7a:115c:a1e0::1::2]", "http://[fd7a:115c:a1e0:1:2:3:4:5:6]", "http://[fd7a:115c:a1e0:12345::1]", "http://[]",
		"http://[fc00::1]", "http://[::1]:0",
		# decimal / octal / hex / short IPv4 forms
		"http://1681915905", "http://0144.0100.0.1", "http://100.064.0.1", "http://0x64.0x40.0.1", "http://0x64400001", "http://100.64.1", "http://100.64.0.256",
		"https://1681915905", "https://0x7f000001", "https://0177.0.0.1", "https://2130706433:4180", "https://127.1",
		# ports
		"http://100.64.0.1:0", "http://100.64.0.1:65536", "http://forge.ts.net:abc", "http://forge.ts.net:", "https://example.com:99999",
		# shape
		"ftp://forge.ts.net", "file:///etc/passwd", "", "forge.ts.net:4180", "//forge.ts.net", "http://forge.ts.net?x=1", "http://forge.ts.net#x",
		"http://forge.ts.net" + BS + "@evil.com", "http://forge.ts.net/a@evil.com", "http://exa mple.com", "javascript:alert(1)", "http://100.64.0.1 .evil.com",
		"wss://forge.ts.net", "http:/forge.ts.net", "http://forge.ts.net/x\r\nX-Evil: 1",
	]
	for u: String in deny:
		check(not Token.is_device_egress_allowed(u), "egress: refuses '%s'" % u.c_escape())
	# the one plain-http remote call: /ca.crt on the same host:port as the https server_url
	check(Token.ca_bootstrap_url("https://forge.tail1234.ts.net:4180") == "http://forge.tail1234.ts.net:4180/ca.crt", "bootstrap: same host and port, /ca.crt")
	check(Token.ca_bootstrap_url("https://Forge.Tail1234.ts.net:4180/vs/") == "http://forge.tail1234.ts.net:4180/ca.crt", "bootstrap: path dropped, host lower-cased")
	check(Token.ca_bootstrap_url("https://100.64.0.1") == "http://100.64.0.1:443/ca.crt", "bootstrap: no port -> the https port 443")
	check(Token.ca_bootstrap_url("https://[fd7a:115c:a1e0::1]:4180") == "http://[fd7a:115c:a1e0::1]:4180/ca.crt", "bootstrap: IPv6 keeps brackets")
	for u in ["http://forge.ts.net:4180", "https://user@forge.ts.net", "https://evil.com@forge.ts.net", "", "ftp://x.ts.net", "https://forge.ts.net?x=1"]:
		check(Token.ca_bootstrap_url(u) == "", "bootstrap: '%s' -> none" % u)


func _test_auth_mode_selection() -> void:
	for u in ["http://127.0.0.1:4180", "http://localhost", "http://[::1]:4180", "HTTP://LOCALHOST:4180/"]:
		check(Token.auth_mode(u) == Token.MODE_LOCAL, "mode: %s -> local token" % u)
	for u in ["http://forge.tail1234.ts.net:4180", "https://127.0.0.1:4180", "http://100.64.0.1:4180", "http://127.0.0.1.evil.com", "http://127.0.0.1@evil.com", "https://example.com"]:
		check(Token.auth_mode(u) == Token.MODE_DEVICE, "mode: %s -> device token" % u)
	check(Token.auth_mode(Token.server_url("", func(_k: String) -> String: return "")) == Token.MODE_LOCAL, "mode: default server_url (auto) is local")
	var t := Transport.new()
	t.server_url = "http://127.0.0.1:4180"
	check(t.auth_mode() == Token.MODE_LOCAL and t.device_refusal() == "", "mode: transport loopback -> local, no refusal")
	t.server_url = "http://evil.example.com:4180"
	check(t.auth_mode() == Token.MODE_DEVICE and t.device_refusal().begins_with("refusing to send the device token"), "mode: transport plain-http remote -> refused with a reason")
	t.server_url = "http://u:secretpw@evil.example.com"
	check(not t.device_refusal().contains("secretpw"), "mode: refusal message masks userinfo")
	t.free()


func _test_device_token_path() -> void:
	var BS := String.chr(92)
	var env := {"VIBESQUAD_HOME": "/tmp/vsh", "USERPROFILE": "C:/Users/x", "HOME": "/home/x"}
	var getenv := func(k: String) -> String: return env.get(k, "")
	check(Token.device_token_path("", getenv) == "/tmp/vsh/playtest-device-token", "device path: $VIBESQUAD_HOME wins")
	var win := {"USERPROFILE": "C:/Users/x", "HOME": "/home/x"}
	check(Token.device_token_path("", func(k: String) -> String: return win.get(k, "")) == "C:/Users/x/.vibesquad/playtest-device-token", "device path: Windows home fallback")
	var nix := {"HOME": "/home/x"}
	check(Token.device_token_path("", func(k: String) -> String: return nix.get(k, "")) == "/home/x/.vibesquad/playtest-device-token", "device path: HOME fallback")
	check(Token.device_token_path("", func(_k: String) -> String: return "") == "", "device path: no home -> empty")
	for o in ["/abs/dir/tok", "C:/t/tok", "C:" + BS + "t" + BS + "tok", "  /abs/tok  "]:
		check(Token.device_token_path(o, getenv) == o.strip_edges(), "device path: setting override '%s' wins" % o.c_escape())
	for o in ["res://tok", "user://tok", "uid://abc", "tok", "./tok", "~/.vibesquad/tok", "/dir/", "C:tok", "http://x/tok"]:
		check(Token.device_token_path(o, getenv) == "", "device path: override '%s' refused (not swapped for the default)" % o)
	check(Token.token_path(getenv) == "/tmp/vsh/local-token", "device path: local-token path unchanged")
	# pinned CA file: same defaults beside the token, same refusals
	check(Token.ca_cert_path("", getenv) == "/tmp/vsh/playtest-ca.crt", "ca path: $VIBESQUAD_HOME wins")
	check(Token.ca_cert_path("", func(k: String) -> String: return win.get(k, "")) == "C:/Users/x/.vibesquad/playtest-ca.crt", "ca path: Windows home fallback")
	check(Token.ca_cert_path("", func(k: String) -> String: return nix.get(k, "")) == "/home/x/.vibesquad/playtest-ca.crt", "ca path: HOME fallback")
	check(Token.ca_cert_path("", func(_k: String) -> String: return "") == "", "ca path: no home -> empty")
	for o in ["/abs/dir/ca.crt", "C:/t/ca.crt", "C:" + BS + "t" + BS + "ca.crt", "  /abs/ca.crt  "]:
		check(Token.ca_cert_path(o, getenv) == o.strip_edges(), "ca path: setting override '%s' wins" % o.c_escape())
	for o in ["res://playtest-ca.crt", "user://playtest-ca.crt", "uid://abc", "ca.crt", "./ca.crt", "../ca.crt", "~/.vibesquad/ca.crt", "/dir/", "C:ca.crt", "http://x/ca.crt"]:
		check(Token.ca_cert_path(o, getenv) == "", "ca path: override '%s' refused (not swapped for the default)" % o)
	var der := Token.pem_single_cert_der(CA_PEM)
	for o in ["res://playtest-ca.crt", "user://playtest-ca.crt", "ca.crt"]:
		check(Token.write_ca_cert(o, der) == ERR_FILE_BAD_PATH and not FileAccess.file_exists(o), "ca file: write to '%s' refused" % o)
		check(Token.read_ca_der(o).is_empty(), "ca file: read from '%s' refused" % o)


func _test_device_token_file() -> void:
	var dir := _tmp_dir("devtok")
	var p := dir.path_join("sub").path_join("playtest-device-token")
	check(Token.write_device_token(p, DEV_TOKEN) == OK, "token file: written (parent dir created)")
	check(Token.read_device_token(p) == DEV_TOKEN, "token file: reads back")
	check(FileAccess.get_file_as_string(p) == DEV_TOKEN + "\n", "token file: content is the token only")
	if not (OS.get_name() in ["Windows", "Web"]):
		check((FileAccess.get_unix_permissions(p) & 63) == 0, "token file: owner-only permissions (%o)" % FileAccess.get_unix_permissions(p))
	var leftovers := DirAccess.get_files_at(p.get_base_dir())
	check(leftovers.size() == 1, "token file: no temp file left behind (%s)" % ", ".join(leftovers))
	check(Token.write_device_token(p, DEV_TOKEN_2) == OK and Token.read_device_token(p) == DEV_TOKEN_2, "token file: overwrite replaces it")
	check(Token.write_device_token(p, "bad\ntoken-with-newline") == ERR_INVALID_DATA and Token.read_device_token(p) == DEV_TOKEN_2, "token file: malformed token refused, file untouched")
	check(Token.write_device_token("res://playtest-device-token", DEV_TOKEN) == ERR_FILE_BAD_PATH and not FileAccess.file_exists("res://playtest-device-token"), "token file: res:// path refused")
	check(Token.write_device_token("user://playtest-device-token", DEV_TOKEN) == ERR_FILE_BAD_PATH and not FileAccess.file_exists("user://playtest-device-token"), "token file: user:// path refused")
	for bad in ["short", "has space in it here", "abc\ndef0123456789xyz", "x".repeat(257), "a;b=c0123456789abcdef"]:
		var q := dir.path_join("bad")
		var f := FileAccess.open(q, FileAccess.WRITE)
		f.store_string(bad)
		f.close()
		check(Token.read_device_token(q) == "", "token file: malformed '%s' reads as unpaired" % bad.left(24).c_escape())
		DirAccess.remove_absolute(q)
	var t := Transport.new()
	t.device_token_path = p
	var cp := p.get_base_dir().path_join("playtest-ca.crt")
	t.ca_cert_path = cp
	check(not t.is_paired(), "unpair: a token without a pinned CA is not paired")
	check(Token.write_ca_cert(cp, Token.pem_single_cert_der(CA_PEM)) == OK, "ca file: written")
	check(Token.read_ca_der(cp) == Token.pem_single_cert_der(CA_PEM) and FileAccess.get_file_as_string(cp) == Token.der_to_pem(Token.pem_single_cert_der(CA_PEM)), "ca file: reads back as one canonical PEM cert")
	if not (OS.get_name() in ["Windows", "Web"]):
		check((FileAccess.get_unix_permissions(cp) & 63) == 0, "ca file: owner-only permissions")
	check(t.is_paired() and t.pinned_fingerprint().get("full") == CA_FP_FULL, "unpair: token + pin -> paired, pin fingerprint readable")
	check(t.unpair() and not FileAccess.file_exists(p) and not FileAccess.file_exists(cp) and not t.is_paired(), "unpair: removes BOTH the token and the CA file")
	check(t.unpair(), "unpair: idempotent when already gone")
	# a CA file alone (token deleted by hand) is removed too
	Token.write_ca_cert(cp, Token.pem_single_cert_der(CA_PEM))
	check(t.unpair() and not FileAccess.file_exists(cp), "unpair: removes a CA file left without a token")
	t.free()
	DirAccess.remove_absolute(p.get_base_dir())
	DirAccess.remove_absolute(dir)


func _test_ca_fingerprint_and_pem() -> void:
	var der := Token.pem_single_cert_der(CA_PEM)
	check(not der.is_empty(), "ca: fixture PEM parses to DER")
	var fp := Token.ca_fingerprint(der)
	check(fp.get("full") == CA_FP_FULL, "ca: full fingerprint matches server/auth.mjs caFingerprint (node) and openssl: %s" % fp.get("full"))
	check(fp.get("short") == CA_FP_SHORT, "ca: short fingerprint = first 8 pairs, as the VS pair dialog shows it")
	check(Token.pem_single_cert_der(CA_PEM.replace("\n", "\r\n")) == der, "ca: CRLF PEM gives the same DER")
	check(Token.pem_single_cert_der(Token.der_to_pem(der)) == der, "ca: canonical PEM round-trips")
	var tls := Token.pinned_tls(der)
	check(tls != null and not tls.is_server() and not tls.is_unsafe_client() and _chain_der(tls) == der, "ca: pinned TLS options trust exactly the fixture CA, with verification on")
	check(Token.pinned_tls(PackedByteArray()) == null, "ca: no DER -> no TLS options")
	var body := CA_PEM.split("-----BEGIN CERTIFICATE-----")[1].split("-----END CERTIFICATE-----")[0]
	var bad := {
		"two certificates (an extra anchor riding along)": CA_PEM + CA_PEM,
		"trailing text": CA_PEM + "hello",
		"leading text": "hello\n" + CA_PEM,
		"a private key block": "-----BEGIN PRIVATE KEY-----" + body + "-----END PRIVATE KEY-----\n",
		"broken base64": CA_PEM.replace("MIIBnz", "MIIB!z"),
		"truncated body": CA_PEM.replace("DwIgMOSfC/VTjignJKv5JN8fPboxrEG7Mfuk0ijkIVTrcZQ=", ""),
		"empty": "",
		"html error page": "<html>404</html>",
	}
	for k: String in bad:
		check(Token.pem_single_cert_der(str(bad[k])).is_empty(), "ca: refuses %s" % k)


## True when `needle` occurs in `hay`.
func _has_bytes(hay: PackedByteArray, needle: Array) -> bool:
	var n := PackedByteArray(needle)
	for i in hay.size() - n.size() + 1:
		if hay.slice(i, i + n.size()) == n:
			return true
	return false


## G1: the addon must pin the CA a real VS install serves (critical nameConstraints), not only a bare fixture CA.
func _test_real_ca_shape() -> void:
	var NC_CRITICAL := [0x06, 0x03, 0x55, 0x1d, 0x1e, 0x01, 0x01, 0xff] # OID nameConstraints + critical TRUE
	var raw := Marshalls.base64_to_raw(REAL_CA_PEM.replace("-----BEGIN CERTIFICATE-----", "").replace("-----END CERTIFICATE-----", "").replace("\n", ""))
	check(_has_bytes(raw, NC_CRITICAL), "real ca: fixture really has a CRITICAL nameConstraints extension (ensureTls shape)")
	var der := Token.pem_single_cert_der(REAL_CA_PEM)
	check(der == raw, "real ca: the ensureTls CA (critical nameConstraints) parses as a single PEM cert")
	check(Token.ca_fingerprint(der).get("full") == REAL_CA_FP_FULL, "real ca: fingerprint is of the ORIGINAL bytes, as the VS pair dialog shows it")
	check(Token.pinned_tls(der) == null, "real ca: pinned_tls refuses constrained CA when target_host is omitted (fail closed)")
	var tls := Token.pinned_tls(der, "forge.example.test")
	var stripped := Token.der_without_name_constraints(der)
	check(tls != null and not tls.is_server() and not tls.is_unsafe_client() and _chain_der(tls) == stripped, "real ca: pinned TLS options trust the CA for a permitted host, with verification on")
	# the mbedtls copy: only nameConstraints gone, everything else (key, subject, other extensions, signature) intact
	check(not stripped.is_empty() and stripped.size() < der.size() and not _has_bytes(stripped, [0x06, 0x03, 0x55, 0x1d, 0x1e]), "real ca: mbedtls copy has no nameConstraints")
	for ext: Array in [[0x55, 0x1d, 0x13, 0x01, 0x01, 0xff], [0x55, 0x1d, 0x0f, 0x01, 0x01, 0xff], [0x55, 0x1d, 0x0e]]:
		check(_has_bytes(stripped, ext), "real ca: mbedtls copy keeps extension %s" % PackedByteArray(ext).hex_encode())
	var sig_tail := der.slice(der.size() - 84)
	check(stripped.slice(stripped.size() - 84) == sig_tail and _has_bytes(stripped, Array(der.slice(30, 120))), "real ca: mbedtls copy keeps the signature and the subject/key bytes")
	var nc_free := Token.pem_single_cert_der(CA_PEM)
	check(Token.der_without_name_constraints(nc_free) == nc_free, "real ca: a CA without nameConstraints is handed to mbedtls unchanged")
	# malformed input never crashes and never yields a CA
	for cut in [1, 10, 100, der.size() - 1]:
		check(Token.der_without_name_constraints(der.slice(0, cut)).is_empty(), "real ca: truncated DER (%d bytes) refused" % cut)
	var lying := raw.duplicate()
	lying[1] = 0x83 # 3-byte length that runs past the end
	check(Token.der_without_name_constraints(lying).is_empty() and Token.load_ca(PackedByteArray()) == null, "real ca: over-long length / empty DER refused")
	# file round trip + the pairing flow (bootstrap -> confirm -> redeem pinned) with the real shape
	var dir := _tmp_dir("realca")
	var dpath := dir.path_join("playtest-device-token")
	var cpath := dir.path_join("playtest-ca.crt")
	check(Token.write_ca_cert(cpath, der) == OK and Token.read_ca_der(cpath) == der, "real ca: stored and read back byte for byte (original DER, not the mbedtls copy)")
	Token.remove_file(cpath)
	var t := Transport.new()
	var mock := MockHttp.new()
	t.http_fn = Callable(mock, "handle")
	t.sleep_fn = func(_s: float) -> void: pass
	t.device_token_path = dpath
	t.ca_cert_path = cpath
	t.server_url = "https://forge.example.test:4180"
	var f: Dictionary = await _fetch_ca(t, mock, REAL_CA_PEM)
	check(f["ok"] and f["fingerprint"].get("full") == REAL_CA_FP_FULL, "real ca: Pair with VS fetches it and shows its fingerprint (%s)" % str(f.get("error", "")))
	mock.queue = [MockHttp.json(200, {"ok": true, "state": "paired", "token": DEV_TOKEN, "role": "owner", "allowedTeams": null, "hostId": "h"})]
	var r: Dictionary = await t.pair("123456", REAL_CA_FP_FULL)
	var c1: Dictionary = mock.calls[1] if mock.calls.size() > 1 else {}
	check(r["ok"] and r["state"] == "paired" and _chain_der(c1.get("tls")) == stripped and Token.read_ca_der(cpath) == der, "real ca: pair redeems pinned to it and stores the original CA (%s)" % str(r.get("error", "")))
	t.unpair()
	t.free()


## Builds a synthetic CA DER by replacing the nameConstraints extension in `base_der` with `raw_ext_entries` (one or
## more DER-encoded Extension SEQUENCEs). Used to test fail-closed parsing of malformed/unexpected nameConstraints.
func _with_nc_extensions(base_der: PackedByteArray, raw_ext_entries: PackedByteArray) -> PackedByteArray:
	var cert := Token._der_tlv(base_der, 0, base_der.size())
	var tbs_at: int = cert[1]
	var tbs := Token._der_tlv(base_der, tbs_at, base_der.size())
	var p: int = tbs_at + int(tbs[1])
	var tbs_end: int = p + int(tbs[2])
	var body := PackedByteArray()
	while p < tbs_end:
		var field := Token._der_tlv(base_der, p, tbs_end)
		var field_end: int = p + int(field[1]) + int(field[2])
		if field[0] != 0xa3:
			body.append_array(base_der.slice(p, field_end))
			p = field_end
			continue
		var seq_at: int = p + int(field[1])
		var seq := Token._der_tlv(base_der, seq_at, field_end)
		var exts := PackedByteArray()
		var q: int = seq_at + int(seq[1])
		while q < field_end:
			var ext := Token._der_tlv(base_der, q, field_end)
			var ext_end: int = q + int(ext[1]) + int(ext[2])
			var oid_at: int = q + int(ext[1])
			var oid := Token._der_tlv(base_der, oid_at, ext_end)
			if base_der.slice(oid_at, oid_at + int(oid[1]) + int(oid[2])) != PackedByteArray(Token._NAME_CONSTRAINTS_OID):
				exts.append_array(base_der.slice(q, ext_end))
			q = ext_end
		exts.append_array(raw_ext_entries)
		body.append_array(Token._der_wrap(0xa3, Token._der_wrap(0x30, exts)))
		p = field_end
	var out := Token._der_wrap(0x30, body)
	out.append_array(base_der.slice(tbs_end, base_der.size()))
	return Token._der_wrap(0x30, out)


func _make_nc_ext(nc_val: PackedByteArray, critical: bool = true) -> PackedByteArray:
	var inner := PackedByteArray(Token._NAME_CONSTRAINTS_OID)
	if critical:
		inner.append_array(PackedByteArray([0x01, 0x01, 0xff]))
	inner.append_array(Token._der_wrap(0x04, nc_val))
	return Token._der_wrap(0x30, inner)


## idea-4434 H1: GDScript RFC 5280 nameConstraints enforcement on the ORIGINAL pinned CA DER.
func _test_name_constraints() -> void:
	var real_der := Token.pem_single_cert_der(REAL_CA_PEM)
	var nc := Token.parse_name_constraints(real_der)
	check(nc["ok"] and nc["present"] and nc["critical"], "nc: real VS CA nameConstraints parsed cleanly (critical)")
	check(nc["permitted_dns"].has("localhost") and nc["permitted_dns"].has("forge.example.test"), "nc: real VS CA permitted DNS extracted")
	check(nc["permitted_ip"].size() == 3 and nc["excluded_dns"].is_empty() and nc["excluded_ip"].is_empty(), "nc: real VS CA permitted IPs extracted, no excluded")
	# In-constraint hosts (exact, subdomain, case + trailing-dot normalisation, IPv4)
	for ok_host in ["localhost", "LOCALHOST.", "forge.example.test", "FORGE.Example.Test.", "sub.forge.example.test", "127.0.0.1", "100.64.0.10", "192.0.2.10"]:
		check(Token.ca_permits_host(real_der, ok_host) and Token.pinned_tls(real_der, ok_host) != null, "nc: real VS CA permits %s" % ok_host)
	# Out-of-constraint DNS (including suffix trap), IPv4, IPv6, invalid hosts
	for bad_host in ["evil.example.test", "notforge.example.test", "example.test", "192.0.2.11", "100.64.0.11", "127.0.0.2", "[::1]", "::1", "[2001:db8::1]", "", "forge.example.test..", "0177.0.0.1", "1681915905"]:
		check(not Token.ca_permits_host(real_der, bad_host) and Token.pinned_tls(real_der, bad_host) == null, "nc: real VS CA refuses %s" % bad_host)

	# IPv6 + IPv4 CIDR + excluded subtrees + leading-dot DNS fixture
	var ext_der := Token.pem_single_cert_der(NC_IPV6_EXCL_CA_PEM)
	check(not ext_der.is_empty(), "nc: IPv6/excluded CA fixture parses")
	var enc := Token.parse_name_constraints(ext_der)
	check(enc["ok"] and enc["present"] and enc["permitted_dns"].size() == 2 and enc["excluded_dns"].size() == 1 and enc["permitted_ip"].size() == 2 and enc["excluded_ip"].size() == 2, "nc: IPv6/excluded fixture subtrees parsed")
	for ok_host in ["example.test", "app.example.test", "APP.EXAMPLE.TEST.", "a.sub.example.net", "deep.a.sub.example.net", "[2001:db8::1]", "[2001:DB8::1]", "2001:db8:0:0::42", "198.51.100.1", "198.51.100.254"]:
		check(Token.ca_permits_host(ext_der, ok_host) and Token.pinned_tls(ext_der, ok_host) != null, "nc: IPv6/excl CA permits %s" % ok_host)
	for bad_host in ["blocked.example.test", "deep.blocked.example.test", "BLOCKED.EXAMPLE.TEST.", "sub.example.net", "other.example.net", "other.test", "[2001:db8:dead::1]", "[2001:db8:dead:beef::1]", "[2001:db9::1]", "[::1]", "198.51.100.99", "198.51.101.1", "127.0.0.1"]:
		check(not Token.ca_permits_host(ext_der, bad_host) and Token.pinned_tls(ext_der, bad_host) == null, "nc: IPv6/excl CA refuses %s" % bad_host)

	# CA without nameConstraints behaves as before (unmodified DER handed to mbedtls; valid hosts allowed, invalid refused)
	var plain_der := Token.pem_single_cert_der(CA_PEM)
	var pnc := Token.parse_name_constraints(plain_der)
	check(pnc["ok"] and not pnc["present"], "nc: CA without nameConstraints reports ok=true, present=false")
	for ok_host in ["any.example.test", "ANY.EXAMPLE.TEST.", "198.51.100.1", "[2001:db8::1]"]:
		check(Token.ca_permits_host(plain_der, ok_host) and Token.pinned_tls(plain_der, ok_host) != null, "nc: unconstrained CA permits %s" % ok_host)
	check(Token.pinned_tls(plain_der) != null, "nc: unconstrained CA still allows pinned_tls(der) without target_host")
	check(not Token.ca_permits_host(plain_der, "") and not Token.ca_permits_host(plain_der, "not a host"), "nc: unconstrained CA still refuses invalid host")

	# Malformed / unexpected nameConstraints DER -> fail closed everywhere
	var good_dns_st := Token._der_wrap(0x30, Token._der_wrap(0x82, "forge.example.test".to_ascii_buffer()))
	var good_perm := Token._der_wrap(0xa0, good_dns_st)
	var good_excl := Token._der_wrap(0xa1, good_dns_st)
	var bad_cases := {
		"empty NameConstraints SEQUENCE": _with_nc_extensions(real_der, _make_nc_ext(PackedByteArray([0x30, 0x00]))),
		"empty permittedSubtrees": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, PackedByteArray([0xa0, 0x00])))),
		"out-of-order [1] before [0]": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, good_excl + good_perm))),
		"duplicate [0] permittedSubtrees": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, good_perm + good_perm))),
		"explicit critical=FALSE (DER default)": _with_nc_extensions(real_der, Token._der_wrap(0x30, PackedByteArray(Token._NAME_CONSTRAINTS_OID) + PackedByteArray([0x01, 0x01, 0x00]) + Token._der_wrap(0x04, Token._der_wrap(0x30, good_perm)))),
		"explicit minimum=0 (DER default)": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x82, "forge.example.test".to_ascii_buffer()) + PackedByteArray([0x80, 0x01, 0x00])))))),
		"non-zero minimum": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x82, "forge.example.test".to_ascii_buffer()) + PackedByteArray([0x80, 0x01, 0x01])))))),
		"present maximum": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x82, "forge.example.test".to_ascii_buffer()) + PackedByteArray([0x81, 0x01, 0x02])))))),
		"unsupported GeneralName (rfc822Name)": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x81, "a@example.test".to_ascii_buffer())))))),
		"unsupported GeneralName (URI)": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x86, "https://example.test".to_ascii_buffer())))))),
		"wrong-length iPAddress (4 bytes)": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x87, PackedByteArray([192, 0, 2, 10]))))))),
		"non-contiguous IP CIDR mask": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x87, PackedByteArray([192, 0, 2, 10, 0xff, 0x00, 0xff, 0x00]))))))),
		"wildcard DNS constraint": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x82, "*.example.test".to_ascii_buffer())))))),
		"bare dot DNS constraint": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, Token._der_wrap(0xa0, Token._der_wrap(0x30, Token._der_wrap(0x82, ".".to_ascii_buffer())))))),
		"truncated NameConstraints value": _with_nc_extensions(real_der, _make_nc_ext(PackedByteArray([0x30, 0x0a, 0xa0, 0x08]))),
		"duplicate nameConstraints extension": _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, good_perm)) + _make_nc_ext(Token._der_wrap(0x30, good_perm))),
		"non-minimal DER length": _with_nc_extensions(real_der, _make_nc_ext(PackedByteArray([0x30, 0x81, 0x04, 0xa0, 0x02, 0x30, 0x00]))),
	}
	for label: String in bad_cases:
		var bad_der: PackedByteArray = bad_cases[label]
		check(not Token.parse_name_constraints(bad_der)["ok"] and not Token.ca_permits_host(bad_der, "forge.example.test") and Token.load_ca(bad_der) == null and Token.pinned_tls(bad_der, "forge.example.test") == null, "nc: malformed (%s) fails closed" % label)
	# Non-critical nameConstraints with BOOLEAN omitted (valid DER default omission) still parses cleanly
	var noncrit_der := _with_nc_extensions(real_der, _make_nc_ext(Token._der_wrap(0x30, good_perm), false))
	var noncrit_nc := Token.parse_name_constraints(noncrit_der)
	check(noncrit_nc["ok"] and noncrit_nc["present"] and not noncrit_nc["critical"] and Token.ca_permits_host(noncrit_der, "forge.example.test") and not Token.ca_permits_host(noncrit_der, "evil.example.test"), "nc: non-critical (omitted BOOLEAN) parses and enforces")

	# Transport pre-connect enforcement (request + pair): out-of-constraint host refused locally before any network call
	var dir := _tmp_dir("nc_transport")
	var dpath := dir.path_join("playtest-device-token")
	var cpath := dir.path_join("playtest-ca.crt")
	Token.write_device_token(dpath, DEV_TOKEN)
	Token.write_ca_cert(cpath, real_der)
	var t := Transport.new()
	var mock := MockHttp.new()
	t.http_fn = Callable(mock, "handle")
	t.sleep_fn = func(_s: float) -> void: pass
	t.device_token_path = dpath
	t.ca_cert_path = cpath
	for bad_url in ["https://evil.example.test:4180", "https://192.0.2.11:4180", "https://[::1]:4180"]:
		t.server_url = bad_url
		var n0 := mock.calls.size()
		var r: Dictionary = await t.request("POST", "/__vibesquad/tester/report", {"teamId": "s"})
		check(mock.calls.size() == n0 and not r["ok"] and r["status"] == -1 and str(r["error"]).contains("name constraints") and not str(r).contains(DEV_TOKEN), "nc transport: request to %s refused locally, no token sent" % bad_url)
	for ok_url in ["https://forge.example.test:4180", "https://192.0.2.10:4180"]:
		t.server_url = ok_url
		var n0 := mock.calls.size()
		var r: Dictionary = await t.request("GET", "/x", null)
		check(r["ok"] and mock.calls.size() == n0 + 1 and mock.calls[-1].get("tls") != null, "nc transport: request to %s permitted and pinned" % ok_url)
	# M1 regression: mutating server_url during request() await does not flip mode or leak new URL into error
	t.server_url = "https://forge.example.test:4180"
	t.http_fn = func(url: String, headers: PackedStringArray, method: int, body: String, tls: Variant = null) -> Dictionary:
		t.server_url = "http://127.0.0.1:4180"
		return MockHttp.json(401, {"error": "revoked"})
	var r401: Dictionary = await t.request("GET", "/x", null)
	check(not r401["ok"] and r401["status"] == 401 and str(r401["error"]).contains("Unpair"), "nc transport: request() captures auth_mode before await (401 stays device-mode)")
	t.server_url = "https://forge.example.test:4180"
	t.http_fn = func(url: String, headers: PackedStringArray, method: int, body: String, tls: Variant = null) -> Dictionary:
		t.server_url = "https://evil.example.test:4180"
		return {"result": HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR, "code": 0, "text": ""}
	var rtls: Dictionary = await t.request("GET", "/x", null)
	check(not rtls["ok"] and str(rtls["error"]).contains("forge.example.test") and not str(rtls["error"]).contains("evil.example.test"), "nc transport: request() TLS error cites captured URL, not mutated server_url")
	t.http_fn = Callable(mock, "handle")
	# Pairing to an out-of-constraint host refuses BEFORE any /pair HTTPS call
	t.unpair()
	mock.calls.clear()
	t.server_url = "https://evil.example.test:4180"
	var f: Dictionary = await _fetch_ca(t, mock, REAL_CA_PEM)
	check(f["ok"], "nc transport: fetch_ca returned the CA for fingerprint check")
	var n_before_pair := mock.calls.size()
	var pr: Dictionary = await t.pair("123456", REAL_CA_FP_FULL)
	check(not pr["ok"] and str(pr["error"]).contains("name constraints") and mock.calls.size() == n_before_pair and not FileAccess.file_exists(cpath), "nc transport: pair to out-of-constraint host refused before any /pair HTTPS call")
	# M1 regression: mutating server_url while pair() awaits approval must NOT send /pair/status to the new unvalidated host
	t.unpair()
	mock.calls.clear()
	t.server_url = "https://forge.example.test:4180"
	var f2: Dictionary = await _fetch_ca(t, mock, REAL_CA_PEM)
	check(f2["ok"], "nc transport: fetch_ca for pending pair race test")
	mock.queue = [
		MockHttp.json(200, {"ok": true, "state": "pending", "token": DEV_TOKEN_2, "role": "owner"}),
		MockHttp.json(200, {"state": "approved", "role": "owner"}),
	]
	t.sleep_fn = func(_s: float) -> void:
		t.server_url = "https://evil.example.test:4180"
	var pr2: Dictionary = await t.pair("654321", REAL_CA_FP_FULL)
	var status_call: Dictionary = mock.calls[-1] if mock.calls.size() >= 3 else {}
	check(pr2["ok"] and str(status_call.get("url", "")) == "https://forge.example.test:4180/pair/status" and status_call.get("tls") != null, "nc transport: pair() /pair/status stays pinned to captured destination when server_url mutates during wait")
	t.unpair()
	t.free()
	DirAccess.remove_absolute(dir)


func _has_header(headers: PackedStringArray, name: String) -> bool:
	for h in headers:
		if h.to_lower().begins_with(name.to_lower() + ":"):
			return true
	return false


func _test_device_transport() -> void:
	var dir := _tmp_dir("devtr")
	var dpath := dir.path_join("playtest-device-token")
	var cpath := dir.path_join("playtest-ca.crt")
	var lpath := dir.path_join("local-token")
	var local_tok := "0123456789abcdef".repeat(4)
	var lf := FileAccess.open(lpath, FileAccess.WRITE)
	lf.store_string(local_tok)
	lf.close()
	Token.write_device_token(dpath, DEV_TOKEN)
	var der := Token.pem_single_cert_der(CA_PEM)
	var t := Transport.new()
	var mock := MockHttp.new()
	t.http_fn = Callable(mock, "handle")
	t.device_token_path = dpath
	t.ca_cert_path = cpath
	t.local_token_path = lpath
	# loopback -> local token only, never the device token; loopback mode is unchanged (plain http, no pin)
	t.server_url = "http://127.0.0.1:4180"
	var r: Dictionary = await t.request("GET", "/__vibesquad/tester/thread?teamId=s", null)
	var h: PackedStringArray = mock.calls[-1]["headers"] if mock.calls.size() > 0 else PackedStringArray()
	check(r["ok"] and h.has("x-vibesquad-token: " + local_tok) and mock.calls[-1]["tls"] == null, "transport: loopback sends x-vibesquad-token over plain http, unchanged")
	check(not _has_header(h, "x-vs-device-token") and not _has_header(h, "authorization") and not _has_header(h, "cookie") and not ("|".join(h)).contains(DEV_TOKEN), "transport: loopback never sends the device token or a cookie")
	# remote https but NO pinned CA -> no token, no request, dock-ready reason
	for url in ["https://forge.tail1234.ts.net:4180", "https://vs.example.com"]:
		t.server_url = url
		var n0 := mock.calls.size()
		r = await t.request("POST", "/__vibesquad/tester/report", {"teamId": "s"})
		check(mock.calls.size() == n0 and r["status"] == -1 and str(r["error"]).contains("no pinned VibeSquad CA") and not str(r).contains(DEV_TOKEN), "transport: %s without a CA pin -> no request, no token" % url)
	t.ca_cert_path = "res://playtest-ca.crt"
	r = await t.request("GET", "/x", null)
	check(r["status"] == -1 and str(r["error"]).contains("ca_cert_path"), "transport: res:// ca_cert_path refused, no fallback to the default file")
	t.ca_cert_path = cpath
	var junk := FileAccess.open(cpath, FileAccess.WRITE)
	junk.store_string(CA_PEM + CA_PEM)
	junk.close()
	var n1 := mock.calls.size()
	r = await t.request("GET", "/x", null)
	check(mock.calls.size() == n1 and str(r["error"]).contains("no pinned VibeSquad CA"), "transport: a CA file with two certs is not a pin")
	# remote https + pin -> device token header only, over TLS options that trust only the pinned CA
	Token.write_ca_cert(cpath, der)
	for url in ["https://forge.tail1234.ts.net:4180", "https://vs.example.com", "https://100.64.0.7:4180", "https://[fd7a:115c:a1e0::9]:4180"]:
		t.server_url = url
		var n := mock.calls.size()
		r = await t.request("POST", "/__vibesquad/tester/report", {"teamId": "s"})
		var c: Dictionary = mock.calls[-1] if mock.calls.size() > n else {}
		var hh: PackedStringArray = c.get("headers", PackedStringArray())
		check(r["ok"] and str(c.get("url", "")) == url + "/__vibesquad/tester/report" and hh.has("x-vs-device-token: " + DEV_TOKEN), "transport: %s sends x-vs-device-token" % url)
		var tls: TLSOptions = c.get("tls")
		check(_chain_der(tls) == der, "transport: %s pinned to the stored CA (no system trust store)" % url)
		check(not _has_header(hh, "x-vibesquad-token") and not _has_header(hh, "cookie") and not ("|".join(hh)).contains(local_tok), "transport: %s never gets the local token or a cookie" % url)
	# egress refused -> no request at all (plain http to a remote, tailnet included, even with a pin)
	for url in ["http://forge.tail1234.ts.net:4180", "http://100.64.0.7:4180", "http://[fd7a:115c:a1e0::9]:4180", "http://evil.example.com:4180", "http://evil.ts.net.attacker.com", "http://user@forge.ts.net", "http://1681915905"]:
		t.server_url = url
		var n2 := mock.calls.size()
		r = await t.request("GET", "/x", null)
		check(mock.calls.size() == n2 and not r["ok"] and r["status"] == -1 and str(r["error"]).begins_with("refusing to send the device token") and str(r["error"]).contains("https://"), "transport: %s refused before any request" % url)
	# an https call can never go out without pin options, even from inside the transport
	var raw: Dictionary = await t._send("https://vs.example.com/x", PackedStringArray(), HTTPClient.METHOD_GET, "", null)
	check(raw.has("start_error") and mock.calls.size() == n1 + 4, "transport: _send refuses https without pinned TLS options")
	# unpaired -> refused locally with how-to
	t.server_url = "https://vs.example.com"
	t.device_token_path = dir.path_join("missing-token")
	var n3 := mock.calls.size()
	r = await t.request("GET", "/x", null)
	check(mock.calls.size() == n3 and r["status"] == -1 and str(r["error"]).contains("Pair with VS"), "transport: unpaired remote -> -1, says Pair with VS")
	t.device_token_path = "res://playtest-device-token"
	r = await t.request("GET", "/x", null)
	check(mock.calls.size() == n3 and r["status"] == -1 and str(r["error"]).contains("device_token_path"), "transport: res:// device_token_path refused, no fallback to the default file")
	t.device_token_path = dpath
	# redirect / TLS / 401 answers
	mock.queue = [{"result": HTTPRequest.RESULT_REDIRECT_LIMIT_REACHED, "code": 301, "text": ""}]
	r = await t.request("GET", "/x", null)
	check(r["status"] == -1 and str(r["error"]).contains("redirect"), "transport: redirect is refused, not followed, not retried")
	mock.queue = [MockHttp.json(302, {})]
	r = await t.request("GET", "/x", null)
	check(r["status"] == -1 and str(r["error"]).contains("redirect"), "transport: a raw 3xx is refused too")
	mock.queue = [{"result": HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR, "code": 0, "text": ""}]
	r = await t.request("POST", "/__vibesquad/tester/report", {"teamId": "s"})
	check(r["status"] == -1 and str(r["error"]).begins_with("TLS/CA problem") and str(r["error"]).contains("pinned VibeSquad CA"), "transport: TLS failure on a report says TLS/CA problem, not retried")
	mock.queue = [MockHttp.json(401, {"error": "unauthorized"})]
	r = await t.request("GET", "/x", null)
	check(r["status"] == 401 and str(r["error"]).contains("Unpair"), "transport: 401 in device mode says re-pair")
	check(not str(r).contains(DEV_TOKEN), "transport: result never carries the token")
	t.free()
	for f in DirAccess.get_files_at(dir):
		DirAccess.remove_absolute(dir.path_join(f))
	DirAccess.remove_absolute(dir)


## Queues the /ca.crt bootstrap answer and runs fetch_ca(); returns its result.
func _fetch_ca(t: Node, mock: MockHttp, pem: String = CA_PEM) -> Dictionary:
	mock.queue.push_front(MockHttp.text(200, pem))
	return await t.fetch_ca()


func _test_pairing() -> void:
	var logs := LogCapture.new()
	logs.install()
	var outputs: Array = [] # every result / error string the flows produce
	var dir := _tmp_dir("pair")
	var dpath := dir.path_join("playtest-device-token")
	var cpath := dir.path_join("playtest-ca.crt")
	var der := Token.pem_single_cert_der(CA_PEM)
	var t := Transport.new()
	var mock := MockHttp.new()
	t.http_fn = Callable(mock, "handle")
	t.sleep_fn = func(_s: float) -> void: pass
	t.device_token_path = dpath
	t.ca_cert_path = cpath
	t.server_url = "https://forge.tail1234.ts.net:4180"
	# 0. bootstrap: plain GET /ca.crt, no token / code / cookie, nothing trusted or stored yet
	var f: Dictionary = await _fetch_ca(t, mock)
	outputs.append(f)
	var cb: Dictionary = mock.calls[0] if mock.calls.size() > 0 else {}
	var hb: PackedStringArray = cb.get("headers", PackedStringArray())
	check(f["ok"] and str(cb.get("url", "")) == "http://forge.tail1234.ts.net:4180/ca.crt" and cb.get("method") == HTTPClient.METHOD_GET and cb.get("body") == "" and cb.get("tls") == null, "bootstrap: plain GET http://<host>:<port>/ca.crt")
	check(not _has_header(hb, "x-vs-device-token") and not _has_header(hb, "x-vibesquad-token") and not _has_header(hb, "authorization") and not _has_header(hb, "cookie") and not str(cb.get("url")).contains("code="), "bootstrap: carries no token, no code, no cookie")
	check(f["fingerprint"].get("full") == CA_FP_FULL and f["fingerprint"].get("short") == CA_FP_SHORT, "bootstrap: returns the pair-dialog fingerprint to confirm")
	check(not FileAccess.file_exists(cpath) and not t.is_paired(), "bootstrap: the fetched CA is not stored or trusted before confirmation")
	# Even with a token file on disk, an unconfirmed fetched CA is not a pin
	Token.write_device_token(dpath, DEV_TOKEN)
	var n0 := mock.calls.size()
	var rq: Dictionary = await t.request("GET", "/x", null)
	check(mock.calls.size() == n0 and str(rq["error"]).contains("no pinned VibeSquad CA"), "bootstrap: no token is sent until the CA is confirmed and pinned")
	Token.remove_file(dpath)
	# bad bootstrap answers
	for bad: Array in [[MockHttp.text(200, CA_PEM + CA_PEM), "single PEM"], [MockHttp.text(200, "<html></html>"), "single PEM"], [MockHttp.text(404, "{\"error\":\"no CA yet\"}"), "HTTP 404"], [{"result": HTTPRequest.RESULT_REDIRECT_LIMIT_REACHED, "code": 301, "text": ""}, "network error"], [{"result": HTTPRequest.RESULT_CANT_CONNECT, "code": 0, "text": ""}, "network error"]]:
		mock.queue = [bad[0]]
		var fb: Dictionary = await t.fetch_ca()
		check(not fb["ok"] and str(fb["error"]).contains(bad[1]) and fb["fingerprint"].is_empty(), "bootstrap: bad answer refused (%s)" % bad[1])
	var r: Dictionary = await t.pair("123456", CA_FP_FULL)
	check(not r["ok"] and r["state"] == "unconfirmed", "pair: a failed fetch leaves nothing to confirm")
	# 1. confirmation gate: no pair request without the confirmed fingerprint of THIS fetched CA
	await _fetch_ca(t, mock)
	var n1 := mock.calls.size()
	for wrong in ["", CA_FP_SHORT, CA_FP_FULL.replace("6A:17", "6A:18"), CA_FP_FULL.to_lower()]:
		r = await t.pair("123456", wrong)
		check(not r["ok"] and r["state"] == "unconfirmed" and mock.calls.size() == n1, "pair: fingerprint '%s' not confirmed -> no request" % wrong.left(11))
	t.cancel_ca()
	r = await t.pair("123456", CA_FP_FULL)
	check(not r["ok"] and r["state"] == "unconfirmed" and mock.calls.size() == n1, "pair: cancelled CA -> no request")
	# 2. PC-minted code: paired at once, redeemed over https pinned to the confirmed CA
	mock.calls.clear()
	await _fetch_ca(t, mock)
	mock.queue = [MockHttp.json(200, {"ok": true, "state": "paired", "token": DEV_TOKEN, "role": "owner", "allowedTeams": null, "hostId": "h"})]
	r = await t.pair(" 123-456 ", CA_FP_FULL)
	outputs.append(r)
	var c0: Dictionary = mock.calls[1] if mock.calls.size() > 1 else {}
	check(str(c0.get("url", "")) == "https://forge.tail1234.ts.net:4180/pair?code=123456&format=json&name=Godot%20playtest" and c0.get("method") == HTTPClient.METHOD_GET, "pair: GET https …/pair?code=…&format=json (code normalized)")
	var tls0: TLSOptions = c0.get("tls")
	check(_chain_der(tls0) == der, "pair: redeem pinned to the confirmed CA")
	var h0: PackedStringArray = c0.get("headers", PackedStringArray())
	check(not _has_header(h0, "x-vs-device-token") and not _has_header(h0, "x-vibesquad-token") and not _has_header(h0, "cookie"), "pair: redeem carries no token and no cookie")
	check(r["ok"] and r["state"] == "paired" and t.is_paired() and Token.read_device_token(dpath) == DEV_TOKEN and Token.read_ca_der(cpath) == der, "pair: paired -> token AND CA stored")
	check(not r.has("token") and not str(r).contains(DEV_TOKEN), "pair: result never carries the token")
	check(t.unpair() and not t.is_paired() and not FileAccess.file_exists(dpath) and not FileAccess.file_exists(cpath), "pair: unpair after pairing removes both files")
	# 3. phone-minted code: pending -> pending -> blip -> approved, polled over the pin with the token header
	mock.calls.clear()
	await _fetch_ca(t, mock)
	mock.queue = [
		MockHttp.json(200, {"ok": true, "state": "pending", "token": DEV_TOKEN_2, "role": "owner"}),
		MockHttp.json(200, {"state": "pending", "role": "owner"}),
		MockHttp.json(503, {"error": "blip"}),
		MockHttp.json(200, {"state": "approved", "role": "owner"}),
	]
	r = await t.pair("654321", CA_FP_FULL)
	outputs.append(r)
	check(r["ok"] and mock.calls.size() == 5 and str(mock.calls[2]["url"]).begins_with("https://") and str(mock.calls[2]["url"]).ends_with("/pair/status") and (mock.calls[2]["headers"] as PackedStringArray).has("x-vs-device-token: " + DEV_TOKEN_2) and mock.calls[2]["tls"] != null, "pair: pending polls https /pair/status with the header token, pinned")
	check(Token.read_device_token(dpath) == DEV_TOKEN_2 and Token.read_ca_der(cpath) == der, "pair: approved -> token and CA stored")
	t.unpair()
	# 4. denied / never approved
	await _fetch_ca(t, mock)
	mock.queue = [MockHttp.json(200, {"ok": true, "state": "pending", "token": DEV_TOKEN, "role": "owner"}), MockHttp.json(200, {"state": "denied"})]
	r = await t.pair("111111", CA_FP_FULL)
	outputs.append(r)
	check(not r["ok"] and r["state"] == "denied" and str(r["error"]).contains("denied") and not FileAccess.file_exists(dpath) and not FileAccess.file_exists(cpath), "pair: denied -> nothing stored")
	t.pair_timeout_sec = 6.0
	await _fetch_ca(t, mock)
	mock.queue = [MockHttp.json(200, {"ok": true, "state": "pending", "token": DEV_TOKEN, "role": "owner"})]
	for i in 5:
		mock.queue.append(MockHttp.json(200, {"state": "pending"}))
	r = await t.pair("111112", CA_FP_FULL)
	outputs.append(r)
	check(not r["ok"] and r["state"] == "timeout" and not FileAccess.file_exists(dpath) and not FileAccess.file_exists(cpath), "pair: never approved -> times out, nothing stored")
	# 5. a tester code is not an owner device
	await _fetch_ca(t, mock)
	mock.queue = [MockHttp.json(200, {"ok": true, "state": "paired", "token": DEV_TOKEN, "role": "bug-tester", "allowedTeams": ["x"]})]
	r = await t.pair("222222", CA_FP_FULL)
	outputs.append(r)
	check(not r["ok"] and r["state"] == "wrong-role" and not FileAccess.file_exists(dpath), "pair: non-owner role refused, nothing stored")
	# 6. server refusals / TLS
	await _fetch_ca(t, mock)
	mock.queue = [MockHttp.json(401, {"ok": false, "state": "invalid", "error": "pairing code invalid, already used, or expired"})]
	r = await t.pair("333333", CA_FP_FULL)
	outputs.append(r)
	check(not r["ok"] and str(r["error"]).contains("invalid, already used"), "pair: invalid code -> server reason shown")
	await _fetch_ca(t, mock)
	mock.queue = [MockHttp.json(429, {"ok": false, "state": "rate-limited", "error": "too many pairing attempts", "retryAfterSecs": 90})]
	r = await t.pair("333334", CA_FP_FULL)
	outputs.append(r)
	check(not r["ok"] and str(r["error"]).contains("90 s"), "pair: rate limit -> retry hint")
	await _fetch_ca(t, mock)
	mock.queue = [{"result": HTTPRequest.RESULT_REDIRECT_LIMIT_REACHED, "code": 301, "text": ""}]
	r = await t.pair("333335", CA_FP_FULL)
	outputs.append(r)
	check(not r["ok"] and str(r["error"]).contains("redirect"), "pair: redirect refused")
	await _fetch_ca(t, mock)
	mock.queue = [{"result": HTTPRequest.RESULT_TLS_HANDSHAKE_ERROR, "code": 0, "text": ""}]
	r = await t.pair("333337", CA_FP_FULL)
	outputs.append(r)
	check(not r["ok"] and str(r["error"]).contains("TLS/CA problem") and not FileAccess.file_exists(cpath) and not FileAccess.file_exists(dpath), "pair: https redeem TLS failure says TLS/CA problem, nothing stored")
	await _fetch_ca(t, mock)
	mock.queue = [MockHttp.json(200, {"ok": true, "state": "paired", "token": "bad token\r\nX-Evil: 1", "role": "owner"})]
	r = await t.pair("333336", CA_FP_FULL)
	outputs.append(r)
	check(not r["ok"] and not FileAccess.file_exists(dpath), "pair: malformed token from the server refused")
	# 7. refused locally: no request goes out
	await _fetch_ca(t, mock)
	var n := mock.calls.size()
	for code in ["12345", "1234567", "abcdef", ""]:
		r = await t.pair(code, CA_FP_FULL)
		outputs.append(r)
		check(not r["ok"] and mock.calls.size() == n, "pair: bad code '%s' refused before any request" % code)
	for url in ["http://forge.tail1234.ts.net:4180", "http://100.64.0.1:4180", "http://evil.example.com", "http://evil.ts.net.attacker.com", "http://user@forge.ts.net"]:
		t.server_url = url
		r = await t.pair("123456", CA_FP_FULL)
		var fr: Dictionary = await t.fetch_ca()
		outputs.append(r)
		check(not r["ok"] and not fr["ok"] and mock.calls.size() == n and str(r["error"]).contains("pairing code") and str(r["error"]).contains("https://"), "pair: %s refused before any request (no bootstrap either)" % url)
	t.server_url = "http://127.0.0.1:4180"
	r = await t.pair("123456", CA_FP_FULL)
	check(not r["ok"] and mock.calls.size() == n and str(r["error"]).contains("no pairing needed"), "pair: loopback server needs no pairing")
	t.server_url = "https://forge.tail1234.ts.net:4180"
	t.ca_cert_path = "user://playtest-ca.crt"
	var fu: Dictionary = await t.fetch_ca()
	check(not fu["ok"] and str(fu["error"]).contains("ca_cert_path") and mock.calls.size() == n, "pair: user:// ca_cert_path refused before any request")
	t.ca_cert_path = cpath
	# 8. token never in any error, result or log line
	await process_frame
	logs.uninstall()
	var lines: Array = logs.last_lines(LogCapture.CAP)
	var blob := JSON.stringify(outputs) + "\n" + "\n".join(PackedStringArray(lines))
	check(not blob.contains(DEV_TOKEN) and not blob.contains(DEV_TOKEN_2), "pair: no token in any error/result/log line (%d log lines)" % lines.size())
	t.free()
	for file in DirAccess.get_files_at(dir):
		DirAccess.remove_absolute(dir.path_join(file))
	DirAccess.remove_absolute(dir)


func _test_autoload_pairing_api() -> void:
	var off: Node = AutoloadScript.new()
	off.feature_probe = func(_f: String) -> bool: return false
	root.add_child(off)
	await process_frame
	check(off.is_paired() == false and off.unpair() == false, "api: disabled is_paired()/unpair() are inert")
	off.queue_free()
	var logs := LogCapture.new()
	logs.install()
	var dir := _tmp_dir("api")
	var dpath := dir.path_join("playtest-device-token")
	var cpath := dir.path_join("playtest-ca.crt")
	var on: Node = AutoloadScript.new()
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	check(on._dock.pair_state == Dock.PAIR_HIDDEN, "api: loopback server -> no pair row")
	var mock := MockHttp.new()
	on._transport.http_fn = Callable(mock, "handle")
	on._transport.sleep_fn = func(_s: float) -> void: pass
	on._transport.device_token_path = dpath
	on._transport.ca_cert_path = cpath
	on._transport.server_url = "https://forge.tail1234.ts.net:4180"
	on._refresh_pairing()
	check(not on.is_paired() and on._dock.pair_state == Dock.PAIR_UNPAIRED and on._dock._pair_btn.text == "Pair with VS", "api: remote + no token -> Pair with VS shown")
	# step 1: code -> CA fetched, fingerprint shown, nothing paired or stored yet
	mock.queue = [MockHttp.text(200, CA_PEM)]
	on._dock.pair_submitted.emit("123456")
	for i in 3:
		await process_frame
	var shown: String = on._dock._ca_label.text
	check(on._dock.pair_state == Dock.PAIR_CONFIRM and shown.contains(CA_FP_SHORT) and shown.contains(CA_FP_FULL) and on._dock._ca_yes.visible, "api: dock shows the CA fingerprint (short + full) and asks to confirm")
	check(not on.is_paired() and not FileAccess.file_exists(cpath) and mock.calls.size() == 1, "api: nothing redeemed or stored before confirmation")
	# cancel -> back to Pair with VS, nothing trusted
	on._dock.ca_confirmed.emit(false)
	await process_frame
	check(on._dock.pair_state == Dock.PAIR_UNPAIRED and not FileAccess.file_exists(cpath) and mock.calls.size() == 1 and str(on._dock._status.text).contains("cancelled"), "api: Cancel -> no redeem, CA not trusted")
	# step 2: confirm -> redeemed over https with the pin, both files stored
	mock.queue = [MockHttp.text(200, CA_PEM), MockHttp.json(200, {"ok": true, "state": "paired", "token": DEV_TOKEN, "role": "owner"})]
	on._dock.pair_submitted.emit("123456")
	for i in 3:
		await process_frame
	on._dock.ca_confirmed.emit(true)
	for i in 3:
		await process_frame
	check(on.is_paired() and on._dock.pair_state == Dock.PAIR_PAIRED and on._dock._unpair_btn.visible and FileAccess.file_exists(cpath), "api: confirm -> paired, CA pinned, Unpair shown")
	check(mock.calls.size() >= 3 and str(mock.calls[2]["url"]).begins_with("https://") and mock.calls[2]["tls"] != null, "api: redeem went over https with the pin")
	var status_paired: String = on._dock._status.text
	# token without a pin -> not paired, dock explains
	DirAccess.remove_absolute(cpath)
	on._refresh_pairing()
	check(not on.is_paired() and on._dock.pair_state == Dock.PAIR_UNPAIRED and str(on._dock._status.text).contains("No pinned VibeSquad CA"), "api: token without a CA pin -> dock says why, no token sent")
	Token.write_ca_cert(cpath, Token.pem_single_cert_der(CA_PEM))
	check(on.unpair() and not FileAccess.file_exists(dpath) and not FileAccess.file_exists(cpath) and not on.is_paired() and on._dock.pair_state == Dock.PAIR_UNPAIRED, "api: unpair() deletes both files, Pair with VS back")
	var status_unpaired: String = on._dock._status.text
	on._transport.server_url = "http://forge.tail1234.ts.net:4180"
	on._refresh_pairing()
	check(on._dock.pair_state == Dock.PAIR_HIDDEN and str(on._dock._status.text).begins_with("refusing") and str(on._dock._status.text).contains("https://"), "api: plain-http remote server_url -> dock says use https, no pair row")
	on._transport.server_url = "https://forge.tail1234.ts.net:4180"
	on._transport.ca_cert_path = "res://playtest-ca.crt"
	on._refresh_pairing()
	check(on._dock.pair_state == Dock.PAIR_HIDDEN and str(on._dock._status.text).contains("ca_cert_path"), "api: res:// ca_cert_path -> dock says why")
	on.queue_free()
	await process_frame
	logs.uninstall()
	var lines: Array = logs.last_lines(LogCapture.CAP)
	var blob := status_paired + status_unpaired + "\n".join(PackedStringArray(lines))
	check(not blob.contains(DEV_TOKEN), "api: token never in dock status or log lines")
	for file in DirAccess.get_files_at(dir):
		DirAccess.remove_absolute(dir.path_join(file))
	DirAccess.remove_absolute(dir)


## DER of the one CA in pinned TLS options ([] if none or more than one). save_to_string() ends with a NUL, so cut
## at the END line.
func _chain_der(tls: Variant) -> PackedByteArray:
	if not (tls is TLSOptions) or (tls as TLSOptions).get_trusted_ca_chain() == null:
		return PackedByteArray()
	var s := (tls as TLSOptions).get_trusted_ca_chain().save_to_string()
	var end := s.find("-----END CERTIFICATE-----")
	if end < 0 or s.count("-----BEGIN CERTIFICATE-----") != 1:
		return PackedByteArray()
	return Token.pem_single_cert_der(s.substr(0, end + "-----END CERTIFICATE-----".length()))


## Minimal in-process HTTPS server for the real-TLS pin test: one canned JSON answer per request.
class TlsServer extends Node:
	var server := TCPServer.new()
	var opts: TLSOptions
	var peers: Array = []
	var bufs: Array = []
	var served := 0
	var port := 0
	func start(key: CryptoKey, cert: X509Certificate) -> bool:
		opts = TLSOptions.server(key, cert)
		for i in 20:
			port = 41000 + randi() % 8000
			if server.listen(port, "127.0.0.1") == OK:
				return true
		return false
	func _process(_d: float) -> void:
		while server.is_connection_available():
			var tls := StreamPeerTLS.new()
			if tls.accept_stream(server.take_connection(), opts) == OK:
				peers.append(tls)
				bufs.append("")
		for i in peers.size():
			var p: StreamPeerTLS = peers[i]
			if p == null:
				continue
			p.poll()
			if p.get_status() != StreamPeerTLS.STATUS_CONNECTED:
				if p.get_status() != StreamPeerTLS.STATUS_HANDSHAKING:
					peers[i] = null
				continue
			var n := p.get_available_bytes()
			if n > 0:
				bufs[i] += p.get_utf8_string(n)
			if str(bufs[i]).contains("\r\n\r\n"):
				var body := "{\"ok\":true,\"messages\":[]}"
				p.put_data(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s" % [body.length(), body]).to_utf8_buffer())
				p.poll()
				p.disconnect_from_stream()
				peers[i] = null
				served += 1
	func stop() -> void:
		server.stop()


## Real TLS through the real HTTPRequest path: the pin accepts the server whose cert it holds and refuses one it does not,
## so a public/system CA can never stand in for the pin.
func _test_real_tls_pin() -> void:
	var crypto := Crypto.new()
	var key := crypto.generate_rsa(2048)
	var cert := crypto.generate_self_signed_certificate(key, "CN=127.0.0.1,O=VS playtest test,C=US")
	var srv := TlsServer.new()
	if not srv.start(key, cert):
		check(false, "real tls: could not listen on a loopback port")
		return
	root.add_child(srv)
	var dir := _tmp_dir("realtls")
	var dpath := dir.path_join("playtest-device-token")
	var cpath := dir.path_join("playtest-ca.crt")
	Token.write_device_token(dpath, DEV_TOKEN)
	var t := Transport.new()
	t.timeout_sec = 5.0
	t.device_token_path = dpath
	t.ca_cert_path = cpath
	t.server_url = "https://127.0.0.1:%d" % srv.port
	root.add_child(t)
	# pinned to the server's own CA -> 200
	var der := _cert_der(cert)
	check(Token.write_ca_cert(cpath, der) == OK, "real tls: server cert pinned")
	var r: Dictionary = await t.request("GET", "/__vibesquad/tester/thread?teamId=s", null)
	check(r["ok"] and r["status"] == 200 and srv.served == 1, "real tls: request over the pinned CA succeeds (%s)" % str(r.get("error", "")))
	# pinned to a different CA (the fixture) -> handshake refused, nothing served, dock text says TLS/CA
	Token.write_ca_cert(cpath, Token.pem_single_cert_der(CA_PEM))
	r = await t.request("GET", "/__vibesquad/tester/thread?teamId=s", null)
	check(not r["ok"] and str(r["error"]).begins_with("TLS/CA problem") and srv.served == 1, "real tls: a server outside the pin is refused as a TLS/CA problem (%s)" % str(r.get("error", "")).left(40))
	srv.stop()
	srv.queue_free()
	# right (pinned) cert, wrong name -> refused too
	var cert2 := crypto.generate_self_signed_certificate(key, "CN=wrong.example,O=VS playtest test,C=US")
	var srv2 := TlsServer.new()
	srv2.start(key, cert2)
	root.add_child(srv2)
	Token.write_ca_cert(cpath, _cert_der(cert2))
	t.server_url = "https://127.0.0.1:%d" % srv2.port
	r = await t.request("GET", "/__vibesquad/tester/thread?teamId=s", null)
	check(not r["ok"] and str(r["error"]).begins_with("TLS/CA problem") and srv2.served == 0, "real tls: host name is verified against the pinned cert (%s)" % str(r.get("error", "")).left(40))
	srv2.stop()
	srv2.queue_free()
	t.queue_free()
	for file in DirAccess.get_files_at(dir):
		DirAccess.remove_absolute(dir.path_join(file))
	DirAccess.remove_absolute(dir)


func _cert_der(cert: X509Certificate) -> PackedByteArray:
	var s := cert.save_to_string()
	return Token.pem_single_cert_der(s.left(s.find("-----END CERTIFICATE-----") + "-----END CERTIFICATE-----".length()))


# ---------------------------------------------------------------- R2: owner-role warning + B2b lows

## L1: an override that lands inside the project root, or on a UNC share, is refused (never swapped for the default).
func _test_override_path_refusals() -> void:
	var BS := String.chr(92)
	var env := {"VIBESQUAD_HOME": "/tmp/vsh"}
	var getenv := func(k: String) -> String: return env.get(k, "")
	var root := "/work/game"
	for o in ["/work/game/tok", "/work/game/sub/dir/tok", "/work/game/sub/../tok", "/WORK/Game/tok", "/work/game/", "/work/game/x/../../game/tok"]:
		check(Token.device_token_path(o, getenv, root) == "", "L1 device path: inside project root '%s' refused" % o)
		check(Token.ca_cert_path(o, getenv, root) == "", "L1 ca path: inside project root '%s' refused" % o)
	for o in ["C:/work/game/tok", "C:" + BS + "work" + BS + "game" + BS + "tok"]:
		check(Token.device_token_path(o, getenv, "C:/Work/Game") == "", "L1 device path: Windows project-root path '%s' refused" % o.c_escape())
	for o in ["//srv/share/tok", BS + BS + "srv" + BS + "share" + BS + "tok", "//srv/share/ca.crt", BS + BS + "srv" + BS + "share" + BS + "ca.crt"]:
		check(Token.device_token_path(o, getenv, root) == "", "L1 device path: UNC '%s' refused" % o.c_escape())
		check(Token.ca_cert_path(o, getenv, root) == "", "L1 ca path: UNC '%s' refused" % o.c_escape())
	for o in ["/work/gamex/tok", "/work/other/tok", "/work/tok", "/tmp/elsewhere/tok", "C:/Users/x/tok"]:
		check(Token.device_token_path(o, getenv, root) == o, "L1 device path: outside the project '%s' still allowed" % o)
	for o in ["/" + BS + "srv" + BS + "share" + BS + "tok", "/" + BS + "?" + BS + "C:" + BS + "work" + BS + "game" + BS + "tok", BS + "/srv/share/tok", "/" + BS + "?" + BS + "UNC" + BS + "srv" + BS + "share" + BS + "tok"]:
		check(Token.device_token_path(o, getenv, root) == "" and Token.ca_cert_path(o, getenv, root) == "", "L1 mixed-slash UNC / \\\\?\\ '%s' refused" % o.c_escape())
	# symlink outside the project pointing into it (and a link to an outside dir stays allowed)
	if not (OS.get_name() in ["Windows", "Web"]):
		var ldir := _tmp_dir("symlink")
		var proj := ldir.path_join("proj")
		var outside := ldir.path_join("outside")
		DirAccess.make_dir_recursive_absolute(proj.path_join("secrets"))
		DirAccess.make_dir_recursive_absolute(outside)
		var lerr := OS.execute("ln", ["-s", proj, ldir.path_join("link_to_proj")])
		OS.execute("ln", ["-s", proj.path_join("secrets"), outside.path_join("sneaky")])
		OS.execute("ln", ["-s", outside, proj.path_join("to_outside")])
		if lerr == 0:
			check(Token.device_token_path(ldir.path_join("link_to_proj/tok"), getenv, proj) == "", "L1 symlink: link outside -> project dir is refused")
			check(Token.ca_cert_path(outside.path_join("sneaky/ca.crt"), getenv, proj) == "", "L1 symlink: link to a project subfolder is refused")
			check(Token.ca_cert_path(ldir.path_join("link_to_proj"), getenv, proj) == "", "L1 symlink: the link to the root itself is refused")
			check(Token.device_token_path(proj.path_join("to_outside/tok"), getenv, proj) == "", "L1 symlink: textually inside the project still refused")
			check(Token.device_token_path(outside.path_join("tok"), getenv, proj) == outside.path_join("tok"), "L1 symlink: a plain outside path is still allowed")
			# link loop -> fail closed
			OS.execute("ln", ["-s", ldir.path_join("loop_b"), ldir.path_join("loop_a")])
			OS.execute("ln", ["-s", ldir.path_join("loop_a"), ldir.path_join("loop_b")])
			check(Token.device_token_path(ldir.path_join("loop_a/tok"), getenv, proj) == "", "L1 symlink: an unresolvable link loop fails closed")
		else:
			check(false, "L1 symlink: could not create a symlink (ln exit %d)" % lerr)
		OS.execute("rm", ["-rf", ldir])
	var real_root := ProjectSettings.globalize_path("res://")
	check(real_root != "" and Token.device_token_path(real_root.path_join("tok"), getenv) == "", "L1 device path: the real globalized res:// root is used by default")
	check(Token.ca_cert_path(real_root.path_join("addons/ca.crt"), getenv) == "", "L1 ca path: the real res:// root covers subfolders")
	check(Token.ca_cert_path(OS.get_temp_dir().path_join("outside-ca.crt"), getenv) != "", "L1 ca path: a temp-dir path is allowed")
	# the transport resolves through the same rules
	var t := Transport.new()
	t.device_token_path = real_root.path_join("tok")
	t.ca_cert_path = "//srv/share/ca.crt"
	check(t.resolved_device_token_path() == "" and t.resolved_ca_cert_path() == "", "L1 transport: refused overrides resolve to empty")
	t.server_url = "https://forge.tail1234.ts.net:4180"
	check(t._pair_precheck().contains("absolute file path"), "L1 transport: pairing is refused with a path message")
	t.free()


## L3: temp-file write errors are surfaced, the temp is removed, and the temp name is random.
func _test_private_write_failures() -> void:
	var dir := _tmp_dir("wfail")
	check(Token._random_suffix().length() == 32 and Token._random_suffix() != Token._random_suffix(), "L3: temp suffix is 128 random bits (32 hex), different every call")
	# rename onto a directory fails -> error returned, temp cleaned up, no half file
	var target := dir.path_join("playtest-device-token")
	DirAccess.make_dir_recursive_absolute(target)
	var err := Token.write_device_token(target, DEV_TOKEN)
	check(err != OK, "L3: rename failure is returned (%s)" % error_string(err))
	check(DirAccess.get_files_at(dir).is_empty(), "L3: temp file removed after a failed rename (%s)" % ", ".join(DirAccess.get_files_at(dir)))
	# unwritable directory -> open error returned, nothing left, no token in the error
	if not (OS.get_name() in ["Windows", "Web"]) and OS.get_environment("USER") != "root":
		var ro := dir.path_join("ro")
		DirAccess.make_dir_recursive_absolute(ro)
		FileAccess.set_unix_permissions(ro, 320) # 0500
		var rp := ro.path_join("playtest-ca.crt")
		var cerr := Token.write_ca_cert(rp, Token.pem_single_cert_der(CA_PEM))
		check(cerr != OK and not str(error_string(cerr)).contains(DEV_TOKEN), "L3: open failure in an unwritable dir is returned (%s)" % error_string(cerr))
		FileAccess.set_unix_permissions(ro, 448)
		check(DirAccess.get_files_at(ro).is_empty(), "L3: nothing left behind in the unwritable dir")
	# success path leaves only the target
	var ok_path := dir.path_join("good").path_join("playtest-device-token")
	check(Token.write_device_token(ok_path, DEV_TOKEN) == OK and DirAccess.get_files_at(ok_path.get_base_dir()).size() == 1, "L3: a good write leaves exactly the target file")
	for d in [dir.path_join("good"), target, dir.path_join("ro")]:
		for f in DirAccess.get_files_at(d):
			DirAccess.remove_absolute(d.path_join(f))
		DirAccess.remove_absolute(d)
	DirAccess.remove_absolute(dir)


## L2: the pinned CA is read once; the fingerprint and the TLS pin come from the same bytes.
func _test_pinned_state_single_read() -> void:
	var dir := _tmp_dir("pinstate")
	var cpath := dir.path_join("playtest-ca.crt")
	var t := Transport.new()
	t.ca_cert_path = cpath
	var none: Dictionary = t.pinned_state()
	check(none["tls"] == null and none["fingerprint"].is_empty(), "L2: no CA file -> no pin, no fingerprint")
	Token.write_ca_cert(cpath, Token.pem_single_cert_der(CA_PEM))
	var st: Dictionary = t.pinned_state()
	check(st["tls"] != null and st["fingerprint"].get("full") == CA_FP_FULL, "L2: one read gives the pin and its fingerprint")
	check(_chain_der(st["tls"]) == Token.pem_single_cert_der(CA_PEM) and Token.ca_fingerprint(_chain_der(st["tls"]))["full"] == st["fingerprint"]["full"], "L2: fingerprint is computed from the very cert the pin trusts")
	# swapping the file afterwards cannot split a result already taken
	Token.remove_file(cpath)
	check(st["fingerprint"]["full"] == CA_FP_FULL and t.pinned_tls() == null and t.pinned_fingerprint().is_empty(), "L2: a later swap/removal is seen by the next read as a whole, never half")
	t.free()
	DirAccess.remove_absolute(dir)


## R2: a full-owner token shows a one-line dock warning; owner-playtest shows nothing; errors stay quiet.
func _test_role_warning() -> void:
	var logs := LogCapture.new()
	logs.install()
	var dock := Dock.new()
	check(not dock._role_warn.visible and dock._role_warn.text == "Full owner token: re-pair with a Playtest code", "role: dock warning text, hidden by default")
	check(dock._pair_btn.tooltip_text == "Playtest pairing code", "role: pair button tooltip says Playtest pairing code")
	dock.set_pairing(Dock.PAIR_PAIRED)
	dock.set_owner_warning(true)
	check(dock._role_warn.visible, "role: set_owner_warning(true) shows it")
	dock.set_pairing(Dock.PAIR_UNPAIRED)
	check(not dock._role_warn.visible, "role: leaving the paired state hides it")
	dock.free()

	var dir := _tmp_dir("role")
	var dpath := dir.path_join("playtest-device-token")
	var cpath := dir.path_join("playtest-ca.crt")
	Token.write_device_token(dpath, DEV_TOKEN)
	Token.write_ca_cert(cpath, Token.pem_single_cert_der(CA_PEM))
	var cases := [
		["owner", MockHttp.json(200, {"role": "owner", "allowedTeams": null, "deviceName": "Godot playtest"}), true],
		["owner-playtest", MockHttp.json(200, {"role": "owner-playtest", "allowedTeams": null, "deviceName": "Godot playtest"}), false],
		["network error", {"result": HTTPRequest.RESULT_CANT_CONNECT, "code": 0, "text": ""}, false],
		["http 500", MockHttp.json(500, {"error": "boom"}), false],
		["old server (404)", MockHttp.json(404, {"error": "nope"}), false],
		["garbage body", MockHttp.text(200, "<html>"), false],
	]
	for c: Array in cases:
		var on: Node = AutoloadScript.new()
		on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
		root.add_child(on)
		await process_frame
		var mock := MockHttp.new()
		on._transport.http_fn = Callable(mock, "handle")
		on._transport.device_token_path = dpath
		on._transport.ca_cert_path = cpath
		on._transport.server_url = "https://forge.tail1234.ts.net:4180"
		mock.queue = [c[1]]
		on._refresh_pairing()
		for i in 3:
			await process_frame
		check(_auth_calls(mock) == 0, "role[%s]: no auth/status call before the dock opens" % c[0])
		on.open_dock()
		for i in 3:
			await process_frame
		check(_auth_calls(mock) == 1, "role[%s]: first dock open makes exactly one auth/status call" % c[0])
		on.close_dock()
		on.open_dock()
		on.start_capture()
		for i in 3:
			await process_frame
		check(_auth_calls(mock) == 1, "role[%s]: reopen / capture does not repeat the call" % c[0])
		var rc: Dictionary = {}
		for mc: Dictionary in mock.calls:
			if str(mc.get("url", "")).ends_with("/__vibesquad/auth/status"):
				rc = mc
				break
		check(on._dock.pair_state == Dock.PAIR_PAIRED and str(rc.get("url", "")) == "https://forge.tail1234.ts.net:4180/__vibesquad/auth/status" and _has_header(rc.get("headers", PackedStringArray()), "x-vs-device-token"), "role[%s]: GET auth/status over https with the device token" % c[0])
		check(on._dock._role_warn.visible == c[2], "role[%s]: warning visible == %s" % [c[0], str(c[2])])
		on.queue_free()
	await _test_role_deferral(dpath, cpath)
	# a fresh transport accepts an owner-playtest pairing redeem
	var t := Transport.new()
	var mock2 := MockHttp.new()
	t.http_fn = Callable(mock2, "handle")
	t.server_url = "https://forge.tail1234.ts.net:4180"
	var dir2 := _tmp_dir("role2")
	t.device_token_path = dir2.path_join("playtest-device-token")
	t.ca_cert_path = dir2.path_join("playtest-ca.crt")
	root.add_child(t)
	await _fetch_ca(t, mock2)
	mock2.queue = [MockHttp.json(200, {"ok": true, "state": "paired", "token": DEV_TOKEN_2, "role": "owner-playtest"})]
	var r: Dictionary = await t.pair("123456", CA_FP_FULL)
	check(r["ok"] and r["state"] == "paired" and t.is_paired(), "role: pairing with an owner-playtest code is accepted")
	check(not str(logs.last_lines(1000)).contains(DEV_TOKEN) and not str(logs.last_lines(1000)).contains(DEV_TOKEN_2), "role: no token in any log line")
	t.unpair()
	t.queue_free()
	logs.uninstall()
	for d in [dir, dir2]:
		for f in DirAccess.get_files_at(d):
			DirAccess.remove_absolute(d.path_join(f))
		DirAccess.remove_absolute(d)


## idea-878 review: F3 capture as the first trigger, and a re-pair in the open dock re-checks the role at once.
func _test_role_deferral(dpath: String, cpath: String) -> void:
	var on: Node = AutoloadScript.new()
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	var mock := MockHttp.new()
	on._transport.http_fn = Callable(mock, "handle")
	on._transport.sleep_fn = func(_s: float) -> void: pass
	on._transport.device_token_path = dpath
	on._transport.ca_cert_path = cpath
	on._transport.server_url = "https://forge.tail1234.ts.net:4180"
	mock.queue = [MockHttp.json(200, {"role": "owner-playtest"})]
	on._refresh_pairing()
	await process_frame
	check(_auth_calls(mock) == 0, "role-defer(a): no call before the first capture")
	on.start_capture()
	for i in 3:
		await process_frame
	check(_auth_calls(mock) == 1, "role-defer(a): F3 capture as first trigger makes exactly one call")
	on.start_capture()
	on.open_dock()
	for i in 3:
		await process_frame
	check(_auth_calls(mock) == 1, "role-defer(a): repeat capture / dock open makes no further call")
	# (b) dock open + checked; unpair; pair a different device with the dock still open
	mock.calls.clear()
	on.unpair()
	check(on._dock.pair_state == Dock.PAIR_UNPAIRED, "role-defer(b): unpaired")
	await _fetch_ca(on._transport, mock)
	on._pending_code = "123456"
	on._pending_fp = CA_FP_FULL
	mock.queue = [MockHttp.json(200, {"ok": true, "state": "paired", "token": DEV_TOKEN_2, "role": "owner", "allowedTeams": null, "hostId": "h"}), MockHttp.json(200, {"role": "owner"})]
	var before := _auth_calls(mock)
	on.open_dock()
	await on._on_ca_confirmed(true)
	for i in 3:
		await process_frame
	check(on._dock.visible and on._dock.pair_state == Dock.PAIR_PAIRED and _auth_calls(mock) - before == 1, "role-defer(b): pairing in the open dock makes exactly one new auth/status call, no reopen")
	on.close_dock()
	on.queue_free()
	await process_frame


func _auth_calls(mock: MockHttp) -> int:
	var n := 0
	for mc: Dictionary in mock.calls:
		if str(mc.get("url", "")).ends_with("/__vibesquad/auth/status"):
			n += 1
	return n


func _key_event(code: Key, mods: Dictionary = {}) -> InputEventKey:
	var e := InputEventKey.new()
	e.keycode = code
	e.pressed = true
	e.shift_pressed = mods.get("shift", false)
	e.ctrl_pressed = mods.get("ctrl", false)
	e.alt_pressed = mods.get("alt", false)
	return e


func _test_hotkeys() -> void:
	var saved_dock: Variant = ProjectSettings.get_setting("vs_playtest/hotkey_dock") if ProjectSettings.has_setting("vs_playtest/hotkey_dock") else null
	var saved_bug: Variant = ProjectSettings.get_setting("vs_playtest/hotkey_bug") if ProjectSettings.has_setting("vs_playtest/hotkey_bug") else null
	ProjectSettings.set_setting("vs_playtest/hotkey_dock", null)
	ProjectSettings.set_setting("vs_playtest/hotkey_bug", null)
	# (1) defaults
	check(Settings.get_str(Settings.HOTKEY_DOCK) == "F4" and Settings.get_str(Settings.HOTKEY_BUG) == "F3", "hotkeys: unset settings resolve to F4/F3")
	var on: Node = AutoloadScript.new()
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	check(on._hotkey_dock == KEY_F4 and on._hotkey_bug == KEY_F3, "hotkeys: unset settings -> KEY_F4/KEY_F3")
	# (3) behaviour with the defaults
	on.grab_fn = func() -> Image: return null
	on.register_adapter(FullAdapter.new())
	on._input(_key_event(KEY_F4))
	check(on._dock.visible, "hotkeys: F4 opens the dock")
	on._input(_key_event(KEY_F4))
	check(not on._dock.visible, "hotkeys: F4 again closes the dock")
	on._input(_key_event(KEY_F8))
	on._input(_key_event(KEY_F9))
	check(not on._dock.visible and not on._capturing, "hotkeys: F8/F9 are ignored by default")
	# L1: modifiers are not swallowed
	for m in [{"shift": true}, {"ctrl": true}, {"alt": true}]:
		on._input(_key_event(KEY_F4, m))
		on._input(_key_event(KEY_F3, m))
	check(not on._dock.visible and not on._capturing, "hotkeys: Shift/Ctrl/Alt+F3/F4 are ignored")
	on._input(_key_event(KEY_F3))
	await process_frame
	check(on._capturing, "hotkeys: F3 starts a capture")
	on._overlay.pick_done.emit(false, Vector2.ZERO)
	await process_frame
	check(not on._capturing, "hotkeys: capture cancelled")
	on.queue_free()
	# (2) a saved override survives register_all() and is picked up by _ready()
	ProjectSettings.set_setting("vs_playtest/hotkey_dock", "F6")
	ProjectSettings.set_setting("vs_playtest/hotkey_bug", "F7")
	Settings.register_all()
	check(Settings.get_str(Settings.HOTKEY_DOCK) == "F6" and Settings.get_str(Settings.HOTKEY_BUG) == "F7", "hotkeys: saved override survives register_all()")
	var ov: Node = AutoloadScript.new()
	ov.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(ov)
	await process_frame
	check(ov._hotkey_dock == KEY_F6 and ov._hotkey_bug == KEY_F7, "hotkeys: _ready() uses the saved override")
	ov._input(_key_event(KEY_F6))
	check(ov._dock.visible, "hotkeys: overridden dock key works")
	ov._input(_key_event(KEY_F4))
	check(ov._dock.visible, "hotkeys: default key no longer toggles after override")
	ov.queue_free()
	ProjectSettings.set_setting("vs_playtest/hotkey_dock", saved_dock)
	ProjectSettings.set_setting("vs_playtest/hotkey_bug", saved_bug)


func _test_sample_coins_label() -> void:
	var scene: PackedScene = load("res://sample/main.tscn")
	# (1) addon disabled / absent: label still shows Coins: 0
	var disabled_main: Control = scene.instantiate()
	root.add_child(disabled_main)
	await process_frame
	check(disabled_main.get_node("Coins").text == "Coins: 0", "sample coins: disabled addon shows Coins: 0")
	disabled_main.queue_free()
	await process_frame
	# (2) addon enabled: add_coins cheat updates the Coins label
	var existing_vsp: Node = root.get_node_or_null("VSPlaytest")
	if existing_vsp != null:
		existing_vsp.name = "_VSPlaytest_saved"
	var vsp: Node = AutoloadScript.new()
	vsp.name = "VSPlaytest"
	vsp.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(vsp)
	await process_frame
	var main: Control = scene.instantiate()
	root.add_child(main)
	await process_frame
	var label: Label = main.get_node("Coins")
	check(label.text == "Coins: 0", "sample coins: initial label is Coins: 0")
	var r1: Variant = vsp.cheat("add_coins", [10])
	check(r1 is Dictionary and r1.get("coins") == 10, "sample coins: add_coins([10]) returns {coins: 10}")
	check(label.text == "Coins: 10", "sample coins: label updates to Coins: 10 after add_coins([10])")
	var r2: Variant = vsp.cheat("add_coins", [25])
	check(r2 is Dictionary and r2.get("coins") == 35, "sample coins: add_coins([25]) returns {coins: 35}")
	check(label.text == "Coins: 35", "sample coins: label updates to Coins: 35 after second add_coins")
	main.queue_free()
	vsp.queue_free()
	await process_frame
	if existing_vsp != null:
		existing_vsp.name = "VSPlaytest"


func _test_review() -> void:
	var existing := root.get_node_or_null("VSPlaytest")
	if existing != null:
		existing.name = "_VSPlaytest_saved"
	var dir := _tmp_dir("review")
	var on: Node = AutoloadScript.new()
	on.name = "VSPlaytest"
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	on.dock_state_store = DockState.new(dir)
	root.add_child(on)
	on.set_team_id("sample")
	on.register_adapter(SampleAdapter.new())
	var mock := MockTransport.new()
	on._client = ReportClient.new(mock)
	var version := "pv_sample1"
	var thread := {"ok": true, "data": {"agent": {}, "versionId": version}}
	mock.queue = [thread]
	on.set_review_position({"objectRef": "encounter:coin-hud-ten", "versionId": "pv_old123", "sessionRef": "session:run"})
	var dock: Control = on._dock
	var review: Control = dock.review
	on._input(_key_event(KEY_F4))
	check(dock.visible and dock.tabs.current_tab == 0 and "buildHash=" in mock.calls[0].path, "review: F4 opens Chat and resolves build")
	check(not dock._intent_toggle.is_visible_in_tree() and not dock._bucket_toggle.is_visible_in_tree(), "chat: reply composer has no report settings")
	on._input(_key_event(KEY_TAB))
	check(dock.tabs.current_tab == 1 and review._list.item_count == 3 and review._index == 1, "review: Tab opens saved encounter")
	check(dock._intent_toggle.is_visible_in_tree() and dock._bucket_toggle.is_visible_in_tree(), "review: report settings are available beside the Flag action")
	var saved_vp: Vector2 = root.get_visible_rect().size
	var saved_scale: float = dock.ui_scale
	for sc in [1.0, 2.0]:
		dock.apply_scale(sc)
		for vp_size in [Vector2(320, 720), Vector2(460, 720), Vector2(640, 720), Vector2(1280, 720)]:
			dock.layout(vp_size)
			await process_frame
			dock.layout(vp_size)
			await process_frame
			var vp_rect := Rect2(Vector2.ZERO, vp_size)
			check(vp_rect.encloses(dock.get_global_rect()) and vp_rect.encloses(dock._intent_toggle.note.get_global_rect()) and vp_rect.encloses(dock._intent_toggle.apply.get_global_rect()), "review: dock and Note/Apply fit inside %dx%d at %.0fx scale" % [int(vp_size.x), int(vp_size.y), sc])
			dock.set_intent("note")
			await process_frame
			check(vp_rect.encloses(dock.get_global_rect()) and vp_rect.encloses(dock._intent_toggle.note.get_global_rect()) and vp_rect.encloses(dock._intent_toggle.apply.get_global_rect()), "review: active Note and Apply fit inside %dx%d at %.0fx scale" % [int(vp_size.x), int(vp_size.y), sc])
			if sc == 1.0 and vp_size.x == 320.0:
				check(vp_rect.encloses(dock._bucket_toggle.buttons["change"].get_global_rect()), "review: bucket fits inside 320px viewport at 1x scale")
			if sc == 2.0 and vp_size.x == 320.0:
				var bucket_btn: Button = dock._bucket_toggle.buttons["change"]
				review._scroll.ensure_control_visible(bucket_btn)
				await process_frame
				check(review._scroll.get_global_rect().encloses(bucket_btn.get_global_rect()) and vp_rect.encloses(bucket_btn.get_global_rect()), "review: bucket is reachable by scrolling at 320px 2x scale")
				check(vp_rect.encloses(dock._intent_toggle.note.get_global_rect()) and vp_rect.encloses(dock._intent_toggle.apply.get_global_rect()), "review: Note/Apply stay pinned while body is scrolled at 320px 2x scale")
				review._scroll.scroll_vertical = 0
			dock.set_intent("apply")
	dock.apply_scale(saved_scale)
	dock.layout(saved_vp)
	await process_frame
	check(review._links.get_child_count() == 1 and review._links.get_child(0).text == "dial-room:coin-reward-step", "review: only library text shown")
	on._input(_key_event(KEY_UP))
	check(review._index == 0, "review: Up")
	on._input(_key_event(KEY_J))
	on._input(_key_event(KEY_K))
	check(review._index == 0, "review: J/K")
	on._input(_key_event(KEY_DOWN))
	var position := {"objectRef": "encounter:coin-hud-ten", "versionId": version, "sessionRef": "session:run"}
	check(on.dock_state_store.load_state("sample").reviewPosition == position, "review: Down persists selection with current version")
	on._input(_key_event(KEY_ENTER))
	await process_frame
	await process_frame
	check(current_scene != null and current_scene.get_node("Coins").text == "Coins: 10", "review: Enter mounts scene and runs cheat")
	on._input(_key_event(KEY_UP))
	on._input(_key_event(KEY_SPACE))
	await process_frame
	await process_frame
	check(current_scene != null and current_scene.get_node("Coins").text == "Coins: 0", "review: Space resets sample")
	var shell_before_id: int = current_scene.get_instance_id()
	on._input(_key_event(KEY_DOWN))
	on._input(_key_event(KEY_DOWN))
	on._input(_key_event(KEY_ENTER))
	await process_frame
	await process_frame
	check(current_scene != null and current_scene.get_instance_id() == shell_before_id and current_scene.get_node("Coins").text == "Coins: 5", "review: view encounter updates coins without replacing scene")
	on._input(_key_event(KEY_UP))
	for i in 3:
		var kind: String = ["keep", "prefer", "protect"][i]
		mock.queue.append({"ok": true, "data": {"judgment": {"judgmentId": "jdg_sample%d" % i}}})
		on._input(_key_event(KEY_1 + i))
		var call_: Dictionary = mock.calls.back()
		check(call_.method == "POST" and call_.path == "/__vibesquad/judgments" and call_.body == {
			"teamId": "sample", "objectRef": position.objectRef, "versionId": version, "kind": kind,
		}, "review: judgment " + kind)
		check(review._receipt.text == "Saved jdg_sample%d" % i, "review: inline receipt " + kind)
	dock._intent_toggle.note.pressed.emit()
	mock.queue.append({"ok": true, "data": {"cardId": "idea-123"}})
	on._input(_key_event(KEY_4))
	check(mock.calls.back().path == ReportClient.REPORT_PATH and mock.calls.back().body.telemetry.reviewPosition == position and review._receipt.text == "Saved idea-123", "review: flag files a report")
	check(mock.calls.back().body.get("intent") == "note", "review: flag uses the selected report mode")
	on._input(_key_event(KEY_TAB, {"shift": true}))
	check(dock.tabs.current_tab == 0, "review: Shift+Tab returns to chat")
	on._input(_key_event(KEY_1))
	check(mock.calls.size() == 5, "review: no judgment in Chat")
	on._input(_key_event(KEY_TAB))
	var game_input := LineEdit.new()
	root.add_child(game_input)
	game_input.grab_focus()
	on._input(_key_event(KEY_1))
	check(mock.calls.size() == 5, "review: typing outside the dock cannot submit a judgment")
	game_input.free()
	dock.focus_input()
	mock.queue.append({"ok": false, "status": 403, "error": "forbidden"})
	on._input(_key_event(KEY_1))
	check(mock.calls.size() == 6 and review._receipt.text == "Save failed: forbidden", "review: no success receipt or retry after denial")
	on.set_team_id("other")
	on._input(_key_event(KEY_1))
	check(review._index == 0 and mock.calls.size() == 7 and "No matching version" in review._receipt.text, "review: no stale version or receipt after team switch")
	on._input(_key_event(KEY_ESCAPE))
	on._input(_key_event(KEY_DOWN))
	on._input(_key_event(KEY_4))
	check(not dock.visible and review._index == 0 and mock.calls.size() == 7, "review: Esc closes and gameplay keys are inert")
	on._input(_key_event(KEY_F4))
	dock.set_intent("note")
	var reply_index: int = mock.calls.size()
	mock.queue.append({"ok": false, "status": 403, "error": "forbidden"})
	on._dock._input.text = "Chat reply"
	dock._send.pressed.emit()
	check(mock.calls.size() == reply_index + 1 and mock.calls.back() == {
		"method": "POST", "path": ReportClient.THREAD_PATH, "body": {"teamId": "other", "text": "Chat reply"},
	}, "chat: Send posts a thread reply even in Note mode")
	if current_scene != null:
		current_scene.queue_free()
	on.queue_free()
	await process_frame
	if existing != null:
		existing.name = "VSPlaytest"
	for team in ["sample", "other"]:
		DirAccess.remove_absolute(dir.path_join("state_%s.json" % team))
	DirAccess.remove_absolute(dir)


func _test_review_library_2x() -> void:
	var dock: Control = Dock.new()
	root.add_child(dock)
	await process_frame
	var review: Control = dock.review
	var covers: Array = []
	for i in 12:
		covers.append("dial-room:entry-%d" % i)
	var rows: Array[Dictionary] = [{"id": "many", "label": "Many library entries", "reach": {"scene": "res://sample/main.tscn"}, "covers": covers}]
	review.populate(rows, "pv_lib", "encounter:many")
	dock.tabs.current_tab = 1
	dock.apply_scale(2.0)
	for vp_size in [Vector2(1280, 720), Vector2(320, 720)]:
		dock.layout(vp_size)
		await process_frame
		dock.layout(vp_size)
		await process_frame
		var vp_rect := Rect2(Vector2.ZERO, vp_size)
		var tag := "%dx%d 2x" % [int(vp_size.x), int(vp_size.y)]
		check(review._library.size.y > 0.0, "review library: height > 0 at " + tag)
		review._scroll.ensure_control_visible(review._library)
		await process_frame
		var lib_rect: Rect2 = review._library.get_global_rect()
		var scroll_rect: Rect2 = review._scroll.get_global_rect()
		check(scroll_rect.encloses(lib_rect) and vp_rect.encloses(lib_rect), "review library: container reachable by scrolling at " + tag)
		for idx in [0, review._links.get_child_count() - 1]:
			var entry: Control = review._links.get_child(idx)
			review._library.ensure_control_visible(entry)
			await process_frame
			var er: Rect2 = entry.get_global_rect()
			check(lib_rect.encloses(er) and scroll_rect.encloses(er) and vp_rect.encloses(er), "review library: entry %d reachable at %s" % [idx, tag])
		check(vp_rect.encloses(dock._intent_toggle.note.get_global_rect()) and vp_rect.encloses(dock._intent_toggle.apply.get_global_rect()), "review library: Note/Apply stay reachable at " + tag)
		review._library.scroll_vertical = 0
		review._scroll.scroll_vertical = 0
	dock.queue_free()
	await process_frame


func _test_click_point_and_old_adapter() -> void:
	var dir := _tmp_dir("click_point")
	var on: Node = AutoloadScript.new()
	on.dock_state_store = DockState.new(dir)
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	on.set_team_id("sample")
	on.grab_fn = func() -> Image: return null
	var mock := MockTransport.new()
	on._client = ReportClient.new(mock)

	# 1. Click point passed through exactly to describe_node_at and matches telemetry.clickedPoint
	var click_adapter := ClickPointAdapter.new()
	on.register_adapter(click_adapter)
	var target := _add_control(root, Vector2(10, 10), Vector2(200, 200))
	target.name = "MultiCanvas"
	var pt := Vector2(73.25, 114.5)
	mock.queue = [{"ok": true, "status": 200, "data": {"ok": true, "cardId": "idea-901"}, "error": ""}]
	on.start_capture()
	await process_frame
	on._overlay.pick_done.emit(true, pt)
	for i in 3:
		await process_frame
	on._overlay.note_done.emit(true, "clicked tile")
	await process_frame
	await process_frame
	check(click_adapter.calls.size() == 1 and click_adapter.calls[0]["method"] == "describe_node_at" and click_adapter.calls[0]["point"] == pt, "click-point: describe_node_at receives exact root-viewport Vector2")
	var tel1: Dictionary = mock.calls[0]["body"]["telemetry"] if mock.calls.size() >= 1 else {}
	check(tel1.get("clickedPoint") == {"x": pt.x, "y": pt.y} and tel1.get("cursorNode") == "at:MultiCanvas@73.25,114.5", "click-point: clickedPoint and cursorNode match")

	# 2. Direct no-point path calls describe_node, not describe_node_at
	click_adapter.calls.clear()
	var desc_no_pt: String = on._describe_node(target, null)
	check(desc_no_pt == "no-point:MultiCanvas" and click_adapter.calls.size() == 1 and click_adapter.calls[0]["method"] == "describe_node", "click-point: no-point calls describe_node")

	# 3. Enter without pointing (Vector2(-1, -1)) omits clickedPoint/cursorNode and skips adapter
	click_adapter.calls.clear()
	mock.queue = [{"ok": true, "status": 200, "data": {"ok": true, "cardId": "idea-902"}, "error": ""}]
	on.start_capture()
	await process_frame
	on._overlay.pick_done.emit(true, Vector2(-1, -1))
	for i in 3:
		await process_frame
	on._overlay.note_done.emit(true, "no point note")
	await process_frame
	await process_frame
	check(click_adapter.calls.is_empty(), "click-point: Enter without pointing does not call describe_node_at/describe_node")
	var tel2: Dictionary = mock.calls[1]["body"]["telemetry"] if mock.calls.size() >= 2 else {}
	check(not tel2.has("clickedPoint") and not tel2.has("cursorNode"), "click-point: Enter without pointing omits clickedPoint and cursorNode")

	# 4. Old-style adapter overrides only old signatures: works unmodified for both click point and view fallback
	var old_adapter := OldStyleAdapter.new()
	on.register_adapter(old_adapter)
	check(old_adapter.describe_node_at(target, pt) == "old:MultiCanvas" and old_adapter.described == ["MultiCanvas"], "old-adapter: default describe_node_at delegates to describe_node")
	mock.queue = [{"ok": true, "status": 200, "data": {"ok": true, "cardId": "idea-903"}, "error": ""}]
	on.start_capture()
	await process_frame
	on._overlay.pick_done.emit(true, pt)
	for i in 3:
		await process_frame
	on._overlay.note_done.emit(true, "old adapter click")
	await process_frame
	await process_frame
	var tel3: Dictionary = mock.calls[2]["body"]["telemetry"] if mock.calls.size() >= 3 else {}
	check(tel3.get("cursorNode") == "old:MultiCanvas", "old-adapter: capture flow gets old describe_node result")
	var old_view_msg: String = await on._jump({"view": "settings"}, on._team_generation)
	check(old_view_msg == "This game could not open that screen.", "old-adapter: default open_review_view returns false with plain message")

	target.free()
	on.queue_free()
	await process_frame
	DirAccess.remove_absolute(dir.path_join("state_sample.json"))
	DirAccess.remove_absolute(dir)


func _test_review_views() -> void:
	var dir := _tmp_dir("review_views")
	var on: Node = AutoloadScript.new()
	on.dock_state_store = DockState.new(dir)
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	on.set_team_id("sample")
	var shell := Node.new()
	shell.name = "ShellScene"
	root.add_child(shell)
	current_scene = shell
	var shell_id := shell.get_instance_id()

	# 1. Invalid reach shapes rejected in _jump directly
	var a := ViewTestAdapter.new()
	on.register_adapter(a)
	for bad_reach: Dictionary in [
		{},
		{"scene": "res://sample/main.tscn", "view": "hub"},
		{"view": ""},
		{"view": "   "},
		{"view": 42},
	]:
		var bad_msg: String = await on._jump(bad_reach, on._team_generation)
		check(bad_msg == "Invalid encounter setup.", "view-jump: rejects %s" % str(bad_reach))
	check(a.events.is_empty(), "view-jump: invalid reach never calls adapter")

	# 2. Sync view succeeds, keeps current_scene exact same instance, runs seed then cheat
	a.events.clear()
	a.open_result = true
	a.seed_result = true
	a.cheat_result = {"ok": true}
	var msg_ok: String = await on._jump({"view": "inventory", "seed": "seed-9", "cheat": {"id": "fill", "args": [3]}}, on._team_generation)
	check(msg_ok == "Encounter ready." and current_scene == shell and current_scene.get_instance_id() == shell_id, "view-jump: sync view ready with same scene instance")
	check(a.events == ["open:inventory", "seed:seed-9", "cheat:fill:[3]"], "view-jump: order is open -> seed -> cheat (%s)" % str(a.events))

	# 3. View refused returns plain message and skips seed/cheat
	a.events.clear()
	a.open_result = false
	var msg_refused: String = await on._jump({"view": "locked", "seed": "s", "cheat": {"id": "x"}}, on._team_generation)
	check(msg_refused == "This game could not open that screen." and a.events == ["open:locked"], "view-jump: refused view skips seed/cheat")

	# 4. Async coroutine view waits and runs seed + cheat
	a.events.clear()
	a.open_result = true
	a.async_mode = true
	var msg_async: String = await on._jump({"view": "market", "seed": "s2", "cheat": {"id": "stock", "args": []}}, on._team_generation)
	a.async_mode = false
	check(msg_async == "Encounter ready." and current_scene == shell and a.events == ["open:market", "seed:s2", "cheat:stock:[]"], "view-jump: async coroutine view works")

	# 5. Seed failure and cheat error
	a.events.clear()
	a.seed_result = false
	var msg_seed_fail: String = await on._jump({"view": "market", "seed": "bad", "cheat": {"id": "stock"}}, on._team_generation)
	check(msg_seed_fail == "Could not apply encounter seed." and a.events == ["open:market", "seed:bad"], "view-jump: seed failure stops before cheat")
	a.seed_result = true
	a.events.clear()
	a.cheat_result = {"error": "boom"}
	var msg_cheat_fail: String = await on._jump({"view": "market", "cheat": {"id": "stock"}}, on._team_generation)
	check(msg_cheat_fail == "Cheat failed: boom", "view-jump: cheat error reported")
	a.cheat_result = {"ok": true}

	# 6. Adapter swapped while waiting
	var waiter1 := ViewTestAdapter.new()
	waiter1.wait_for_gate = true
	on.register_adapter(waiter1)
	on._review_action("jump", {"id": "v1", "label": "V1", "reach": {"view": "hang", "seed": "s", "cheat": {"id": "c"}}})
	await process_frame
	check(on._review_busy == true, "view-jump: _review_busy held while waiting")
	on.register_adapter(ViewTestAdapter.new())
	waiter1.gate_opened.emit()
	await process_frame
	await process_frame
	check(not on._review_busy and on._dock.review._receipt.text == "Encounter changed during jump.", "view-jump: adapter swap aborts and releases _review_busy")
	check(waiter1.events == ["open:hang"], "view-jump: adapter swap skips seed/cheat")

	# 7. Adapter cleared (null) while waiting
	var waiter2 := ViewTestAdapter.new()
	waiter2.wait_for_gate = true
	on.register_adapter(waiter2)
	on._review_action("jump", {"id": "v2", "label": "V2", "reach": {"view": "hang2"}})
	await process_frame
	on.register_adapter(null)
	waiter2.gate_opened.emit()
	await process_frame
	await process_frame
	check(not on._review_busy and on._dock.review._receipt.text == "Encounter changed during jump.", "view-jump: adapter cleared aborts and releases _review_busy")

	# 8. Team changed while waiting
	var waiter3 := ViewTestAdapter.new()
	waiter3.wait_for_gate = true
	on.register_adapter(waiter3)
	on._review_action("jump", {"id": "v3", "label": "V3", "reach": {"view": "hang3", "seed": "s"}})
	await process_frame
	on.set_team_id("other")
	waiter3.gate_opened.emit()
	await process_frame
	await process_frame
	check(not on._review_busy and waiter3.events == ["open:hang3"], "view-jump: team change aborts, skips seed, releases _review_busy")

	# 9. current_scene replaced while waiting (and freed)
	var waiter4 := ViewTestAdapter.new()
	waiter4.wait_for_gate = true
	on.register_adapter(waiter4)
	var replacement := Node.new()
	replacement.name = "Replacement"
	root.add_child(replacement)
	on._review_action("jump", {"id": "v4", "label": "V4", "reach": {"view": "hang4", "seed": "s"}})
	await process_frame
	current_scene = replacement
	shell.free()
	waiter4.gate_opened.emit()
	await process_frame
	await process_frame
	check(not on._review_busy and on._dock.review._receipt.text == "Encounter changed during jump." and waiter4.events == ["open:hang4"], "view-jump: replaced/freed current_scene aborts cleanly")

	# Cleanup
	if is_instance_valid(replacement):
		current_scene = null
		replacement.queue_free()
	on.queue_free()
	await process_frame
	for team in ["sample", "other"]:
		DirAccess.remove_absolute(dir.path_join("state_%s.json" % team))
	DirAccess.remove_absolute(dir)


class _WaitFlag extends RefCounted:
	var expired := false
	func mark() -> void:
		expired = true


func _wait_until_or_limit(pred: Callable, limit_sec: float) -> bool:
	var flag := _WaitFlag.new()
	var timer := create_timer(limit_sec, true, false, true)
	timer.timeout.connect(flag.mark, CONNECT_ONE_SHOT)
	while not pred.call() and not flag.expired:
		await process_frame
	if is_instance_valid(timer) and timer.timeout.is_connected(flag.mark):
		timer.timeout.disconnect(flag.mark)
	return bool(pred.call())


func _test_review_jump_timeout() -> void:
	var dir := _tmp_dir("review_jump_timeout")
	var on: Node = AutoloadScript.new()
	on.dock_state_store = DockState.new(dir)
	on.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	root.add_child(on)
	await process_frame
	on.set_team_id("sample")
	check(AutoloadScript.REVIEW_JUMP_TIMEOUT_SEC == 10.0 and on.review_jump_timeout_sec == 10.0, "review-timeout: default limit is 10s real time")
	on.review_jump_timeout_sec = 0.15

	var shell := Node.new()
	shell.name = "TimeoutShell"
	root.add_child(shell)
	current_scene = shell

	# 1. View that never returns unlocks and shows the plain message
	var hang_view := ViewTestAdapter.new()
	hang_view.wait_for_gate = true
	on.register_adapter(hang_view)
	on._review_action("jump", {"id": "t1", "label": "T1", "reach": {"view": "never", "seed": "s1", "cheat": {"id": "c1"}}})
	await process_frame
	check(on._review_busy == true, "review-timeout: view locks while waiting")
	var view_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.6)
	check(view_done and not on._review_busy and on._dock.review._receipt.text == "That screen did not finish opening. Try again." and hang_view.events == ["open:never"], "review-timeout: hung view unlocks, shows message, skips seed/cheat")

	# 2. Scene change that never arrives unlocks and shows the plain message; late scene_changed does nothing
	var scene_adapter := ViewTestAdapter.new()
	on.register_adapter(scene_adapter)
	on.change_scene_fn = func(_path: String) -> Error: return OK
	on._review_action("jump", {"id": "t2", "label": "T2", "reach": {"scene": "res://sample/main.tscn", "seed": "s2", "cheat": {"id": "c2"}}})
	await process_frame
	check(on._review_busy == true, "review-timeout: scene locks while waiting")
	var scene_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.6)
	check(scene_done and not on._review_busy and on._dock.review._receipt.text == "That screen did not finish opening. Try again." and scene_adapter.events.is_empty(), "review-timeout: hung scene unlocks, shows message, skips seed/cheat")
	scene_changed.emit()
	await process_frame
	await process_frame
	check(not on._review_busy and on._dock.review._receipt.text == "That screen did not finish opening. Try again." and scene_adapter.events.is_empty(), "review-timeout: late scene_changed has no effect")
	on.change_scene_fn = Callable()

	# 3. Late view return after timeout has no effect, including while a second jump is in progress
	var late_view := ViewTestAdapter.new()
	late_view.wait_for_gate = true
	on.register_adapter(late_view)
	on._review_action("jump", {"id": "t3", "label": "T3", "reach": {"view": "late1", "seed": "bad-seed", "cheat": {"id": "bad-cheat"}}})
	var late_timeout: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.6)
	check(late_timeout and late_view.events == ["open:late1"], "review-timeout: first jump times out before late return")
	var second_view := ViewTestAdapter.new()
	second_view.wait_for_gate = true
	on.register_adapter(second_view)
	on._review_action("jump", {"id": "t4", "label": "T4", "reach": {"view": "second", "seed": "good-seed", "cheat": {"id": "good-cheat"}}})
	await process_frame
	var second_locked: bool = on._review_busy
	late_view.gate_opened.emit()
	await process_frame
	await process_frame
	check(late_timeout and second_locked and on._review_busy and late_view.events == ["open:late1"] and second_view.events == ["open:second"] and on._dock.review._receipt.text == "That screen did not finish opening. Try again.", "review-timeout: late return during second jump has no effect")
	second_view.gate_opened.emit()
	var second_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.6)
	check(second_done and not on._review_busy and on._dock.review._receipt.text == "Encounter ready." and second_view.events == ["open:second", "seed:good-seed", "cheat:good-cheat:[]"] and late_view.events == ["open:late1"], "review-timeout: second jump finishes cleanly after late first return")

	# 4. A good jump (view and scene) works straight after a timeout
	var hang_again := ViewTestAdapter.new()
	hang_again.wait_for_gate = true
	on.register_adapter(hang_again)
	on._review_action("jump", {"id": "t5", "label": "T5", "reach": {"view": "never2"}})
	var t5_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.6)
	var good_view := ViewTestAdapter.new()
	on.register_adapter(good_view)
	on._review_action("jump", {"id": "t6", "label": "T6", "reach": {"view": "ok-after", "seed": "s6", "cheat": {"id": "c6"}}})
	var t6_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.6)
	check(t5_done and t6_done and on._dock.review._receipt.text == "Encounter ready." and good_view.events == ["open:ok-after", "seed:s6", "cheat:c6:[]"], "review-timeout: good view jump works straight after timeout")

	on.change_scene_fn = func(_path: String) -> Error: return OK
	on._review_action("jump", {"id": "t7", "label": "T7", "reach": {"scene": "res://sample/main.tscn"}})
	var t7_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.6)
	on.change_scene_fn = Callable()
	on._review_action("jump", {"id": "t8", "label": "T8", "reach": {"scene": "res://sample/main.tscn", "seed": "s8"}})
	var t8_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.8)
	check(t7_done and t8_done and on._dock.review._receipt.text == "Encounter ready." and is_instance_valid(current_scene) and current_scene.scene_file_path == "res://sample/main.tscn" and good_view.events.has("seed:s8"), "review-timeout: good scene jump works straight after timeout")

	# 5. Paused tree and time_scale == 0 still time out in real time (both view and scene)
	var prev_paused := paused
	var prev_scale := Engine.time_scale
	paused = true
	Engine.time_scale = 0.0
	var paused_view := ViewTestAdapter.new()
	paused_view.wait_for_gate = true
	on.register_adapter(paused_view)
	on._review_action("jump", {"id": "t9", "label": "T9", "reach": {"view": "paused-view", "seed": "s9"}})
	var paused_view_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.8)
	check(paused_view_done and not on._review_busy and on._dock.review._receipt.text == "That screen did not finish opening. Try again." and paused_view.events == ["open:paused-view"], "review-timeout: paused tree and time_scale=0 still unlock hung view")

	on.change_scene_fn = func(_path: String) -> Error: return OK
	on._review_action("jump", {"id": "t10", "label": "T10", "reach": {"scene": "res://sample/main.tscn", "seed": "s10"}})
	var paused_scene_done: bool = await _wait_until_or_limit(func() -> bool: return not on._review_busy, 0.8)
	on.change_scene_fn = Callable()
	paused = prev_paused
	Engine.time_scale = prev_scale
	check(paused_scene_done and not on._review_busy and on._dock.review._receipt.text == "That screen did not finish opening. Try again." and paused_view.events == ["open:paused-view"], "review-timeout: paused tree and time_scale=0 still unlock hung scene")

	# 6. Freed dock or addon node during a hung jump produces no errors on timeout or late return
	var on2: Node = AutoloadScript.new()
	on2.dock_state_store = DockState.new(dir)
	on2.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	on2.review_jump_timeout_sec = 0.15
	root.add_child(on2)
	await process_frame
	var free_view1 := ViewTestAdapter.new()
	free_view1.wait_for_gate = true
	on2.register_adapter(free_view1)
	on2._review_action("jump", {"id": "t11", "label": "T11", "reach": {"view": "freed-dock", "seed": "s11"}})
	await process_frame
	on2._dock.free()
	var freed_dock_done: bool = await _wait_until_or_limit(func() -> bool: return not on2._review_busy, 0.6)
	free_view1.gate_opened.emit()
	await process_frame
	check(freed_dock_done and free_view1.events == ["open:freed-dock"], "review-timeout: freed dock during hung jump unlocks cleanly")
	on2.queue_free()
	await process_frame

	var on3: Node = AutoloadScript.new()
	on3.dock_state_store = DockState.new(dir)
	on3.feature_probe = func(f: String) -> bool: return f == "vs_playtest"
	on3.review_jump_timeout_sec = 0.15
	root.add_child(on3)
	await process_frame
	var free_view2 := ViewTestAdapter.new()
	free_view2.wait_for_gate = true
	on3.register_adapter(free_view2)
	on3._review_action("jump", {"id": "t12", "label": "T12", "reach": {"view": "freed-addon", "seed": "s12"}})
	await process_frame
	on3.free()
	await create_timer(0.25, true, false, true).timeout
	free_view2.gate_opened.emit()
	await process_frame
	check(free_view2.events == ["open:freed-addon"], "review-timeout: freed addon during hung jump ignores late return")

	# Release still-waiting gates so coroutines finish cleanly before quitting
	hang_view.gate_opened.emit()
	hang_again.gate_opened.emit()
	paused_view.gate_opened.emit()
	await process_frame
	if is_instance_valid(current_scene):
		current_scene.queue_free()
		current_scene = null
	on.queue_free()
	await process_frame
	DirAccess.remove_absolute(dir.path_join("state_sample.json"))
	DirAccess.remove_absolute(dir)
