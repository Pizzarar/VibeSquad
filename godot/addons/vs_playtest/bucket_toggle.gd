extends HFlowContainer
## Riff-and-Return bucket choice (keep | change | next), shared by the dock and the F3 composer.
## Same pattern as intent_toggle.gd: native pressed state, visible label, one ButtonGroup.

signal selected(bucket: String)

const BUCKETS: Array[String] = ["keep", "change", "next"]
const DEFAULT := "change"

var buttons := {}


func _init() -> void:
	size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var group := ButtonGroup.new()
	var label := Label.new()
	label.text = "Bucket:"
	add_child(label)
	for b: String in BUCKETS:
		var button := Button.new()
		button.toggle_mode = true
		button.button_group = group
		button.text = b.capitalize()
		button.tooltip_text = "File this note as: %s" % b
		button.pressed.connect(selected.emit.bind(b))
		buttons[b] = button
		add_child(button)


static func normalize(bucket: Variant) -> String:
	return bucket if bucket is String and BUCKETS.has(bucket) else DEFAULT


func display(bucket: String) -> void:
	bucket = normalize(bucket)
	for b: String in BUCKETS:
		var button: Button = buttons[b]
		button.set_pressed_no_signal(b == bucket)
		button.text = ("✓ " if b == bucket else "") + b.capitalize()
