import { boundedLinkLabel, formatInternalLink, MAX_INTERNAL_LINK_BYTES, type PackageTier } from "@teamarness/package-ui-sdk";

/**
 * Shell-owned addresses (ADR 0055). Shell pages use the reserved `shell` authority, which has no
 * dot and so can never be a Package identity; the SDK parser keeps rejecting it, which keeps
 * Shell addresses out of Packages. Bounds and encoding follow ADR 0054.
 */
export const SHELL_AUTHORITY = "shell";

export type SettingsTab = "general" | "members" | "packages";
export type ShellAddress = Readonly<{ page: "home" }> | Readonly<{ page: "settings"; tab: SettingsTab }>;
export type ShellAddressResult = Readonly<{ ok: true; address: ShellAddress }> | Readonly<{ ok: false; reason: string }>;

const INVALID: ShellAddressResult = Object.freeze({ ok: false, reason: "Invalid Shell address." });
const UNSUPPORTED: ShellAddressResult = Object.freeze({ ok: false, reason: "Unsupported Shell page link." });
const encoder = new TextEncoder();
const controls = /\p{Cc}/u;
const loneSurrogate = /[\uD800-\uDFFF]/u;
const authorityPattern = /^teamarness:\/\/([^/?#]*)/i;

/**
 * Parses a `teamarness://shell/…` address. Returns `null` for any other authority, which belongs
 * to the Package router, and an explicit failure for a malformed or unknown Shell address.
 */
export function parseShellAddress(href: string): ShellAddressResult | null {
  const authority = authorityPattern.exec(href)?.[1];
  if (authority === undefined || authority.toLowerCase() !== SHELL_AUTHORITY) return null;
  if (authority !== SHELL_AUTHORITY || href.length > MAX_INTERNAL_LINK_BYTES || href !== href.trim()
    || loneSurrogate.test(href) || controls.test(href) || encoder.encode(href).length > MAX_INTERNAL_LINK_BYTES) return INVALID;
  const match = /^teamarness:\/\/shell\/([^?#]+)$/i.exec(href);
  if (!match) return INVALID;
  let segments: string[];
  try {
    segments = match[1]!.split("/").map((segment) => decodeURIComponent(segment));
  } catch {
    return INVALID;
  }
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === ".."
    || /[/\\]/.test(segment) || controls.test(segment) || loneSurrogate.test(segment))) return INVALID;
  const [page, tab, ...rest] = segments;
  if (rest.length > 0) return UNSUPPORTED;
  if (page === "home" && tab === undefined) return Object.freeze({ ok: true, address: Object.freeze({ page: "home" }) });
  if (page === "settings" && (tab === undefined || tab === "members" || tab === "packages")) {
    return Object.freeze({ ok: true, address: Object.freeze({ page: "settings", tab: tab ?? "general" }) });
  }
  return UNSUPPORTED;
}

/** The canonical address. The General settings tab is the bare `settings` page. */
export function formatShellAddress(address: ShellAddress): string {
  if (address.page === "home") return `teamarness://${SHELL_AUTHORITY}/home`;
  return `teamarness://${SHELL_AUTHORITY}/settings${address.tab === "general" ? "" : `/${address.tab}`}`;
}

/** A Shell address as a Markdown link, with the label bounded and escaped like a Package link's (ADR 0054). */
export function formatShellLinkMarkdown(address: ShellAddress, label: string): string {
  const escaped = boundedLinkLabel(label).replace(/[\\`*_{}[\]()<>#+.!|~=&-]/g, "\\$&");
  return `[${escaped}](${formatShellAddress(address)})`;
}

export function shellAddressLabel(address: ShellAddress): string {
  if (address.page === "home") return "Home";
  return address.tab === "general" ? "Workspace settings" : address.tab === "members" ? "Members" : "Packages";
}

/** `teamarness://<identity>.<tier>/`: following it opens the Package's main view with no target. */
export function packageRootAddress(packageIdentity: string, tier: PackageTier): string {
  return formatInternalLink({ packageIdentity, tier, segments: [] });
}

/** The authority of a canonical Package address, or `null` for a Shell or foreign address. */
export function packageAuthority(href: string): string | null {
  const authority = authorityPattern.exec(href)?.[1];
  return authority === undefined || !authority.includes(".") ? null : authority;
}

export function isPackageRootAddress(href: string): boolean {
  const authority = packageAuthority(href);
  return authority !== null && href.length === `teamarness://${authority}/`.length;
}

export function withoutFragment(href: string): string {
  const hash = href.indexOf("#");
  return hash < 0 ? href : href.slice(0, hash);
}

/**
 * Leaves only the URL of a pasted Markdown link (`[label](url)`) or angle-bracket link
 * (`<url>`). Anything else is returned trimmed, for the router to accept or reject.
 */
export function unwrapLinkInput(input: string): string {
  const text = input.trim();
  const markdown = /^\[(?:\\.|[^\\\]])*\]\(([^()\s]+)\)$/su.exec(text);
  if (markdown) return markdown[1]!;
  const angle = /^<([^<>\s]+)>$/u.exec(text);
  return angle ? angle[1]! : text;
}
