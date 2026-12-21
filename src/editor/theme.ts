type Typography = { cssFontFamily: string; fontSize: number; fontWeight: string; lineHeight: number; fontLigatures: boolean }

export function applyTypography(): void {
  const apply = (typography: Typography) => {
    const style = document.documentElement.style
    style.setProperty('--mood-font', typography.cssFontFamily)
    style.setProperty('--mood-font-size', `${typography.fontSize}px`)
    style.setProperty('--mood-font-weight', typography.fontWeight)
    // Monaco's rule, which Orca's editor follows: below 8 is a multiplier, above it pixels, 0 auto.
    const lineHeight = typography.lineHeight
    style.setProperty('--mood-line-height', lineHeight > 0 && lineHeight < 8 ? String(lineHeight) : lineHeight > 0 ? `${lineHeight}px` : '1.5')
    style.setProperty('--mood-ligatures', typography.fontLigatures ? 'normal' : 'none')
  }
  orca.host
    .call('editor.readTypography', {})
    .then(apply)
    .catch(() => {})
  orca.on('editor.typography.changed', apply)
}
