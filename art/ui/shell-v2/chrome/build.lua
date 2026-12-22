-- Turns pixels/*.txt (slot grids from paint.py) into indexed <name>.aseprite sources on the P0 dark palette.
-- NOT RUN YET: written 2026-12-22 while the Aseprite box (mediapp) was off the network.
--   aseprite -b --script-param root=<repo> --script art/ui/shell-v2/chrome/build.lua
-- Index = P0 slot and 0 is transparent (same rule as art/cast/hypno/lib.lua), so no grid may use slot 0;
-- export.py enforces that. The public PNGs come from export.py, not from here.
local dir = app.params.root .. "/art/ui/shell-v2/chrome/"
local pal = Palette{ fromFile = app.params.root .. "/art/palette/pc98-dark.gpl" }

for _, file in ipairs(app.fs.listFiles(dir .. "pixels")) do
  if app.fs.fileExtension(file) == "txt" then
    local frames, cur = { {} }, 1
    for line in io.lines(dir .. "pixels/" .. file) do
      line = line:gsub("\r$", "")
      if line == "" then cur = cur + 1; frames[cur] = {} else table.insert(frames[cur], line) end
    end
    local w, h = #frames[1][1], #frames[1]
    local spr = Sprite(w, h, ColorMode.INDEXED)
    spr:setPalette(pal)
    spr.transparentColor = 0
    spr.layers[1].name = "art"
    for i, rows in ipairs(frames) do
      if i > 1 then spr:newEmptyFrame() end
      local img = Image(w, h, ColorMode.INDEXED)
      img:clear(0)
      for y, row in ipairs(rows) do
        for x = 1, w do
          local slot = tonumber(row:sub(x, x), 16)
          if slot then img:drawPixel(x - 1, y - 1, slot) end
        end
      end
      spr:newCel(spr.layers[1], i, img, Point(0, 0))
      spr.frames[i].duration = 1 / 3
    end
    spr:saveAs(dir .. app.fs.fileTitle(file) .. ".aseprite")
    spr:close()
  end
end
print("ok")
