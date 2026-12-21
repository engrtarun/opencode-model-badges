# Vendored animation libraries

Loaded as plain `<script>` tags by `site/index.html` — no CDN, no build step, no runtime dependency beyond GitHub Pages.

| File | Library | Version | License | Origin |
| --- | --- | --- | --- | --- |
| `gsap.min.js` | GSAP core | 3.15.1 | [GSAP Standard License](https://gsap.com/standard-license) (free tier) | npm `gsap@3.15.1` → `dist/gsap.min.js` |
| `ScrollTrigger.min.js` | GSAP ScrollTrigger | 3.15.1 | [GSAP Standard License](https://gsap.com/standard-license) (free tier) | npm `gsap@3.15.1` → `dist/ScrollTrigger.min.js` |
| `motion.min.js` | Motion (UMD build, global `Motion`) | 15.0.3 | MIT | npm `motion@15.0.3` → `dist/motion.js` |

Used on the page for:

- **Motion** — below-the-fold `.reveal` entrances, hero glow parallax, picker toast fade.
- **GSAP + ScrollTrigger** — founder quote entrance, reading wave, hover/tap reactions, and the AutoBG timeline scrub line.

All motion paths are gated behind `prefers-reduced-motion: no-preference`; content stays fully visible without JavaScript or animation support.
