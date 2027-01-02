// Only the Chrome APIs this extension uses, typed by hand so it needs no dependency.
declare namespace chrome {
  type Event<F extends (...args: never[]) => void> = { addListener(listener: F): void };

  namespace runtime {
    const id: string;
    type Port = {
      name: string;
      sender?: { id?: string; url?: string };
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: Event<(message: unknown) => void>;
      onDisconnect: Event<() => void>;
    };
    function connect(info: { name: string }): Port;
    function getURL(path: string): string;
    const onConnect: Event<(port: Port) => void>;
    const onMessageExternal: Event<(message: unknown, sender: { id?: string; url?: string; origin?: string }, sendResponse: (response?: unknown) => void) => boolean | void> | undefined;
    function getManifest(): { version: string; version_name?: string };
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
    const onChanged: Event<() => void>;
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
    function query(filter: { groupId?: number; windowId?: number; active?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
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
    const onActivated: Event<(info: { tabId: number; windowId: number }) => void> & { removeListener(listener: () => void): void };
  }

  namespace tabGroups {
    function update(groupId: number, properties: { title?: string; color?: "blue" | "yellow" }): Promise<unknown>;
    const onRemoved: Event<(group: { id: number }) => void>;
  }

  namespace windows {
    type Window = { id?: number; state?: string; tabs?: tabs.Tab[] };
    function create(properties: { url?: string; focused?: boolean; type?: "popup"; width?: number; height?: number }): Promise<Window>;
    function update(windowId: number, properties: { focused?: boolean }): Promise<Window>;
    function get(windowId: number): Promise<Window>;
    function remove(windowId: number): Promise<void>;
    const onRemoved: Event<(windowId: number) => void>;
  }

  namespace action {
    function setBadgeText(details: { text: string }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  }

  namespace sidePanel {
    function setPanelBehavior(behavior: { openPanelOnActionClick: boolean }): Promise<void>;
  }

  namespace i18n {
    function getMessage(name: string, substitutions?: string[]): string;
    function getUILanguage(): string;
  }

  namespace commands {
    const onCommand: Event<(command: string) => void>;
  }

  namespace permissions {
    function request(permissions: { origins: string[] }): Promise<boolean>;
    function contains(permissions: { origins: string[] }): Promise<boolean>;
  }

  namespace declarativeNetRequest {
    type SessionRule = {
      id: number;
      priority?: number;
      action: {
        type: "modifyHeaders";
        requestHeaders: Array<{ header: string; operation: "set"; value: string }>;
      };
      condition: {
        urlFilter: string;
        resourceTypes: string[];
        initiatorDomains?: string[];
      };
    };
    function updateSessionRules(options: { removeRuleIds?: number[]; addRules?: SessionRule[] }): Promise<void>;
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
