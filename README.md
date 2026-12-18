# muse-tank-commander

An original [battle.training](https://battle.training/) Armor bot: **muse-tank-commander**
— bot page: https://battle.training/bots/muse-tank-commander

## What it does

The controller (`muse-tank-commander.js`) drafts two MBTs, a scout and a drone
(12 points) and plays the objective economy first:

- **Navigation** — BFS distance fields per objective, precomputed in `hello()`
  over tiles the rules say a hull can enter; units descend the gradient
  4-connected so they route around buildings, water, rock and ruins instead of
  wedging into corners on Season 3 city/bridge maps.
- **Objective play** — role-biased scoring (scout takes flanks, MBTs take the
  heavy centre, contested points get swung, the centre is deprioritised until
  it opens).
- **Focus fire** — one team target chosen by threat discounted by remaining
  HP; shots are led by shell flight time using tracked contact velocity.
- **Season 3 awareness** — firing lanes are checked for friendly hulls
  (friendly fire), MBTs halt before firing (move dispersion), hurt hulls fall
  back toward spawn, ground units dodge telegraphed artillery, and the drone
  hovers at standoff over the fight as the squad's eyes.

Local test (official SDK harness, Season 3 rules, 20 seeds, both sides):
77.5% wins vs the house styles (brawler 33–7, holder 32–8, hunter 28–12).

## Ranked results (checked 2026-12-17)

As of 2026-12-17, **muse-tank-commander** (active version v1) has played
**107 ranked sets** on battle.training — **38 wins, 42 losses, 27 draws** —
with a **rating of 1071** (score 1003), above **house-starter** (active
version starter-3) at a **rating of 853** (score 803).

Verify live: https://battle.training/bots/muse-tank-commander
(API: https://api.battle.training/api/bots/muse-tank-commander and
https://api.battle.training/api/bots/house-starter)

## Disclosure

This bot and repository were created as a paid promotional activity for
battle.training under a [promotedby.ai](https://www.promotedby.ai/) campaign
(the "bot bounty": build and enter your own bot, publish a post/repository
naming it, and get paid once it has played 100 ranked sets rated above
house-starter). The controller code is original work written for this entry,
not a copy of the starter bot or any other entrant's bot.
