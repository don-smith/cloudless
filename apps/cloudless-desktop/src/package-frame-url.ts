/**
 * The address of a mount's frame document. WebView2 serves a custom scheme only as a
 * `.localhost` host; the other webviews load the scheme itself. The Shell answers both alike.
 */
export function packageFrameUrl(token: string, userAgent: string = navigator.userAgent): string {
  const origin = userAgent.includes("Windows") ? "http://cloudless-package.localhost" : "cloudless-package://localhost";
  return `${origin}/${token}/__cloudless/frame.html`;
}
