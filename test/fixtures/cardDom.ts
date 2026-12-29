import { vi } from "vitest";

export class Element extends EventTarget {
  children: Element[] = [];
  parent: Element | undefined;
  ownText = "";
  className = "";
  classList = {
    add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
    remove: (...names: string[]) => { this.className = this.className.split(/\s+/).filter((name) => !names.includes(name)).join(" "); }
  };
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  clientHeight = 0;
  offsetHeight = 0;
  disabled = false;
  dataset: Record<string, string> = {};
  value = "";
  readOnly = false;
  open = false;
  hidden = false;
  isConnected = true;
  readonly tagName: string;
  constructor(tagName: string) { super(); this.tagName = tagName.toUpperCase(); }
  set textContent(text: string) { this.ownText = text; for (const child of this.children) child.parent = undefined; this.children = []; }
  get textContent(): string { return this.ownText + this.children.map((child) => child.textContent).join(""); }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  getContext() { return { clearRect() {} }; }
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  append(...items: Array<Element | string>): void { for (const value of items) {
    const item = typeof value === "string" ? new Element("#text") : value;
    if (typeof value === "string") item.textContent = value;
    item.remove(); item.parent = this; this.children.push(item);
  } }
  prepend(...items: Element[]): void { for (const item of items) { item.remove(); item.parent = this; } this.children.unshift(...items); }
  insertBefore(item: Element, before: Element): void { item.remove(); item.parent = this; this.children.splice(this.children.indexOf(before), 0, item); }
  replaceChildren(...items: Element[]): void { this.textContent = ""; this.append(...items); }
  remove(): void { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = undefined; }
  querySelectorAll(selector: string): Element[] {
    const tags = selector.split(",").map((value) => value.trim());
    return this.children.flatMap((child) => [...(tags.includes(child.tagName.toLowerCase()) || tags.some((tag) => tag.startsWith(".") && child.className.split(/\s+/).includes(tag.slice(1))) ||
      (tags.includes("input[data-wallet-network]") && child.tagName === "INPUT" && child.dataset.walletNetwork !== undefined) ||
      (tags.includes("[data-card-action]") && child.dataset.cardAction !== undefined) ||
      (tags.includes("[data-settings-file-action]") && child.dataset.settingsFileAction !== undefined) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string): Element | undefined { return this.querySelectorAll(selector)[0]; }
  click(): void { if (!this.disabled) this.dispatchEvent(new Event("click")); }
  contains(value: unknown): boolean { return value === this || this.children.some((child) => child.contains(value)); }
  focus(): void { (document as unknown as { activeElement: Element }).activeElement = this; }
  select(): void {}
}

export function installCardDocument(getRoot?: () => Element) {
  const root = getRoot?.() ?? new Element("main");
  vi.stubGlobal("document", { getElementById: getRoot ?? (() => root), createElement: (tag: string) => new Element(tag),
    createTextNode: (text: string) => { const node = new Element("#text"); node.textContent = text; return node; }, documentElement: new Element("html") });
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "#222222" }));
  return root;
}
