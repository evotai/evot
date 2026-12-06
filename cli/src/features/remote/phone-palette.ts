import { darkTheme } from '../../ui/theme/dark.js'
import { lightTheme } from '../../ui/theme/light.js'
import type { Theme } from '../../ui/theme/types.js'

// Shared by both Remote documents. Review never guesses a theme from the OS.
function palette(t: Theme) {
  return `--accent:${t.brandHex}; --amber:${t.accentHex}; --green:${t.cursorHex}; --red:${t.errorHex};
    --ink:${t.panelFg}; --muted:${t.panelMutedFg}; --faint:${t.selectionMutedHex};
    --raised-bg:${t.panelBg}; --fill:${t.toolCardBg}; --accent-soft:${t.selectionBgHex};
    --diff-add-bg:${t.diffAddedBg}; --diff-remove-bg:${t.diffRemovedBg}; --diff-add-fg:${t.diffAddedFg}; --diff-remove-fg:${t.diffRemovedFg};
    --diff-add-word:${t.diffAddedWordBg}; --diff-remove-word:${t.diffRemovedWordBg}; --diff-gutter:${t.diffGutterFg};
    --diff-context:${t.diffContextFg}; --diff-header-fg:${t.diffHeaderFg}; --diff-header-bg:${t.diffHeaderBg};`
}
const top = '#191b22', bottom = '#21232d'
export const phonePalette = `html.remote-shell:not([data-theme="light"]) { ${palette(darkTheme())}
  color-scheme:dark; --page:color-mix(in srgb,${top},${bottom}); --page-gradient:linear-gradient(180deg,${top},${bottom});
  --side-bg:${top}; --bg:#222531; --btn-ink:#14161c; --line:color-mix(in srgb,var(--ink) 11%,transparent);
  --surface-subtle:color-mix(in srgb,var(--ink) 4.5%,transparent); --surface-hover:color-mix(in srgb,var(--ink) 8.5%,transparent);
  --surface-elevated:#222531; --border-subtle:color-mix(in srgb,var(--ink) 11%,transparent);
  --border-focus:color-mix(in srgb,var(--ink) 24%,transparent);
  --shadow-pop:0 8px 28px #0007; --shadow-dialog:0 18px 50px #0009; }
  html.remote-shell[data-theme="light"] { ${palette(lightTheme())} color-scheme:light; --page-gradient:none;
  --page:#fafafd; --bg:#fff; --side-bg:#f5f6fb; --btn-ink:#fff; --line:color-mix(in srgb,var(--ink) 12%,transparent);
  --surface-subtle:#fff; --surface-hover:color-mix(in srgb,var(--ink) 5%,transparent);
  --surface-elevated:#fff; --border-subtle:color-mix(in srgb,var(--ink) 12%,transparent);
  --border-focus:color-mix(in srgb,var(--ink) 24%,transparent);
  --shadow-pop:0 8px 28px #1a22341c; --shadow-dialog:0 18px 50px #1a223428; }`
