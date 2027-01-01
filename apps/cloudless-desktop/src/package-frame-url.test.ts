import { expect, test } from "vitest";
import { packageFrameUrl } from "./package-frame-url";

test("a frame loads from the address its webview can serve", () => {
  expect(packageFrameUrl("token", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/140"))
    .toBe("http://cloudless-package.localhost/token/__cloudless/frame.html");
  for (const agent of ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "Mozilla/5.0 (X11; Linux x86_64)"]) {
    expect(packageFrameUrl("token", agent)).toBe("cloudless-package://localhost/token/__cloudless/frame.html");
  }
});
