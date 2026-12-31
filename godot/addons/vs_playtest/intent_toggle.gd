extends HFlowContainer
## One choice shared by the dock and the capture composer.

signal selected(mode: String)

var note := Button.new()
var apply := Button.new()
var _effect := Label.new()


func _init() -> void:
	size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var group := ButtonGroup.new()
	for button: Button in [note, apply]:
		button.toggle_mode = true
		button.button_group = group
		button.tooltip_text = "Switch report mode (Tab during capture)"
		button.pressed.connect(selected.emit.bind("note" if button == note else "apply"))
		add_child(button)
	add_child(_effect)


func display(mode: String, color: Color) -> void:
	var inert := mode == "note"
	var active := note if inert else apply
	active.button_pressed = true
	note.text = "✓ Note" if inert else "Note"
	apply.text = "Apply" if inert else "✓ Apply"
	note.modulate = color if inert else Color.WHITE
	apply.modulate = Color.WHITE if inert else color
	_effect.text = "Saved only" if inert else "Sends to agent"
