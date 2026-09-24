# GAME-STATE — v0.01 "the seed, sharpened"

Living design doc. The mutation bot reads this first and rewrites it every mutation.

## Run structure
- Arena 780x518 inside an 800x600 canvas; HUD (hearts, clock, score) and XP bar are DOM overlays at the top.
- Player starts center with 5 HP, the Pencil, and 0.8s i-frames after each hit. Contact knocks the enemy back (enemies no longer vanish on contact).
- Level-ups pause the game and offer 3 cards (keys 1-3 or click). An EVOLVE card is guaranteed when one is available.
- Pacing: spawns every 0.75s shrinking to 0.2s by 210s; batch size +1 every 75s. Ring "swarm" of blobs every 45s from 30s (skipped near a boss). Boss "The Scribbler" every 150s (warning banner 3s before). Boss drops a chest: +2 HP and a free level-up.
- Score = seconds survived + 10 per kill + 500 per boss + bonus cards.
- Enemy HP scales x(1 + t/75); enemy speed +up to 40% by 10 min.

## Weapons (max Lv5, evolve at Lv5 while owning the listed passive)
| Weapon | Lv1 | Lv5 | Evolution (needs) |
|---|---|---|---|
| Pencil (nearest-target shots) | 0.55s cd, 3 dmg, 1 shot | 0.40s, 5 dmg, 3 shots, pierce 1 | Mech Pencil (Sharpener): 0.16s, 6 dmg, 3 shots, pierce 3 |
| Eraser Orbit (contact, 0.35s per-enemy cd) | 2 erasers, r52, 2 dmg | 5, r68, 5 dmg | Eraser Storm (Big Hands): 8, r88, 7 dmg |
| Scribble Nova (ring + knockback) | 3.2s, r95, 4 dmg | 2.4s, r140, 10 dmg | Scribble Quake (Heavy Lead): 2.0s, r200, 16 dmg |
| Ink Blot (pools: dps + 40% slow) | 2.6s, 1 pool r42, 4 dps | 2.0s, 3 pools r60, 9 dps | Ink Flood (Magnet): 3 pools r85, 13 dps, pulls enemies |

## Passives (max 4 owned, Lv5 each)
Sneakers +10% speed · Sharpener -8% cooldowns · Big Hands +12% area · Heavy Lead +15% dmg · Magnet +35% pickup · Extra Heart +1 max HP & heal · Snack +0.15 HP/s.

## Enemies
| Type | From | HP | Speed | XP | Behaviour |
|---|---|---|---|---|---|
| blob | 0s | 3 | 70 | 6 | chase |
| dart | 20s | 2 | 125 | 5 | fast chase |
| brick | 60s | 18 | 45 | 20 | tank, 50% knockback resist |
| spitter | 90s | 7 | 60 | 12 | keeps 170-240px away, fires slow ink shots |
| splitter | 120s | 9 | 65 | 8 | splits into 2 minis (hp 2, speed 95) |
| boss: The Scribbler | 150s, 300s... | 420 x (1 + 1.2 per previous boss) | 55 | 120 | chase; every ~3.5s telegraphs (0.8s red line) then dashes; summons 4 blobs every 6s; 2 contact dmg |

## Levers (CONFIG + tables)
E_SPAWN_INIT/MIN, RAMP_TIME, SWARM_EVERY, BOSS_EVERY, MAX_* caps, xpForLevel(), hpScale(), WEAPONS[].lv, ENEMY_TYPES.

## Baseline playtest (v0.01)
Autopilot median ~2 min; "weapons first" builds survive noticeably longer than random picks; an idle player dies in ~20s. One greedy run occasionally survives the full 8 min cap once evolutions land: late-game scaling is soft.

## Known issues / open questions
- Late game (6+ min) gets easy with two evolutions; nothing new appears after splitters at 2:00 except more bosses.
- No meta-progression between runs; nothing to unlock.
- Only one boss design.
- Player idea #1 (open since v0.00): "make the enemies start from the edges after each round, gives the user time to reset" — the game has no rounds yet; a breather/wave structure would answer it.
