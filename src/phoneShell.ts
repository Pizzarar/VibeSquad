// The phone test, shared by the phone cockpit and the look switch (src/skin.ts). No imports, so skin.ts and prefs.ts can use it.
// index.html repeats it before first paint (test/shell-v2-mock-skin-switch.test.mjs keeps the two in sync).

/** Phone viewport cutoff; matches the existing `@media (max-width: 600px)` mobile rules in styles.css. */
export const PHONE_MAX_WIDTH = 600;

/** True when `ua` is an Android browser / WebView user-agent string (defaults to `navigator.userAgent`). */
export function isAndroidUserAgent(
  ua: string = typeof navigator !== "undefined" ? navigator.userAgent : "",
): boolean {
  return /Android/i.test(ua || "");
}

/** The cockpit mounts instead of the desktop shell on the Android APK/WebView or on a phone-width viewport. */
export function isPhoneShell(isAndroidUa: boolean, viewportWidth: number): boolean {
  return isAndroidUa || (viewportWidth > 0 && viewportWidth <= PHONE_MAX_WIDTH);
}
