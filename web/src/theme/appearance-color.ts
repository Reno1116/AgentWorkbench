// Text entry accepts shorthand; persisted appearance values remain six-digit HEX.
export function normalizeColorInput(input: string): string | undefined {
  const hex = input.toLowerCase().replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/, '#$1$1$2$2$3$3')
  return /^#[0-9a-f]{6}$/.test(hex) ? hex : undefined
}
