# Member page v6 – swipe the memory card to load (design spec)

Karen, 29 Nov 2026 (design session 6:54pm–9:47pm). Prototype: `design/membership/member-page-v6.html`
(open in a phone browser; the buttons under the phone switch states). Live prototype link: https://claude.ai/artifact/Qf2YPxqMt9n2vhS1o7L4YX

Everything here is **design only** – the prototype fakes the engine. Function work builds it into the real
member page (book.round2.sg/m, worker/web/member-card.js + design/member-v3.*). Order below = top to bottom of the page.

## 1. One screen, no scrolling
Logo + room chip · "Hey, <crew>!" · one status badge + Renew · Who's playing? · memory card · Room passport ·
Crew settings (4 buttons in one row) · "Need help? WhatsApp us" + "Log out" on one line.
Removed: "ROUND2 CREW" label, "Tick everyone playing today", "Who's playing in Vale?" (now "Who's playing?"),
the full "Add a player" row (now "+ Add player 3/4" next to the heading), separate Active/months badges (now one:
"Active · 2 months left" / "Expires in 5 days" / "Expired 30 Nov", Spectrum `.bd data-st`).

## 2. Who's playing – tick boxes
- Each player row has a square tick box on the right; tap anywhere on the row to tick/untick (not the pencil).
- Unticked rows fade. Only ticked players load. **No player ticked → the card can't be swiped**: card goes grey,
  hint says "TICK A PLAYER TO LOAD", touching it shakes it and shows "Tick at least one player first" centred on the card.
- **Remember last time:** the ticks from the last load are restored next visit (per crew).
- Pencil opens Edit player (name + picture); "+ Add player" opens Add a player (name + picture, starts on a random
  picture; "Joining from another crew? Use their claim code" link). Crew full → "Crew full 4/4".
- Picture picker: all PS4 pictures in a sideways-scrolling 2-row grid, Shuffle, selected = full pink ring (not clipped).
- **Empty crew** (only the room profile): dashed note "Add your crew so everyone gets their own name and saves on the PS4. + Add player".

## 3. Player colours
- Room profile ring/light = **the room colour** always (Vale pink, Kai teal …).
- Other players get one of the **Arcade** colours, each different: `#00b4ff` blue, `#ffd400` yellow, `#00e676` green,
  `#a259ff` purple. Shown as a ring round their picture (letter avatars are filled with it). Stays the same for that player.

## 4. The memory card
- SD-card shape (same path as before), room-colour label with the crew name and eyes.
- **5 fixed light boxes** = the 5 rows (room profile + 4 players). Ticked → lights in that player's colour; unticked /
  no player → dark box. Boxes never move. Sizes balanced: label → lights → gold pins evenly spaced.
- Light switching on = soft **fluorescent-tube flicker** (~0.9 s, a couple of gentle dips). Switching off = instant.
  On page open the lit boxes flicker on left to right.
- **Eyes:** random mood every 1–3 s – look left/right/up/down, glance side to side, blink/double-blink, wink L/R,
  happy ^^, wide, sleepy squint, cross-eyed. Reduced-motion → no moods.
- Black edition (all 7 rooms): black + gold card, "★ BLACK EDITION · ALL 7 ROOMS" centred above it.
- Expired: grey card "LOCKED", tick boxes greyed, touching the card opens Renew.

## 5. Swipe to load (replaces the "Load saves on the TV" button – no tap-to-load)
- Under the card: glowing outlined hint **"HOLD & SWIPE UP TO LOAD"**; pink up-arrows above the card; every ~3 s a
  ghost thumb slides up the card and the card lifts with it (demo).
- If the card is scrolled out of view, it docks half-visible at the bottom of the screen with the same hint.
- **Press and hold** the card → it grows to fill the phone (page dims/blurs; no text selection/magnifier on hold).
  While held it gives two small upward tugs, eyes looking up. Top: 3 pulsing arrows + "SWIPE UP TO SEND TO THE TV"
  + progress bar. Bottom: "Let go to cancel".
- Swipe up: card follows the thumb with resistance and **stops under the text** (never covers it), slight tilt, glow
  behind grows. Bar full (≈22 % of screen height, or a quick flick) → text "LET GO TO SEND", eyes squint.
- Let go before full → cancels (shrinks back). Quick tap → "Hold the card and swipe up".
- Let go when full → card shoots up, flash, buzz, 4-note "save" sound, **confetti falling from the top** (~3.5 s),
  a small "IN THE TV – Your card is in <room>'s PS4" panel drops in at the top showing a card going into a reader.
- Then: dashed SAVE SENT outline where the card was; ticked players go Loading → Ready (skipped: "Skipped").
- **All ticked players Ready** → outline turns green "✓ LOADED – Grab the controller and pick your profile on the TV",
  bottom "✓ ALL SAVES LOADED – Grab the controller – have fun!", short chime + buzz.
- Sounds: tiny blip on tick/untick, save jingle on send, chime when loaded (WebAudio, follows iPhone silent switch).

## 6. Membership
- Expires in ≤7 days: amber note above the players "Your membership ends in 5 days. Renew to keep your saves. Renew".
- Renew pop-up: 1 month $10 / 3 months $30 (draft prices) → Pay with HitPay.

## 7. Pop-ups (Rename, Claim code, PIN, Receipts, Renew, Edit player, Add player, Log out)
Centred box at eye level (not a bottom sheet – phone bars/home line can hide those), page dims + blurs, ✕ top-right,
tap outside closes, scrolls inside if taller than the screen.
- Log out → "Log out? Your saves stay safe." [Log out] [Stay logged in] → "You're logged out" screen with "Log in again".
- WhatsApp → `https://wa.me/6591625767?text=Hi Round2, I need help with my membership`.

## 8. Room colours (per room page)
The whole page follows the room colour (`--ac`): Vale `#E8436A`, Atlas `#E9E7EF`, Kai `#24B49A`, Bella `#7A5BE0`,
Scarlett `#F2C21B` (yellow), Kaeden `#4DB848`, Max `#E0402F` (red-orange) – same as the engine's room table. Room passport balls use each room's own colour; the current
room's ball has a white ring.

## Needs function work (not design)
- Real per-player state from the PS4 (Loading/Ready) – the phone still stays on "Waiting" today (HANDOFF concerns).
- Save ticked players + player colours per crew; Arcade colour assignment server-side so it's the same on every phone.
- Expiry dates / renew payments (v5 notes).
- The TV side of "IN THE TV": the tile should show the same card sliding into its reader when the swipe arrives.
