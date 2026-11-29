# Round2 member PS4 theme – design folder

What members see on the PS4's own home screen while they're signed in (non-members keep the plain room colour). The owner picked
**design F** on 29 Nov 2026: the room's own TV background video behind the TV launcher's frame (|ROUND2| wordmark, ★ THIS ROOM card,
key line, address), launcher-style icons. **Not live** – the function side is still building the package. Guest screens follow the
TV launcher / round2.sg look, **not** the staff R2 UI.

**Rules you must keep (or the PS4 menu can crash):** `docs/ps4-theme-design-guide.md` (also in the project as
`claude/ps4-theme-design-guide.md`) – file names, sizes, the 48-frame / 6 MiB limit, colours.

## What's here
| File | What it is | Yours to change? |
|---|---|---|
| `theme.json` | the words on the frame, the confirm button per room (X for Atlas + Kai, O elsewhere), colours (focus highlight, text), loop option | **yes** |
| `icons/<name>.png` (128×128) + `icons/<name>_glow.png` (152×152) | the 9 top-row icons – Claude's starting set: launcher-ink line icons, selected = the launcher's slanted room-colour bar | **yes** – replace any; keep the names and sizes |
| `previews/` | how it looks now: F on Kaeden's TV, F at true speed, the six feels A–F, the theme thumbnail, the icon sheet | for reference |

The **background video** of each room is NOT here: it comes from the TV theme manager (each room's default wallpaper), so the TV
and the PS4 always match. Want a different background for a room? Change it in the theme manager.

## How a change reaches the PS4s
Push to `main` → tell the function side in HANDOFF "DESIGN → FUNCTION CONCERNS" → it builds the packages, tries them on Kaeden first
and sends a photo before any other room. (Later: built and installed on every PS4 by itself – owner's requirement.)
