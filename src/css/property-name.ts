/** Standard CSS property names are case-insensitive; custom properties are not. */
export function normalizePropertyName(property: string): string {
  return property.startsWith("--") ? property : property.toLowerCase();
}
