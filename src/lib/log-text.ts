/** `value` as text for one log line. It can come from outside, so every line break and control character is shown as an
 *  escape: it can't start a new line that reads as our own, or move or color the terminal. */
export function logText(value: unknown): string {
  return JSON.stringify(String(value)).slice(1, -1).replaceAll('\\"', '"')
    .replace(/[\u007f-\u009f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
