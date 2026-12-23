-- U7 K1 mascot build (Aseprite batch). Same pipeline as art/ui/main-marker/build.lua: ASCII fill + 1px INK
-- outline on the P0 dark palette, light = pure palette swap. Sources and rules live in mascots.lua.
--   aseprite -b --script-param root=<repo> --script art/ui/shell-v2/mascots/build.lua
-- Writes art/ui/shell-v2/mascots/<name>.aseprite and public/ui/shell-v2/mascot-<name>-<theme>{,@2x}.png,
-- identical to render.py's output (render.py is the no-Aseprite path; keep both in step).
local root = app.params.root
local dir = root.."/art/ui/shell-v2/mascots"
local out = root.."/public/ui/shell-v2"
local L = dofile(root.."/art/cast/hypno/lib.lua")
local M = dofile(dir.."/mascots.lua")
local N = 20
local pal = { dark = Palette{ fromFile = root.."/art/palette/pc98-dark.gpl" },
              light = Palette{ fromFile = root.."/art/palette/pc98-light.gpl" } }

local function paint(spr, layer, frame, grid)
  local rows = {}
  for row in grid:gmatch("[^\n]+") do rows[#rows + 1] = row end
  assert(#rows == N, "grid must be 20 rows")
  local A = L.canvas(spr, layer, frame)
  local function at(x, y) return (x >= 0 and y >= 0 and x < N and y < N) and rows[y + 1]:sub(x + 1, x + 1) or "." end
  local function grows(x, y) local c = at(x, y); return M.KEY[c] ~= nil and not M.THIN[c] end
  for y = 0, N - 1 do
    assert(#rows[y + 1] == N, "grid must be 20 wide")
    for x = 0, N - 1 do
      local c = at(x, y)
      if M.KEY[c] then A.px(x, y, M.KEY[c])
      elseif c == "." and (grows(x + 1, y) or grows(x - 1, y) or grows(x, y + 1) or grows(x, y - 1)) then A.px(x, y, L.INK) end
    end
  end
  A.commit()
end

local function export(flats, name)
  for _, th in ipairs({ "dark", "light" }) do
    for s = 1, 2 do
      local o = Image(N * s * #flats, N * s, ColorMode.RGB); o:clear(0)
      for f, im in ipairs(flats) do
        for y = 0, N * s - 1 do for x = 0, N * s - 1 do
          local i = im:getPixel(x // s, y // s)
          if i ~= 0 then
            local c = pal[th]:getColor(i)
            o:drawPixel((f - 1) * N * s + x, y, app.pixelColor.rgba(c.red, c.green, c.blue, 255))
          end
        end end
      end
      o:saveAs(out.."/mascot-"..name.."-"..th..(s == 2 and "@2x" or "")..".png")
    end
  end
end

local names = {}
for _, r in ipairs(M.ROLES) do names[#names + 1] = r end
for _, o in ipairs(M.OVERLAYS) do names[#names + 1] = "overlay-"..o end
for _, name in ipairs(names) do
  local frames = M.FRAMES[name] or { name }
  local spr = L.new(N, N, pal.dark)
  local layer = L.layer(spr, "art")
  for i, key in ipairs(frames) do
    if i > 1 then spr:newEmptyFrame() end
    spr.frames[i].duration = 1.0
    paint(spr, layer, spr.frames[i], M[key])
  end
  spr:saveAs(dir.."/"..name..".aseprite")
  local flats = {}
  for i = 1, #frames do
    local im = Image(N, N, ColorMode.INDEXED); im:clear(0)
    im:drawSprite(spr, i)
    flats[i] = im
  end
  spr:close()
  export({ flats[1] }, name)
  if #flats > 1 then export(flats, name.."-anim") end
end
print("ok")
