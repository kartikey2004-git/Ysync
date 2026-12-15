export function resolveRequiredUrl(
  varName: string,
  value: string | undefined,
  devFallback: string,
): string {
  if (value) return value;

  if (process.env.NODE_ENV === "production") {
    throw new Error(`${varName} is required in production and was not set`);
  }

  return devFallback;
}
