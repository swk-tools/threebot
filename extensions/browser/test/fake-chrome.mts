// The parts of Chrome the modules use, in memory: tabs with windows and groups, storage and events.
type Listener = (...args: any[]) => void;
const event = () => {
  const listeners: Listener[] = [];
  return { addListener: (listener: Listener) => void listeners.push(listener), emit: (...args: any[]) => listeners.forEach((listener) => listener(...args)) };
};

export type FakeTab = { id: number; windowId: number; groupId: number; index: number; active: boolean; url: string; title: string; status: string };

export function fakeChrome() {
  let nextTab = 1, nextWindow = 100, nextGroup = 500;
  const tabs = new Map<number, FakeTab>();
  const stored = { local: {} as Record<string, unknown>, session: {} as Record<string, unknown> };
  const alarms = new Set<string>();
  const sent: Array<{ tabId?: number; method: string }> = [];
  const events = {
    created: event(), updated: event(), removed: event(), attached: event(), detached: event(), replaced: event(), groupRemoved: event(),
    alarm: event(), startup: event(), installed: event(), command: event(), debuggerEvent: event(), debuggerDetach: event(),
  };
  const area = (values: Record<string, unknown>) => ({
    get: async (key: string) => key in values ? { [key]: structuredClone(values[key]) } : {},
    set: async (items: Record<string, unknown>) => void Object.assign(values, structuredClone(items)),
    remove: async (key: string) => void delete values[key],
  });
  const copy = (tab: FakeTab) => ({ ...tab });
  const get = (id: number) => { const tab = tabs.get(id); if (!tab) throw new Error(`No tab with id: ${id}`); return tab; };
  function add(windowId: number, url = "about:blank", active = true): FakeTab {
    const siblings = [...tabs.values()].filter((tab) => tab.windowId === windowId);
    if (active) for (const tab of siblings) tab.active = false;
    const tab = { id: nextTab++, windowId, groupId: -1, index: siblings.length, active, url, title: "", status: "complete" };
    tabs.set(tab.id, tab);
    return tab;
  }

  const api = {
    runtime: { getManifest: () => ({ version: "0.0.1" }), onStartup: events.startup, onInstalled: events.installed },
    storage: { local: area(stored.local), session: area(stored.session) },
    alarms: {
      create: async (name: string) => void alarms.add(name),
      clear: async (name: string) => alarms.delete(name),
      onAlarm: events.alarm,
    },
    tabs: {
      get: async (id: number) => copy(get(id)),
      query: async ({ groupId, windowId }: { groupId?: number; windowId?: number }) => [...tabs.values()]
        .filter((tab) => (groupId === undefined || tab.groupId === groupId) && (windowId === undefined || tab.windowId === windowId)).map(copy),
      create: async ({ windowId = 1, url, active = true }: { windowId?: number; url?: string; active?: boolean }) => copy(add(windowId, url, active)),
      update: async (id: number, change: { url?: string; active?: boolean }) => copy(Object.assign(get(id), change)),
      remove: async (id: number) => { get(id); tabs.delete(id); },
      group: async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
        const group = groupId ?? nextGroup++;
        for (const id of tabIds) get(id).groupId = group;
        return group;
      },
      ungroup: async (ids: number[]) => { for (const id of ids) get(id).groupId = -1; },
      onCreated: events.created, onUpdated: events.updated, onRemoved: events.removed, onAttached: events.attached, onDetached: events.detached, onReplaced: events.replaced,
    },
    tabGroups: { update: async () => ({}), onRemoved: events.groupRemoved },
    windows: {
      create: async ({ url }: { url?: string }) => { const id = nextWindow++; return { id, tabs: [copy(add(id, url))] }; },
      get: async (id: number) => ({ id, state: "normal" }),
      remove: async (id: number) => { for (const tab of [...tabs.values()]) if (tab.windowId === id) tabs.delete(tab.id); },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target: { tabId?: number }, method: string) => { sent.push({ tabId: target.tabId, method }); return {}; },
      onEvent: events.debuggerEvent, onDetach: events.debuggerDetach,
    },
    commands: { onCommand: events.command },
  };
  (globalThis as any).chrome = api;
  return { api, tabs, stored, alarms, events, add, sent };
}

export class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  readyState = 0;
  frames: any[] = [];
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSocket.all.push(this);
  }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  send(text: string) { this.frames.push(JSON.parse(text)); }
  /** A frame from the gateway. */
  say(frame: object) { this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify({ v: 1, ...frame }) })); }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
  /** The gateway closes it. */
  shut(code: number) { this.close(code); }
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until<T>(read: () => T, ms = 2000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error("timed out");
    await tick(5);
  }
}
