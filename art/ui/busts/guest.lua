-- GB1 Guest busts: palette-swappable 64x64 Hypnospace visitor base + per-family colourways.
-- B13e canon hand (art/cast/hypno/lib.lua, P0 palettes art/palette/pc98-{dark,light}.gpl):
--   - 1px INK outline per layer, flat P0 fills, googly lopsided MARBLE eyes.
--   - Visitor read: wide-brim bucket hat, prominent V-lanyard + clip-on VISITOR ID badge,
--     and a slightly see-through phased outer shoulder/brim edge (layer opacity in RGBA export).
--   - Each family = colourway + exactly one light surreal oddity (SPEC flavour a), zero logos.
-- Invoked from art/ui/busts/build.lua (extended, not forked).
local G = {}
local K, V, P, CO, A, S, M, T, MI, LN = 15, 8, 9, 10, 11, 14, 4, 7, 12, 3
local N = 64

-- lopsided wobble tables (matching art/cast/hypno/bust.lua hand)
local WOB_L = {0,0,-1,0,0,1,0,0,0,-1,0,0,1,0,0,0,0,-1,0}
local WOB_R = {0,1,0,0,0,0,1,1,0,0,0,-1,0,0,1,0,0,0,0}

-- Per-family colourways (P0 slots that hold value in both dark and light palettes)
local FAMILIES = {
  {
    id = "guest-claude",
    coat = CO,      -- CORAL visitor jacket
    accent = A,     -- AMBER lapels & hatband
    hat = CO,       -- CORAL bucket hat
    lanyard = T,    -- TEAL lanyard strap + badge header
    hairHi = V,     -- VIOLET hair shine
    oddity = "clock", -- SPEC flavour a: melting pocket clock on left hat brim
  },
  {
    id = "guest-other",
    coat = MI,      -- MINT visitor jacket (generic fallback)
    accent = V,     -- VIOLET lapels & hat crown/brim
    hat = V,        -- VIOLET bucket hat
    hatBand = MI,   -- MINT hatband
    lanyard = P,    -- PINK lanyard strap + badge header
    hairHi = T,     -- TEAL hair shine
    oddity = "eye", -- SPEC flavour a: floating third eye beside right hat brim
  },
}

