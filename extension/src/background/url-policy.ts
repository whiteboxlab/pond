const BLOCKED_SCHEMES = [
  "chrome://",
  "chrome-extension://",
  "chrome-untrusted://",
  "chrome-search://",
  "edge://",
  "devtools://",
  "file://",
  "filesystem:",
  "view-source:",
  "about:config",
];

const RESTRICTED_STORE_HOSTS = [
  "chromewebstore.google.com",
  "chrome.google.com/webstore",
  "microsoftedge.microsoft.com/addons",
];

export function isUrlAllowed(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return !BLOCKED_SCHEMES.some((prefix) => lower.startsWith(prefix));
}

export function isRestrictedWebStoreUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return RESTRICTED_STORE_HOSTS.some((marker) => lower.includes(marker));
}

export function isPondGroupTitle(title?: string): boolean {
  if (!title) return false;
  return title === "Pond" || /^Pond \d+$/.test(title);
}

export function formatPondGroupTitle(count: number): string {
  return count > 0 ? `Pond ${count}` : "Pond";
}

export interface DialogPolicy {
  accept: boolean;
  promptText?: string;
}

export interface DialogRecord {
  type: string;
  message: string;
  defaultPrompt: string;
  url: string;
  accepted: boolean;
  promptText?: string;
  timestamp: number;
}

export interface OpenedChildTab {
  tabId: number;
  url: string;
  title: string;
  session: string;
}

export interface PondGroupSummary {
  id: number;
  windowId: number;
  title: string;
  collapsed: boolean;
  tabCount: number;
}

export interface PondWindowSummary {
  id: number;
  focused: boolean;
  state: string;
  type: string;
  alwaysOnTop: boolean;
}

export type WaitUntilMode = "domcontentloaded" | "load" | "networkidle" | "commit";
export type CompositorState = "unknown" | "active" | "suspended";
