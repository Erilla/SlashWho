/** A value as a script literal that cannot close the `<script>` it is in. */
export function scriptLiteral(value: string | Record<string, string>): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}