-- Draw the shared Hypnospace visitor base using colourway `cfg`
local function drawBase(L, C, cfg)
  local bandCol = cfg.hatBand or cfg.accent

  -- 1. Phased see-through outer edge (layer opacity set on export -> slightly see-through rim)
  local pe = C.phase_edge
  -- outer left/right shoulder fade wings (x=3..11 and x=52..60)
  pe.poly({3,64, 4,56, 7,51, 12,48, 12,64}, cfg.coat)
  pe.poly({60,64, 59,56, 56,51, 51,48, 51,64}, cfg.coat)
  pe.outline(K)
  -- clear inner overlap so phase_edge only extends outside the solid torso
  for y=46,63 do for x=11,52 do pe.img:drawPixel(x, y, 0) end end
  -- checkerboard dissolve on the very outermost 2px of the shoulders so it feathers softly
  for y=50,63 do
    for _, x in ipairs({3, 4, 5, 58, 59, 60}) do
      if (x + y) % 2 == 0 then pe.img:drawPixel(x, y, 0) end
    end
  end
  -- subtle translucent echo tips on the outer hat brim edges + tiny drifting motes
  pe.rect(7, 19, 3, 2, cfg.hat); pe.px(6, 20, K)
  pe.rect(54, 19, 3, 2, cfg.hat); pe.px(57, 20, K)
  pe.px(3, 47, cfg.coat); pe.px(60, 48, cfg.coat)
  pe.px(5, 43, cfg.accent); pe.px(58, 44, cfg.accent)

  -- 2. Solid visitor body (shoulders + open shirt V + accent lapels)
  local b = C.body
  b.poly({9,64, 10,52, 16,46, 48,46, 54,52, 55,64}, cfg.coat)
  -- undershirt V
  b.poly({24,46, 40,46, 32,57}, M)
  -- collar lapels
  b.poly({18,46, 24,46, 28,54, 22,55}, cfg.accent)
  b.poly({46,46, 40,46, 36,54, 42,55}, cfg.accent)
  b.outline(K)
  -- lapel inner creases + shoulder seam details
  b.line(24, 46, 31, 56, K); b.line(40, 46, 33, 56, K)
  b.line(22, 55, 28, 54, K); b.line(42, 55, 36, 54, K)
  b.line(18, 47, 22, 55, K); b.line(46, 47, 42, 55, K)
  b.line(15, 51, 14, 63, K); b.line(49, 51, 50, 63, K)
  -- subtle dashed break on outermost vertical INK edge to blend into phase_edge
  for y=52,63,3 do
    if b.get(9, y) == K then b.px(9, y, cfg.coat) end
    if b.get(54, y) == K then b.px(54, y, cfg.coat) end
    if b.get(8, y) == K then b.img:drawPixel(8, y, 0) end
    if b.get(55, y) == K then b.img:drawPixel(55, y, 0) end
  end
  -- neck
  b.rect(28, 42, 8, 5, S); b.vline(27, 42, 4, K); b.vline(36, 42, 4, K)

  -- 3. Head + ears (canon H0 wobbled ellipse)
  local h = C.head
  h.ellipse(32, 30, 12.6, 12.6, S, WOB_L, WOB_R)
  h.ellipse(18.5, 32, 2.3, 3.2, S)
  h.ellipse(45.5, 32, 2.3, 3.2, S)
  h.outline(K)

  -- 4. Short neat hair peeking under the bucket hat beside ears
  local hr = C.hair
  hr.poly({18,22, 22,22, 21,30, 18,29}, K)
  hr.poly({46,22, 42,22, 43,30, 46,29}, K)
  hr.px(19, 24, cfg.hairHi); hr.px(19, 25, cfg.hairHi)
  hr.px(44, 24, cfg.hairHi); hr.px(44, 25, cfg.hairHi)

  -- 5. Face (canon H0 googly lopsided MARBLE eyes, coral blush, friendly visitor smile)
  local f = C.face
  f.ellipse(26, 31, 3.3, 4.1, M)
  f.ellipse(37, 30, 4.2, 4.9, M)
  f.outline(K)
  -- pupils + catchlights
  f.rect(25, 30, 2, 3, K); f.px(25, 30, M)
  f.rect(36, 29, 2, 3, K); f.px(36, 29, M)
  -- brows (slightly raised, curious visitor look)
  f.line(22, 25, 28, 24, K)
  f.line(34, 23, 40, 24, K)
  -- coral blush + 2px off-centre nose
  f.rect(20, 36, 3, 2, CO); f.rect(41, 36, 3, 2, CO)
  f.px(32, 35, CO); f.px(33, 36, CO)
  -- polite lopsided smile
  f.line(27, 39, 29, 41, K); f.hline(30, 41, 4, K); f.line(34, 41, 37, 38, K)
  f.px(31, 42, P); f.px(32, 42, P)

  -- 6. Wide-brim bucket hat (distinct silhouette at 22/48/64px)
  local ht = C.hat
  -- trapezoid crown
  ht.poly({21,17, 23,7, 27,5, 37,5, 41,7, 43,17}, cfg.hat)
  -- crisp hatband
  ht.rect(20, 14, 24, 3, bandCol)
  -- wide sloped brim
  ht.poly({10,21, 14,17, 50,17, 54,21, 48,22, 32,21, 16,22}, cfg.hat)
  ht.outline(K)
  -- hatband border lines + brim crease + crown highlight
  ht.hline(21, 13, 22, K); ht.hline(20, 17, 24, K)
  ht.hline(27, 7, 5, M); ht.px(34, 7, M)
  ht.hline(14, 19, 6, M) -- subtle brim glint

  -- 7. Clip-on VISITOR lanyard badge (prominent, crisp even at 22px)
  local bg = C.badge
  -- V-lanyard strap from collar to clip
  for o=0,1 do
    bg.line(25 + o, 46, 31 + o, 51, cfg.lanyard)
    bg.line(38 - o, 46, 32 - o, 51, cfg.lanyard)
  end
  -- clip
  bg.rect(30, 50, 4, 2, M)
  -- badge body (18x10 interior at x=23..40, y=52..61)
  bg.rect(23, 52, 18, 10, M)
  bg.rect(23, 52, 18, 3, cfg.lanyard) -- bright VISITOR top header bar
  bg.outline(K)
  -- crisp separator under header + micro-text dots on header ("VISITOR" read)
  bg.hline(23, 55, 18, K)
  for _, x in ipairs({25, 27, 29, 31, 33, 35, 37, 38}) do bg.px(x, 53, M) end
  -- mini photo box on left of badge
  bg.rect(24, 56, 5, 5, cfg.accent)
  bg.px(26, 57, K); bg.hline(25, 59, 3, K) -- tiny silhouette in photo
  -- two crisp ID lines on right of badge
  bg.hline(31, 57, 8, K)
  bg.hline(31, 59, 6, K)
