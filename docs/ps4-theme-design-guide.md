# PS4 theme – design guide (for the design team and her Claude)

Owner, 29 Nov 2026 7:58pm: "copy the guide you found onto the project so that gf can see it too and her claude can adhere to it".
This is the brief for designing the **Round2 member PS4 theme**: what members see on the PS4's own home screen while they're
signed in (non-members keep the plain room colour). The function side builds the package, installs it and switches it on/off –
design only makes the files below. Same text as the project doc `claude/ps4-theme-design-guide.md`; the technical side is in the
project doc `claude/ps4-themes.md`.

Rules below come from a theme maker whose author tested each one on a real PS4 (Imxnxl/PS4-Ultimate-Theme-Creator, Nov 2026) and
from the comments in Sony's own theme template (ZimnyySTD/Dynamic-Theme-Template). **Breaking a "must" crashes the PS4 menu or
makes the theme fail to apply** – keep to them exactly.

## What we want (owner)
- Members look different from non-members: the Round2 TV launcher / website look (not the staff R2 UI), **glowing in the room's colour**.
- **The waves glow in the room colour**, and each room can have **its own wave design**.
- One theme per room (7): Vale #E8436A · Kaeden #4DB848 · Scarlett #F2C21B · Bella #7A5BE0 · Kai #24B49A · Atlas #E9E7EF ·
  Max #E0402F (same colours as `design/rooms.json`).

## The files (one set per room)
Names and sizes are fixed – the PS4 looks for these exact names.

| File | Size | What it is | Needed? |
|---|---|---|---|
| `texture/background/homescreen.png` | 1920×1080 | home-screen background (still version) | **must** have one background (this, or the animated scene) |
| `texture/background/functionscreen.png` | 1920×1080 | background of the top-row screens | optional (copies the home one) |
| `scene/background.raf/NN.dds` + `index.xml` + `plane.mdx` | see below | **animated background – the waves** | optional, replaces both pictures |
| `texture/preview.png` | 740×416 | thumbnail in Settings › Themes | optional |
| `texture/function_icon/<name>.png` | 128×128 | top-row icon | optional (missing = PS4's own) |
| `texture/function_icon/<name>_glow.png` | 152×152 | **the same icon when selected – glow version** | optional |
| `texture/content_icon/<name>.png` | 512×512 | content icons | optional |
| `sound/bgm_home.at9` | – | menu music | optional |
| `sound/se_decide.vag`, `se_cursor.vag`, `se_cancel.vag` | – | button sounds | optional |
| `theme.xml` | – | colours + settings (below) | **must** |

Top-row icon names (only these 9): `community`, `event`, `friend`, `message`, `notification`, `party`, `power`, `setting`,
`trophy`. Each can have a `_glow` version.

## The animated waves (scene)
- A loop of still frames (DDS pictures), played one after another.
- **At most 48 frames AND at most 6 MiB of frames in total** – otherwise it installs but fails with "data corrupted".
  In practice: 48 frames at 640×360, 24 at 960×540, or 13 at 1280×720 (the PS4 stretches it to full screen).
- Frame time is in **seconds** (2 = two seconds per frame, 0.04 = 25 per second).
- With a scene, the two still backgrounds are not shown – the scene is shown on both screens.
- Design tip: waves that loop seamlessly (last frame flows into the first); keep the busy part out of the middle band where the
  game tiles sit (roughly y 300–720 of 1080) and the top row (top ~220 px).
- Deliver frames as PNG (numbered 00.png …); the function side converts them to DDS.

## theme.xml – colours (exact hex, #AARRGGBB = alpha + colour)
| Setting | Use for us | Must? |
|---|---|---|
| `format-version` | `4.0` | **must** |
| `themecolor` | one of Sony's 8: 0 blue · 1 pink · 2 red · 3 navy · 4 dark grey · 5 gold · 6 light steel blue · 7 purple (pick the closest; the exact room colour goes in the colours below) | **must** |
| `focuscolor` | **the highlight around the selected tile → the room colour** (e.g. Kaeden `#FF4DB848`) | optional |
| `fontcolor` | text colour (launcher ink `#FFF4F1FB`) | optional |
| `fontshadowcolor` | text shadow | optional |
| `homescreen-dimmer`, `functionscreen-dimmer`, `titlename-dimmer` | darken parts of the background behind text | optional |
| `homebgm-enable` | `True` **only if** `sound/bgm_home.at9` is included (True without it plays Sony's music) | optional |
| `label` | name for logs only, letters/numbers/`-`/`_`, up to 64 | optional |

## Sounds
- Music: the function side converts any audio; keep it calm and loopable, and quiet – a normal song is far louder than a theme's
  music and drowns out games' start sounds (the tool levels it).
- Button sounds: short (well under a second).

## Look – the TV launcher and round2.sg, NOT the R2 UI (owner, 29 Nov 2026 8:28pm)
The R2 UI is for staff-facing apps only. Guest screens (this theme, the PS4 tile, the member page) take their cues from the TV
launcher (round2-tv-launcher `web/index.html`) and the homepage (`index.html`):
- void background #06050a, faint CRT scanlines, a soft glow of the room colour;
- Press Start 2P for small labels ("PLAYER 1 · READY"), Chakra Petch bold, wide letter-spacing, upper case for big words;
- the slanted (parallelogram) selection bar in the room colour with ▶, the ◇ divider on a thin rule, the real Round2 logo (never a typed wordmark – see below);
- pixel / 8-bit shapes (e.g. block waves, 16x16 pixel icons) with the room colour as the glow.
- Fonts can't be changed by a theme – the PS4 keeps its own font; only its colour. Text baked into the background frames should be
  Press Start 2P at its native 8 px (it stays sharp when the PS4 scales the 640x360 frames up).
- Claude's v2 test design (Kaeden) is in round2-tv-launcher `ps4/theme/` – a starting point, replace any part.

## The Round2 logo – always the real file (owner, 29 Nov 2026 10:53pm: "use our logo, make this a rule")
- Use the **real Round2 logo image** (white; the same file the member page and website use, wixstatic
  `a46627_0c92a12b5ec442aeaaa57c744095d829~mv2.webp`, copy in round2-tv-launcher `ps4/theme/round2-logo.png`) – **never "ROUND2"
  typed in a font**, never recoloured, restyled or given effects. In a baked picture (frame layer, thumbnail), place the logo image.
- v1.0.1 broke this (typed |ROUND2|); fixed in v1.0.2. `previews/theme-thumbnail.png` here still shows the typed wordmark – please
  redo it with the logo (the builder uses its own fixed copy until then).

## Sharpness (owner, 29 Nov 2026 10:45pm: "resolution quite low relative to the 4K TV")
- The moving background is capped at 6 MiB, so the video stays 960x540. **The frame (logo, room card, key line, address) is its own
  sharp 1920x1080 layer** on top (since v1.0.2) – put fine text/lines there, not in the video. 16 video frames = a 2-second loop.

## Hand-over
Work in `design/ps4-theme/` (created 29 Nov): `theme.json` = the frame words, the confirm button per room, colours and loop option;
`icons/` = the 9 top-row icons + glow versions (replace any, keep names and sizes); `previews/` = design F as it looks now. Each room's
background video comes from the TV theme manager (the room's default wallpaper), not from design/. Push to `main`, then note it in
HANDOFF "DESIGN → FUNCTION CONCERNS"; the function side builds, installs on Kaeden first, and sends a photo before any other room.
