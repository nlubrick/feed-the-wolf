# Feed the Wolf: beta and production builds, iPhone and Android

One codebase, two builds, two stores.

| | Beta | Production |
|---|---|---|
| Made by | `npm run build:beta` | `npm run build:production` |
| Developer panel, level jumper, full-game preview, progress reset | yes | removed |
| Practice checkout (no money) | yes, wherever there is no real store | removed |
| Real store purchases | sandbox, once a store key is set | verified purchases, once a store key is set |
| Marked on screen | "BETA TEST BUILD" badge | nothing |
| Game content, levels, music, Store items | identical | identical |

The website on Render is the repository itself, which is the beta. Building never changes source files.

## How the split works

- Everything test-only sits between `BETA-START` and `BETA-END` markers in `index.html`, plus the file `test-store-v2.js`. The production build deletes those blocks and that file.
- The game asks one question, `hasFullAccess()`. In production it is true only after the store bridge reports a verified purchase. The beta adds its preview and practice purchase through a `BETA` hook that does not exist in production.
- **New test-only code must go inside a `BETA` block.** If it does not, `npm run release:check` fails.

## Commands

```
npm test                  # rules, levels, economy, gates, and both builds
npm run release:check     # builds production and fails if any developer shortcut or practice purchase is left
npm run build:beta        # -> dist/beta
npm run build:production  # -> dist/production
npm run app:add           # once: create the android/ and ios/ projects (ios needs a Mac)
npm run app:beta          # beta build -> www/ -> both app projects
npm run app:production    # release check, production build -> www/ -> both app projects
```

Then open `android/` in Android Studio, or `ios/App` in Xcode, to run on a phone or upload to a store.

## Cloud builds (Codemagic)

`codemagic.yaml` has four manual workflows. Only `ios-beta-signed` uploads, to App Store Connect for internal TestFlight; it never requests beta review or submits to the App Store.

| Workflow | Build | For |
|---|---|---|
| `android-beta-debug` | tester | a debug APK to sideload |
| `ios-beta-simulator` | tester | a compile check, no signing |
| `ios-beta-signed` | tester | **internal** TestFlight, uploaded automatically: practice checkout, clearly labeled, no money |
| `ios-external-beta` | external | **outside** testers: no practice checkout, Apple sandbox purchases |

- Every build is stamped with a unique build number (minutes since 1970, UTC) and the version in `package.json`, by `scripts/set-app-version.cjs`. To release a new version, raise `version` in `package.json`.
- `ios-external-beta` needs a Codemagic variable group named `revenuecat_beta` holding `FTW_RC_IOS_KEY`. It stops at the first step if the key is missing.

## Store setup (RevenueCat)

Real purchases stay off until store keys are set. With no key the app has no store and nothing can be bought.

1. In App Store Connect and Google Play Console, create these products with exactly these IDs:
   - `feed_the_wolf_full_unlock`: non-consumable (Google: one-time product), $2.99
   - `ftw_gems_50`, `ftw_gems_150`, `ftw_gems_400`: consumable, $0.99 / $1.99 / $3.99
2. In RevenueCat, add both apps with bundle/package ID `com.failureentertainment.feedthewolf`, import the four products, and create an entitlement named **`full_game`** attached to `feed_the_wolf_full_unlock`.
3. Put RevenueCat's public SDK keys in `build.config.json` (or the environment variables `FTW_RC_IOS_KEY`, `FTW_RC_ANDROID_KEY`). Fill in `beta` first. Leave `production` empty until real sales are approved.
4. `npm run release:check -- --strict` also requires the production keys; use it on the day sales are switched on.

A beta app with keys uses each store's sandbox: TestFlight on iPhone, a licensed tester account on Google Play. No real money moves in either.

## Player progress

