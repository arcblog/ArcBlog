# ArcBlog brand assets

Derived from the supplied `arcblog-brand-sheet.png` (1774×887 design sheet, kept unmodified).
The sheet's horizontal lockup and rounded app icon were cropped separately; the assets were
exported as PNG with transparent backgrounds and sRGB colour.

| File | Dimensions | Use |
| --- | --- | --- |
| `arcblog-logo.png` | 1120×296 | Primary horizontal lockup for light surfaces |
| `arcblog-logo-dark.png` | 1120×296 | Dark-surface lockup: "Arc" re-inked near-white, mark and "Blog" unchanged |
| `arcblog-icon-512.png` | 512×512 | Primary app icon |
| `arcblog-icon-192.png` | 192×192 | App/PWA icon |
| `arcblog-icon-180.png` | 180×180 | Additional icon export |
| `arcblog-icon-48.png` | 48×48 | Desktop shortcut / favicon fallback |
| `arcblog-icon-32.png` | 32×32 | Favicon |
| `arcblog-icon-16.png` | 16×16 | Favicon fallback |
| `arcblog-favicon.ico` | 16/32/48 | Multi-resolution favicon |
| `preview.png` | 1440×900 | Contact sheet on light and dark surfaces |
| `arcblog-brand-sheet.png` | 1774×887 | Original design sheet |

The installed brand icon is the repository-root `logo.png`, which is byte-identical to
`arcblog-icon-512.png` and is referenced by `blocklet.yaml`. The platform derives its logo,
logo-favicon, splash and favicon routes from that manifest logo.

The horizontal lockups have a 16 px transparent safe area on each side and are not upscaled.
The 512 px icon is resampled from the largest source icon (351×345 px), so no larger icon sizes are
supplied. The lockup's white page lines and node interiors are transparent; the icon's white book
remains opaque because it is part of the app icon on its blue background.
