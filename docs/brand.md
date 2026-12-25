# Notice identity

Notice is a Product Harness. The app shows which decisions need you,
what your agents are working on and whether a change helped. Use **Notice**
in headings, links, screen reader labels and app metadata. Keep existing
installation commands, settings, package names, links and exported file
identifiers intact so upgrades preserve access.

## Live reference

On a running Tower, open `/design-system.html` for
the complete interactive reference: identity, both themes, typography,
spacing, controls, feedback, workflow steps, integrations and TV examples.
All example data is illustrative. Demo actions never call product APIs.
The original `/brand-preview.html` address redirects to this reference, and
the page has a link to download the whole reference as one file
([notice-design-system.zip](../apps/tower/public/brand/notice-design-system.zip)).
`pnpm generate` builds that file from the page, its stylesheets and its images.

The source is [design-system.html](../apps/tower/public/design-system.html).
Its palette and fonts come from
[brand/notice.css](../apps/tower/public/brand/notice.css), the shared
identity source. Product-specific state scales and application aliases are
in [index.css](../apps/tower/src/index.css). Do not copy color values into
components. The [UI standards](14-design.md#tokens)
define component reuse, operational meaning and the measured distances
between the brand blue and every meaning-bearing colour.

## Logo

The **Notice mark** is an N with a square notch. Use the wider symbol on
its own, including in the favicon. Both [notice-mark.svg](../apps/tower/public/brand/notice-mark.svg)
and [notice-mark-light.svg](../apps/tower/public/brand/notice-mark-light.svg)
are available. Reserve clear space of at least one quarter of its width.

In the **Notice wordmark**, the N has narrower stems, as on
[www.notice.cx](https://www.notice.cx). Use [BrandLockup](../apps/tower/src/components/BrandLockup.tsx)
for the app. The SVG replaces the first letter visually while the full
name stays selectable and accessible. The symbol and text use the same
foreground colour in both themes.

Set “Notice” in Stack Sans Notch at weight 500 with −0.015em letter spacing.
The N is 0.8em tall with a 0.035em right margin and sits on the baseline.

The favicon set is the website's: a dark N for light tab bars
(`notice-icon-32.png`), a white N for dark ones (`notice-icon-32-dark.png`,
`notice-icon-16-dark.png`) and a dark N on white for the home screen
(`notice-icon-180.png`), all in
[public/brand](../apps/tower/public/brand/).

## Color roles

The palette is `apps/tower/public/brand/notice.css`: every role (canvas,
surface, text, the Notice blue and the action tint, recorded success,
failure, attention, the revenue and expense series) in light and dark, as
custom properties the Tower reads. Its neutrals and its accent are Precise's,
Ntasks's design system, from `apps/tower/public/brand/precise.css`, which
`pnpm generate` writes from the installed Ntasks UI package. Read the values
there; this page does not repeat them, so they cannot differ.

The Notice blue is the website's accent and the action colour. The light
theme fills controls with it. The dark theme fills controls with a lighter
step of it and colours accent text in the tint the website uses for its
accent on dark surfaces. Blue marks interaction, selection and focus. It does not mean
success, and no severity, status or series token may point at it
([brand-identity.test.ts](../apps/tower/test/brand-identity.test.ts)).
Use green only for recorded evidence of success. Failure is red; paused,
skipped and unknown states use neutral gray with distinct labels. Labels and
glyphs show the meaning as well as color. Revenue and expenses use their own
series colours plus solid/dashed lines, not success/failure colors.

The TV keeps its true-black canvas and its existing type and spacing sizes.
The specialized colour scales for measurement, countdowns and realtime
movement keep their documented meanings; the brand color does not indicate a
severity.

## Typography, geometry and motion

Inter Variable is the interface typeface; Stack Sans Notch is used only for
the wordmark. Both are served locally, never from a font CDN. UI text uses
sentence case and regular or medium weights; headings use semibold. Use
tabular numerals for metrics. The reference shows the display and interface
ramps separately.

Use spacing in steps of 4px, including 4, 8, 12, 16, 24, 32 and 40px.
Compact status labels, counters and 20–24px icons use 8px corners. Controls,
fields and larger logo tiles use 12px corners, including inside panels. Panels,
menus, popovers and dialogs use 20px corners. Status dots, avatars, switches
and map pins keep their recognizable shapes. Dense TV layouts keep their
own dimensions.

Use 44px touch targets and a clear keyboard focus ring. Feedback animations
take 150ms and panel animations take 220ms. Respect the reduced-motion
setting and avoid decorative animation that never stops.

## Product voice

Lead with the situation, explain its consequence, then offer the next useful
action. Name workflows by their outcome and describe their purpose. Show
execution outputs as useful quantities, findings and records before raw JSON.
Show missing evidence as missing; do not fill it in. A completed model call is
not proof that a business conclusion is correct.

Use relative ages in lists people scan and local time for exact instants,
with UTC available on request. Prefer
“The workflow failed at Collect evidence” to a generic error. Loading, empty, paused, unavailable and failed are different
states with different explanations.

## Assets and provenance

The Notice mark, the favicon set and the palette come from the Notice website
repository (`www.notice.cx`, `public/brand` and `app/architectural.css`). The
favicon PNGs are copied unchanged. The SVG mark is a vector trace of the
website's `notice-mark.png` (410×410): the same N and notch, matching the
raster at 99% overlap. The Notice mark is the Notice company mark; it is not
licensed with the source code.

The unmodified [Stack Sans Notch](https://github.com/DylanYoungKoto/Stack-Sans)
variable font is copied from the same repository's `public/fonts` and
distributed under its complete
[SIL Open Font License 1.1](../apps/tower/public/fonts/StackSansNotch-LICENSE.txt).
The six letters of the wordmark are also written into
`apps/tower/public/brand/notice.css`, so the page draws the name without
loading the font file.

The unmodified [Inter Variable font](https://rsms.me/inter/) is distributed
under its complete [SIL Open Font License](../apps/tower/public/fonts/Inter-LICENSE.txt).
Font source: `https://rsms.me/inter/font-files/InterVariable.woff2`;
license source: `https://raw.githubusercontent.com/rsms/inter/master/LICENSE.txt`.
The bundled font's metadata names it Inter 4.001, `git-9221beed3`.

Pages load Inter in two parts. `InterVariable-latin.woff2` (84 KB) holds the
characters of Western and Central European text and the signs the interface
uses, and every page loads it. A browser loads the complete font (352 KB) only
when a page contains another character, such as a Greek letter in a search
term. To make both smaller files again after a font update, use
[fonttools](https://github.com/fonttools/fonttools) 4.61.0 with its `woff`
extra, from `apps/tower/public/fonts`:

```sh
pyftsubset InterVariable.woff2 --flavor=woff2 --output-file=InterVariable-latin.woff2 \
  --layout-features+=cv05,cv08,tnum,case,zero,ordn \
  --unicodes="U+0000-017F,U+0218-021B,U+02C6,U+02DA,U+02DC,U+2000-206F,U+20AC,U+2122,U+2153-2154,U+2190-2199,U+21B5,U+21E7,U+2212,U+2215,U+221A,U+221E,U+2248,U+2260,U+2264-2265,U+2318,U+25B2-25B3,U+25BC-25BD,U+25CB,U+25CF,U+25E6,U+2713,U+FEFF,U+FFFD"
pyftsubset StackSansNotch-Variable.woff2 --flavor=woff2 --output-file=wordmark.woff2 \
  --layout-features='*' --text="Notice"
```

`notice.css` holds the second file as base64. Its `unicode-range` lists name
which characters come from which file.

Integration logos use the providers' original artwork, served locally, in
their own colors on a white background in both themes. See
[provider asset provenance](../apps/tower/public/integrations/README.md).
The identity tile uses a light color scheme so theme-aware SVGs retain their
dark artwork on white. Use `IntegrationLogo` beside a visible provider name.
A provider's logo never replaces the connection-state badge.
