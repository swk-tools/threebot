// Only the Chrome APIs this extension uses, typed by hand so it needs no dependency.
declare namespace chrome {
  type Event<F extends (...args: never[]) => void> = { addListener(listener: F): void };

  namespace runtime {
    function getManifest(): { version: string };
    const onStartup: Event<() => void>;
    const onInstalled: Event<() => void>;
  }

  namespace storage {
    type Area = {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(key: string): Promise<void>;
    };
    const local: Area;
    const session: Area;
  }

  namespace alarms {
    function create(name: string, info: { periodInMinutes: number }): Promise<void>;
    function clear(name: string): Promise<boolean>;
    const onAlarm: Event<(alarm: { name: string }) => void>;
  }

  namespace tabs {
    type Tab = {
      id?: number; windowId: number; groupId: number; index: number; active: boolean;
      url?: string; pendingUrl?: string; title?: string; status?: string; openerTabId?: number;
    };
    function get(tabId: number): Promise<Tab>;
    function query(filter: { groupId?: number; windowId?: number }): Promise<Tab[]>;
    function create(properties: { windowId?: number; url?: string; active?: boolean }): Promise<Tab>;
    function update(tabId: number, properties: { url?: string; active?: boolean }): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    function group(options: { tabIds: number[]; groupId?: number; createProperties?: { windowId: number } }): Promise<number>;
    function ungroup(tabIds: number[]): Promise<void>;
    const onCreated: Event<(tab: Tab) => void>;
    const onUpdated: Event<(tabId: number, change: { url?: string; groupId?: number; status?: string }) => void>;
    const onRemoved: Event<(tabId: number) => void>;
    const onAttached: Event<(tabId: number) => void>;
    const onDetached: Event<(tabId: number) => void>;
    const onReplaced: Event<(addedTabId: number, removedTabId: number) => void>;
  }

  namespace tabGroups {
    function update(groupId: number, properties: { title?: string; color?: "blue" | "yellow" }): Promise<unknown>;
    const onRemoved: Event<(group: { id: number }) => void>;
  }

  namespace windows {
    type Window = { id?: number; state?: string; tabs?: tabs.Tab[] };
    function create(properties: { url?: string; focused?: boolean }): Promise<Window>;
    function get(windowId: number): Promise<Window>;
    function remove(windowId: number): Promise<void>;
  }

  namespace commands {
    const onCommand: Event<(command: string) => void>;
  }
}

// `debugger` is a reserved word, so it is exported under that name from a block of its own.
declare namespace chrome {
  type Debuggee = { tabId?: number; sessionId?: string };
  const debugger_: {
    attach(target: Debuggee, version: string): Promise<void>;
    detach(target: Debuggee): Promise<void>;
    sendCommand(target: Debuggee, method: string, params?: object): Promise<unknown>;
    onEvent: Event<(source: Debuggee, method: string, params?: object) => void>;
    onDetach: Event<(source: Debuggee, reason: string) => void>;
  };
  export { debugger_ as debugger };
}