- Saves live under the key `ftw-save` at the app's address. `capacitor.config.json` pins that address; changing `server` or the app ID would orphan every saved game, and a test guards it.
- A save can live in four places: the web view's copy, a second web-view copy, an IndexedDB copy and, in the app, a native copy (Capacitor Preferences). Every save carries a revision (`rev`) that goes up by one each time and is never reset. On launch all four copies are read and validated, the highest revision wins (ties: web view, native, second copy, IndexedDB), and only then are the other copies repaired and the game loaded. Saves from 1.0.0 have no revision and count as 0, so an existing 1.0.0 save is kept on update.
- Each copy is read as found, missing, or failed (an error, or no answer within a few seconds). A failed read is never treated as missing: if any copy cannot be read after a few tries, nothing is repaired or overwritten, the game shows the newest copy it could read and saves nothing, and it keeps retrying. When every copy can be read, it either resumes saving (the loaded copy was the newest) or reloads to load the newer one. A note stays at the bottom of the screen while saving is blocked. Only storage that does not exist at all (no native plugin, no IndexedDB in the browser) counts as having no copy; Preferences must answer an explicit `{value: null}` for "no copy", and any IndexedDB open or read failure means its contents are unknown.
- Saves with a revision must be complete (every field, right types); 1.0.0 saves keep the older check. The game never writes a save that would fail it.
- Native writes run one at a time. Before any Apple or Google purchase/restore sheet opens, the game writes the current save to native storage and reads it back; if that fails, the sheet is not opened. iOS can restart the web view behind the sheet, and this is what brings the player back to the same spot.
- From that checkpoint until the store answers, a cover stops every tap and key, other saves wait, store refreshes and a mini-game finishing on its own wait, and the cover is removed on every way out. If the store never answers, a Reload button appears after two minutes; reloading returns to the checkpoint.
- Nothing is saved until the saved game has been loaded. At launch the store has not yet confirmed the full game, so the demo shows a free level; the save keeps the real level, campaign stage and Hard Mode until the store confirms, then play returns there.
- Store calls run one at a time and are numbered; an older answer cannot replace a newer one, and within a session a gem-pack count never goes down.

## Free codes for friends and family

Offer codes are set up in App Store Connect; no app update is needed to hand them out.

1. App Store Connect › Feed the Wolf › In-App Purchases › **The Full Adventure** › Offer Codes › Create Offer.
2. Reference name (e.g. "Friends and family"), price **Free**, then either one-time-use codes (download the list) or one custom code with a redemption limit.
3. Codes can take up to an hour to work. Make a **sandbox** code first and redeem it on a TestFlight build to check it.
4. Friends redeem in the App Store app (profile › Redeem Gift Card or Code) or with `https://apps.apple.com/redeem?ctx=offercodes&id=6835606492&code=CODE`, then open the game. On the current 1.0.0 they may need to tap **Restore Purchases**. From this release on, the game also unlocks by itself when Apple confirms a code (store change listener), and the unlock screen has **Have a code? Redeem it**, which opens Apple's own code sheet (iPhone only). The save is checkpointed first. Apple's call returns as soon as the sheet is up, and store reports can come from ordinary status checks too, so the game stays locked until Apple's call has returned **and** the player taps **Back to the game** after closing the sheet. Store reports that arrived meanwhile are then applied (once; the player goes back to their level) and the store is asked once more. If iOS restarts the game behind the sheet, the checkpoint loads and the code is applied when Apple reports it.

**Family Sharing stays off** for The Full Adventure (it is off unless someone turns it on, and Apple does not allow turning it off again). A purchase or a redeemed code belongs to that one Apple ID and is not shared with the buyer's family. Use **one-time-use** codes, so each code unlocks one person; a custom code works for anyone who has it, up to its limit.

## Ratings

The game asks for a rating with the stores' own dialog (`@capacitor-community/in-app-review`) after the player's 10th, 40th and 80th cleared level, each once and at least 60 days apart; Apple shows it at most three times a year and not in TestFlight. Help has an **Enjoying it? Rate Feed the Wolf** button that opens the store's review page. Neither appears on the web.

## Known limitations (1.0.1)

These are not fixed in 1.0.1; fixing them needs accounts or a cloud save, which is a separate project.

- **Anonymous RevenueCat customers.** The app does not sign players in, so RevenueCat gives each install an anonymous ID kept on the device. After uninstalling, or on a new phone, the game starts as a new customer and shows the demo until the player taps **Restore Purchases**. The full-game unlock is a non-consumable and is restored from the Apple ID / Google account. Whether earlier gem-pack (consumable) purchases are reported again for the new anonymous customer depends on RevenueCat's restore/transfer behaviour and has not been verified on a device.
- **Progress and gem spending are local only.** Levels, stars, items bought with gems, hints used and gem spending are stored only on the device (the four copies above all live inside the app). Uninstalling deletes all of them. If pack purchases are reported again after a reinstall, the gem balance is recomputed against an empty spending record, so the player can get those gems back while having lost what they bought with them. There is no cloud save or cross-device sync.
- A refunded gem pack still counts until the app is restarted.

## Not verified yet

The 1.0.1 save changes (native save copy, revisions, failed-read handling, the purchase/restore checkpoint and lock, serialized store calls) are covered by unit tests and a browser run with Capacitor Preferences and the store mocked, but have not yet run on a device. Before release, check on TestFlight: reach a level past 5, tap Restore Purchases and buy a gem pack, and confirm the level, mini-game, Hard Mode and gems are unchanged afterwards; then force-quit and relaunch, offline and online.