end

-- Draw the single light surreal oddity for each family (SPEC flavour a)
local function drawOddity(L, C, kind)
  local od = C.oddity
  if kind == "clock" then
    -- Melting pocket-clock draped gently over the left hat brim (no starburst/logo shapes)
    od.rect(11, 13, 3, 2, A)                        -- top winder knob
    od.ellipse(12, 19, 4.3, 4.3, A)                 -- AMBER outer bezel
    od.poly({9,21, 15,21, 14,25, 12,28, 10,25}, A)  -- soft melting drip down brim
    od.outline(K)
    od.ellipse(12, 19, 3.0, 3.0, M)                 -- MARBLE clock face
    od.px(12, 23, M); od.px(12, 24, M)              -- slight face melt
    -- crisp clock hands (12:15)
    od.vline(12, 17, 3, K); od.hline(12, 19, 3, K)
    od.px(12, 14, M)                                -- knob glint
  elseif kind == "eye" then
    -- Small floating third eye hovering calmly above-right of the hat
    od.ellipse(53, 9, 4.6, 3.4, M)
    od.outline(K)
    od.ellipse(52, 9, 2.0, 2.0, T)                  -- TEAL iris
    od.rect(51, 8, 2, 2, K); od.px(51, 8, M)        -- pupil + catchlight
    -- calm curved upper lid accent
    od.line(50, 4, 55, 4, K)
  end
end

-- Export layered indexed .aseprite + dark/light 64x64 RGBA PNGs with translucent phase_edge
local function buildOne(L, dir, out, pal, cfg)
  local spr = L.new(N, N, pal.dark)
  local names = { "phase_edge", "body", "head", "hair", "face", "hat", "badge", "oddity" }
  local C = {}
  for _, n in ipairs(names) do
    local lyr = L.layer(spr, n)
    if n == "phase_edge" then lyr.opacity = 135 end
    C[n] = L.canvas(spr, lyr, spr.frames[1])
  end

  drawBase(L, C, cfg)
  drawOddity(L, C, cfg.oddity)
  for _, c in pairs(C) do c.commit() end

  -- Save layered indexed .aseprite source (pure P0 dark palette, phase_edge opacity preserved)
  spr:saveAs(dir..cfg.id..".aseprite")

  -- Export dark + light 64x64 RGBA PNGs via pure P0 palette swap before RGB flatten
  for _, mode in ipairs({ "dark", "light" }) do
    local s = app.open(dir..cfg.id..".aseprite")
    s:setPalette(pal[mode])
    s.transparentColor = 0
    app.activeSprite = s
    app.command.ChangePixelFormat{ format = "rgb" }
    s:saveCopyAs(out..cfg.id..(mode == "light" and "-light" or "")..".png")
    s:close()
  end

  spr:close()
  print("wrote "..cfg.id)
end

function G.build(L, dir, out, pal)
  for _, cfg in ipairs(FAMILIES) do
    buildOne(L, dir, out, pal, cfg)
  end
end

return G
