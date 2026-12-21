-- Aseprite batch: --script-param root=<repo> --script-param out=<existing PNG directory>
-- Optional --script-param icons=home,decide,try limits a review batch.
local root = assert(app.params.root)
local out = assert(app.params.out)
local source = root .. "/art/ui/station-icons/"
local art = dofile(source .. "pixels.lua")
local themes = { "dark", "light" }
local colors = { o = 5, k = 15, w = 4, t = 7, v = 8, p = 9, c = 10,
                 a = 11, g = 12, b = 13, h = 4 }
local selected = {}
for name in (app.params.icons or ""):gmatch("[^,]+") do selected[name] = true end

local function palette(theme)
  local p = Palette{ fromFile = root .. "/art/palette/pc98-" .. theme .. ".gpl" }
  local rgba = {}
  for char, i in pairs(colors) do
    if (char == "o" or char == "h") and theme == "light" then i = colors.k end
    local col = p:getColor(i)
    rgba[char] = app.pixelColor.rgba(col.red, col.green, col.blue, 255)
  end
  return rgba
end

local function paint(rows, size, rgba)
  local img = Image(size, size, ColorMode.RGB)
  local y = 0
  for row in rows:gmatch("[^\n]+") do
    assert(#row == size, "Unexpected row width: " .. row)
    for x = 1, size do
      local char = row:sub(x, x)
      if char ~= "." then img:drawPixel(x - 1, y, assert(rgba[char], char)) end
    end
    y = y + 1
  end
  assert(y == size, "Unexpected row count")
  return img
end

for name, sizes in pairs(art) do
  if not next(selected) or selected[name] then
    for _, size in ipairs({ 16, 20 }) do
      local sprite = Sprite(size, size, ColorMode.RGB)
      sprite.layers[1].name = "Dark"
      for _, theme in ipairs(themes) do
        local img = paint(sizes[size], size, palette(theme))
        local stem = out .. "/" .. name .. "-" .. theme .. "-" .. size
        img:saveAs(stem .. ".png")
        local doubled = img:clone()
        doubled:resize(size * 2, size * 2)
        doubled:saveAs(stem .. "@2x.png")
        if theme == "dark" then
          sprite.cels[1].image = img
        else
          local layer = sprite:newLayer()
          layer.name = "Light"
          sprite:newCel(layer, 1, img)
          layer.isVisible = false
        end
      end
      sprite:saveAs(source .. name .. "-" .. size .. ".aseprite")
      sprite:close()
    end
    print("Exported " .. name)
  end
end
