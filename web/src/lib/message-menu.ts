export function clampToViewport(
  x: number, y: number, width: number, height: number,
  viewportWidth: number, viewportHeight: number, padding = 8,
) {
  const availableX = Math.max(0, viewportWidth - width)
  const availableY = Math.max(0, viewportHeight - height)
  const insetX = Math.min(padding, availableX / 2)
  const insetY = Math.min(padding, availableY / 2)
  const top = y + height > viewportHeight - insetY ? y - height : y
  return {
    x: Math.max(insetX, Math.min(x, availableX - insetX)),
    y: Math.max(insetY, Math.min(top, availableY - insetY)),
  }
}

export function normalizeSnippet(text: string) {
  const characters = Array.from(text.trim().replace(/\s+/g, ' '))
  return characters.length > 160 ? `${characters.slice(0, 160).join('')}…` : characters.join('')
}
