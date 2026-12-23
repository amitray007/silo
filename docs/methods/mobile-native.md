# Mobile native: every page and overlay on a phone

**Status: approved by the request (Amit, 2026-12-23).** One pull request, opened for review and not
merged.

## Request

"Make the Silo web app mobile native: every page, modal, popover, menu and sheet." Android Chrome
is the first target. Desktop keeps its look and behavior.

## What the audit found (393 x 851, Pixel 7 profile, synthetic library)

Already good, and kept: the bottom bar, the list rows and long press, the full-window reader, the
composer and keyboard handling (`mobile-touch.md`), the reader dock and its one history entry, and
bottom sheets for row, reader, feed and tag menus.

| Gap | Where |
| --- | --- |
| Back leaves the page while an overlay is open | every overlay except the reader dock |
| No drag to close; no visible close control | menu sheets, dialogs |
| Floating desktop popovers | More, collection, Add link, view settings, chat history, selects, model pickers, provider menu, highlight layers and notes |
| The nested Tags sheet is 230px wide at the left edge | row and reader menus |
| Settings is a sideways tab strip that hides two of its seven sections | Settings |
| Search floats in the middle of the screen, where the keyboard covers it | command palette |
| Edit's Save scrolls away, and "Move to trash" wraps | Edit link |
| Feeds is a main view but sits behind More | bottom bar |
| Drawer rows are 28 to 32px, in three nested scrollers | sidebar drawer |
| Touch targets are 40px | most controls |
| `theme-color` follows the system, not silo's own theme | browser bar |
| The iOS keyboard variables do not reach overlays portaled to `body` | dialogs, sheets |

## Decisions

- **One history stack for overlays.** `lib/overlayHistory.ts` replaces the single dock entry. Each
  open overlay owns one same-URL entry; Back closes only the newest. Menus, dialogs, the drawer and
  search use it on phones only, so desktop Back does not change. The reader dock keeps its current
  behavior at every width.
- **One phone sheet.** `PhoneSheet` owns the scrim, grab handle, title, close button, focus, Tab
  trap, Escape, history and drag. `MenuSurface` renders through it, so each caller gets the fix.
  `ModalShell` keeps its markup and uses the same drag and history hooks.
- **Drag** follows the finger from anywhere in the sheet, but only when the content under the finger
  is scrolled to its top. A sheet closes past 30% of its height (at most 120px) or on a quick flick.
  Reduced motion skips the settle animation.
- **A sheet does not open the keyboard by itself.** Focus lands on the sheet, not on its search
  field. Rename, Add feed, Add link, search and a new note are for typing, so they still focus the
  field.
- **Bottom bar:** Library, Feeds, Chat (when ready), Search, More. The icons stay unlabeled.
- **Settings:** a list of sections, then one screen per section with a back button. A deep link
  opens its section directly.
- **Search and Settings** fill the screen. Everything else is a bottom sheet.
- **Reader dock sheets** stay above the pill with no scrim, because type changes preview in the
  article behind them. They gain a grab handle and drag.
- **Citation cards and hover previews** are hover help, and their link carries the same content.
  They stay off on touch.
- **Touch targets** are 44px on phones and coarse pointers. This replaces the 40px rule.
- **Feed posts below 390px:** Save and Archive move from the reader head into More, because seven
  44px controls do not fit beside the Reader and Live switch.
- **Left alone:** wide tables inside a saved article or an answer scroll in their own block. They are
  the page's content, and cards would change it.

## Verification

Every item at 393px in light and dark, every page at 320px, landscape on one page and one sheet, in
Chromium (Android) and WebKit (iPhone). Scripts check sideways overflow, drag, tap outside, Escape,
Back, focus return and the background scroll. 768px and 1280px are compared pixel by pixel with
`main`. A real phone must still prove the software keyboard, the drag feel and the safe areas.
